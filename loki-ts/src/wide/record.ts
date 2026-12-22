// The record of a wide change on disk: <home>/.loki/wide/[<org>/]<id>/ with record.json, events.jsonl and lock. New file: plan/record.ts keeps one
// goal inside one repository; this record belongs to many, so it lives beside them.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { atomicWriteJson, atomicWriteText } from "../util/atomic.ts";
import { takeLockFile } from "../util/outbox.ts";
import { homeLokiDir } from "../util/paths.ts";
import { redactSecrets } from "../util/redact.ts";
import { processStartTime } from "../util/run_pid.ts";
import { PLAN_DEFAULT, type Sign, type WideEvent, type WideExample, type WidePlan, type WideRecord, type Who } from "./types.ts";

/** Names one record. */
export interface WideRef { id: string; org: string | null }
export const WIDE_ID = /^wc-[0-9a-f]{12}$/;

/** The change id every try of one repository carries, so a second try is the same piece of work. types.ts wideOfChange reads it back. */
export const changeIdOf = (wideId: string, repo: string): string => `${wideId}.${createHash("sha256").update(repo).digest("hex").slice(0, 12)}`;

const ORG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** <home>/.loki/wide, or its folder for one organisation. Throws on an organisation that is not a plain name. */
export function wideRoot(org: string | null): string {
  const root = join(homeLokiDir(), "wide");
  if (org === null) return root;
  if (!ORG_RE.test(org) || WIDE_ID.test(org)) throw new Error(`Not a plain organisation name: ${org}`);
  return join(root, org);
}
/** The folder of one record. Throws on an id or an organisation that is not a plain name. */
export function wideDir(ref: WideRef): string {
  if (!WIDE_ID.test(ref.id)) throw new Error(`Not a wide change id: ${ref.id}`);
  return join(wideRoot(ref.org), ref.id);
}
const recordPath = (ref: WideRef): string => join(wideDir(ref), "record.json");
const eventsPath = (ref: WideRef): string => join(wideDir(ref), "events.jsonl");
const lockPath = (ref: WideRef): string => join(wideDir(ref), "lock");
const refOf = (rec: Pick<WideRecord, "id" | "org">): WideRef => ({ id: rec.id, org: rec.org });

function ensureDir(ref: WideRef): void {
  const dir = wideDir(ref);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* not ours to change */ }
}

/** example: the first example a person gave, already read by the caller (cut at 60 KB, and said so, before it comes here). Its text is kept beside the record. */
export interface CreateIn { text: string; by: Who; org: string | null; asker: string | null; only: string[] | null; signs: Sign[]; plan: Partial<WidePlan>; at: string;
  example?: { kind: WideExample["kind"]; ref: string; text: string } | null }
/** Makes the record in stage "scoping" and saves it with seq 0. The caller emits wide.created (machine.ts open does both). Throws on empty text. */
export function create(o: CreateIn): WideRecord {
  if (o.text.trim() === "") throw new Error("A wide change needs a sentence.");
  let id = "";
  for (let i = 0; i < 16; i++) {
    const cand = `wc-${randomBytes(6).toString("hex")}`;
    if (!existsSync(wideDir({ id: cand, org: o.org }))) { id = cand; break; }
  }
  if (id === "") throw new Error("Could not find a free id for a wide change.");
  const rec: WideRecord = {
    schema: 1, id, org: o.org, asker: o.asker, text: o.text, text_sha256: sha256(o.text), only: o.only,
    asked_by: o.by, asked_at: o.at, stage: "scoping", stage_since: o.at, held: null, stopped: null, signs: o.signs,
    read: { sources: 0, read: 0, unread: 0 }, plan: { ...PLAN_DEFAULT, ...o.plan }, scope_approved: null, way: null, waves: [], items: [],
    trace_id: randomBytes(16).toString("hex"), seq: 0,
  };
  ensureDir(refOf(rec));
  if (o.example) saveExample(rec, o.example.kind, o.example.ref, o.example.text);
  save(rec);
  return rec;
}

const examplePath = (ref: WideRef): string => join(wideDir(ref), "example.txt");
/** Keeps the text of the example beside the record (masked), and sets rec.example with its hash. The caller saves the record. */
export function saveExample(rec: WideRecord, kind: WideExample["kind"], ref: string, text: string): void {
  const body = redactSecrets(text);
  ensureDir(refOf(rec));
  atomicWriteText(examplePath(refOf(rec)), body);
  try { chmodSync(examplePath(refOf(rec)), 0o600); } catch { /* not ours to change */ }
  rec.example = { kind, ref, text_sha256: sha256(body) };
}
/** The text of the example, or null when there is none, or what is on disk is no longer what was hashed. */
export function loadExample(rec: Pick<WideRecord, "id" | "org" | "example">): string | null {
  if (!rec.example) return null;
  try {
    const body = readFileSync(examplePath(refOf(rec)), "utf8");
    return sha256(body) === rec.example.text_sha256 ? body : null;
  } catch { return null; }
}

const eventLines = (ref: WideRef): string[] => {
  try { return readFileSync(eventsPath(ref), "utf8").split("\n"); } catch { return []; }
};
const parseEvent = (line: string): WideEvent | null => {
  if (line === "") return null;
  try {
    const e = JSON.parse(line) as WideEvent;
    return e && typeof e.seq === "number" && typeof e.kind === "string" ? e : null;
  } catch { return null; }
};
const lastSeqOf = (ref: WideRef): number => {
  const lines = eventLines(ref);
  for (let i = lines.length - 1; i >= 0; i--) { const e = parseEvent(lines[i] ?? ""); if (e) return e.seq; }
  return 0;
};

/** Null when there is none, or it cannot be read. seq is the larger of the record's own and the last event's. */
export function load(ref: WideRef): WideRecord | null {
  let rec: WideRecord;
  try { rec = JSON.parse(readFileSync(recordPath(ref), "utf8")) as WideRecord; } catch { return null; }
  if (!rec || rec.schema !== 1 || rec.id !== ref.id || (rec.org ?? null) !== ref.org || !Array.isArray(rec.items) || !Array.isArray(rec.waves)) return null;
  rec.seq = Math.max(rec.seq, lastSeqOf(ref));
  return rec;
}
/** Written whole, by rename. */
export function save(rec: WideRecord): void {
  ensureDir(refOf(rec));
  atomicWriteJson(recordPath(refOf(rec)), rec);
}
/** Adds one line to events.jsonl. e.seq must be the last one plus one. */
export function appendEvent(ref: WideRef, e: WideEvent): void {
  ensureDir(ref);
  const last = lastSeqOf(ref);
  if (e.seq !== last + 1) throw new Error(`Event ${e.seq} does not follow ${last} in ${ref.id}.`);
  const p = eventsPath(ref);
  // A kill can leave a last line with no newline: start a new line so the cut one stays alone.
  let lead = "";
  try { const raw = readFileSync(p, "utf8"); if (raw !== "" && !raw.endsWith("\n")) lead = "\n"; } catch { /* first line */ }
  const fd = openSync(p, "a", 0o600);
  try { writeSync(fd, `${lead}${JSON.stringify(e)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
}
/** Events after a number, oldest first; a last line cut short by a kill is left out. */
export function readEvents(ref: WideRef, after = 0): WideEvent[] {
  const out: WideEvent[] = [];
  for (const line of eventLines(ref)) { const e = parseEvent(line); if (e && e.seq > after) out.push(e); }
  return out.sort((a, b) => a.seq - b.seq);
}

const idsIn = (dir: string): string[] => {
  try { return readdirSync(dir).filter((n) => WIDE_ID.test(n)); } catch { return []; }
};
/** Every record of one organisation (null: of this machine), newest first. */
export function listRecords(org: string | null): WideRecord[] {
  const out: WideRecord[] = [];
  for (const id of idsIn(wideRoot(org))) { const r = load({ id, org }); if (r) out.push(r); }
  return out.sort((a, b) => (a.asked_at < b.asked_at ? 1 : a.asked_at > b.asked_at ? -1 : a.id < b.id ? 1 : -1));
}
/** Every record on this machine, of every organisation: for the driver. */
export function allRefs(): WideRef[] {
  const root = wideRoot(null);
  const refs: WideRef[] = idsIn(root).map((id) => ({ id, org: null }));
  let names: string[] = [];
  try { names = readdirSync(root); } catch { /* none yet */ }
  for (const n of names) {
    if (WIDE_ID.test(n) || !ORG_RE.test(n)) continue;
    try { if (!statSync(join(root, n)).isDirectory()) continue; } catch { continue; }
    for (const id of idsIn(join(root, n))) refs.push({ id, org: n });
  }
  return refs;
}

interface LockBody { pid: number; start: string | null; host: string; holder: string; at: string }
const chains = new Map<string, Promise<void>>();
const namedHolder = (b: LockBody): string => `${b.holder} (process ${b.pid} on ${b.host})`;

const pidAnswers = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

const readLockText = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };

/** The one way this repository takes a lock file (util/outbox.ts takeLockFile): it appears whole, and of two processes that find a dead one only one gets it. */
function claim(ref: WideRef, holder: string): { ok: true; token: string } | { ok: false; held_by: string } {
  const p = lockPath(ref), host = hostname(), start = processStartTime(process.pid);
  const name = (): string => `${p}.${process.pid}.${randomBytes(4).toString("hex")}`;
  const r = takeLockFile(p, {
    tries: 4, token: () => JSON.stringify({ pid: process.pid, start, host, holder, at: new Date().toISOString() } satisfies LockBody),
    tmpPath: () => `${name()}.tmp`, asidePath: () => `${name()}.stale`, renameBack: true,
    read: (f) => {
      const text = readLockText(f);
      if (text === null) return null;
      let body: LockBody | null = null;
      try { const b = JSON.parse(text) as LockBody; body = b && typeof b.pid === "number" ? b : null; } catch { body = null; }
      return { text, body };
    },
    judge: ({ body: b }) => {
      if (b === null) return { stale: true, who: null };
      if (b.host !== host) return { stale: false, who: namedHolder(b) };
      return { stale: b.pid === process.pid || !(b.start !== null ? processStartTime(b.pid) === b.start : pidAnswers(b.pid)), who: namedHolder(b) };
    },
  });
  if (r.taken) return { ok: true, token: r.token };
  if (r.error) throw new Error(`The lock of ${ref.id} could not be written: ${r.error}`);
  return { ok: false, held_by: r.who ?? "another process" };
}
function release(ref: WideRef, token: string): void {
  const p = lockPath(ref);
  try { if (readLockText(p) === token) unlinkSync(p); } catch { /* gone already */ }
}

/** Runs fn as the one holder of the record. Callers in this process wait their turn; a live holder in another process refuses with its name; the lock of a
 *  holder that is gone is taken over. */
export async function locked<T>(ref: WideRef, holder: string, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; held_by: string }> {
  const dir = wideDir(ref);
  const prev = chains.get(dir) ?? Promise.resolve();
  let open!: () => void;
  const mine = new Promise<void>((r) => { open = r; });
  const tail = prev.then(() => mine);
  chains.set(dir, tail);
  await prev;
  try {
    ensureDir(ref);
    const c = claim(ref, holder);
    if (!c.ok) return { ok: false, held_by: c.held_by };
    try { return { ok: true, value: await fn() }; } finally { release(ref, c.token); }
  } finally {
    open();
    if (chains.get(dir) === tail) chains.delete(dir);
  }
}
