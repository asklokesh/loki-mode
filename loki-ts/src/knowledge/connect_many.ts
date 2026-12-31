// Connect many: a folder that holds checkouts, an owner's address on a code host, or a file of addresses, listed in one table and added in one act. New file:
// knowledge.ts connects one source, and nothing owned listing a place, deciding what to skip, or a record that lets an interrupted add go on where it stopped.
//
// One act, three steps. listPlace lists and writes a record (<knowledge dir>/many/<id>.json) and adds nothing. addListed adds every row that still waits, one at a
// time, writing the record whole after each row, so a kill, a lost sign-in or a full disk leaves a record the same act can finish; it can be called again at any
// time and never adds a row twice. relist asks every remembered place again and records only the names it has not seen.
//
// The host is asked through the one optional contract call (integrations/adapter.ts listRepositories); this file knows no vendor. Nothing here has a sign-in of
// its own: a clone carries the credential the machine already has (pushes.ts git), and a row whose clone is refused for a sign-in waits.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Listed, SourceControlAdapter } from "../integrations/adapter.ts";
import { NO_LIST } from "../integrations/git_plain.ts";
import { CODE_HOSTS, ownerLister, signInCommand } from "../integrations/code_hosts.ts";
import { ghHost } from "../util/code_host.ts";
import { readOriginUrl } from "../util/engine_origin.ts";
import { cleanQuoted } from "../util/redact.ts";
import { parseRemote } from "../util/repo_record.ts";
import { driftReport } from "./drift.ts";
import { headOf } from "./facts.ts";
import type { Knowledge } from "./knowledge.ts";
import { isAddress, keptFolder, keptName } from "./pushes.ts";
import type { SourceRow } from "./store.ts";

export type { Listed };
export type ManyState = "to_add" | "added" | "already" | "skipped" | "failed" | "waiting";
/** again: a person named this disconnected row to be added after all. */
export interface ManyRow extends Listed { state: ManyState; why: string | null; again?: boolean }
export interface ManyRecord {
  schema: 1;
  id: string; // km-<12 hex>
  place: string;
  kind: "folder" | "owner" | "file";
  org: string | null;
  by: string;
  at: string;
  listed: number;
  rows: ManyRow[];
  need_kb: number | null;
  free_kb: number;
  /** The host's own sentence about what it lists, shown beside the table. */
  said: string | null;
  done_at: string | null;
  /** Opaque generation set before a reviewed Hub add can touch a row. */
  add_attempt?: string;
}
export interface ManyDeps {
  env?: NodeJS.ProcessEnv;
  /** The hosts asked for an owner's list; the registry's by default. */
  hosts?: readonly SourceControlAdapter[];
  /** Free space where the clones go, in KB; the disk's own by default. */
  freeKb?: () => number;
  now?: () => Date;
  /** Who did it: a person's label on the record. */
  by?: string;
}

/** A sentence for a person: the place cannot be added. The message is plain words and holds no secret. */
export class ManyRefusal extends Error {}
/** Another process is adding this record right now. */
export class ManyBusy extends Error {}

export const UNKNOWN_PLACE = "I cannot tell what this is. Give a folder, an address of one repository, an address of an owner, or a file of addresses.";
const NO_CHECKOUTS = "No git checkout was found in that folder or in the three folders below it. Give a folder that holds your checkouts, or the address of an owner.";
const NO_USERINFO = "the address must not carry a user name or a token; sign git or gh in instead";
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build", "target"]);
const HOST_SENTENCE = "The host listed what this sign-in may read; a repository it may not read is not in the list.";

// ---- what a place is ----
const PREFIXED = /^(github|jira|linear|confluence):(.+)$/;
const hasUserinfo = (p: string): boolean => /^https?:\/\/[^/]*@/i.test(p);

/** The owner an address names when it names exactly one path part after the host: https://host/acme, git@host:acme, ssh://git@host/acme. */
function ownerOfAddress(p: string): { host: string; owner: string } | null {
  const web = /^https:\/\/([^/@\s]+)\/([^/\s]+?)\/?$/i.exec(p);
  if (web) return { host: web[1]!.toLowerCase(), owner: web[2]! };
  const scp = /^git@([^/:\s]+):([^/\s]+?)\/?$/i.exec(p) ?? /^ssh:\/\/git@([^/:\s]+)(?::\d+)?\/([^/\s]+?)\/?$/i.exec(p);
  return scp ? { host: scp[1]!.toLowerCase(), owner: scp[2]! } : null;
}
const isCheckout = (dir: string): boolean => { try { return lstatSync(join(dir, ".git")).isDirectory(); } catch { return false; } };

/** The checkouts at depth 1 to 3 below `root`: a folder with a .git folder in it. One that is found is not entered. A linked worktree (a .git file) is not one. */
function findCheckouts(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const n of names) {
      if (n.startsWith(".") || SKIP_DIRS.has(n)) continue;
      const p = join(dir, n);
      let st; try { st = statSync(p); } catch { continue; }
      if (!st.isDirectory()) continue;
      if (isCheckout(p)) found.push(p);
      else if (depth < 3) walk(p, depth + 1);
    }
  };
  walk(root, 1);
  return found;
}
const textFile = (p: string): string | null => {
  try {
    const b = readFileSync(p);
    return b.subarray(0, 65536).includes(0) ? null : b.toString("utf8");
  } catch { return null; }
};

/** What a place is. one: today's single add (a checkout folder, an address of one repository, github:owner/repo, jira:, linear:, confluence:). none: nothing
 *  Loki knows how to read, and refuseSentence says what to give instead. */
export function placeKind(place: string): "folder" | "owner" | "file" | "one" | "none" {
  const p = place.trim();
  if (p === "") return "none";
  const pre = PREFIXED.exec(p);
  if (pre) return pre[1] === "github" && !pre[2]!.includes("/") ? "owner" : "one";
  if (isAddress(p)) return ownerOfAddress(p) ? "owner" : "one";
  let st;
  try { st = statSync(resolve(p)); } catch { return "none"; }
  if (st.isDirectory()) return isCheckout(resolve(p)) ? "one" : findCheckouts(resolve(p)).length > 0 ? "folder" : "none";
  return st.isFile() && textFile(resolve(p)) !== null ? "file" : "none";
}
/** The sentence for a place placeKind called none. */
export function refuseSentence(place: string): string {
  const p = place.trim();
  try { if (p && statSync(resolve(p)).isDirectory()) return NO_CHECKOUTS; } catch { /* not a folder */ }
  return UNKNOWN_PLACE;
}

// ---- the record ----
const manyDir = (k: Knowledge): string => join(k.store.dir, "many");
const recordFile = (k: Knowledge, id: string): string => join(manyDir(k), `${id}.json`);
const orgOf = (k: Knowledge): string | null => (k.store.tenant === "" ? null : k.store.tenant);

function save(k: Knowledge, rec: ManyRecord): void {
  mkdirSync(manyDir(k), { recursive: true, mode: 0o700 });
  const file = recordFile(k, rec.id), tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
/** One record of this organisation, or null. */
export function readRecord(k: Knowledge, id: string): ManyRecord | null {
  if (!/^km-[0-9a-f]{12}$/.test(id)) return null;
  try {
    const r = JSON.parse(readFileSync(recordFile(k, id), "utf8")) as ManyRecord;
    return r.schema === 1 && r.org === orgOf(k) ? r : null;
  } catch { return null; }
}
/** Every record of this organisation, newest first. */
export function records(k: Knowledge): ManyRecord[] {
  let names: string[];
  try { names = readdirSync(manyDir(k)); } catch { return []; }
  return names.filter((n) => /^km-[0-9a-f]{12}\.json$/.test(n)).flatMap((n) => readRecord(k, n.slice(0, -5)) ?? []).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
/** The newest record for this place that still has rows to add, or null. */
export function unfinished(k: Knowledge, place: string): ManyRecord | null {
  const want = canonicalPlace(place);
  return records(k).find((r) => r.place === want && r.done_at === null) ?? null;
}
const canonicalPlace = (place: string): string => {
  const p = place.trim();
  return PREFIXED.test(p) || isAddress(p) ? p : resolve(p);
};
/** One process adds a record at a time. A lock whose process is gone (a kill) is taken over. */
function lock(k: Knowledge, id: string): () => void {
  mkdirSync(manyDir(k), { recursive: true, mode: 0o700 });
  const file = join(manyDir(k), `${id}.lock`), mine = JSON.stringify({ pid: process.pid, host: hostname() });
  for (let tries = 0; tries < 2; tries++) {
    try {
      writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
      return () => { try { unlinkSync(file); } catch { /* already gone */ } };
    } catch {
      let held: { pid?: unknown; host?: unknown } = {};
      try { held = JSON.parse(readFileSync(file, "utf8")) as typeof held; } catch { /* unreadable: taken over */ }
      let alive = false;
      if (typeof held.pid === "number" && held.host === hostname()) { try { process.kill(held.pid, 0); alive = true; } catch { alive = false; } }
      if (alive) throw new ManyBusy(`Another process (${String(held.pid)}) is adding this list right now. Wait for it, then run the same command.`);
      try { unlinkSync(file); } catch { /* a racing process took it */ }
    }
  }
  throw new ManyBusy("Another process is adding this list right now. Wait for it, then run the same command.");
}

// ---- listing ----
const keptLocation = (k: Knowledge, address: string): string => keptFolder(k.store.dir, k.store.tenant, address);
/** The name a person's checkout gets (knowledge.ts connect, the same rule). */
function folderName(dir: string): string {
  const id = parseRemote(readOriginUrl(dir) ?? "");
  return id ? id.segments.join("/") : basename(dir);
}
export const freeKbAt = (dir: string): number => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = statfsSync(dir);
  return Math.floor((Number(s.bavail) * Number(s.bsize)) / 1024);
};
const free = (k: Knowledge, deps: ManyDeps): number => (deps.freeKb ?? ((): number => freeKbAt(k.store.dir)))();

const SKIPS: [keyof Pick<Listed, "archived" | "fork" | "empty">, string][] = [["archived", "archived"], ["fork", "a fork"], ["empty", "empty"]];
const named = (anyway: readonly string[], name: string): boolean => anyway.some((a) => a.trim().toLowerCase() === name.toLowerCase() || name.toLowerCase().endsWith(`/${a.trim().toLowerCase()}`));

const DISCONNECTED = "you disconnected it; add it by its own folder or address to bring it back";
const wasDisconnected = (k: Knowledge, l: Listed): boolean => (l.folder !== null ? k.disconnected(l.folder) : l.address !== null && k.disconnectedAddress(l.address));

/** The connected source of a row, if it has one. */
const heldAs = (k: Knowledge, l: Listed): SourceRow | undefined => k.store.sources().find((s: SourceRow) => s.kind === "code" && (l.folder !== null ? s.location === l.folder : l.address !== null && s.name.toLowerCase() === keptName(l.address).toLowerCase()));

/** Decides a row's state: already connected, skipped with its reason, or to add. */
function placed(k: Knowledge, l: Listed, anyway: readonly string[]): ManyRow {
  const clean = { ...l, name: cleanQuoted(l.name, 200) };
  // connected and never read is not there yet: it is tried again
  if (heldAs(k, l)?.commit_sha) return { ...clean, state: "already", why: null };
  const gone = wasDisconnected(k, l);
  if (gone && !named(anyway, l.name)) return { ...clean, state: "skipped", why: DISCONNECTED };
  const skip = SKIPS.find(([f]) => l[f]);
  if (skip && !named(anyway, l.name)) return { ...clean, state: "skipped", why: skip[1] };
  return { ...clean, state: "to_add", why: null, ...(gone ? { again: true } : {}) };
}
const bad = (l: Listed): string | null => {
  if (l.folder === null && l.address === null) return "the host gave no address to clone from";
  if (l.address !== null && (!isAddress(l.address) || hasUserinfo(l.address))) return "the host gave an address Loki will not clone from";
  return null;
};

/** Every checkout of a folder, as listed rows. */
function listFolder(root: string): Listed[] {
  return findCheckouts(root).map((p) => {
    const dir = realpathSync(p);
    return { name: folderName(dir), address: null, folder: dir, archived: false, fork: false, empty: headOf(dir) === null, size_kb: null };
  });
}
/** An owner's repositories, from the host that lists them. A refusal comes as a sentence. */
async function listOwner(host: string, owner: string, deps: ManyDeps): Promise<Listed[]> {
  const env = deps.env ?? process.env;
  const h = ownerLister(host, owner, deps.hosts ?? CODE_HOSTS);
  if (!h) throw new ManyRefusal(NO_LIST);
  const r = await h.listRepositories!({ host, owner, env });
  if (!r.ok) throw new ManyRefusal(cleanQuoted(r.reason, 300));
  return r.value;
}
function ownerFor(place: string, env: NodeJS.ProcessEnv): { host: string; owner: string } {
  const pre = /^github:([^/]+)$/.exec(place.trim());
  if (pre) return { host: (ghHost(env) ?? "github.com").toLowerCase(), owner: pre[1]! };
  const o = ownerOfAddress(place.trim());
  if (!o) throw new ManyRefusal(UNKNOWN_PLACE);
  return o;
}

/** The rows a place holds, before any is placed. */
async function rowsOf(place: string, kind: "folder" | "owner" | "file", deps: ManyDeps): Promise<{ listed: Listed[]; skippedLines: { name: string; why: string }[] }> {
  const env = deps.env ?? process.env;
  if (kind === "folder") return { listed: listFolder(resolve(place)), skippedLines: [] };
  if (kind === "owner") { const o = ownerFor(place, env); return { listed: await listOwner(o.host, o.owner, deps), skippedLines: [] }; }
  const text = textFile(resolve(place));
  if (text === null) throw new ManyRefusal(UNKNOWN_PLACE);
  const listed: Listed[] = [], skippedLines: { name: string; why: string }[] = [], base = dirname(resolve(place));
  let understood = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (hasUserinfo(line)) { skippedLines.push({ name: cleanQuoted(line.replace(/^(https?:\/\/)[^/@]*@/i, "$1"), 200), why: NO_USERINFO }); continue; }
    const target = isAddress(line) || PREFIXED.test(line) ? line : resolve(base, line);
    const kindOfLine = placeKind(target);
    try {
      if (kindOfLine === "folder") { listed.push(...listFolder(target)); understood++; }
      else if (kindOfLine === "owner") { const o = ownerFor(target, env); listed.push(...(await listOwner(o.host, o.owner, deps))); understood++; }
      else if (kindOfLine === "one" && isAddress(target)) { listed.push({ name: keptName(target) || line, address: target, folder: null, archived: false, fork: false, empty: false, size_kb: null }); understood++; }
      else if (kindOfLine === "one" && !PREFIXED.test(target)) { const dir = realpathSync(target); listed.push({ name: folderName(dir), address: null, folder: dir, archived: false, fork: false, empty: headOf(dir) === null, size_kb: null }); understood++; }
      else skippedLines.push({ name: cleanQuoted(line, 200), why: kindOfLine === "one" ? "only a checkout folder or a clone address can be added from a file" : "not a folder or an address" });
    } catch (e) { skippedLines.push({ name: cleanQuoted(line, 200), why: cleanQuoted((e as Error).message, 300) }); }
  }
  if (understood === 0 && listed.length === 0) throw new ManyRefusal(UNKNOWN_PLACE);
  return { listed, skippedLines };
}

/** The KB that the rows still to clone will take, or null when the host gave no sizes. A checkout folder takes none. */
export function needKb(rows: readonly ManyRow[]): number | null {
  const cloning = rows.filter((r) => ["to_add", "waiting", "failed"].includes(r.state) && r.folder === null);
  if (cloning.length === 0) return 0;
  const sized = cloning.filter((r) => r.size_kb !== null);
  return sized.length === 0 ? null : sized.reduce((n, r) => n + r.size_kb!, 0);
}
const kb = (n: number): string => (n < 1024 ? `${n} KB` : n < 1024 * 1024 ? `${Math.round(n / 1024)} MB` : `${(n / 1024 / 1024).toFixed(1)} GB`);
export const humanKb = kb;
/** The sentence to put on the button, or null when the clones fit: "This needs about 41.0 GB and 12.1 GB is free." */
export function diskSentence(rec: ManyRecord, freeKbNow: number = rec.free_kb): string | null {
  const need = needKb(rec.rows);
  return need !== null && need > freeKbNow ? `This needs about ${kb(need)} and ${kb(freeKbNow)} is free.` : null;
}

/** Lists a place and writes the record; adds nothing. `addAnyway` names the skipped rows to add after all. `dry`: the record is returned and not kept. */
export async function listPlace(k: Knowledge, place: string, o: { addAnyway?: string[]; deps?: ManyDeps; dry?: boolean } = {}): Promise<ManyRecord> {
  const deps = o.deps ?? {};
  if (hasUserinfo(place.trim())) throw new ManyRefusal(NO_USERINFO);
  const kind = placeKind(place);
  if (kind === "none") throw new ManyRefusal(refuseSentence(place));
  if (kind === "one") throw new ManyRefusal("This is one repository, not a place that holds several. Add it the way you add one.");
  const { listed, skippedLines } = await rowsOf(place, kind, deps);
  const seen = new Set<string>();
  const rows: ManyRow[] = [];
  for (const l of listed) {
    const key = l.name.toLowerCase();
    if (seen.has(key)) { rows.push({ ...l, name: cleanQuoted(l.name, 200), state: "skipped", why: "listed twice" }); continue; }
    seen.add(key);
    const why = bad(l);
    rows.push(why ? { ...l, name: cleanQuoted(l.name, 200), state: "skipped", why } : placed(k, l, o.addAnyway ?? []));
  }
  for (const s of skippedLines) rows.push({ name: s.name, address: null, folder: null, archived: false, fork: false, empty: false, size_kb: null, state: "skipped", why: s.why });
  const now = (deps.now ?? ((): Date => new Date()))().toISOString();
  const rec: ManyRecord = {
    schema: 1, id: `km-${randomBytes(6).toString("hex")}`, place: canonicalPlace(place), kind, org: orgOf(k), by: deps.by ?? "local", at: now, listed: rows.length, rows,
    need_kb: needKb(rows), free_kb: free(k, deps), said: kind === "owner" ? HOST_SENTENCE : null, done_at: rows.some((r) => r.state === "to_add") ? null : now,
  };
  if (o.dry !== true) save(k, rec);
  return rec;
}

/** Say again that skipped rows are to be added: the names a person chose after seeing the table. Rows that are not skipped for being archived, a fork or empty stay. */
export function addAnyway(k: Knowledge, rec: ManyRecord, names: readonly string[]): ManyRecord {
  let changed = false;
  for (const r of rec.rows) {
    if (r.state === "skipped" && (r.why === DISCONNECTED || SKIPS.some(([, why]) => why === r.why)) && named(names, r.name) && bad(r) === null) {
      if (wasDisconnected(k, r)) r.again = true;
      r.state = "to_add"; r.why = null; changed = true;
    }
  }
  if (changed) { rec.done_at = null; rec.need_kb = needKb(rec.rows); save(k, rec); }
  return rec;
}

// ---- adding ----
const SIGNED_OUT = /could not read (username|password)|authentication failed|terminal prompts disabled|permission denied \((publickey|keyboard)|http basic: access denied|returned error: 40[13]|invalid username or password|not signed in|gh auth login/i;
const NO_SPACE = /no space left on device|enospc|disk quota exceeded|not enough space/i;
const SILENT = /could not resolve host|failed to connect|couldn't connect|connection (refused|timed out|reset)|operation timed out|network is unreachable|no route to host/i;

/** A clone a killed run left half made: it lies where Loki keeps clones and no source points at it. */
function clearHalf(k: Knowledge, address: string): void {
  const location = keptLocation(k, address), root = join(k.store.dir, "checkouts");
  if (!location.startsWith(`${root}/`) || !existsSync(location)) return;
  let real: string;
  try { real = realpathSync(location); } catch { return; }
  if (!k.store.sources().some((s) => s.location === real)) rmSync(location, { recursive: true, force: true });
}

/** stop: the work does not go on after this row, and the rows after it wait with this sentence. */
type Outcome = { state: "added" } | { state: "skipped"; why: string } | { state: "failed"; why: string; stop?: string } | { state: "waiting"; why: string; stop: string };

async function addRow(k: Knowledge, row: ManyRow, env: NodeJS.ProcessEnv): Promise<Outcome> {
  const target = row.folder ?? row.address;
  if (target === null) return { state: "failed", why: "there is nothing to add: no folder and no address" };
  const where = row.address ?? "";
  try {
    // A list made before the person disconnected this one does not bring it back.
    if (!row.again && wasDisconnected(k, row)) return { state: "skipped", why: DISCONNECTED };
    if (row.folder === null) clearHalf(k, target);
    const source = heldAs(k, row) ?? k.connect(target); // one connected earlier keeps its settings
    delete row.again; // the choice is used up: a later disconnect holds
    const r = await k.sync(source, { drift: false });
    return r.ok ? { state: "added" } : { state: "failed", why: `connected, but not read: ${cleanQuoted(r.note ?? "no reason given", 250)}` };
  } catch (e) {
    const said = String((e as Error).message ?? e);
    if (SIGNED_OUT.test(said)) { const why = `Sign in again, then run the same command: ${signInCommand(where, env)}`; return { state: "waiting", stop: why, why }; }
    if (NO_SPACE.test(said)) return { state: "failed", why: `There was no space left on this machine's disk while copying ${row.name}. Free some space, then run the same command.`, stop: "Waiting for disk space. Free some space, then run the same command." };
    if (SILENT.test(said)) { const why = "The host did not answer. Run the same command when it does."; return { state: "waiting", stop: why, why }; }
    if (row.folder === null) clearHalf(k, target); // a clone that did not come out whole is not kept
    if (/symbolic-ref/.test(said)) return { state: "failed", why: "It has no commit to read yet (an empty repository). Add it after its first push." };
    const last = said.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? said;
    return { state: "failed", why: cleanQuoted(/^Command failed:/.test(said) ? last : said, 300) };
  }
}

/** Adds every row that waits (to add, waiting, or failed on an earlier go), one at a time, and writes the record after each. `each` is called once the row is on record.
 *  Safe to call again after a kill, a lost sign-in or a full disk: a row that is added stays added and a finished record adds nothing. When a sign-in or the host's
 *  answer stops the work, the rows after it wait; when the disk is full, that row fails and the rest wait. */
export async function addListed(k: Knowledge, id: string, each: (row: ManyRow) => void = () => {}, deps: ManyDeps = {},
    claim?: { check: (current: ManyRecord) => void; saved: () => void }): Promise<ManyRecord> {
  const env = deps.env ?? process.env;
  let rec = readRecord(k, id);
  if (!rec) throw new ManyRefusal("There is no such list to add. List the place again.");
  if (rec.done_at !== null) return rec;
  const release = lock(k, id);
  try {
    rec = readRecord(k, id);
    if (!rec) throw new ManyRefusal("There is no such list to add. List the place again.");
    if (rec.done_at !== null) return rec;
    if (claim) {
      claim.check(rec);
      rec.add_attempt = randomBytes(16).toString("hex");
      save(k, rec);
      claim.saved();
    }
    let stop: { why: string } | null = null;
    for (const row of rec.rows) {
      if (!["to_add", "waiting", "failed"].includes(row.state)) continue;
      if (stop) { row.state = "waiting"; row.why = stop.why; save(k, rec); each(row); continue; }
      const out = await addRow(k, row, env);
      row.state = out.state;
      row.why = out.state === "added" ? null : out.why;
      if ("stop" in out && out.stop) stop = { why: out.stop };
      save(k, rec);
      each(row);
    }
    rec.need_kb = needKb(rec.rows);
    if (!rec.rows.some((r) => r.state === "to_add" || r.state === "waiting")) rec.done_at = (deps.now ?? ((): Date => new Date()))().toISOString();
    save(k, rec);
    try { driftReport(k.store, k.store.sources()); } catch { /* the drift note is evidence only */ }
    return rec;
  } finally { release(); }
}

// ---- the places that are remembered ----
/** Asks every remembered place again and records the names it has not seen: not in an earlier list of that place, and not connected. A place whose host does not
 *  answer is passed over. What is new is written as a record of its own that the same act adds (a row that is archived, a fork or empty is in it, skipped). */
export async function relist(k: Knowledge, deps: ManyDeps = {}): Promise<{ place: string; new_rows: ManyRow[] }[]> {
  const places = new Map<string, ManyRecord[]>();
  for (const r of records(k)) places.set(r.place, [...(places.get(r.place) ?? []), r]);
  const out: { place: string; new_rows: ManyRow[] }[] = [];
  for (const [place, held] of places) {
    const kind = held[0]!.kind;
    let listed: Listed[];
    try { listed = (await rowsOf(place, kind, deps)).listed; } catch { continue; }
    const known = new Set([...held.flatMap((r) => r.rows.map((x) => x.name.toLowerCase())), ...k.store.sources().filter((s: SourceRow) => s.kind === "code").map((s) => s.name.toLowerCase())]);
    const fresh = listed.filter((l) => !known.has(cleanQuoted(l.name, 200).toLowerCase()) && !(l.address !== null && known.has(keptName(l.address).toLowerCase())));
    if (fresh.length === 0) continue;
    const seen = new Set<string>();
    const rows = fresh.filter((l) => !seen.has(l.name.toLowerCase()) && seen.add(l.name.toLowerCase())).map((l) => { const why = bad(l); return why ? { ...l, name: cleanQuoted(l.name, 200), state: "skipped" as const, why } : placed(k, l, []); });
    const now = (deps.now ?? ((): Date => new Date()))().toISOString();
    const rec: ManyRecord = { schema: 1, id: `km-${randomBytes(6).toString("hex")}`, place, kind, org: orgOf(k), by: "loki", at: now, listed: rows.length, rows, need_kb: needKb(rows), free_kb: free(k, deps),
      said: kind === "owner" ? HOST_SENTENCE : null, done_at: rows.some((r) => r.state === "to_add") ? null : now };
    save(k, rec);
    out.push({ place, new_rows: rows });
  }
  return out;
}

// ---- words ----
/** One headline: "312 listed at https://host/acme: 287 added, 19 skipped (11 archived, 6 forks, 2 empty), 6 already here, 0 failed." Waiting and still to add are named when there are any. */
export function headline(rec: ManyRecord): string {
  const n = (s: ManyState): number => rec.rows.filter((r) => r.state === s).length;
  const skipped = rec.rows.filter((r) => r.state === "skipped");
  const by = (why: string): number => skipped.filter((r) => r.why === why).length;
  const parts = [[by("archived"), "archived"], [by("a fork"), by("a fork") === 1 ? "fork" : "forks"], [by("empty"), "empty"], [skipped.filter((r) => !["archived", "a fork", "empty"].includes(r.why ?? "")).length, "other"]]
    .filter(([c]) => (c as number) > 0).map(([c, w]) => `${c} ${w}`);
  const bits = [
    ...(n("added") > 0 || (n("to_add") === 0 && n("waiting") === 0) ? [`${n("added")} added`] : []),
    ...(n("to_add") > 0 ? [`${n("to_add")} to add`] : []),
    `${skipped.length} skipped${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`,
    `${n("already")} already here`,
    `${n("failed")} failed`,
    ...(n("waiting") > 0 ? [`${n("waiting")} waiting`] : []),
  ];
  return `${rec.listed} listed at ${rec.place}: ${bits.join(", ")}.`;
}
/** The rows as a table, name, state and why. `all` false keeps out the rows that need nothing said (added and already here). */
export function table(rec: ManyRecord, all = true): string[] {
  const rows = rec.rows.filter((r) => all || !["added", "already"].includes(r.state));
  if (rows.length === 0) return [];
  const width = Math.min(60, Math.max(4, ...rows.map((r) => r.name.length)));
  const cell = (s: string): string => (s.length > width ? `${s.slice(0, width - 3)}...` : s.padEnd(width));
  return [`${cell("name")}  ${"state".padEnd(8)}  why`, ...rows.map((r) => `${cell(r.name)}  ${r.state.replace("_", " ").padEnd(8)}  ${r.why ?? ""}`.trimEnd())];
}
/** Whether the act is finished clean: nothing failed and nothing waits. The command exits 1 otherwise. */
export const clean = (rec: ManyRecord): boolean => !rec.rows.some((r) => r.state === "failed" || r.state === "waiting");
