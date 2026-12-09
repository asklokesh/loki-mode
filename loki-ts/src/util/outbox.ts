// P12-36: outbox for external side effects (PR create, comment post, deploy).
// Each effect is recorded "pending" under an idempotency key BEFORE the post and "done" (with the
// result) AFTER it. A kill between post and record leaves "pending"; on replay `probe` asks the
// remote whether the keyed effect already landed and, if so, adopts it instead of posting again.
// With no probe, replay re-posts, so the poster itself must tolerate duplicates (pr.ts push-pr
// reuses an existing PR for the branch).
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteJson } from "./atomic.ts";
import { redactSecrets } from "./redact.ts";
import type { AdapterResult } from "../integrations/adapter.ts";

/** Stable across resume: same kind, run and discriminator always give the same key. */
export function idempotencyKey(kind: string, runId: string, discriminator: string): string {
  return createHash("sha256").update(`${kind}\0${runId}\0${discriminator}`).digest("hex").slice(0, 32);
}

type Rec<T> = { key: string; state: "pending" | "done"; result?: T };

export function runOnce<T>(a: { dir: string; key: string; post: (key: string) => T; probe?: (key: string) => T | null; afterPost?: () => void; keep?: (r: T) => boolean }): T {
  mkdirSync(a.dir, { recursive: true });
  const file = join(a.dir, `outbox-${a.key}.json`);
  let rec: Rec<T> | null = null;
  if (existsSync(file)) {
    try {
      rec = JSON.parse(readFileSync(file, "utf8")) as Rec<T>;
      if (rec === null || typeof rec !== "object") throw new Error("not a record");
    } catch {
      // A crash left a truncated entry: move it aside (kept for inspection), warn once, treat as absent.
      rec = null;
      const q = `${file}.corrupt-${Date.now()}`;
      try { renameSync(file, q); process.stderr.write(`warn: outbox entry ${file} is corrupt; quarantined as ${q}\n`); } catch { /* best effort */ }
    }
  }
  if (rec?.state === "done") return rec.result as T;
  if (rec?.state === "pending" && a.probe) {
    const found = a.probe(a.key);
    if (found !== null) { atomicWriteJson(file, { key: a.key, state: "done", result: found }); return found; }
  }
  atomicWriteJson(file, { key: a.key, state: "pending" });
  const result = a.post(a.key);
  a.afterPost?.();
  if (a.keep?.(result) !== false) atomicWriteJson(file, { key: a.key, state: "done", result }); // keep=false: a failed post stays pending so replay retries
  return result;
}

// A3: the durable outbound spool, beside runOnce (which keeps its per-run file and single attempt for the PR create).
// One JSON file per delivery under LOKI_OUTBOX_DIR (default ~/.loki/outbox), so it outlives the run and the process.
// An entry holds intent only: kind, target adapter, ticket ref and text. Never a header, a token or a URL built from
// one: the adapter reads its credentials from the environment when it delivers. Text and errors are redacted before
// they are written. Delivery is at least once, the shipper's pattern (packages/control-plane/src/shipper/ship.ts):
// an entry is marked done only on the adapter's parsed confirmation; a retryable failure backs off 1, 2, 4 ... 60 s
// with jitter; a final failure or MAX_ATTEMPTS marks it dead (kept for inspection). A per-entry lock file holding the
// drainer's pid stops two processes posting the same entry; a lock whose pid is gone is taken over. Off unless
// LOKI_OUTBOX=1: with it unset nothing is written here and callers make the one attempt they made before.

export type OutboxKind = "ticket.comment" | "ticket.status" | "ticket.note_status" | "ticket.change" | "scm.pr" | "scm.status" | "paging" | "pipeline";
export interface SpoolEntry {
  v: 1;
  kind: OutboxKind;
  /** The adapter that delivers it ("jira", "linear", "servicenow", "github"). */
  target: string;
  /** The instance it was made for (adapter instance(): the base URL host). Delivered only while the settings point at the same instance. */
  instance?: string;
  key: string;
  /** Intent only, redacted. Never a credential. */
  payload: Record<string, string>;
  state: "pending" | "done" | "dead";
  attempts: number;
  next_at: number;
  created_at: number;
  /** Enqueue order within one process (created_at orders across processes): entries drain in this order, so a comment precedes its status move. */
  seq?: number;
  last_error?: string;
  result?: Record<string, string>;
}
export type Deliver = (e: SpoolEntry) => Promise<AdapterResult<Record<string, string> | undefined>>;
/** The deliverer for an entry, or null when its adapter is not configured here or points at another instance: the entry waits. */
export type DeliverFor = (e: SpoolEntry) => Deliver | null;
export const MAX_ATTEMPTS = 8;
const KEY_OK = /^[0-9a-f]{32}$/;
let seqNext = 0;

export const outboxOn = (env: NodeJS.ProcessEnv = process.env): boolean => env["LOKI_OUTBOX"] === "1";
export function spoolDir(env: NodeJS.ProcessEnv = process.env): string {
  const d = (env["LOKI_OUTBOX_DIR"] ?? "").trim();
  return d !== "" ? d : join(env["HOME"] || homedir(), ".loki", "outbox");
}
/** Backoff 1, 2, 4 ... 60 s with up to 25% jitter: the shipper's schedule (ship.ts backoffMs). */
export const spoolBackoffMs = (failures: number, rnd: () => number = Math.random): number =>
  Math.min(60_000, 1000 * 2 ** Math.max(0, failures - 1)) * (1 + 0.25 * rnd());

const entryFile = (dir: string, key: string): string => join(dir, `${key}.json`);
function readEntry(file: string): SpoolEntry | null {
  try {
    const e = JSON.parse(readFileSync(file, "utf8")) as SpoolEntry;
    return e && e.v === 1 && typeof e.key === "string" && KEY_OK.test(e.key) ? e : null;
  } catch { return null; }
}
/** Only the free text is redacted: a ref, a status id or a correlation id must reach the adapter byte for byte. */
const FREE_TEXT = new Set(["text", "title"]);
const clean = (p: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, FREE_TEXT.has(k) ? redactSecrets(String(v)) : String(v)]));

/** Record a delivery. Idempotent on key: an existing entry (any state) is kept and returned. Never throws; null when the spool cannot be written. */
export function enqueue(dir: string, e: { kind: OutboxKind; target: string; key: string; payload: Record<string, string>; instance?: string }, now = Date.now()): SpoolEntry | null {
  if (!KEY_OK.test(e.key)) return null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = entryFile(dir, e.key), had = existsSync(f) ? readEntry(f) : null;
    if (had) return had;
    const rec: SpoolEntry = { v: 1, kind: e.kind, target: e.target, ...(e.instance ? { instance: e.instance } : {}), key: e.key, payload: clean(e.payload), state: "pending", attempts: 0, next_at: now, created_at: now, seq: seqNext++ };
    atomicWriteJson(f, rec);
    return rec;
  } catch { return null; }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}
/** Locks this process holds right now. Two drains in one process (the supervisor fires the "started" writeBack without await, so a later
 *  writeBack overlaps it) share the pid, so the pid alone cannot tell a held lock from one an earlier process with the same pid left. */
const held = new Set<string>();
/** Take the entry's lock. A lock left by a process that is gone (a crash) is taken over; a lock with our own pid is held unless it is not ours. */
function claim(dir: string, key: string): boolean {
  const lock = join(dir, `${key}.lock`);
  if (held.has(lock)) return false;
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      held.add(lock);
      return true;
    } catch {
      let pid = NaN;
      try { pid = Number(readFileSync(lock, "utf8").trim()); } catch { /* vanished: retry */ }
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) return false;
      try { unlinkSync(lock); } catch { /* raced: retry once */ }
    }
  }
  return false;
}
const release = (dir: string, key: string): void => { const lock = join(dir, `${key}.lock`); held.delete(lock); try { unlinkSync(lock); } catch { /* gone */ } };

export interface DrainResult { done: number; retry: number; dead: number; busy: number }
/** Deliver due pending entries. deliverFor returns null for an entry whose adapter is not configured now or points at another instance: it waits.
 *  only: restrict to these keys. deadlineMs: start no new delivery after it (a stage has a time limit). Never throws. */
export async function drain(dir: string, deliverFor: DeliverFor, o: { now?: () => number; only?: string[]; deadlineMs?: number; max?: number } = {}): Promise<DrainResult> {
  const res: DrainResult = { done: 0, retry: 0, dead: 0, busy: 0 }, now = o.now ?? Date.now, started = now();
  const want = o.only ? new Set(o.only) : null;
  const order = listSpool(dir).filter((e) => e.state === "pending" && (!want || want.has(e.key)))
    .sort((a, b) => a.created_at - b.created_at || (a.seq ?? 0) - (b.seq ?? 0) || (a.key < b.key ? -1 : 1)); // enqueue order
  let tried = 0;
  for (const { key } of order) {
    if (o.deadlineMs !== undefined && now() - started >= o.deadlineMs) break;
    if (o.max !== undefined && tried >= o.max) break;
    const f = entryFile(dir, key), e0 = readEntry(f);
    if (!e0 || e0.state !== "pending" || e0.next_at > now()) continue;
    const deliver = deliverFor(e0);
    if (!deliver) continue;
    if (!claim(dir, key)) { res.busy++; continue; }
    tried++;
    try {
      const e = readEntry(f); // re-read under the lock: another drainer may have finished it
      if (!e || e.state !== "pending") continue;
      let r: AdapterResult<Record<string, string> | undefined>;
      try { r = await deliver(e); } catch (err) { r = { ok: false, reason: `delivery threw (${(err as Error)?.name ?? "Error"})`, retryable: true }; }
      e.attempts++;
      if (r.ok) { e.state = "done"; if (r.value) e.result = { ...r.value }; delete e.last_error; res.done++; }
      else {
        e.last_error = redactSecrets(r.reason);
        if (!r.retryable || e.attempts >= MAX_ATTEMPTS) { e.state = "dead"; res.dead++; }
        else { e.next_at = now() + spoolBackoffMs(e.attempts); res.retry++; }
      }
      try { atomicWriteJson(f, e); } catch { /* the entry stays as it was: delivered again later (at least once) */ }
    } finally { release(dir, key); }
  }
  return res;
}
/** The entries as stored (for status and tests). */
export function listSpool(dir: string): SpoolEntry[] {
  try { return readdirSync(dir).filter((n) => n.endsWith(".json")).sort().map((n) => readEntry(join(dir, n))).filter((e): e is SpoolEntry => e !== null); } catch { return []; }
}
