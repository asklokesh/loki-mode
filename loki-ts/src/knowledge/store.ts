// The organisation knowledge store: what Loki knows across the repositories, trackers and documents a person connected.
// New module (PLAN-FINAL section 5): e10ext/knowledge_facts.ts owns the facts one repository commits to itself, e10ext/repomemory.ts the machine card of
// one repository; nothing owned facts, permissions or search over several sources. The tables are in the Hub's database (migration 0020_knowledge);
// the code index is in files beside it (code_index.ts).
// Rules kept here, for every caller:
//   a fact is data with a source, a date and a commit, never an instruction (facts.ts writes it into a brief);
//   secrets are removed before anything is written;
//   who can read what is a snapshot per source with a time to live, and an old snapshot refuses (access.ts);
//   every row carries a tenant, the id of an organisation (#991), and every read is limited to one tenant. This machine's own store is the owner's: "" only
//   until the Hub has made the owner's organisation, which then takes those rows over (packages/control-plane/src/db/tenancy.ts ensureOwnerTenant).
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { redactSecrets, stripInvisible } from "../util/redact.ts";

export const SOURCE_KINDS = ["code", "code_host", "tracker", "documents"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export type ItemState = "current" | "stale" | "retired";

/** Everyone can read it. */
export const PUBLIC = "*";
/** The person this machine belongs to. */
export const LOCAL = "local";
export const DEFAULT_TTL_S = 24 * 3600;
const MAX_TITLE = 300;
const MAX_BODY = 8000;

export interface SourceRow {
  id: string;
  kind: SourceKind;
  name: string;
  /** A checkout folder for code, else the system's own name for the place (owner/repo, jira:PROJ, a space key). */
  location: string;
  config: Record<string, unknown>;
  added_at: string;
  synced_at: string | null;
  commit_sha: string | null;
  note: string | null;
}

export interface ItemIn {
  id: string;
  kind: string;
  title: string;
  body: string;
  url?: string | null;
  /** The date the source gives it (when it was last changed), ISO. */
  at: string;
  commit?: string | null;
  path?: string | null;
  symbol?: string | null;
  anchor?: string | null;
  check?: string | null;
  /** Who can read it, beyond being able to read the source: a reader must hold one principal ("local", "github:login", ...) of each list. Absent: whoever
   *  can read the source. */
  readers?: Readers;
}

/** Lists of principals; a reader holds at least one of every list. */
export type Readers = readonly (readonly string[])[];

export interface ItemRow {
  n: number;
  id: string;
  source_id: string;
  kind: string;
  title: string;
  body: string;
  url: string | null;
  at: string;
  commit_sha: string | null;
  path: string | null;
  symbol: string | null;
  anchor_sha: string | null;
  check_cmd: string | null;
  checked_at: string | null;
  state: ItemState;
  state_note: string | null;
  access_key: string;
}

export interface Snapshot {
  taken_at: string;
  ttl_s: number;
  /** access key -> who holds it. SOURCE_KEY is the source itself, which every item needs. */
  access: Record<string, string[][]>;
  report: SyncDifference[];
}

/** One difference between the last snapshot and the source as it is now. */
export interface SyncDifference {
  what: "source" | "item";
  id: string;
  change: "readers" | "added" | "removed";
  gained?: string[];
  lost?: string[];
}

export const SOURCE_KEY = "source";

/** The key of a set of readers, so ten thousand items with the same readers share one row of the snapshot. */
export function accessKey(readers: Readers | undefined): string {
  if (readers === undefined) return SOURCE_KEY;
  return createHash("sha256").update(JSON.stringify(tidy(readers))).digest("hex").slice(0, 16);
}
const tidy = (readers: Readers): string[][] => readers.map((l) => [...new Set(l)].sort());

export const itemId = (sourceId: string, own: string): string => `${sourceId}/${own}`;
const clean = (s: string, max: number): string => redactSecrets(stripInvisible(s)).slice(0, max);
const minus = (a: readonly string[], b: readonly string[]): string[] => [...new Set(a.filter((x) => !b.includes(x)))].sort();
function readerChange(what: "source" | "item", id: string, was: string[][], is: string[][]): SyncDifference[] {
  if (JSON.stringify(was) === JSON.stringify(is)) return [];
  return [{ what, id, change: "readers", gained: minus(is.flat(), was.flat()), lost: minus(was.flat(), is.flat()) }];
}

/** The state an item is served with: a current item of a source in the list given is stale. Takes that list as one parameter. */
const STATE_NOW = "case when i.state = 'current' and i.source_id in (select value from json_each(?)) then 'stale' else i.state end";

const REMOVED = "removed:source";

export class KnowledgeStore {
  constructor(
    readonly db: Database,
    /** Where the code index files live. */
    readonly dir: string,
    readonly tenant: string = "",
    readonly now: () => Date = () => new Date(),
    /** Who the audit log says asked, where the person of this machine does. */
    readonly person: () => string = () => LOCAL,
  ) {}

  /** The same store, for another organisation of the Hub. */
  of(tenant: string): KnowledgeStore {
    return tenant === this.tenant ? this : new KnowledgeStore(this.db, this.dir, tenant, this.now, this.person);
  }

  private at(): string {
    return this.now().toISOString();
  }

  // ---- sources ----
  sources(): SourceRow[] {
    const rows = this.db.query("select * from knowledge_sources where tenant = ? order by kind, name").all(this.tenant) as (Omit<SourceRow, "config"> & { config: string })[];
    return rows.map((r) => ({ ...r, config: JSON.parse(r.config) as Record<string, unknown> }));
  }

  source(id: string): SourceRow | null {
    return this.sources().find((s) => s.id === id) ?? null;
  }

  addSource(s: { kind: SourceKind; name: string; location: string; config?: Record<string, unknown> }): SourceRow {
    const id = createHash("sha256").update(`${s.kind}\0${s.location}`).digest("hex").slice(0, 12);
    this.db.query(`insert into knowledge_sources (tenant, id, kind, name, location, config, added_at) values (?, ?, ?, ?, ?, ?, ?)
      on conflict (tenant, id) do update set name = excluded.name, config = excluded.config`)
      .run(this.tenant, id, s.kind, clean(s.name, 200), s.location, JSON.stringify(s.config ?? {}), this.at());
    return this.source(id)!;
  }

  setConfig(id: string, config: Record<string, unknown>): void {
    this.db.query("update knowledge_sources set config = ? where tenant = ? and id = ?").run(JSON.stringify(config), this.tenant, id);
  }

  /** Whether another organisation of this Hub connected the same place: its index is then still in use. */
  sharedPlace(id: string): boolean {
    return this.db.query("select 1 x from knowledge_sources where id = ? and tenant != ? limit 1").get(id, this.tenant) !== null;
  }

  noteSync(id: string, commit: string | null, note: string | null): void {
    this.db.query("update knowledge_sources set synced_at = ?, commit_sha = ?, note = ? where tenant = ? and id = ?").run(this.at(), commit, note, this.tenant, id);
  }

  /** Somebody looked whether a repository moved since it was read: it did not (null), or nobody could say, and why. */
  noteLook(id: string, note: string | null): void {
    if (note === null) this.db.query("update knowledge_sources set synced_at = ?, note = null where tenant = ? and id = ?").run(this.at(), this.tenant, id);
    else this.db.query("update knowledge_sources set note = ? where tenant = ? and id = ?").run(clean(note, 500), this.tenant, id);
  }

  removeSource(id: string): void {
    this.db.transaction(() => {
      for (const table of ["knowledge_items", "knowledge_snapshots", "knowledge_identities", "knowledge_pushes"]) {
        this.db.query(`delete from ${table} where tenant = ? and source_id = ?`).run(this.tenant, id);
      }
      this.db.query("delete from knowledge_sources where tenant = ? and id = ?").run(this.tenant, id);
    })();
  }

  // ---- what a person disconnected ----
  // Kept in knowledge_identities under a name no person or account has, with no source: removeSource leaves it and no access read ever looks at it.
  noteRemoved(keys: readonly string[]): void {
    this.db.transaction(() => {
      this.forgetRemoved(keys);
      for (const k of new Set(keys)) this.db.query("insert into knowledge_identities (tenant, person, principal, source_id) values (?, ?, ?, '')").run(this.tenant, REMOVED, k);
    })();
  }

  forgetRemoved(keys: readonly string[]): void {
    for (const k of keys) this.db.query("delete from knowledge_identities where tenant = ? and person = ? and principal = ? and source_id = ''").run(this.tenant, REMOVED, k);
  }

  wasRemoved(keys: readonly string[]): boolean {
    return keys.some((k) => this.db.query("select 1 x from knowledge_identities where tenant = ? and person = ? and principal = ? and source_id = ''").get(this.tenant, REMOVED, k) !== null);
  }

  // ---- who a person is in each system ----
  setIdentity(person: string, sourceId: string, principals: readonly string[]): void {
    this.db.transaction(() => {
      this.db.query("delete from knowledge_identities where tenant = ? and person = ? and source_id = ?").run(this.tenant, person, sourceId);
      for (const p of new Set(principals)) {
        this.db.query("insert into knowledge_identities (tenant, person, principal, source_id) values (?, ?, ?, ?)").run(this.tenant, person, p, sourceId);
      }
    })();
  }

  /** Every principal a name stands for in one source: itself, everyone, and the accounts the last read of that source proved. One read for all sources. */
  principalsBySource(person: string): (sourceId: string) => Set<string> {
    const rows = this.db.query("select source_id, principal from knowledge_identities where tenant = ? and person = ?").all(this.tenant, person) as { source_id: string; principal: string }[];
    const proved = Map.groupBy(rows, (r) => r.source_id);
    return (id) => new Set([PUBLIC, person, ...(proved.get(id) ?? []).map((r) => r.principal)]);
  }

  // ---- snapshots ----
  snapshot(sourceId: string): Snapshot | null {
    const r = this.db.query("select taken_at, ttl_s, access, report from knowledge_snapshots where tenant = ? and source_id = ?").get(this.tenant, sourceId) as { taken_at: string; ttl_s: number; access: string; report: string } | null;
    if (!r) return null;
    return { taken_at: r.taken_at, ttl_s: r.ttl_s, access: JSON.parse(r.access) as Record<string, string[][]>, report: JSON.parse(r.report) as SyncDifference[] };
  }

  /** Every source's snapshot, by source id, in one read. */
  snapshots(): Map<string, Snapshot> {
    const rows = this.db.query("select source_id, taken_at, ttl_s, access, report from knowledge_snapshots where tenant = ?").all(this.tenant) as { source_id: string; taken_at: string; ttl_s: number; access: string; report: string }[];
    return new Map(rows.map((r) => [r.source_id, { taken_at: r.taken_at, ttl_s: r.ttl_s, access: JSON.parse(r.access) as Record<string, string[][]>, report: JSON.parse(r.report) as SyncDifference[] }]));
  }

  private writeSnapshot(sourceId: string, s: Snapshot): void {
    this.db.query(`insert into knowledge_snapshots (tenant, source_id, taken_at, ttl_s, access, report) values (?, ?, ?, ?, ?, ?)
      on conflict (tenant, source_id) do update set taken_at = excluded.taken_at, ttl_s = excluded.ttl_s, access = excluded.access, report = excluded.report`)
      .run(this.tenant, sourceId, s.taken_at, s.ttl_s, JSON.stringify(s.access), JSON.stringify(s.report));
  }

  /** The readers of a source whose items all follow it (a code checkout), as they are now. */
  setReaders(sourceId: string, readers: readonly string[], ttlS = DEFAULT_TTL_S): void {
    const was = this.snapshot(sourceId);
    const is = tidy([readers]);
    const report = was ? readerChange("source", sourceId, was.access[SOURCE_KEY] ?? [], is) : [];
    this.writeSnapshot(sourceId, { taken_at: this.at(), ttl_s: ttlS, access: { [SOURCE_KEY]: is }, report });
  }

  // ---- items ----
  items(sourceId: string): ItemRow[] {
    return this.db.query("select * from knowledge_items where tenant = ? and source_id = ? order by n").all(this.tenant, sourceId) as ItemRow[];
  }

  item(id: string): ItemRow | null {
    return this.db.query("select * from knowledge_items where tenant = ? and id = ?").get(this.tenant, id) as ItemRow | null;
  }

  private put(sourceId: string, i: ItemIn): void {
    const title = clean(i.title, MAX_TITLE).replace(/\s+/g, " ").trim();
    this.db.query(`insert into knowledge_items (tenant, id, source_id, kind, title, body, url, at, commit_sha, path, symbol, anchor_sha, check_cmd, checked_at, state, state_note, access_key)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', null, ?)
      on conflict (tenant, id) do update set kind = excluded.kind, title = excluded.title, body = excluded.body, url = excluded.url, at = excluded.at, commit_sha = excluded.commit_sha,
        path = excluded.path, symbol = excluded.symbol, anchor_sha = excluded.anchor_sha, check_cmd = excluded.check_cmd, checked_at = excluded.checked_at, state = 'current', state_note = null, access_key = excluded.access_key`)
      .run(
        this.tenant, i.id, sourceId, i.kind, title || i.id, clean(i.body, MAX_BODY), i.url ?? null, i.at, i.commit ?? null,
        i.path ?? null, i.symbol ?? null, i.anchor ?? null, i.check ?? null, i.check ? this.at() : null, accessKey(i.readers),
      );
  }

  /** What a source holds now, in one step: its items, its readers, and the differences from the snapshot before. An item the source no longer has is removed,
   *  unless `partial` says the list holds only what changed.
   *  An item's id is kept under its source, so two sources can never write over each other's items or rights. */
  replace(sourceId: string, given: { readers: readonly string[]; items: readonly ItemIn[]; ttl_s?: number; partial?: boolean }): SyncDifference[] {
    const next = { ...given, items: given.items.map((i) => ({ ...i, id: itemId(sourceId, i.id) })) };
    const before = this.snapshot(sourceId);
    const had = new Map(this.items(sourceId).map((r) => [r.id, r]));
    const access: Record<string, string[][]> = { ...(next.partial ? before?.access : {}), [SOURCE_KEY]: tidy([next.readers]) };
    for (const i of next.items) {
      if (i.readers !== undefined) access[accessKey(i.readers)] = tidy(i.readers);
    }
    const report: SyncDifference[] = before ? readerChange("source", sourceId, before.access[SOURCE_KEY] ?? [], access[SOURCE_KEY]!) : [];
    for (const i of next.items) {
      const old = had.get(i.id);
      if (!old) {
        if (before) report.push({ what: "item", id: i.id, change: "added" });
        continue;
      }
      const key = accessKey(i.readers);
      if (key !== old.access_key) report.push(...readerChange("item", i.id, old.access_key === SOURCE_KEY ? [] : before?.access[old.access_key] ?? [], key === SOURCE_KEY ? [] : access[key]!));
    }
    const kept = new Set(next.items.map((i) => i.id));
    this.db.transaction(() => {
      for (const id of had.keys()) {
        if (kept.has(id) || next.partial) continue;
        report.push({ what: "item", id, change: "removed" });
        this.db.query("delete from knowledge_items where tenant = ? and id = ?").run(this.tenant, id);
      }
      for (const i of next.items) this.put(sourceId, i);
      this.writeSnapshot(sourceId, { taken_at: this.at(), ttl_s: next.ttl_s ?? DEFAULT_TTL_S, access, report });
    })();
    return report;
  }

  /** One fact a person or a run wrote down about a source, read by whoever can read the source. */
  addFact(sourceId: string, i: ItemIn): string {
    const id = itemId(sourceId, i.id);
    this.put(sourceId, { ...i, id });
    return id;
  }

  removeItem(id: string): void {
    this.db.query("delete from knowledge_items where tenant = ? and id = ?").run(this.tenant, id);
  }

  /** Items that match every word of the text, or, when none does, any of them; best first. Only rows under the source keys given are ever looked at. A
   *  current item of an `aged` source (pushed to and not read since) counts as stale here and in page(). */
  search(allowed: readonly { source: string; keys: readonly string[] }[], words: readonly string[], states: readonly ItemState[], limit: number, aged: readonly string[] = []): ItemRow[] {
    const terms = [...new Set(words.map((w) => w.replace(/"/g, "")).filter((w) => w.trim() !== ""))].slice(0, 24).map((w) => `"${w}"`);
    if (terms.length === 0 || allowed.length === 0) return [];
    const pairs = JSON.stringify(allowed.flatMap((a) => a.keys.map((k) => `${a.source}/${k}`)));
    const find = (match: string): ItemRow[] => this.db.query(`select i.* from knowledge_fts f join knowledge_items i on i.n = f.rowid
      where knowledge_fts match ? and i.tenant = ? and i.source_id || '/' || i.access_key in (select value from json_each(?)) and ${STATE_NOW} in (select value from json_each(?))
      order by bm25(knowledge_fts, 4.0, 1.0), i.at desc limit ?`).all(match, this.tenant, pairs, JSON.stringify(aged), JSON.stringify(states), limit) as ItemRow[];
    const all = find(terms.join(" "));
    return all.length > 0 ? all : find(terms.join(" OR "));
  }

  /** One page of the items under the source keys given, what needs a look first (stale, then current, then retired), the newest first; and how many there are. */
  page(allowed: readonly { source: string; keys: readonly string[] }[], states: readonly ItemState[], limit: number, offset: number, aged: readonly string[] = []): { rows: ItemRow[]; total: number } {
    const pairs = JSON.stringify(allowed.flatMap((a) => a.keys.map((k) => `${a.source}/${k}`)));
    const from = `from knowledge_items i where i.tenant = ? and i.source_id || '/' || i.access_key in (select value from json_each(?)) and ${STATE_NOW} in (select value from json_each(?))`;
    const given = [this.tenant, pairs, JSON.stringify(aged), JSON.stringify(states)] as const;
    const total = (this.db.query(`select count(*) n ${from}`).get(...given) as { n: number }).n;
    const rows = this.db.query(`select i.* ${from} order by case ${STATE_NOW} when 'stale' then 0 when 'current' then 1 else 2 end, i.at desc, i.n limit ? offset ?`).all(...given, JSON.stringify(aged), limit, offset) as ItemRow[];
    return { rows, total: Number(total) };
  }

  setState(id: string, state: ItemState, note: string | null, more: { commit?: string; anchor?: string; at?: string; checked?: boolean } = {}): void {
    this.db.query(`update knowledge_items set state = ?, state_note = ?, commit_sha = coalesce(?, commit_sha), anchor_sha = coalesce(?, anchor_sha), at = coalesce(?, at),
      checked_at = case when ? then ? else checked_at end where tenant = ? and id = ?`)
      .run(state, note, more.commit ?? null, more.anchor ?? null, more.at ?? null, more.checked ? 1 : 0, this.at(), this.tenant, id);
  }

  // ---- the audit log ----
  /** One row in the Hub's audit log. It throws when the row cannot be written, so a read that is not on record never answers. */
  audit(actor: string, kind: string, target: string, result: string, detail: string): void {
    this.db.query("insert into actions (ts, actor, kind, target, result, detail, org_id) values (?, ?, ?, ?, ?, ?, ?)")
      .run(this.at(), clean(actor.replace(new RegExp(`^${LOCAL}(?= |$)`), this.person()), 200), kind, clean(target, 500), result, clean(detail, 2000), this.tenant || null);
  }
}

/** How long the answered reads since a time took, from the "took N ms" each knowledge.read audit row carries: the one definition of query time. `what`: only
 *  reads of that kind ("text", "symbol", "references", "facts"). */
export function queryTimes(store: KnowledgeStore, since: string, what?: string): { n: number; p50_ms: number | null; p95_ms: number | null } {
  const rows = store.db.query("select detail from actions where kind = 'knowledge.read' and result = 'ok' and ts >= ? and org_id is ? and coalesce(target, '') like ?") // no "? is null": Postgres cannot type a parameter that stands alone
    .all(since, store.tenant || null, what ? `${what}:%` : "%") as { detail: string }[];
  const ms = rows.flatMap((r) => {
    const m = /; took (\d+) ms$/.exec(r.detail);
    return m ? [Number(m[1])] : [];
  }).sort((a, b) => a - b);
  const at = (q: number): number | null => (ms.length === 0 ? null : ms[Math.min(ms.length - 1, Math.ceil(q * ms.length) - 1)]!);
  return { n: ms.length, p50_ms: at(0.5), p95_ms: at(0.95) };
}

/** The folder of the code index: beside the Hub's database for this user. */
export const knowledgeDir = (env: NodeJS.ProcessEnv = process.env): string => join(env["HOME"] || homedir(), ".loki", "knowledge");

/** What `loki knowledge check` measured last on this machine, kept so the Hub can say it with its date (#987). */
export interface Measured { at: string; stale: { cases: number; served: number }; leaks: { cases: number; served: number } }
const CHECK_FILE = "last-check.json";
export function keepMeasured(m: Measured, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(knowledgeDir(env), { recursive: true, mode: 0o700 });
  writeFileSync(join(knowledgeDir(env), CHECK_FILE), `${JSON.stringify(m)}\n`, { mode: 0o600 });
}
/** Null when nothing was measured here, or the file is not one this module wrote. */
export function lastMeasured(env: NodeJS.ProcessEnv = process.env): Measured | null {
  try {
    const m = JSON.parse(readFileSync(join(knowledgeDir(env), CHECK_FILE), "utf8")) as Measured;
    const counted = [m.stale?.cases, m.stale?.served, m.leaks?.cases, m.leaks?.served].every((n) => Number.isInteger(n) && n >= 0);
    return counted && Number.isFinite(Date.parse(m.at)) ? m : null;
  } catch {
    return null;
  }
}

export const INDEX_FILE = "code.db";
/** Whether a person connected anything. The index file says so, never the folder: older versions kept other files in it. */
export const knowledgeConnected = (env: NodeJS.ProcessEnv = process.env): boolean => existsSync(join(knowledgeDir(env), INDEX_FILE));

/** The store of this machine: the Hub's database, a file or the team's Postgres. With `create` false, null when there is no Hub database yet, so a plain
 *  run makes no file. `org`: another organisation of the Hub than the owner's. */
export async function openKnowledge(env: NodeJS.ProcessEnv = process.env, create = true, org?: string): Promise<{ store: KnowledgeStore; close: () => void } | null> {
  const { storeAt } = await import("../commands/control.ts");
  const { isPgUrl, openDb } = await import("../../../packages/control-plane/src/db/migrate.ts");
  const { ownerOrg } = await import("../../../packages/control-plane/src/db/tenancy.ts");
  const { hubOwner } = await import("../util/run_identity.ts");
  const path = storeAt(env);
  if (!isPgUrl(path)) {
    if (!create && !existsSync(path)) return null;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  const { db, sqlite } = openDb(path);
  const person = (): string => `cli:${hubOwner(env)}`;
  if (org !== undefined && !sqlite.query("select 1 x from orgs where id = ?").get(org)) {
    sqlite.close();
    throw new Error(`no organisation ${org}; see: loki enterprise org list`);
  }
  return { store: new KnowledgeStore(sqlite, knowledgeDir(env), org ?? ownerOrg(db) ?? "", undefined, person), close: () => sqlite.close() };
}
