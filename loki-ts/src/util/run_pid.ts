// CPE-09: <run dir>/run.pid, written by the supervisor so the Control Plane can stop exactly this run and nothing else.
// The process start time is the guard against PID reuse: a recycled pid has a different start time.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RunPid { pid: number; start: string; argv: string[]; run_id: string }
export type Verified = { ok: true; pid: number } | { ok: false; reason: string };

export const runPidPath = (runDir: string): string => join(runDir, "run.pid");

/** True inside a container: LOKI_IN_CONTAINER=1 or 0 decides (the images set 1; tests pin 0), else /.dockerenv (Docker) or
 *  /run/.containerenv (Podman) exists. */
export function inContainer(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = existsSync): boolean {
  const v = (env.LOKI_IN_CONTAINER ?? "").toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return exists("/.dockerenv") || exists("/run/.containerenv");
}

/** Start time of a live process as the OS reports it (`ps lstart`, C locale), or null if unavailable or the pid is gone. */
export function processStartTime(pid: number, zone?: "UTC"): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C", ...(zone ? { TZ: zone } : {}) }, stdio: ["ignore", "pipe", "ignore"] });
    return out.trim().replace(/\s+/g, " ") || null;
  } catch { return null; }
}

/** Only a certain answer: the kernel says no such process. EPERM or any other error is not "gone". */
export const pidGone = (pid: number): boolean => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; } };

// Missing process information cannot authorize a stop or establish that the folder is free.
const ownerStart = (pid: number): string | null =>
  processStartTime(pid) ?? (Number.isInteger(pid) && pid > 1 && !pidGone(pid) ? "unknown" : null);
const recordAlive = (r: RunPid | null): boolean => {
  if (!r) return false;
  const start = ownerStart(r.pid);
  return start !== null && (start === "unknown" || r.start === "unknown" || start === r.start);
};

/** Writes run.pid atomically (0600) and returns a remover that only deletes a file this process wrote. Never throws. */
export function writeRunPid(runDir: string, runId: string, pid: number = process.pid, argv: string[] = process.argv, folder?: string): () => void {
  const path = runPidPath(runDir);
  if (folder) claimFolder(folder, runId, { pid, argv, refuse: false }); // the one-run-per-folder record (an owner already holds it when main() claimed first); never refuses here, resume reaches this line too
  try {
    const start = ownerStart(pid);
    if (start) {
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ pid, start, argv, run_id: runId } satisfies RunPid) + "\n", { mode: 0o600 });
      chmodSync(tmp, 0o600);
      const written = statSync(tmp);
      renameSync(tmp, path);
      return () => {
        try {
          const current = statSync(path);
          if (current.dev === written.dev && current.ino === written.ino && current.birthtimeMs === written.birthtimeMs) rmSync(path, { force: true });
        } catch { /* gone */ }
      };
    }
  } catch { /* best effort: a missing run.pid only means Stop is unavailable */ }
  return () => {};
}

export function readRunPid(runDir: string): RunPid | null {
  try {
    const j = JSON.parse(readFileSync(runPidPath(runDir), "utf8")) as Partial<RunPid>;
    if (!Number.isInteger(j.pid) || (j.pid as number) <= 1 || typeof j.start !== "string" || typeof j.run_id !== "string" || !Array.isArray(j.argv)) return null;
    return { pid: j.pid as number, start: j.start, argv: j.argv.map(String), run_id: j.run_id };
  } catch { return null; }
}

/** All three checks must hold: the file belongs to this run, the pid is alive, and its live start time equals the recorded one. */
export function verifyRunPid(runDir: string, runId: string, startOf: (pid: number) => string | null = processStartTime, expected?: Pick<RunPid, "pid" | "start">): Verified {
  const rec = readRunPid(runDir);
  if (!rec) return { ok: false, reason: "no run.pid for this run (it is not running, or it was started before run control existed)" };
  if (rec.run_id !== runId) return { ok: false, reason: "run.pid belongs to a different run" };
  if (expected && (rec.pid !== expected.pid || rec.start !== expected.start)) return { ok: false, reason: "run.pid does not match the issue lease" };
  if (rec.pid === process.pid) return { ok: false, reason: "refusing to signal the calling process" };
  const live = startOf(rec.pid);
  if (live === null || rec.start === "unknown") return { ok: false, reason: "cannot verify the recorded process start time (missing process or unavailable process information)" };
  if (live !== rec.start) return { ok: false, reason: "the pid now belongs to a different process (start time differs)" };
  return { ok: true, pid: rec.pid };
}

/** RECOVERY: keep the run occupied until the supervisor is known to be gone or its pid reused. */
export function runOwnerAlive(runDir: string): boolean {
  return recordAlive(readRunPid(runDir));
}

// Cancellation (docs/cost-controls.md): every provider child is spawned by createSessionRunner, so one registry covers all providers.
// cancelSessions() stops new spawns, kills each live child group (each tracked kill does SIGTERM then SIGKILL after the grace)
// and resolves once each close handler has recorded its partial usage, or after waitMs.
const liveSessions = new Set<() => void>();
let cancelled = false;
const idleWaiters: Array<() => void> = [];
export const sessionsCancelled = (): boolean => cancelled;
/** Registers a live child's kill; the returned function untracks it and wakes cancelSessions once none are left. */
export function trackSession(kill: () => void): () => void {
  liveSessions.add(kill);
  return () => { liveSessions.delete(kill); if (liveSessions.size === 0) for (const w of idleWaiters.splice(0)) w(); };
}
export function cancelSessions(waitMs = 8000): Promise<void> {
  cancelled = true;
  for (const k of [...liveSessions]) k();
  if (liveSessions.size === 0) return Promise.resolve();
  return new Promise<void>((resolve) => { idleWaiters.push(resolve); setTimeout(resolve, waitMs).unref(); });
}

/** P12-07n: <run dir>/alive, one overwritten epoch-ms line the supervisor refreshes during quiet stages so resume can tell time spent running from time spent killed. */
export const aliveBeatPath = (runDir: string): string => join(runDir, "alive");
/** How often a live supervisor writes its sign of life. */
export const ALIVE_BEAT_MS = 15_000;
export function writeAliveBeat(runDir: string, now: number = Date.now()): void { try { writeFileSync(aliveBeatPath(runDir), `${now}\n`); } catch { /* best effort: without it resume counts the whole gap as downtime */ } }
export function readAliveBeat(runDir: string): number | null { try { const n = Number(readFileSync(aliveBeatPath(runDir), "utf8").trim()); return Number.isFinite(n) && n > 0 && n <= Math.min(Date.now() + 60_000, 8.64e15) ? n : null; } catch { return null; } } // a corrupt or forged value is no heartbeat, never a throw downstream

// ONE RUN PER FOLDER (#745): <repo>/.loki/run.lock, one record in the RunPid shape, created with exclusive create so two starts at the same instant cannot both pass.
// A record whose process is dead (or whose start time differs: a reused pid) is replaced. A run started by the record's owner passes: the owner exports its run id in
// LOKI_RUN_LOCK_OWNER and a child admits itself only when that id equals the live record's. Released at process exit, and only by the pid that wrote it. LOKI_RUN_LOCK=0 turns it off.
export const RUN_OWNER_ENV = "LOKI_RUN_LOCK_OWNER";
export const runLockOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_RUN_LOCK"] ?? "").trim());
export const folderLockPath = (repoDir: string): string => join(repoDir, ".loki", "run.lock");
export type FolderClaim = { ok: true; mode: "taken" | "owner-child" | "held" | "off" } | { ok: false; owner: RunPid };
const readRecord = (path: string): RunPid | null => {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as Partial<RunPid>;
    return Number.isInteger(j.pid) && (j.pid as number) > 1 && typeof j.start === "string" && typeof j.run_id === "string" ? { pid: j.pid as number, start: j.start, argv: Array.isArray(j.argv) ? j.argv.map(String) : [], run_id: j.run_id } : null;
  } catch { return null; }
};
const sleepMs = (ms: number): void => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait available: the retry loop just spins */ } };
/** Takes the folder record, or says who holds it. `refuse: false` records when free but never reports a live holder as a refusal. Never throws. */
export function claimFolder(repoDir: string, runId: string, o: { env?: NodeJS.ProcessEnv; pid?: number; argv?: string[]; refuse?: boolean } = {}): FolderClaim {
  const env = o.env ?? process.env, pid = o.pid ?? process.pid, path = folderLockPath(repoDir), refuse = o.refuse !== false;
  if (!runLockOn(env)) return { ok: true, mode: "off" };
  try {
    const start = ownerStart(pid);
    if (!start) return { ok: true, mode: "off" };
    mkdirSync(join(repoDir, ".loki"), { recursive: true });
    const body = JSON.stringify({ pid, start, argv: o.argv ?? process.argv, run_id: runId } satisfies RunPid) + "\n";
    const take = (): FolderClaim | null => { try { writeFileSync(path, body, { flag: "wx", mode: 0o600 }); const rm = (): void => { try { if (readRecord(path)?.pid === pid) rmSync(path, { force: true }); } catch { /* gone */ } }; process.once("exit", rm); return { ok: true, mode: "taken" }; } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return null; throw e; } };
    for (let i = 0; i < 40; i++) {
      const got = take(); if (got) return got;
      const rec = readRecord(path);
      if (recordAlive(rec)) {
        if (rec!.pid === pid) return { ok: true, mode: "held" };
        if (env[RUN_OWNER_ENV] === rec!.run_id) return { ok: true, mode: "owner-child" };
        return refuse ? { ok: false, owner: rec! } : { ok: true, mode: "held" };
      }
      // a dead owner's record: one process at a time replaces it, so two starts cannot both pass
      const gate = `${path}.take`;
      try { mkdirSync(gate); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try { if (Date.now() - statSync(gate).mtimeMs > 10_000) rmdirSync(gate); } catch { /* raced */ }
        sleepMs(25); continue;
      }
      try { if (!recordAlive(readRecord(path))) rmSync(path, { force: true }); } finally { try { rmdirSync(gate); } catch { /* gone */ } }
    }
    return refuse ? { ok: false, owner: readRecord(path) ?? { pid: 0, start: "", argv: [], run_id: "" } } : { ok: true, mode: "held" };
  } catch { return { ok: true, mode: "off" }; } // best effort: a folder we cannot write to must not stop a run that has its own refusals
}
/** The background deep verify keeps the folder on the run branch after the supervisor exits, so it takes the record over (same run id), or takes a free one. */
export function adoptFolder(repoDir: string, runId: string, pid: number = process.pid): void {
  if (!runLockOn()) return;
  const path = folderLockPath(repoDir), rec = readRecord(path);
  if (rec && rec.run_id === runId && rec.pid !== pid) {
    try {
      const start = ownerStart(pid); if (!start) return;
      const tmp = `${path}.${pid}.tmp`; writeFileSync(tmp, JSON.stringify({ pid, start, argv: process.argv, run_id: runId } satisfies RunPid) + "\n", { mode: 0o600 }); renameSync(tmp, path);
      process.once("exit", () => { try { if (readRecord(path)?.pid === pid) rmSync(path, { force: true }); } catch { /* gone */ } });
    } catch { /* best effort */ }
    return;
  }
  if (!rec) claimFolder(repoDir, runId, { pid, refuse: false });
}
/** The plain-words refusal for a second start in a folder that already has a run. */
export const folderBusyLine = (repoDir: string, owner: RunPid, wtCmd: string): string =>
  `a Loki run is already active in this folder (${owner.run_id}, process ${owner.pid}). Nothing was run. Wait for it to finish, or start this one in its own folder: ${wtCmd}`;
