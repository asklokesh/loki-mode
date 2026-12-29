// P12-10: pause / resume / cancel requests for a Loki 10 run. `loki pause|resume|cancel` write one small request file in the
// run dir; the engine reads it at stage boundaries only (never mid-stage). A cancel records cancel_requested then
// cancel_effective. An unknown or malformed request is ignored. No existing module owns run-control requests (grepped src/).
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultBudgetsOn, hangSilenceS } from "../engine10/types.ts";
import { runOwnerAlive, verifyRunPid, type RunPid } from "./run_pid.ts";

export const RUN_CONTROL_FILE = "control-request.json";
export type RunControlAction = "pause" | "resume" | "cancel";
const ACTIONS: ReadonlySet<string> = new Set(["pause", "resume", "cancel"]);

/** #958: who stopped a run, and from where. It travels with the cancel request, so the run's own record says it. */
export const STOP_FROM = ["cli", "hub", "chat", "tracker"] as const;
export interface StopOrder { by: string; from: (typeof STOP_FROM)[number] }
/** A stop order from untrusted JSON: a known place and a short printable name, else null. */
export function stopOrderOf(v: unknown): StopOrder | null {
  const o = v as { by?: unknown; from?: unknown } | null;
  if (!o || typeof o !== "object" || typeof o.by !== "string" || !(STOP_FROM as readonly unknown[]).includes(o.from)) return null;
  const by = o.by.replace(/[^\p{L}\p{N} ._:@+-]/gu, "").trim().slice(0, 80);
  return by === "" ? null : { by, from: o.from as StopOrder["from"] };
}
export const stopWords = (s: StopOrder): string => `run stopped by ${s.by} from ${s.from === "cli" ? "the command line" : s.from === "hub" ? "the Hub" : s.from === "chat" ? "team chat" : "the tracker"}`;

/** How long a runner may take to end a run it is told to stop: it asks the Hub every STOP_HEAR_S, gives the run STOP_STEP_S to reach the end of its current
 *  step, then ends it (commands/queue.ts). STOP_BOUND_S is what a person is told, with the time the run's own processes need to close. */
export const STOP_HEAR_S = 10;
export const STOP_STEP_S = 15;
export const STOP_BOUND_S = 45;

/** A second place for the same request, named by whoever started the run: a queue worker does not know the folder a run it started works in. */
export const RUN_CONTROL_ENV = "LOKI_RUN_CONTROL_FILE";
const controlFiles = (runDir: string, env: NodeJS.ProcessEnv): string[] => [join(runDir, RUN_CONTROL_FILE), ...(env[RUN_CONTROL_ENV] ? [env[RUN_CONTROL_ENV]!] : [])];
const readRequest = (file: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
};

/** Atomic write (tmp + rename) so the engine never reads a half-written request. */
export function writeControlFile(file: string, action: RunControlAction, stop?: StopOrder, ts: number = Date.now()): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ action, ts, ...(stop ?? {}) }));
  renameSync(tmp, file);
}
export const writeRunControl = (runDir: string, action: RunControlAction, stop?: StopOrder): void => writeControlFile(join(runDir, RUN_CONTROL_FILE), action, stop);
/** Who stopped this run, from the request that asked for it; null when nobody is named (a signal, a plain cancel). */
export function readStopOrder(runDir: string, env: NodeJS.ProcessEnv = process.env): StopOrder | null {
  for (const f of controlFiles(runDir, env)) {
    const r = readRequest(f);
    const order = r?.["action"] === "cancel" ? stopOrderOf(r) : null;
    if (order) return order;
  }
  return null;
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
 *  supervisor forwards the signal to its worker and the run ends. Never signals by name or pattern. `stop` is written first, so the run's end says who. */
export function stopRunNow(dir: string, id: string, stop?: StopOrder, expected?: Pick<RunPid, "pid" | "start">): { ok: true; pid: number } | { ok: false; reason: string } {
  const v = verifyRunPid(dir, id, undefined, expected);
  if (!v.ok) return v;
  if (stop) try { writeRunControl(dir, "cancel", stop); } catch { /* the signal below still stops it; its end then names no one */ }
  try { process.kill(v.pid, "SIGTERM"); return { ok: true, pid: v.pid }; } catch (e) { return { ok: false, reason: `could not signal the run: ${(e as Error).message}` }; }
}

/** The pending request, or null when absent, unreadable or not a known action. A cancel in either place wins. */
export function readRunControl(runDir: string, env: NodeJS.ProcessEnv = process.env): RunControlAction | null {
  const asked = controlFiles(runDir, env).map((f) => readRequest(f)?.["action"]).filter((a): a is RunControlAction => typeof a === "string" && ACTIONS.has(a));
  return asked.includes("cancel") ? "cancel" : asked[0] ?? null;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const PAUSE_TIMEOUT_DEFAULT_S = 3600; // NO-DEFAULT-BUDGET: the default only with LOKI_E10_DEFAULT_BUDGETS=1
/** The pause limit when the user set none: unlimited (0), or PAUSE_TIMEOUT_DEFAULT_S with LOKI_E10_DEFAULT_BUDGETS=1. A paused worker whose supervisor died still ends (parentAlive). */
const pauseDefaultS = (env: NodeJS.ProcessEnv): number => (defaultBudgetsOn(env) ? PAUSE_TIMEOUT_DEFAULT_S : 0);
const PARENT_PID = process.ppid;
/** True while the process that started this worker is still the parent and alive; a dead supervisor must not leave a paused worker polling forever. */
export function parentAlive(): boolean {
  if (process.ppid !== PARENT_PID) return false;
  try { process.kill(PARENT_PID, 0); return true; } catch { return false; }
}
/** Calls onGone once when the supervisor is gone (checked every everyMs). Returns stop(); the timer never holds the process open. */
export function watchParent(onGone: () => void, everyMs = 5000, alive: () => boolean = parentAlive): () => void {
  let done = false;
  const t = setInterval(() => { if (done || alive()) return; done = true; clearInterval(t); onGone(); }, everyMs);
  t.unref();
  return () => { done = true; clearInterval(t); };
}
/** The process id of what started a run that must not outlive it (`loki practice`). The run stops as on Stop once that process is gone, a hard kill included. */
export const END_WITH_ENV = "LOKI_E10_END_WITH";
export function endWithStarter(env: NodeJS.ProcessEnv = process.env, everyMs = 2000): void {
  const starter = Number(env[END_WITH_ENV]);
  delete env[END_WITH_ENV]; // for this process only, never its worker or a session
  if (!(starter > 1) || (process.ppid !== starter && process.ppid !== 1)) return;
  watchParent(() => process.kill(process.pid, "SIGTERM"), everyMs, () => process.ppid === starter);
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
  const order = abandoned ? { reason: abandoned } : { ...readStopOrder(runDir) }; // abandoned pause is distinct from a user cancel
  const data = Object.keys(order).length > 0 ? order : undefined;
  emit("cancel_requested", data); emit("cancel_effective", data);
  return true;
}
