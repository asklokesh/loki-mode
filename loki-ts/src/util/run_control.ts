// P12-10: pause / resume / cancel requests for a Loki 10 run. `loki pause|resume|cancel` write one small request file in the
// run dir; the engine reads it at stage boundaries only (never mid-stage). A cancel records cancel_requested then
// cancel_effective. An unknown or malformed request is ignored. No existing module owns run-control requests (grepped src/).
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultBudgetsOn, hangSilenceS } from "../engine10/types.ts";
import { runOwnerAlive, verifyRunPid } from "./run_pid.ts";

export const RUN_CONTROL_FILE = "control-request.json";
export type RunControlAction = "pause" | "resume" | "cancel";
const ACTIONS: ReadonlySet<string> = new Set(["pause", "resume", "cancel"]);

/** Atomic write (tmp + rename) so the engine never reads a half-written request. */
export function writeRunControl(runDir: string, action: RunControlAction, ts: number = Date.now()): void {
  const p = join(runDir, RUN_CONTROL_FILE), tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ action, ts }));
  renameSync(tmp, p);
}

/** A stopped run that goes on is not stopped again by the request that stopped it. */
export const clearRunControl = (runDir: string): void => rmSync(join(runDir, RUN_CONTROL_FILE), { force: true });

/** The newest run under a runs root (<repo>/.loki/runs) whose supervisor is alive (its run.pid names a live process with the recorded start time), or
 *  null. `loki stop`, `loki pause|resume|cancel` and the Hub's control routes act on this run. */
export function liveRun(runsRoot: string): { id: string; dir: string } | null {
  let ids: string[];
  try { ids = readdirSync(runsRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "legacy-branches").map((d) => d.name).sort(); } catch { return null; }
  for (const id of ids.reverse()) { const dir = join(runsRoot, id); if (runOwnerAlive(dir)) return { id, dir }; }
  return null;
}

/** Every run under a runs root whose supervisor is alive, newest first. */
export function liveRuns(runsRoot: string): { id: string; dir: string }[] {
  let ids: string[];
  try { ids = readdirSync(runsRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "legacy-branches").map((d) => d.name).sort(); } catch { return []; }
  return ids.reverse().map((id) => ({ id, dir: join(runsRoot, id) })).filter((r) => runOwnerAlive(r.dir));
}

/** Stops a run now: SIGTERM to the supervisor recorded in its run.pid, after verifyRunPid's checks (the Hub's per-run stop route does the same). The
 *  supervisor forwards the signal to its worker and the run ends. Never signals by name or pattern. */
export function stopRunNow(dir: string, id: string): { ok: true; pid: number } | { ok: false; reason: string } {
  const v = verifyRunPid(dir, id);
  if (!v.ok) return v;
  try { process.kill(v.pid, "SIGTERM"); return { ok: true, pid: v.pid }; } catch (e) { return { ok: false, reason: `could not signal the run: ${(e as Error).message}` }; }
}

/** The pending request, or null when absent, unreadable or not a known action. */
export function readRunControl(runDir: string): RunControlAction | null {
  const p = join(runDir, RUN_CONTROL_FILE);
  if (!existsSync(p)) return null;
  try {
    const a = (JSON.parse(readFileSync(p, "utf8")) as { action?: unknown }).action;
    return typeof a === "string" && ACTIONS.has(a) ? (a as RunControlAction) : null;
  } catch { return null; }
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const PAUSE_TIMEOUT_DEFAULT_S = 3600; // NO-DEFAULT-BUDGET: the default only with LOKI_E10_DEFAULT_BUDGETS=1
/** The pause limit when the user set none: unlimited (0), or PAUSE_TIMEOUT_DEFAULT_S with LOKI_E10_DEFAULT_BUDGETS=1. A paused worker whose supervisor died still ends (parentAlive). */
const pauseDefaultS = (env: NodeJS.ProcessEnv): number => (defaultBudgetsOn(env) ? PAUSE_TIMEOUT_DEFAULT_S : 0);
const PARENT_PID = process.ppid;
/** True while the process that started this worker is still the parent and alive; a dead supervisor must not leave a paused worker polling forever. */
function parentAlive(): boolean {
  if (process.ppid !== PARENT_PID) return false;
  try { process.kill(PARENT_PID, 0); return true; } catch { return false; }
}
export interface BoundaryOpts { sleep?: () => Promise<void>; alive?: () => boolean; timeoutMs?: number; now?: () => number; beatMs?: number }
/** Pause timeout in ms: LOKI_PAUSE_TIMEOUT_S (seconds, 0 = unlimited), default unlimited (one hour with LOKI_E10_DEFAULT_BUDGETS=1). */
export function pauseTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LOKI_PAUSE_TIMEOUT_S, n = Number(raw);
  const ok = raw !== undefined && raw !== "" && Number.isFinite(n) && n >= 0;
  if (!ok && raw !== undefined && raw !== "" && !pauseTimeoutWarned.has(raw)) {
    pauseTimeoutWarned.add(raw);
    const d = pauseDefaultS(env);
    process.stderr.write(`loki: LOKI_PAUSE_TIMEOUT_S="${raw}" is not a non-negative number of seconds; using the default (${d > 0 ? `${d}s` : "no limit"})\n`);
  }
  return (ok ? n : pauseDefaultS(env)) * 1000;
}
const pauseTimeoutWarned = new Set<string>();

/** Called at a stage boundary. Blocks while paused; returns true when the run must stop (cancel, or a pause that outlived its timeout or its run), emitting the lifecycle events in order.
 *  PAUSE-BEAT: while paused the worker runs no process and would send no event, so the supervisor's hang rule (worker_proc.ts, no backstop) would stop it after
 *  hangSilenceS. A session.waiting event (reason "paused", heartbeat true, the shape the usage-limit wait uses) goes out when the pause starts and every beatMs
 *  (under half the hang window, at most 5 minutes), so a pause lasts until the user resumes or cancels. heartbeat is true on every one: a pause is not a usage wait. */
export async function runControlBoundary(runDir: string, emit: (type: string, data?: Record<string, unknown>) => void, o: BoundaryOpts | (() => Promise<void>) = {}): Promise<boolean> {
  const opts: BoundaryOpts = typeof o === "function" ? { sleep: o } : o;
  const sleep = opts.sleep ?? (() => wait(1000)), alive = opts.alive ?? parentAlive, now = opts.now ?? Date.now, limit = opts.timeoutMs ?? pauseTimeoutMs();
  const t0 = now();
  let a = readRunControl(runDir), abandoned: "timeout_abandon" | "owner_gone" | null = null, beatAt = -Infinity;
  const beatMs = a === "pause" ? opts.beatMs ?? Math.min(300_000, hangSilenceS() * 500) : 0;
  while (a === "pause") {
    if (!alive()) { abandoned = "owner_gone"; break; }
    if (limit > 0 && now() - t0 >= limit) { abandoned = "timeout_abandon"; break; }
    if (now() - beatAt >= beatMs) { beatAt = now(); emit("session.waiting", { reason: "paused", heartbeat: true, paused_s: Math.round((beatAt - t0) / 1000) }); }
    await sleep(); a = readRunControl(runDir);
  }
  if (a !== "cancel" && !abandoned) return false;
  const data = abandoned ? { reason: abandoned } : undefined; // abandoned pause is distinct from a user cancel
  emit("cancel_requested", data); emit("cancel_effective", data);
  return true;
}
