// CPE24-P1: fleet spend, ported from autonomy/lib/project_registry.py (get_fleet_runs / get_fleet_summary). Same sources: the machine registry
// ~/.loki/dashboard/projects.json plus the Loki 10 runs of each project's repository, wherever they worked (their events.jsonl). The legacy loop's
// dashboard-state.json and session.json are no longer read; `iteration` was dropped with them (a Loki 10 run has stages, not iterations).
// A run with no measured cost has cost_usd null; the summed total is null when none measured and flagged partial when some did not.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Context } from "hono";
import { covers } from "../../db/company.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { askedView } from "../auth.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { NOT_MEASURED, readRun } from "./cost_ledger.ts";
import { isThrowawayPath } from "../../shipper/discover.ts";
import { readOriginUrl } from "../../../../../loki-ts/src/util/engine_origin.ts";
import { parseRemote, runsOfFolders } from "../../../../../loki-ts/src/util/repo_record.ts";
import { verifyRunPid } from "../../../../../loki-ts/src/util/run_pid.ts";

type Rec = Record<string, unknown>;
// A fixture can model its own temporary root. Routes always use the OS roots, regardless of the registry contents.
type Registry = string | { file: string; tmpRoots: string[] };
const isObj = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

export const registryFile = () => join(process.env.HOME ?? homedir(), ".loki", "dashboard", "projects.json");

export function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** RELEASE C: a registry entry counts only while its folder exists and is not a temp or test folder (discover.ts isThrowawayPath); the registry
 *  keeps every folder a run ever used, so test and bench temp repos piled up (1066 entries, 5 real). Running needs proof: a run.pid of one of its runs
 *  whose recorded process is alive with the same start time (a recycled pid is not a run). */
export function fleetEntries(registry: Registry = registryFile()): { kept: Rec[]; skipped: number } {
  const { file, tmpRoots } = typeof registry === "string" ? { file: registry, tmpRoots: undefined } : registry;
  let projects: Rec[] = [];
  try { const reg = JSON.parse(readFileSync(file, "utf8")); if (isObj(reg) && isObj(reg.projects)) projects = Object.values(reg.projects).filter(isObj); } catch { return { kept: [], skipped: 0 }; }
  const kept = projects.filter((p) => { const path = typeof p.path === "string" ? p.path : ""; try { return !!path && existsSync(path) && !isThrowawayPath(path, tmpRoots); } catch { return false; } });
  return { kept, skipped: projects.length - kept.length };
}
const isLive = (r: { id: string; dir: string }): boolean => readRun(r.dir).ended_at === null && existsSync(join(r.dir, "run.pid")) && verifyRunPid(r.dir, r.id).ok;
const sum = (usd: readonly number[]): number => Math.round(usd.reduce((a, b) => a + b, 0) * 1e6) / 1e6;

/** One row per project of this machine, with every run of its repository counted, those in a worktree of their own included: how many, what they cost, and
 *  the stage and time of the newest. `only`: the folders the caller may see. */
export function fleetRuns(includeInactive = true, file: Registry = registryFile(), only: (path: string) => boolean = () => true) {
  const kept = fleetEntries(file).kept;
  const projects = kept.filter((p) => (includeInactive || p.status === "active") && only(String(p.path)));
  const found = runsOfFolders(kept.map((p) => String(p.path)));
  const out = projects.map((p) => {
    const path = String(p.path);
    const runs = found.get(path) ?? [];
    const running = runs.some(isLive);
    const newest = runs.findLast((r) => existsSync(join(r.dir, "events.jsonl")));
    const snap = newest ? readRun(newest.dir) : null;
    const counted = runs.map((r) => readRun(r.dir)).filter((r) => r.started_at !== null);
    const usd = counted.map((r) => r.usd).filter((c): c is number => c !== null);
    const reg = String(p.status ?? "unknown").toLowerCase();
    const status = running ? "running" : ["running", "building", "active", "in_progress"].includes(reg) ? "stale" : (p.status ?? "unknown");
    let duration: number | null = null;
    if (snap?.started_at) {
      const s = Date.parse(snap.started_at);
      if (!Number.isNaN(s)) {
        const e = snap.ended_at && !running ? Date.parse(snap.ended_at) : NaN;
        duration = Math.max(0, Math.floor(((Number.isNaN(e) ? Date.now() : e) - s) / 1000));
      }
    }
    return {
      id: p.id ?? null, name: (p.name as string) || basename(path), path, status, running, phase: snap?.phase ?? "",
      runs: counted.length, cost_usd: usd.length ? sum(usd) : null, cost_partial: usd.length > 0 && usd.length < counted.length,
      started_at: snap?.started_at ?? null, duration_seconds: duration, port: p.port ?? null,
    };
  });
  out.sort((a, b) => (a.running === b.running ? String(b.started_at ?? "").localeCompare(String(a.started_at ?? "")) : a.running ? -1 : 1));
  return out;
}

/** total_runs is the number of projects, as it always was; every_run counts their runs. */
export function fleetSummary(includeInactive = true, file: Registry = registryFile(), only?: (path: string) => boolean) {
  const rows = fleetRuns(includeInactive, file, only);
  const costs = rows.map((r) => r.cost_usd).filter((c): c is number => c !== null);
  const running = rows.filter((r) => r.running).length;
  return {
    total_runs: rows.length, running_runs: running, stopped_runs: rows.length - running, every_run: rows.reduce((n, r) => n + r.runs, 0),
    skipped_folders: only ? 0 : fleetEntries(file).skipped, // RELEASE C: registered folders gone or under a temp root, not counted
    total_cost_usd: costs.length ? sum(costs) : null,
    total_cost_partial: costs.length > 0 && rows.some((r) => r.cost_partial || (r.runs > 0 && r.cost_usd === null)),
    ...(costs.length ? {} : { not_measured: NOT_MEASURED }),
  };
}

export const parseInactive = (v: string | undefined) => !["false", "0", "no"].includes((v ?? "true").toLowerCase());

export function mount(ctx: RouteCtx): void {
  /** What this caller may see of the fleet: the owner all of it, anyone else the folders whose repository is of their organisation, and one they may read. */
  const asked = (c: Context): Response | ((path: string) => boolean) | undefined => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "loopback only without a token" }, 403);
    const a = askedView(c, ctx.db);
    if (a instanceof Response) return a;
    const { view } = a;
    if (view === undefined) return undefined;
    return (path) => {
      const repo = parseRemote(readOriginUrl(path) ?? "")?.segments.join("/") ?? null;
      return covers(view, tenantOf(ctx.db, repo), repo);
    };
  };
  const inactive = (c: Context): boolean => parseInactive(c.req.query("include_inactive"));
  ctx.app.get("/v1/fleet/runs", (c) => {
    const only = asked(c);
    if (only instanceof Response) return only;
    return c.json(fleetRuns(inactive(c), undefined, only).map(({ path: _p, ...r }) => r)); // /v1 never exposes a project's filesystem path
  });
  ctx.app.get("/v1/fleet/summary", (c) => {
    const only = asked(c);
    return only instanceof Response ? only : c.json(fleetSummary(inactive(c), undefined, only));
  });
}
