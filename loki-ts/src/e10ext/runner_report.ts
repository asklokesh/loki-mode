// Runner registry, reporting side (Loki Hub). New file: ship_hook.ts starts shipping and commands/queue.ts runs the queue worker, but no module owns
// a machine-level identity sent to a remote Control Plane. A run (or a queue worker) reports a small identity to POST /v1/runners/report at start
// and on a fixed timer: a random id stored once under ~/.loki, a display name, the Loki version, the kind, and for a queue worker its capacity and
// the items it holds. Nothing else about the machine. Sent ONLY when the caller's own env sets LOKI_CONTROL_URL: a run shipping to a discovered
// local instance (no LOKI_CONTROL_URL) sends nothing new and creates no id file. Never throws; a server without the route (404) is ignored.
import { randomBytes } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getVersion } from "../version.ts";

export type RunnerKind = "cli" | "queue" | "ci";
export interface RunnerIdentity { id: string; name: string; kind: RunnerKind; version: string; capacity?: number; holding?: number }
export interface RunnerReport { runner: RunnerIdentity; source?: string; run_id?: string }

/** Every 60 s while a run or a worker lives. The server's live window is three of these. */
export const REPORT_EVERY_MS = 60_000;
export const NAME_MAX = 80;
const ID_RE = /^rn_[A-Za-z0-9_-]{16,40}$/;

/** The only gate: the operator named a Control Plane. A discovered local instance never counts (it is not set in env). */
export const runnerReportsOn = (env: NodeJS.ProcessEnv): string | null => {
  const u = (env.LOKI_CONTROL_URL ?? "").trim();
  return u ? u.replace(/\/+$/, "") : null;
};

/** Control and format characters removed, whitespace collapsed, capped. */
export const cleanName = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, NAME_MAX);

/** queue for a queue worker and the runs it starts (LOKI_RUNNER_KIND=queue, set by the worker), else ci when CI is set (as control.ts reads
 *  it), else cli. */
export function runnerKind(env: NodeJS.ProcessEnv, self?: "queue"): RunnerKind {
  if (self === "queue" || env.LOKI_RUNNER_KIND === "queue") return "queue";
  return env.CI ? "ci" : "cli";
}

const idFile = (env: NodeJS.ProcessEnv): string => join(env.HOME || homedir(), ".loki", "runner-id");

/** The stored random id, created once: written whole to a private temp file (mode 0600) and linked into place, so a reader never sees a
 *  half-written file and a lost race reads the winner's id. null when it cannot be read or made. */
export function runnerBaseId(env: NodeJS.ProcessEnv): string | null {
  const f = idFile(env);
  const read = (): string | null => { try { const v = readFileSync(f, "utf8").trim(); return ID_RE.test(v) ? v : null; } catch { return null; } };
  const have = read();
  if (have) return have;
  const tmp = `${f}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(join(env.HOME || homedir(), ".loki"), { recursive: true });
    const fd = openSync(tmp, "wx", 0o600);
    try { writeSync(fd, `rn_${randomBytes(16).toString("base64url")}\n`); } finally { closeSync(fd); }
    linkSync(tmp, f);
  } catch { /* another process linked its id first, or the directory is not writable */ } finally { try { unlinkSync(tmp); } catch { /* none */ } }
  return read();
}

/** The identity this process reports. The id is per kind (a worker and a plain run on one machine are two rows). */
export function runnerIdentity(env: NodeJS.ProcessEnv, kind: RunnerKind, extra: { capacity?: number; holding?: number } = {}, version: () => string = getVersion): RunnerIdentity | null {
  const base = runnerBaseId(env);
  if (!base) return null;
  const name = cleanName(env.LOKI_RUNNER_NAME ?? "") || "unnamed"; // never the machine hostname: the name goes to a remote Control Plane only when the person sets it
  return { id: kind === "cli" ? base : `${base}.${kind}`, name, kind, version: version(), ...extra };
}

/** One POST. Returns the HTTP status, or 0 when nothing answered. Never throws. */
export async function sendRunnerReport(url: string, token: string | undefined, body: RunnerReport, fetchImpl: typeof fetch = fetch): Promise<number> {
  try {
    const r = await fetchImpl(`${url}/v1/runners/report`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return r.status;
  } catch { return 0; }
}

/** A run's reports: one now, then every REPORT_EVERY_MS on an unref'd timer, until the process exits or the returned stop is called. A 404 (a
 *  server older than the registry) stops the timer. Returns null, having touched nothing, when LOKI_CONTROL_URL is not set. */
export function startRunReports(o: { env: NodeJS.ProcessEnv; source: string; runId: string; fetchImpl?: typeof fetch; everyMs?: number }): (() => void) | null {
  const url = runnerReportsOn(o.env);
  if (!url) return null;
  const id = runnerIdentity(o.env, runnerKind(o.env));
  if (!id) return null;
  return loop(url, o.env.LOKI_CONTROL_TOKEN, () => ({ runner: id, source: o.source, run_id: o.runId }), o.fetchImpl, o.everyMs);
}

/** A queue worker's reports: capacity 1 (the worker runs one item at a time) and the items it holds now. Null when LOKI_CONTROL_URL is not set. */
export function startWorkerReports(o: { env: NodeJS.ProcessEnv; holding: () => number; fetchImpl?: typeof fetch; everyMs?: number }): (() => void) | null {
  const url = runnerReportsOn(o.env);
  if (!url) return null;
  const id = runnerIdentity(o.env, "queue");
  if (!id) return null;
  return loop(url, o.env.LOKI_CONTROL_TOKEN, () => ({ runner: { ...id, capacity: 1, holding: Math.max(0, Math.min(1, o.holding())) } }), o.fetchImpl, o.everyMs);
}

/** Sends at once, then whenever REPORT_EVERY_MS has passed or the report changed (a worker taking or finishing an item), checked each second. */
function loop(url: string, token: string | undefined, body: () => RunnerReport, fetchImpl?: typeof fetch, everyMs = REPORT_EVERY_MS): () => void {
  let stopped = false, busy = false, lastAt = 0, lastKey = "";
  const tick = async (): Promise<void> => {
    if (stopped || busy) return;
    const b = body(), key = JSON.stringify(b);
    if (key === lastKey && Date.now() - lastAt < everyMs) return;
    busy = true;
    try {
      const status = await sendRunnerReport(url, token, b, fetchImpl);
      if (status === 404) stop(); // a server older than the registry
      else { lastAt = Date.now(); lastKey = key; } // an unanswered or refused report is retried at the next interval, never every second
    } finally { busy = false; }
  };
  const t = setInterval(() => void tick(), Math.min(1000, everyMs));
  t.unref();
  const stop = (): void => { stopped = true; clearInterval(t); };
  void tick();
  return stop;
}
