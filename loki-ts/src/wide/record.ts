// The record of a wide change on disk: <home>/.loki/wide/[<org>/]<id>/ with record.json, events.jsonl and lock. New file: plan/record.ts keeps one
// goal inside one repository; this record belongs to many, so it lives beside them.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { atomicWriteJson } from "../util/atomic.ts";
import { homeLokiDir } from "../util/paths.ts";
import { processStartTime } from "../util/run_pid.ts";
import { PLAN_DEFAULT, type Sign, type WideEvent, type WidePlan, type WideRecord, type Who } from "./types.ts";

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

export interface CreateIn { text: string; by: Who; org: string | null; asker: string | null; only: string[] | null; signs: Sign[]; plan: Partial<WidePlan>; at: string }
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
  save(rec);
  return rec;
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

function claim(ref: WideRef, holder: string): { ok: true; mine: LockBody } | { ok: false; held_by: string } {
  const p = lockPath(ref);
  const mine: LockBody = { pid: process.pid, start: processStartTime(process.pid), host: hostname(), holder, at: new Date().toISOString() };
  for (let attempt = 0; attempt < 4; attempt++) {
    try { writeFileSync(p, JSON.stringify(mine), { flag: "wx", mode: 0o600 }); return { ok: true, mine }; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let cur: LockBody | null = null;
    try { cur = JSON.parse(readFileSync(p, "utf8")) as LockBody; } catch { cur = null; }
    if (cur && typeof cur.pid === "number" && cur.host !== mine.host) return { ok: false, held_by: namedHolder(cur) };
    const alive = cur !== null && cur.pid !== process.pid && (cur.start !== null ? processStartTime(cur.pid) === cur.start : pidAnswers(cur.pid));
    if (alive && cur) return { ok: false, held_by: namedHolder(cur) };
    try { unlinkSync(p); } catch { /* another process took it over first: read again */ }
  }
  return { ok: false, held_by: "another process" };
}
function release(ref: WideRef, mine: LockBody): void {
  const p = lockPath(ref);
  try {
    const cur = JSON.parse(readFileSync(p, "utf8")) as LockBody;
    if (cur.pid === mine.pid && cur.start === mine.start && cur.at === mine.at) unlinkSync(p);
  } catch { /* gone already */ }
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
    try { return { ok: true, value: await fn() }; } finally { release(ref, c.mine); }
  } finally {
    open();
    if (chains.get(dir) === tail) chains.delete(dir);
  }
}
