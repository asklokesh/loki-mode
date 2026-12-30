// Removal of runs from the control DB: shared by `loki control prune` (direct DB) and DELETE /v1/runs/:source/:run (server).
// One transaction deletes the runs, their events, and any source left with neither. An audit row is written first, inside the same transaction.
import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dbOf, hasTable } from "./migrate.ts";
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
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The pictures and answers a runner sent (server/routes/artifacts.ts keeps them in `seen` beside the store) go with their run. home: the store's folder. */
export function dropSeen(home: string | null, keys: readonly Key[]): void {
  for (const k of home ? keys : []) {
    if (![k.source_id, k.run_id].every((s) => PLAIN.test(s) && !s.includes(".."))) continue; // no such name was ever kept
    rmSync(join(home!, "seen", k.source_id, k.run_id), { recursive: true, force: true });
  }
}

function where(f: PruneFilter): { sql: string; args: string[] } {
  const parts: string[] = [];
  const args: string[] = [];
  if (f.repo !== undefined) { parts.push("origin_repo = ?"); args.push(f.repo); }
  if (f.before !== undefined) { parts.push("started_at IS NOT NULL AND julianday(started_at) < julianday(?)"); args.push(f.before); }
  return { sql: parts.join(" AND "), args };
}

const n = (sqlite: Database, sql: string, ...args: string[]): number => (sqlite.query(sql).get(...args) as { n: number }).n;

// Advisory queue observations use a separate stream so they cannot affect
// the signed parent log. Their retention follows that parent.
const runEvents = "source_id = ? and (run_id = ? or (run_id = ? and type = 'merge_queue.observed'))";
export function dropRunEvents(sqlite: Database, source: string, run: string): number {
  return sqlite.query(`delete from events where ${runEvents} returning 1 x`).all(source, run, "merge-queue-" + run).length;
}

/** What deleting these runs would remove: runs, their events, and sources that would be left holding nothing. */
function countFor(sqlite: Database, keys: Key[]): PruneCounts {
  const bySource = new Map<string, string[]>();
  for (const k of keys) bySource.set(k.source_id, [...(bySource.get(k.source_id) ?? []), k.run_id]);
  let events = 0, sources = 0;
  for (const [src, runIds] of bySource) {
    let ev = 0;
    for (const r of runIds) ev += n(sqlite, `select count(*) n from events where ${runEvents}`, src, r, "merge-queue-" + r);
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
 *  again under the same ids starts with no decision. The audit log keeps who decided what. */
const RUN_SIDE_TABLES = ["run_decisions", "run_ready", "runner_runs", "run_answers", "run_notes"] as const;
const dropRunSide = (sqlite: Database, k: Key): void => {
  for (const t of RUN_SIDE_TABLES) sqlite.query(`delete from ${t} where source_id = ? and run_id = ?`).run(k.source_id, k.run_id);
};

/** A1: the Changes of these runs and every Change their change events name (review S1), read before they are deleted. */
const changeIdsOf = (sqlite: Database, keys: Key[]): Set<string> => {
  const ids = new Set<string>(), q = `select json_extract(case when json_valid(data) then data end, '$.change_id') c from events where source_id = ? and run_id = ? and type in (${CHANGE_TYPES.map(() => "?").join(", ")})`;
  for (const k of keys) {
    ids.add((sqlite.query("select change_id c from runs where source_id = ? and run_id = ?").get(k.source_id, k.run_id) as { c: string | null } | null)?.c ?? k.run_id);
    for (const r of sqlite.query(q).all(k.source_id, k.run_id, ...CHANGE_TYPES) as { c: unknown }[]) if (typeof r.c === "string" && r.c !== "") ids.add(r.c);
  }
  return ids;
};
/** A1: re-folds those Changes after the delete, inside the same transaction: a Change left with no run disappears, a smaller one is re-summed. */
const refoldChanges = (sqlite: Database, ids: Set<string>): void => { const db = dbOf(sqlite); for (const id of ids) refoldSafely(db, id); };

/** Deletes these runs with everything that hangs on them. The caller has counted, audited and opened the transaction. */
function dropRuns(sqlite: Database, keys: Key[]): void {
  const ids = changeIdsOf(sqlite, keys);
  for (const k of keys) {
    dropRunEvents(sqlite, k.source_id, k.run_id);
    sqlite.query("delete from runs where source_id = ? and run_id = ?").run(k.source_id, k.run_id);
    dropRunSide(sqlite, k);
  }
  refoldChanges(sqlite, ids);
  dropOrphanSources(sqlite, new Set(keys.map((k) => k.source_id)));
}

/** Removes the matching runs. dryRun counts only and writes nothing. At least one filter is required. */
export function pruneRuns(sqlite: Database, f: PruneFilter, opts: { dryRun?: boolean; actor?: string; home?: string | null } = {}): PruneCounts {
  if (f.repo === undefined && f.before === undefined) throw new Error("prune needs --repo or --before");
  const w = where(f);
  const select = (): Key[] => sqlite.query(`select source_id, run_id from runs where ${w.sql}`).all(...w.args) as Key[];
  if (opts.dryRun) return countFor(sqlite, select());
  let out: PruneCounts = { runs: 0, events: 0, sources: 0 }, keys: Key[] = [];
  sqlite.transaction(() => {
    keys = select();
    if (keys.length === 0) return;
    out = countFor(sqlite, keys);
    audit(sqlite, "prune", opts.actor ?? "service:prune", { filter: f, counts: out });
    dropRuns(sqlite, keys);
  }).immediate();
  dropSeen(opts.home ?? null, keys);
  return out;
}

/** Removes one run. Null when it does not exist (nothing audited, nothing deleted). Otherwise the counts removed. */
export function removeRun(sqlite: Database, source: string, run: string, actor = "service:loki-hub"): PruneCounts | null {
  let out: PruneCounts | null = null;
  sqlite.transaction(() => {
    const row = sqlite.query("select org_id from runs where source_id = ? and run_id = ?").get(source, run) as { org_id: string | null } | null;
    if (!row) return;
    const key = { source_id: source, run_id: run };
    out = countFor(sqlite, [key]);
    audit(sqlite, "run.remove", actor, { ...key, counts: out }, row.org_id);
    dropRuns(sqlite, [key]);
  }).immediate();
  return out;
}

// ---- Retention (#992): an organisation's admin says for how many days each kind of record is kept. Nothing said: it is kept. ----
/** A run's age counts from its last event, so a run taken up again is young again. runs: a run and all that belongs to it. events: a finished run's log, whole, while its row, verdict and cost stay (part of a log would read as tampered
 *  with). audit: what people and services did. facts: what the Hub knows about the organisation's code and documents. */
export const RETENTION_KINDS = ["runs", "events", "audit", "facts"] as const;
export type RetentionKind = (typeof RETENTION_KINDS)[number];
export type Retention = Record<RetentionKind, number | null>;
const DAY_MS = 86_400_000;
/** Who gave an allowance that still stands, and why: kept until it ends, because it holds only while its giver may start work (routes/grants.ts liveHosts). */
const LIVE_LEAVE = "kind in ('grant.give', 'grant.by') and target in (select id from grants where taken_back_at is null and julianday(until) > julianday(?))";
/** Rows that are settings or marks kept as audit rows, and the record of the retention itself: never pruned. */
const KEPT_ACTIONS = "kind not in ('hub.queue_settings', 'switch.repair_by') and kind not like 'retention.%'", KEPT_AUDIT = "action not like 'fixture.cleanup%'";

export function getRetention(sqlite: Database, org: string): Retention {
  const rows = sqlite.query("select kind, days from retention where org_id = ?").all(org) as { kind: RetentionKind; days: number }[];
  return Object.fromEntries(RETENTION_KINDS.map((k) => [k, rows.find((r) => r.kind === k)?.days ?? null])) as Retention;
}
/** Sets some kinds (a whole number of days from 1 to 36500, or null to keep); a kind left out stays as it is. Returns why not, or null. */
export function setRetention(sqlite: Database, org: string, b: Record<string, unknown>, by: string, at = new Date()): string | null {
  const given = Object.entries(b);
  const unknown = given.find(([k]) => !(RETENTION_KINDS as readonly string[]).includes(k));
  if (unknown) return `${unknown[0]} is not one of ${RETENTION_KINDS.join(", ")}`;
  if (given.length === 0) return `name at least one of ${RETENTION_KINDS.join(", ")}`;
  const wrong = given.find(([, v]) => v !== null && !(Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 36_500));
  if (wrong) return `${wrong[0]} must be a whole number of days from 1 to 36500, or null to keep`;
  sqlite.transaction(() => {
    for (const [kind, days] of given) {
      sqlite.query("delete from retention where org_id = ? and kind = ?").run(org, kind);
      if (days !== null) sqlite.query("insert into retention (org_id, kind, days, set_by, set_at) values (?, ?, ?, ?, ?)").run(org, kind, days as number, by, at.toISOString());
    }
  }).immediate();
  return null;
}
/** The moment before which a kind is removed: `days` days ago. A record exactly that old is kept. */
const cutoff = (days: number, now: Date): string => new Date(now.getTime() - days * DAY_MS).toISOString();
const agedLogs = "select source_id, run_id from runs r where org_id = ? and ended_at is not null and julianday(last_event_at) < julianday(?) and exists (select 1 from events e where e.source_id = r.source_id and (e.run_id = r.run_id or (e.run_id = 'merge-queue-' || r.run_id and e.type = 'merge_queue.observed')))";
// Age alone cannot establish eligibility: the store has no evidence hold register.
export function previewAge(sqlite: Database, org: string, team: string, days: number, now: Date) {
  const before = cutoff(days, now);
  const scope = " and lower(r.origin_repo) in (select lower(repo) from team_repos where org_id = ? and team_id = ?)";
  const count = (query: string) => n(sqlite, `select count(*) n from (${query}${scope})`, org, before, org, team);
  return {
    runs: count("select source_id, run_id from runs r where org_id = ? and ended_at is not null and julianday(coalesce(last_event_at, ended_at)) < julianday(?)"),
    logs: count(agedLogs),
  };
}

/** True when the events of this finished run would be removed again at once, so a runner that still has the log does not bring it back (server/ingest.ts). */
export function pastRetention(sqlite: Database, org: string | null, lastEventAt: string, now = new Date()): boolean {
  if (!org) return false;
  const { runs, events } = getRetention(sqlite, org), days = Math.min(runs ?? Infinity, events ?? Infinity);
  return Number.isFinite(days) && Date.parse(lastEventAt) < now.getTime() - days * DAY_MS;
}

export interface Pruned { org: string; kind: RetentionKind; before: string; removed: Record<string, number> }
/** Applies every organisation's retention. One transaction and one audit row for each kind that had something to remove; the audit row says what. */
export function applyRetention(sqlite: Database, now = new Date(), home: string | null = null): Pruned[] {
  const out: Pruned[] = [];
  // counted by the rows given back: SQLite's own count adds what a table's triggers wrote (the search index of the facts)
  const drop = (q: string, ...a: string[]): number => sqlite.query(`${q} returning 1 x`).all(...a).length;
  const doomed = (q: string, ...a: string[]): Key[] => sqlite.query(q).all(...a) as Key[];
  for (const { org_id: org, kind, days } of sqlite.query("select org_id, kind, days from retention order by org_id, kind").all() as { org_id: string; kind: RetentionKind; days: number }[]) {
    const before = cutoff(days, now);
    let gone: Key[] = [];
    sqlite.transaction(() => {
      let removed: Record<string, number> = {};
      if (kind === "runs") { // a run still going is left alone, however long it has run
        const keys = doomed("select source_id, run_id from runs where org_id = ? and ended_at is not null and julianday(coalesce(last_event_at, ended_at)) < julianday(?)", org, before);
        if (keys.length) { const c = countFor(sqlite, keys); removed = { runs: c.runs, events: c.events }; dropRuns(sqlite, keys); gone = keys; }
      } else if (kind === "events") {
        const keys = doomed(agedLogs, org, before);
        for (const k of keys) removed.events = (removed.events ?? 0) + dropRunEvents(sqlite, k.source_id, k.run_id);
        if (keys.length) removed.logs = keys.length;
      } else if (kind === "audit") {
        removed = { actions: drop(`delete from actions where org_id = ? and julianday(ts) < julianday(?) and ${KEPT_ACTIONS} and not (${LIVE_LEAVE})`, org, before, now.toISOString()), audit: drop(`delete from audit where org_id = ? and julianday(ts) < julianday(?) and ${KEPT_AUDIT}`, org, before) };
      } else if (hasTable(sqlite, "knowledge_items")) {
        const owner = !!sqlite.query("select 1 x from orgs where id = ? and owner = 1").get(org); // facts written before this Hub had an organisation carry no tenant name until its next start
        removed = { facts: drop(`delete from knowledge_items where tenant in (?, ?) and julianday(at) < julianday(?)`, org, owner ? "" : org, before) };
      }
      if (!Object.values(removed).some((x) => x > 0)) return;
      out.push({ org, kind, before, removed });
      const said = Object.entries(removed).filter(([, x]) => x > 0).map(([k, x]) => `${x} ${k}`).join(", ");
      sqlite.query("insert into actions (ts, actor, kind, target, result, detail, org_id) values (?, 'service:retention', 'retention.prune', ?, 'ok', ?, ?)").run(now.toISOString(), kind, `removed ${said}: older than ${days} days (before ${before})`, org);
    }).immediate();
    dropSeen(home, gone);
  }
  return out;
}
