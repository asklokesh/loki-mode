// Removal of runs from the control DB: shared by `loki control prune` (direct DB) and DELETE /v1/runs/:source/:run (server).
// One transaction deletes the runs, their events, and any source left with neither. An audit row is written first, inside the same transaction.
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "./schema.ts";
import { CHANGE_TYPES, refoldSafely } from "../server/changes.ts";

export interface PruneFilter { repo?: string; before?: string }
export interface PruneCounts { runs: number; events: number; sources: number }

/** Strict ISO 8601 parse: YYYY-MM-DD or a date-time with an explicit Z/offset. Returns a normalized UTC instant or null. */
export function parseBefore(s: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(s)) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  // reject rolled-over dates such as 2026-02-31
  if (new Date(`${s.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== s.slice(0, 10)) return null;
  return new Date(t).toISOString();
}

type Key = { source_id: string; run_id: string };

function where(f: PruneFilter): { sql: string; args: string[] } {
  const parts: string[] = [];
  const args: string[] = [];
  if (f.repo !== undefined) { parts.push("origin_repo = ?"); args.push(f.repo); }
  if (f.before !== undefined) { parts.push("started_at IS NOT NULL AND julianday(started_at) < julianday(?)"); args.push(f.before); }
  return { sql: parts.join(" AND "), args };
}

const n = (sqlite: Database, sql: string, ...args: string[]): number => (sqlite.query(sql).get(...args) as { n: number }).n;

/** What deleting these runs would remove: runs, their events, and sources that would be left holding nothing. */
function countFor(sqlite: Database, keys: Key[]): PruneCounts {
  const bySource = new Map<string, string[]>();
  for (const k of keys) bySource.set(k.source_id, [...(bySource.get(k.source_id) ?? []), k.run_id]);
  let events = 0, sources = 0;
  for (const [src, runIds] of bySource) {
    let ev = 0;
    for (const r of runIds) ev += n(sqlite, "select count(*) n from events where source_id = ? and run_id = ?", src, r);
    events += ev;
    const runsLeft = n(sqlite, "select count(*) n from runs where source_id = ?", src) - runIds.length;
    const eventsLeft = n(sqlite, "select count(*) n from events where source_id = ?", src) - ev;
    if (runsLeft <= 0 && eventsLeft <= 0 && sqlite.query("select 1 x from sources where id = ?").get(src)) sources++;
  }
  return { runs: keys.length, events, sources };
}

export function audit(sqlite: Database, action: string, actor: string, detail: unknown, org?: string | null): void {
  sqlite.query("insert into audit (ts, action, actor, detail, org_id) values (?, ?, ?, ?, coalesce(?, (select id from orgs where owner = 1)))").run(new Date().toISOString(), action, actor, JSON.stringify(detail), org ?? null);
}

/** Drops only the given sources, and only when they now hold neither runs nor events (matches what countFor reported). */
const dropOrphanSources = (sqlite: Database, ids: Iterable<string>): void => {
  for (const id of ids) sqlite.query("delete from sources where id = ? and not exists (select 1 from runs where source_id = ?) and not exists (select 1 from events where source_id = ?)").run(id, id, id);
};

/** Hub rows keyed by one run (decisions and the ready record of migration 0015, the runner claim of 0016) go with the run, so a run ingested
 *  again under the same ids starts with no decision. A table an older store does not have yet is skipped. The audit log keeps who decided what. */
const RUN_SIDE_TABLES = ["run_decisions", "run_ready", "runner_runs"] as const;
const dropRunSide = (sqlite: Database, k: Key): void => {
  for (const t of RUN_SIDE_TABLES) if (sqlite.query("select 1 x from sqlite_master where type = 'table' and name = ?").get(t)) sqlite.query(`delete from ${t} where source_id = ? and run_id = ?`).run(k.source_id, k.run_id);
};

/** A1: the Changes of these runs and every Change their change events name (review S1), read before they are deleted. */
const changeIdsOf = (sqlite: Database, keys: Key[]): Set<string> => {
  const ids = new Set<string>(), q = `select json_extract(data, '$.change_id') c from events where source_id = ? and run_id = ? and type in (${CHANGE_TYPES.map(() => "?").join(", ")})`;
  for (const k of keys) {
    ids.add((sqlite.query("select change_id c from runs where source_id = ? and run_id = ?").get(k.source_id, k.run_id) as { c: string | null } | null)?.c ?? k.run_id);
    for (const r of sqlite.query(q).all(k.source_id, k.run_id, ...CHANGE_TYPES) as { c: unknown }[]) if (typeof r.c === "string" && r.c !== "") ids.add(r.c);
  }
  return ids;
};
/** A1: re-folds those Changes after the delete, inside the same transaction: a Change left with no run disappears, a smaller one is re-summed. */
const refoldChanges = (sqlite: Database, ids: Set<string>): void => { const db = drizzle(sqlite, { schema }); for (const id of ids) refoldSafely(db, id); };

/** Read-only handle for dry runs: no migrations, no journal-mode change, no writes. */
export const openReadOnly = (path: string): Database => new Database(path, { readonly: true });

/** Removes the matching runs. dryRun counts only and writes nothing. At least one filter is required. */
export function pruneRuns(sqlite: Database, f: PruneFilter, opts: { dryRun?: boolean; actor?: string } = {}): PruneCounts {
  if (f.repo === undefined && f.before === undefined) throw new Error("prune needs --repo or --before");
  const w = where(f);
  const select = (): Key[] => sqlite.query(`select source_id, run_id from runs where ${w.sql}`).all(...w.args) as Key[];
  if (opts.dryRun) return countFor(sqlite, select());
  let out: PruneCounts = { runs: 0, events: 0, sources: 0 };
  sqlite.transaction(() => {
    const keys = select();
    if (keys.length === 0) return;
    out = countFor(sqlite, keys);
    audit(sqlite, "prune", opts.actor ?? "service:prune", { filter: f, counts: out });
    const ids = changeIdsOf(sqlite, keys);
    for (const k of keys) {
      sqlite.query("delete from events where source_id = ? and run_id = ?").run(k.source_id, k.run_id);
      sqlite.query("delete from runs where source_id = ? and run_id = ?").run(k.source_id, k.run_id);
      dropRunSide(sqlite, k);
    }
    refoldChanges(sqlite, ids);
    dropOrphanSources(sqlite, new Set(keys.map((k) => k.source_id)));
  }).immediate();
  return out;
}

/** Removes one run. Null when it does not exist (nothing audited, nothing deleted). Otherwise the counts removed. */
export function removeRun(sqlite: Database, source: string, run: string, actor = "service:loki-hub"): PruneCounts | null {
  let out: PruneCounts | null = null;
  sqlite.transaction(() => {
    const row = sqlite.query("select org_id from runs where source_id = ? and run_id = ?").get(source, run) as { org_id: string | null } | null;
    if (!row) return;
    out = countFor(sqlite, [{ source_id: source, run_id: run }]);
    audit(sqlite, "run.remove", actor, { source_id: source, run_id: run, counts: out }, row.org_id);
    const ids = changeIdsOf(sqlite, [{ source_id: source, run_id: run }]);
    sqlite.query("delete from events where source_id = ? and run_id = ?").run(source, run);
    sqlite.query("delete from runs where source_id = ? and run_id = ?").run(source, run);
    dropRunSide(sqlite, { source_id: source, run_id: run });
    refoldChanges(sqlite, ids);
    dropOrphanSources(sqlite, [source]);
  }).immediate();
  return out;
}
