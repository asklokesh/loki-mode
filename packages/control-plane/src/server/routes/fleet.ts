// CPE24-P1: fleet spend, ported from dashboard/registry.py (get_fleet_runs / get_fleet_summary). Same sources: the machine registry
// ~/.loki/dashboard/projects.json plus each project's newest Loki 10 run (.loki/runs/<id>/events.jsonl). The legacy loop's
// dashboard-state.json and session.json are no longer read; `iteration` was dropped with them (a Loki 10 run has stages, not iterations).
// A run with no measured cost has cost_usd null; the summed total is null when none measured and flagged partial when some did not.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { NOT_MEASURED } from "./cost_ledger.ts";
import { isThrowawayPath } from "../../shipper/discover.ts";
import { verifyRunPid } from "../../../../../loki-ts/src/util/run_pid.ts";
import { fold, readEvents, runCostUsd } from "../../../../../loki-ts/src/engine10/events.ts";

type Rec = Record<string, unknown>;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

export const registryFile = () => join(process.env.HOME ?? homedir(), ".loki", "dashboard", "projects.json");

export function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The newest run of a project folder: its stage (the last stage any event names), start and end times, and cost, from the run's own events. */
export function projectSnapshot(path: string) {
  const snap = { phase: "", cost_usd: null as number | null, started_at: null as string | null, ended_at: null as string | null };
  if (!path) return snap;
  const loki = join(path, ".loki"), runs = join(loki, "runs");
  let ids: string[] = [];
  try { ids = readdirSync(runs).filter((n) => existsSync(join(runs, n, "events.jsonl"))).sort(); } catch { return snap; }
  const id = ids[ids.length - 1];
  if (!id) return snap;
  let events: ReturnType<typeof readEvents> = [];
  try { events = readEvents(join(runs, id, "events.jsonl")); } catch { return snap; }
  const f = fold(events);
  for (const e of events) if (e.stage) snap.phase = e.stage;
  snap.started_at = f.run.started?.ts ?? null;
  snap.ended_at = f.run.completed?.ts ?? null;
  const usd = runCostUsd(events, f.run.tampered, loki);
  snap.cost_usd = isNum(usd) ? Math.round(usd * 1e6) / 1e6 : null;
  return snap;
}

/** RELEASE C: a registry entry counts only while its folder exists and is not a temp or test folder (discover.ts isThrowawayPath); the registry
 *  keeps every folder a run ever used, so test and bench temp repos piled up (1066 entries, 5 real). Running needs proof in that folder too: the
 *  registered pid alive AND a run.pid under .loki/runs/ whose recorded process is alive with the same start time (a recycled pid is not a run). */
export function fleetEntries(file = registryFile()): { kept: Rec[]; skipped: number } {
  let projects: Rec[] = [];
  try { const reg = JSON.parse(readFileSync(file, "utf8")); if (isObj(reg) && isObj(reg.projects)) projects = Object.values(reg.projects).filter(isObj); } catch { return { kept: [], skipped: 0 }; }
  const kept = projects.filter((p) => { const path = typeof p.path === "string" ? p.path : ""; try { return !!path && existsSync(path) && !isThrowawayPath(path); } catch { return false; } });
  return { kept, skipped: projects.length - kept.length };
}
export function liveRunIn(path: string): boolean {
  const runsDir = join(path, ".loki", "runs");
  let ids: string[] = []; try { ids = readdirSync(runsDir).filter((n) => existsSync(join(runsDir, n, "run.pid"))); } catch { return false; }
  return ids.some((id) => verifyRunPid(join(runsDir, id), id).ok);
}
export function fleetRuns(includeInactive = true, file = registryFile()) {
  let projects = fleetEntries(file).kept;
  if (!includeInactive) projects = projects.filter((p) => p.status === "active");
  const out = projects.map((p) => {
    const path = typeof p.path === "string" ? p.path : "";
    const running = pidAlive(p.pid) && liveRunIn(path);
    const snap = projectSnapshot(path);
    const reg = String(p.status ?? "unknown").toLowerCase();
    const status = running ? "running" : ["running", "building", "active", "in_progress"].includes(reg) ? "stale" : (p.status ?? "unknown");
    let duration: number | null = null;
    if (snap.started_at) {
      const s = Date.parse(snap.started_at);
      if (!Number.isNaN(s)) {
        const e = snap.ended_at && !running ? Date.parse(snap.ended_at) : NaN;
        duration = Math.max(0, Math.floor(((Number.isNaN(e) ? Date.now() : e) - s) / 1000));
      }
    }
    return {
      id: p.id ?? null, name: (p.name as string) || (path ? basename(path) : "project"), path, status, running, phase: snap.phase,
      cost_usd: snap.cost_usd, started_at: snap.started_at, duration_seconds: duration, port: p.port ?? null,
    };
  });
  out.sort((a, b) => (a.running === b.running ? String(b.started_at ?? "").localeCompare(String(a.started_at ?? "")) : a.running ? -1 : 1));
  return out;
}

export function fleetSummary(includeInactive = true, file = registryFile()) {
  const runs = fleetRuns(includeInactive, file), skipped = fleetEntries(file).skipped;
  const costs = runs.map((r) => r.cost_usd).filter((c): c is number => isNum(c));
  const running = runs.filter((r) => r.running).length;
  return {
    total_runs: runs.length, running_runs: running, stopped_runs: runs.length - running, skipped_folders: skipped, // RELEASE C: registered folders gone or under a temp root, not counted
    total_cost_usd: costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 1e6) / 1e6 : null,
    total_cost_partial: costs.length > 0 && costs.length < runs.length,
    ...(costs.length ? {} : { not_measured: NOT_MEASURED }),
  };
}

export const parseInactive = (v: string | undefined) => !["false", "0", "no"].includes((v ?? "true").toLowerCase());

export function mount(ctx: RouteCtx): void {
  const deny = { error: "loopback only without a token" };
  // /v1 never exposes a project's filesystem path.
  ctx.app.get("/v1/fleet/runs", (c) => (probeAllowed(ctx, c) ? c.json(fleetRuns(parseInactive(c.req.query("include_inactive"))).map(({ path: _p, ...r }) => r)) : c.json(deny, 403)));
  ctx.app.get("/v1/fleet/summary", (c) => (probeAllowed(ctx, c) ? c.json(fleetSummary(parseInactive(c.req.query("include_inactive")))) : c.json(deny, 403)));
}
