// P12-36: outbox for external side effects (PR create, comment post, deploy).
// Each effect is recorded "pending" under an idempotency key BEFORE the post and "done" (with the
// result) AFTER it. A kill between post and record leaves "pending"; on replay `probe` asks the
// remote whether the keyed effect already landed and, if so, adopts it instead of posting again.
// With no probe, replay re-posts, so the poster itself must tolerate duplicates (pr.ts push-pr
// reuses an existing PR for the branch).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, uptime } from "node:os";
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
// an entry is marked done only on the adapter's parsed confirmation. A kill after the outside call landed and before the
// entry was marked done leaves it pending with sending_at set: the next drain passes replay=true, and an adapter that can
// read its notes back (ServiceNow, by the marker line each spooled note carries) checks before posting again. Jira and
// Linear comments are not probed: at least once, so a duplicate comment is possible after a crash; a retryable failure backs off 1, 2, 4 ... 60 s
// with jitter; a final failure or MAX_ATTEMPTS marks it dead (kept for inspection). A per-entry lock file (claimLock) stops two
// drainers posting the same entry; a lock whose pid is gone, or older than LOCK_TTL_MS, is taken over. Off unless
// LOKI_OUTBOX=1: with it unset callers make the one attempt they made before and nothing is written here, with one
// exception: a ServiceNow change record (LOKI_SERVICENOW_CHANGE=1) always takes the spool's lock, so it writes an entry.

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
  /** Set just before the outside call and cleared with its result: still set on a pending entry means a process died mid-call. */
  sending_at?: number;
  /** When it was delivered: a done entry is deleted KEEP_DONE_MS later. */
  done_at?: number;
  /** When its target first refused our credentials for it (401, 403): held entries count no attempts, and one held longer than HOLD_MAX_MS goes dead. */
  held_since?: number;
}
/** An entry held back by refused credentials for longer than this is given up with the reason (a 403 on one record would otherwise hold forever). */
export const HOLD_MAX_MS = 7 * 86_400_000;
/** Done entries are deleted 7 days after delivery, dead ones 30 days after they were made (kept that long for inspection). */
export const KEEP_DONE_MS = 7 * 86_400_000, KEEP_DEAD_MS = 30 * 86_400_000;
/** replay: the entry was mid-call when a process died, so the effect may already have landed (probe first where the system allows).
 *  signal: aborted at the drain's deadline; an adapter passes it to every request so the deadline holds for calls already in flight. */
export type Deliver = (e: SpoolEntry, ctx: { replay: boolean; signal?: AbortSignal }) => Promise<AdapterResult<Record<string, string> | undefined>>;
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
const STATES = new Set(["pending", "done", "dead"]);
/** One entry. An entry that parses but is malformed (no payload object, a payload value that is not a string, no target or kind, an unknown state,
 *  non-numeric times) is set aside: rewritten as dead with the reason, so every caller sees a well-formed entry and the drain carries on. */
function readEntry(file: string): SpoolEntry | null {
  let e: SpoolEntry;
  try { e = JSON.parse(readFileSync(file, "utf8")) as SpoolEntry; } catch { return null; }
  if (!e || typeof e !== "object" || e.v !== 1 || typeof e.key !== "string" || !KEY_OK.test(e.key)) return null;
  const p = e.payload as unknown;
  const why = p === null || typeof p !== "object" || Array.isArray(p) ? "no payload object"
    : Object.values(p as Record<string, unknown>).some((v) => typeof v !== "string") ? "a payload value is not text"
    : typeof e.target !== "string" || typeof e.kind !== "string" ? "no target or kind"
    : !STATES.has(e.state) ? "unknown state"
    : [e.attempts, e.next_at, e.created_at].some((n) => typeof n !== "number" || !Number.isFinite(n)) ? "non-numeric attempts or times" : null;
  if (why === null) return e;
  const t = typeof e.created_at === "number" && Number.isFinite(e.created_at) ? e.created_at : Date.now();
  const fixed: SpoolEntry = { v: 1, kind: (typeof e.kind === "string" ? e.kind : "ticket.comment") as OutboxKind, target: typeof e.target === "string" ? e.target : "unknown", key: e.key,
    payload: {}, state: "dead", attempts: typeof e.attempts === "number" && Number.isFinite(e.attempts) ? e.attempts : 0, next_at: 0, created_at: t, last_error: `malformed entry set aside: ${why}` };
  try { writeEntry(file, fixed); } catch { /* read-only: still returned as dead, never delivered */ }
  return fixed;
}
/** Only the free text is redacted: a ref, a status id or a correlation id must reach the adapter byte for byte. */
const FREE_TEXT = new Set(["text", "title"]);
const clean = (p: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, FREE_TEXT.has(k) ? redactSecrets(String(v)) : String(v)]));

/** Entries hold comment text in clear, so the spool is private: the file 0600 inside a 0700 directory. */
function writeEntry(f: string, e: SpoolEntry): void { atomicWriteJson(f, e); chmodSync(f, 0o600); }
const warnedOpen = new Set<string>();
/** The spool directory exists, is a directory and is closed to group and other. A directory someone left open is refused, never chmodded. */
function privateDir(dir: string): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = statSync(dir);
  if (st.isDirectory() && (st.mode & 0o077) === 0) return true;
  warnOpen(dir);
  return false;
}
function warnOpen(dir: string): void {
  if (!warnedOpen.has(dir)) { warnedOpen.add(dir); process.stderr.write(`writeback: outbox directory ${dir} is open to group or other users; not using it (chmod 700 it)\n`); }
}
/** Drain side of privateDir: never creates the directory, and refuses one open to group or other, whose entries anyone could have placed. */
function drainableDir(dir: string): boolean {
  try { const st = statSync(dir); if (st.isDirectory() && (st.mode & 0o077) === 0) return true; if (st.isDirectory()) warnOpen(dir); return false; } catch { return false; }
}

/** Record a delivery. Idempotent on key: an existing entry (any state) is kept and returned. Never throws; null when the spool cannot be written. */
/** rearm: a dead entry under this key becomes pending again (a stable-key step, such as a change record, that failed for good once must not be
 *  silenced for every later run; the cause may since have been fixed). */
export function enqueue(dir: string, e: { kind: OutboxKind; target: string; key: string; payload: Record<string, string>; instance?: string; rearm?: boolean }, now = Date.now()): SpoolEntry | null {
  if (!KEY_OK.test(e.key)) return null;
  try {
    if (!privateDir(dir)) return null;
    const f = entryFile(dir, e.key), had = existsSync(f) ? readEntry(f) : null;
    if (had && e.rearm && had.state === "dead") { const back: SpoolEntry = { ...had, state: "pending", attempts: 0, next_at: now, created_at: now }; writeEntry(f, back); return back; } // its age starts again, or an old one would expire at once
    if (had) return had;
    const rec: SpoolEntry = { v: 1, kind: e.kind, target: e.target, ...(e.instance ? { instance: e.instance } : {}), key: e.key, payload: clean(e.payload), state: "pending", attempts: 0, next_at: now, created_at: now, seq: seqNext++ };
    writeEntry(f, rec);
    return rec;
  } catch { return null; }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}
/** A lock older than this is taken over even when its pid is alive (a reused pid, or a spool shared across containers where the pid means another
 *  process). One delivery is a few adapter calls of at most 10 s each, so a live holder never comes near it. */
export const LOCK_TTL_MS = 10 * 60_000;
/** A lock that cannot be read as "<pid> <ms> <nonce>" (empty, truncated by another writer) is left alone for this long before it counts as stale. */
const LOCK_GRACE_MS = 30_000;
/** Locks this process holds right now, with the token written into each. Two drains in one process (the supervisor fires the "started" writeBack
 *  without await, so a later writeBack overlaps it) share the pid, so the pid alone cannot tell a held lock from one an earlier process with the
 *  same pid left. */
const held = new Map<string, string>();
const nonce = (): string => Math.random().toString(16).slice(2, 10);
/** Which machine (or container) wrote a lock: the hostname plus the Linux boot id where it is readable, else the boot time to the minute. A pid
 *  means something only on the host that wrote it, so a lock from another host is judged by its age alone. A spool shared by several machines
 *  (containers on one volume) is supported only on that rule: a holder elsewhere must finish within LOCK_TTL_MS. */
let rawHostMemo: string | null = null;
/** The host identity as written: "<hostname>/<boot id>". The queue checkout lock (commands/queue.ts) stores it in JSON as it is. */
export function rawHostId(): string {
  if (rawHostMemo !== null) return rawHostMemo;
  let boot = "";
  try { boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { boot = `bt${Math.round((Date.now() - uptime() * 1000) / 60_000)}`; }
  return (rawHostMemo = `${hostname()}/${boot}`);
}
/** The spool lock's form: one space-separated field, so any character outside [A-Za-z0-9._/-] becomes "_". */
export function hostId(): string { return rawHostId().replace(/[^A-Za-z0-9._/-]/g, "_"); }
function readLock(lock: string): { text: string; pid: number; ms: number; host: string | null } | null {
  try {
    const text = readFileSync(lock, "utf8"), [p, t, , h] = text.trim().split(/\s+/), pid = Number(p);
    const ms = t !== undefined && /^\d+$/.test(t) ? Number(t) : statSync(lock).mtimeMs; // a pid-only lock (pre-F4 format) is aged by its mtime
    if (ms > Date.now() + LOCK_GRACE_MS) return { text, pid: NaN, ms: statSync(lock).mtimeMs, host: null }; // a time ahead of now (clock skew, a bad writer): unreadable, aged by its file time
    return { text, pid: Number.isInteger(pid) && pid > 0 ? pid : NaN, ms, host: h ?? null }; // no host field: written by this lane's earlier format, read as local
  } catch { return null; }
}
function stale(lock: string, l: { pid: number; ms: number; host: string | null }, now: number): boolean {
  if (Number.isNaN(l.pid)) return now - l.ms > LOCK_GRACE_MS; // unreadable: give a writer time, then take it
  if (now - l.ms > LOCK_TTL_MS) return true;
  if (l.host !== null && l.host !== hostId()) return false; // another host: its pid says nothing here, so only age decides
  if (l.pid === process.pid) return !held.has(lock); // our pid but not our lock: left by an earlier process that had this pid
  return !alive(l.pid);
}
/** One lock file, shared by the spool lock (claimLock below) and the queue checkout lock (commands/queue.ts takeCheckoutLock). The file is
 *  created whole (written to a temp file, then hard-linked into place, which fails if it exists; an exclusive create where hard links are not
 *  supported), so it is never seen half-written. When the name is taken, read parses it and judge says whether it is stale and who holds it.
 *  A stale lock is moved aside by rename (only one process can move a given file) and checked to be the one judged stale (readText of the moved
 *  file equals the text judged); a fresh lock moved by mistake is put back (by a hard link; renameBack also moves it back by rename where hard
 *  links are unsupported: the spool lock sets it, the queue lock leaves the file aside as it always did). The caller owns the format, the
 *  staleness rules and the names. */
export type LockTake = { taken: true; token: string } | { taken: false; who: string | null; error?: string };
export function takeLockFile<L extends { text: string }>(lock: string, o: {
  tries: number; token: () => string; tmpPath: () => string; asidePath: () => string;
  read: (lock: string) => L | null; judge: (l: L) => { stale: boolean; who: string | null }; readText?: (p: string) => string | null;
  renameBack?: boolean;
}): LockTake {
  const readText = o.readText ?? ((p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } });
  let who: string | null = null;
  for (let i = 0; i < o.tries; i++) {
    const token = o.token(), tmp = o.tmpPath();
    try {
      writeFileSync(tmp, token, { mode: 0o600 });
      try { linkSync(tmp, lock); return { taken: true, token }; } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") { // a filesystem without hard links: an exclusive create (the content lands just after)
          try { writeFileSync(lock, token, { flag: "wx", mode: 0o600 }); return { taken: true, token }; } catch { /* exists, or unwritable: judge below */ }
        }
      } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
    } catch (err) { return { taken: false, who, error: err instanceof Error ? err.message : String(err) }; }
    const l = o.read(lock);
    if (l === null) continue; // vanished between the link and the read: try again
    const j = o.judge(l);
    who = j.who;
    if (!j.stale) return { taken: false, who };
    const aside = o.asidePath();
    try { renameSync(lock, aside); } catch { continue; } // another process moved it first
    if (readText(aside) !== l.text) { // a fresh lock was moved by mistake: put it back, and never delete it unless it is back in place
      let back = false;
      try { linkSync(aside, lock); back = true; } catch (err) {
        if (o.renameBack === true && (err as NodeJS.ErrnoException).code !== "EEXIST" && !existsSync(lock)) { try { renameSync(aside, lock); return { taken: false, who }; } catch { /* left aside below */ } } // no hard links: move it back
      }
      if (back) { try { unlinkSync(aside); } catch { /* gone */ } } // the lock holds the same file under its own name now
      return { taken: false, who }; // otherwise the moved file stays as it is (a third process holds the lock name); deleting it could drop a live lock
    }
    try { unlinkSync(aside); } catch { /* gone */ }
  }
  return { taken: false, who };
}
/** Take the entry's lock (takeLockFile with the spool format "<pid> <ms> <nonce> <host>" and the rules in stale above). */
export function claimLock(dir: string, key: string, now: () => number = Date.now): boolean {
  const lock = join(dir, `${key}.lock`);
  if (held.has(lock)) return false;
  const r = takeLockFile(lock, {
    tries: 2, token: () => `${process.pid} ${now()} ${nonce()} ${hostId()}`, tmpPath: () => `${lock}.${process.pid}.${nonce()}.tmp`,
    asidePath: () => `${lock}.stale.${process.pid}.${nonce()}`, read: readLock, judge: (l) => ({ stale: stale(lock, l, now()), who: null }), renameBack: true,
  });
  if (r.taken) held.set(lock, r.token);
  return r.taken;
}
/** Release only a lock that still holds our token: one taken over by another process (after the age limit) is theirs now. */
export function releaseLock(dir: string, key: string): void {
  const lock = join(dir, `${key}.lock`), token = held.get(lock);
  held.delete(lock);
  if (token === undefined) return;
  try { if (readFileSync(lock, "utf8") === token) unlinkSync(lock); } catch { /* gone */ }
}

/** held: per target whose credentials were refused in this drain, the HTTP status and how many of its entries were left pending. */
export interface DrainResult { done: number; retry: number; dead: number; busy: number; held: Record<string, { status: number; count: number }> }
/** The ticket an entry acts on: steps for one ticket are delivered in enqueue order, never a later one while an earlier one is pending. */
const ticketOf = (e: SpoolEntry): string => `${e.target}\0${e.instance ?? ""}\0${e.payload["ref"] ?? ""}`;
/** Deliver due pending entries. deliverFor returns null for an entry whose adapter is not configured now or points at another instance: it waits.
 *  only: restrict to these keys. first: the caller's own keys; their tickets (with any older pending step on them) go before every other entry,
 *  so old entries against a hung host cannot spend the time this run's own delivery needs. deadlineMs: start no new delivery after it. Never throws. */
type DrainOpts = { now?: () => number; only?: string[]; first?: string[]; deadlineMs?: number; max?: number };
/** Drains in one process run one after another: an overlapping writeBack (the supervisor's "started" call is not awaited) waits for the one in
 *  flight, so its own later step on the same ticket goes out in order in this run instead of waiting for a later one. */
let drainChain: Promise<unknown> = Promise.resolve();
/** Entries whose result could not be written after a delivery: the file still says pending, so this process never delivers them again (another
 *  process may, once: at least once). */
const unwritable = new Set<string>();
export function drain(dir: string, deliverFor: DeliverFor, o: DrainOpts = {}): Promise<DrainResult> {
  const p = drainChain.then(() => drainNow(dir, deliverFor, o));
  drainChain = p.catch(() => undefined);
  return p;
}
async function drainNow(dir: string, deliverFor: DeliverFor, o: DrainOpts): Promise<DrainResult> {
  const res: DrainResult = { done: 0, retry: 0, dead: 0, busy: 0, held: {} }, now = o.now ?? Date.now, started = now();
  const stop = new AbortController(), timer = o.deadlineMs !== undefined ? setTimeout(() => stop.abort(), Math.max(0, o.deadlineMs)) : undefined; // the deadline holds for calls in flight too
  try { return await drainBody(dir, deliverFor, o, res, now, started, stop.signal); } finally { clearTimeout(timer); }
}
async function drainBody(dir: string, deliverFor: DeliverFor, o: DrainOpts, res: DrainResult, now: () => number, started: number, signal: AbortSignal): Promise<DrainResult> {
  if (!drainableDir(dir)) return res;
  const heldBack = new Map<string, string>(); // target and instance whose credentials were refused here -> the target name in res.held
  const want = o.only ? new Set(o.only) : null, firstKeys = new Set(o.first ?? []);
  // Every entry is read: per-ticket order, pruning and expiry need each entry's state and ticket, which live inside the file. Entries are a few
  // hundred bytes and pruning keeps only recent ones (the adapters.sh S4 leg times one call over 522 entries). Deliveries are capped by o.max.
  const all = listSpool(dir), t = now();
  for (const e of all) { // prune: a delivered entry after a week, a dead one after a month; a pending one undelivered for a month is given up
    if ((e.state === "done" && t - (e.done_at ?? e.created_at) > KEEP_DONE_MS) || (e.state === "dead" && t - e.created_at > KEEP_DEAD_MS)) { try { unlinkSync(entryFile(dir, e.key)); } catch { /* gone */ } }
    else if (e.state === "pending" && t - e.created_at > KEEP_DEAD_MS) { e.state = "dead"; e.last_error = "expired: undelivered for 30 days"; try { writeEntry(entryFile(dir, e.key), e); } catch { /* left pending */ } }
  }
  const pending = all.filter((e) => e.state === "pending" && (!want || want.has(e.key)));
  const firstTickets = new Set(pending.filter((e) => firstKeys.has(e.key)).map(ticketOf));
  const order = pending.sort((a, b) => Number(firstTickets.has(ticketOf(b))) - Number(firstTickets.has(ticketOf(a)))
    || a.created_at - b.created_at || (a.seq ?? 0) - (b.seq ?? 0) || (a.key < b.key ? -1 : 1)); // the caller's tickets first, then enqueue order
  const blocked = new Set<string>(); // tickets with an earlier step still pending after this pass
  let tried = 0;
  for (const { key } of order) {
    if (signal.aborted || (o.deadlineMs !== undefined && now() - started >= o.deadlineMs)) break;
    if (o.max !== undefined && tried >= o.max) break;
    const f = entryFile(dir, key), e0 = readEntry(f);
    if (!e0 || e0.state !== "pending" || unwritable.has(f)) continue;
    const ticket = ticketOf(e0), credKey = `${e0.target}\0${e0.instance ?? ""}`;
    const heldAs = heldBack.get(credKey);
    if (heldAs !== undefined) { res.held[heldAs]!.count++; blocked.add(ticket); continue; } // the target refused our credentials: not this entry's fault
    if (blocked.has(ticket)) continue;
    const deliver = e0.next_at > now() ? null : deliverFor(e0);
    if (!deliver) { blocked.add(ticket); continue; }
    if (!claimLock(dir, key)) { res.busy++; blocked.add(ticket); continue; }
    tried++;
    try {
      const e = readEntry(f); // re-read under the lock: another drainer may have finished it
      if (!e || e.state !== "pending") continue;
      const replay = e.sending_at !== undefined;
      try { writeEntry(f, { ...e, sending_at: now() }); } catch { /* unrecorded: a crash now is replayed without the probe */ }
      delete e.sending_at;
      let r: AdapterResult<Record<string, string> | undefined>;
      try { r = await deliver(e, { replay, signal }); } catch (err) { r = { ok: false, reason: `delivery threw (${(err as Error)?.name ?? "Error"})`, retryable: true }; }
      if (!r.ok && (r as { auth?: boolean }).auth === true) { // left pending, the attempt not counted: the next call with fixed credentials tries it again. A renewed
        // token is the same account only when the account is named (LOKI_SERVICENOW_ACCOUNT or the ServiceNow user, LOKI_LINEAR_ACCOUNT); a bare token's
        // fingerprint changes with it, and the entry then waits as "the credential changed" until it is cleared or expires
        e.last_error = redactSecrets(r.reason); e.held_since ??= now();
        if (now() - e.held_since > HOLD_MAX_MS) { e.state = "dead"; e.last_error = `held back for 7 days: ${e.last_error}`; res.dead++; try { writeEntry(f, e); } catch { unwritable.add(f); } continue; }
        heldBack.set(credKey, e0.target); blocked.add(ticket);
        res.held[e0.target] = { status: (r as { status?: number }).status ?? 0, count: (res.held[e0.target]?.count ?? 0) + 1 };
        try { writeEntry(f, e); } catch { unwritable.add(f); }
        continue;
      }
      e.attempts++; delete e.held_since;
      if (r.ok) { e.state = "done"; e.done_at = now(); if (r.value) e.result = { ...r.value }; delete e.last_error; res.done++; }
      else {
        e.last_error = redactSecrets(r.reason);
        if (!r.retryable || e.attempts >= MAX_ATTEMPTS) { e.state = "dead"; res.dead++; }
        else { e.next_at = now() + spoolBackoffMs(e.attempts); res.retry++; blocked.add(ticket); }
      }
      try { writeEntry(f, e); } catch { unwritable.add(f); process.stderr.write(`writeback: could not record the result in ${f}; not retried by this process\n`); }
    } finally { releaseLock(dir, key); }
  }
  return res;
}
/** Every entry as stored. */
export function listSpool(dir: string): SpoolEntry[] {
  try { return readdirSync(dir).filter((n) => n.endsWith(".json")).sort().map((n) => readEntry(join(dir, n))).filter((e): e is SpoolEntry => e !== null); } catch { return []; }
}
