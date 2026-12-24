// Runner registry, reporting side (Loki Hub). New file: ship_hook.ts starts shipping and commands/queue.ts runs the queue worker, but no module owns
// a machine-level identity sent to a remote Control Plane. A run (or a queue worker) reports a small identity to POST /v1/runners/report at start
// and on a fixed timer: a random id stored once under ~/.loki, a display name, the Loki version, the kind, and for a queue worker its capacity and
// the items it holds, where it runs (machine, container, pod, ci) and an optional pool label. Sent when the caller's env sets LOKI_CONTROL_URL, or
// (RELEASE C) to a discovered Hub on a loopback address, which is this machine. The name: LOKI_RUNNER_NAME when set; else user@shorthost (a pod's
// HOSTNAME) only in the live report to a loopback Hub; toward a remote Hub a neutral name made from the id. The same identity, always with the neutral
// name (or LOKI_RUNNER_NAME), is recorded on run.started (recordedRunner), so a run that reaches a Hub through the watcher or a backfill is still attributed. Never throws.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { isLoopbackHttp } from "../../../packages/control-plane/src/shipper/discover.ts";
import { join } from "node:path";
import { getVersion } from "../version.ts";
import { hubToken, hubUrl } from "../util/credential_env.ts";

export type RunnerKind = "cli" | "queue" | "ci";
export type RunnerWhere = "machine" | "container" | "pod" | "ci";
export interface RunnerIdentity { id: string; name: string; kind: RunnerKind; version: string; where?: RunnerWhere; pool?: string; capacity?: number; holding?: number }
export interface RunnerReport { runner: RunnerIdentity & { key?: KeyClaim; waits?: "sign_in" }; source?: string; run_id?: string }
/** Fleet lane 5: the public half of the key this machine signs receipts with (its kid and Ed25519 JWK). Sent in a queue worker's live report only (never on
 *  run.started, whose bytes are sealed), so the Hub owner can mark it trusted; the Hub stores it as a claim, never as trusted. */
export interface KeyClaim { kid: string; jwk: { kty: "OKP"; crv: "Ed25519"; x: string } }
export async function signingKeyClaim(): Promise<KeyClaim | null> {
  try {
    const { loadSigningKey, kidOf } = await import("../util/receipt_signer.ts"), { createPublicKey } = await import("node:crypto");
    const k = loadSigningKey(false); if (!k) return null; // never creates a key
    const pub = createPublicKey(k), x = pub.export({ format: "jwk" }).x;
    return typeof x === "string" ? { kid: kidOf(pub), jwk: { kty: "OKP", crv: "Ed25519", x } } : null;
  } catch { return null; }
}

/** Every 60 s while a run or a worker lives. The server's live window is three of these. */
export const REPORT_EVERY_MS = 60_000;
export const NAME_MAX = 80;
const ID_RE = /^rn_[A-Za-z0-9_-]{16,40}$/;

/** Where reports go: the operator-named Control Plane (LOKI_CONTROL_URL), else a discovered Hub on a loopback address (this machine). Null otherwise. */
export const runnerReportsOn = (env: NodeJS.ProcessEnv, discovered?: string | null): string | null => {
  const u = (env.LOKI_CONTROL_URL ?? "").trim();
  if (u) return hubUrl(env, u);
  const d = (discovered ?? "").trim().replace(/\/+$/, "");
  return d && isLoopbackHttp(d) ? d : null;
};
/** A readable default name may be used: no Control Plane is named, or the named one is on a loopback address (nothing leaves the machine). */
export const readableNameOk = (env: NodeJS.ProcessEnv, url?: string | null): boolean => { const u = (url ?? env.LOKI_CONTROL_URL ?? "").trim(); return !u || isLoopbackHttp(u.replace(/\/+$/, "")); };

/** Control and format characters removed, whitespace collapsed, capped. */
export const cleanName = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, NAME_MAX);

/** queue for a queue worker and the runs it starts (LOKI_RUNNER_KIND=queue, set by the worker), else ci when CI is set (as control.ts reads
 *  it), else cli. */
export function runnerKind(env: NodeJS.ProcessEnv, self?: "queue"): RunnerKind {
  if (self === "queue" || env.LOKI_RUNNER_KIND === "queue") return "queue";
  return env.CI ? "ci" : "cli";
}

const idFile = (env: NodeJS.ProcessEnv): string => join(env.HOME || homedir(), ".loki", "runner-id");
/** LOKI_RUNNER_ID: a valid rn_ id is used as is; any other stable string (a StatefulSet pod name) is hashed into that form, the same every time. */
export const runnerIdOverride = (env: NodeJS.ProcessEnv): string | null => { const v = (env.LOKI_RUNNER_ID ?? "").trim(); if (!v) return null; return ID_RE.test(v) ? v : `rn_${createHash("sha256").update(v).digest("base64url").slice(0, 22)}`; };
const WHERE: readonly RunnerWhere[] = ["machine", "container", "pod", "ci"];
/** ci when CI is set, pod when KUBERNETES_SERVICE_HOST is set, container when /.dockerenv or /run/.containerenv exists, else machine; LOKI_RUNNER_WHERE overrides. */
export function runnerWhere(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = existsSync): RunnerWhere {
  const o = (env.LOKI_RUNNER_WHERE ?? "").trim().toLowerCase() as RunnerWhere; if (WHERE.includes(o)) return o;
  return env.CI ? "ci" : env.KUBERNETES_SERVICE_HOST ? "pod" : exists("/.dockerenv") || exists("/run/.containerenv") ? "container" : "machine";
}
/** LOKI_RUNNER_POOL, else for CI the repository and ":ci" (GITHUB_REPOSITORY or CI_PROJECT_PATH), else none. */
export function runnerPool(env: NodeJS.ProcessEnv): string | undefined {
  const p = cleanName(env.LOKI_RUNNER_POOL ?? "") || (env.CI ? cleanName(env.GITHUB_REPOSITORY || env.CI_PROJECT_PATH || "") : "");
  return p ? (env.LOKI_RUNNER_POOL?.trim() ? p : `${p}:ci`).slice(0, NAME_MAX) : undefined;
}
/** The display name: LOKI_RUNNER_NAME; else, when a readable name may be used, a pod's HOSTNAME or user@shorthost; else "runner-" and the id's tail. */
export function runnerName(env: NodeJS.ProcessEnv, id: string, readable: boolean): string {
  const set = cleanName(env.LOKI_RUNNER_NAME ?? ""); if (set) return set;
  if (readable) {
    if (env.KUBERNETES_SERVICE_HOST && env.HOSTNAME) return cleanName(env.HOSTNAME) || `runner-${id.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`;
    try { const u = cleanName(userInfo().username), h = cleanName(hostname().split(".")[0] ?? ""); if (u && h) return cleanName(`${u}@${h}`); } catch { /* no user or host: the neutral name */ }
  }
  return `runner-${id.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`;
}
/** Who started the run, as Loki set it: hub:<who> (a Hub start), queue:<item id> (a queue worker), job:<name> (a recurring job), else cli. */
export function startedBy(env: NodeJS.ProcessEnv): string { const v = cleanName(env.LOKI_STARTED_BY ?? ""); return /^(hub|queue|job):\S/.test(v) ? v : "cli"; }
/** The person a run counts for: who started it, else its author; nobody for one that a recurring job started. */
export const personOfRun = (r: { startedBy: string | null; actor: string | null }): string | null => (r.startedBy?.startsWith("job:") ? null : r.startedBy ?? r.actor);

/** The machine's runner id without creating it (LOKI_RUNNER_ID, else the stored file): the Hub reads it on a GET to attribute its own machine's runs. */
export function readRunnerBaseId(env: NodeJS.ProcessEnv): string | null {
  const over = runnerIdOverride(env); if (over) return over;
  try { const v = readFileSync(idFile(env), "utf8").trim(); return ID_RE.test(v) ? v : null; } catch { return null; }
}
/** The stored random id, created once: written whole to a private temp file (mode 0600) and linked into place, so a reader never sees a
 *  half-written file and a lost race reads the winner's id. null when it cannot be read or made. */
export function runnerBaseId(env: NodeJS.ProcessEnv): string | null {
  const over = runnerIdOverride(env); if (over) return over;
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
export function runnerIdentity(env: NodeJS.ProcessEnv, kind: RunnerKind, extra: { capacity?: number; holding?: number } = {}, version: () => string = getVersion, url?: string | null, neutral = false): RunnerIdentity | null {
  const base = runnerBaseId(env);
  if (!base) return null;
  const id = kind === "cli" ? base : `${base}.${kind}`, pool = runnerPool(env);
  return { id, name: runnerName(env, id, !neutral && readableNameOk(env, url)), kind, version: version(), where: runnerWhere(env), ...(pool ? { pool } : {}), ...extra };
}
/** RELEASE C: the runner and who started the run, for run.started (supervisor.ts), so the run is attributed however it reaches a Hub. {} when no id can be made.
 *  PRIVACY: run.started is hash-chained and sealed, and the same bytes travel to whatever Hub later receives the run (live ship, the Hub's watcher, a
 *  backfill to a remote LOKI_CONTROL_URL); rewriting them at send time would read as tampering. So the recorded name is never user@host: it is
 *  LOKI_RUNNER_NAME when the operator set it, else the neutral runner-<6 chars of the id>. The readable name goes only in the unsigned live report to a
 *  loopback Hub (startRunReports), which never leaves the machine. */
export function recordedRunner(env: NodeJS.ProcessEnv, provider = "claude", tty = !!process.stdin.isTTY && !!process.stdout.isTTY): { runner?: RunnerIdentity; started_by: string } & StartFacts {
  const facts = { started_by: startedBy(env), ...startFacts(env, provider, tty) };
  try { const id = runnerIdentity(env, runnerKind(env), {}, getVersion, null, true); return { ...(id ? { runner: id } : {}), ...facts }; } catch { return facts; }
}

/** #850: how the run was started, for run.started only (never the receipt), so a security team can tell a person at a terminal from a job. session: attended
 *  (a terminal on both stdin and stdout), ci, or unattended. trigger: hub, queue, github:<event>, ci or cli. login_kind: how the model provider is signed in
 *  to, read from which variable is set, in the order Claude Code reads them; never a value of one. */
export const SESSIONS = ["attended", "unattended", "ci"] as const, LOGIN_KINDS = ["subscription", "oauth_token", "api_key", "bedrock", "vertex", "foundry"] as const;
export interface StartFacts { session: (typeof SESSIONS)[number]; trigger: string; login_kind: (typeof LOGIN_KINDS)[number] }
export function startFacts(env: NodeJS.ProcessEnv, provider: string, tty: boolean): StartFacts {
  const set = (k: string): boolean => (env[k] ?? "").trim() !== "", on = (k: string): boolean => /^(1|true|yes|on)$/i.test((env[k] ?? "").trim());
  const ci = on("GITHUB_ACTIONS") || on("CI"), by = startedBy(env), event = /^[a-z_]{1,40}$/.exec(env.GITHUB_EVENT_NAME ?? "")?.[0];
  const trigger = by.startsWith("hub:") ? "hub" : by.startsWith("queue:") ? "queue" : on("GITHUB_ACTIONS") && event ? `github:${event}` : ci ? "ci" : "cli";
  const cloud = ([["CLAUDE_CODE_USE_BEDROCK", "bedrock"], ["CLAUDE_CODE_USE_VERTEX", "vertex"], ["CLAUDE_CODE_USE_FOUNDRY", "foundry"]] as const).find(([k]) => on(k))?.[1];
  const login = provider === "claude" && cloud ? cloud : provider !== "claude" || set("ANTHROPIC_AUTH_TOKEN") || set("ANTHROPIC_API_KEY") ? "api_key" : set("CLAUDE_CODE_OAUTH_TOKEN") ? "oauth_token" : "subscription";
  return { session: ci ? "ci" : tty ? "attended" : "unattended", trigger, login_kind: login };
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
export function startRunReports(o: { env: NodeJS.ProcessEnv; source: string; runId: string; discovered?: string | null; fetchImpl?: typeof fetch; everyMs?: number }): (() => void) | null {
  const url = runnerReportsOn(o.env, o.discovered);
  if (!url) return null;
  const id = runnerIdentity(o.env, runnerKind(o.env), {}, getVersion, url);
  if (!id) return null;
  return loop(url, hubToken(o.env, url), () => ({ runner: id, source: o.source, run_id: o.runId }), o.fetchImpl, o.everyMs);
}

/** A queue worker's reports: capacity 1 (the worker runs one item at a time), the items it holds now, and what it waits for when it takes no work. Null when LOKI_CONTROL_URL is not set. */
export function startWorkerReports(o: { env: NodeJS.ProcessEnv; holding: () => number; waits?: () => "sign_in" | null; discovered?: string | null; fetchImpl?: typeof fetch; everyMs?: number }): (() => void) | null {
  const url = runnerReportsOn(o.env, o.discovered);
  if (!url) return null;
  const id = runnerIdentity(o.env, "queue", {}, getVersion, url);
  if (!id) return null;
  let key: KeyClaim | null = null; void signingKeyClaim().then((k) => { key = k; }); // read once; the next report carries it
  return loop(url, hubToken(o.env, url), () => ({ runner: { ...id, capacity: 1, holding: Math.max(0, Math.min(1, o.holding())), ...(key ? { key } : {}), ...(o.waits?.() ? { waits: "sign_in" as const } : {}) } }), o.fetchImpl, o.everyMs);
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
