// Removal of runs from the control DB: shared by `loki control prune` (direct DB) and DELETE /v1/runs/:source/:run (server).
// One transaction deletes the runs, their events, and any source left with neither. An audit row is written first, inside the same transaction.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dbOf, hasTable } from "./migrate.ts";
import { CHANGE_TYPES, refoldSafely } from "../server/changes.ts";

export interface PruneFilter { repo?: string; before?: string }
interface PruneCounts { runs: number; events: number; sources: number }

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
function requireUnprotected(sqlite: Database, source: string, run: string) {
  // Retain the original repository boundary even after a team is reassigned.
  const enrolled = sqlite.query(`
    select 1 from runs r join actions a on a.kind = 'retention.team_repo'
      and lower(a.target) = lower(trim(r.origin_repo))
    where r.source_id = ? and (r.run_id = ? or 'merge-queue-' || r.run_id = ?) limit 1
  `).get(source, run, run);
  if (enrolled) throw new Error("This repository needs a reviewed team retention preview.");
}

export function dropRunEvents(sqlite: Database, source: string, run: string): number {
  requireUnprotected(sqlite, source, run);
  return removeLog(sqlite, source, run);
}

function removeLog(sqlite: Database, source: string, run: string): number {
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
const RUN_SIDE_TABLES = ["run_decisions", "run_ready", "runner_runs", "run_answers", "run_notes", "tool_items"] as const;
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
function dropRuns(sqlite: Database, keys: Key[], reviewedTeam = false): void {
  if (!reviewedTeam) for (const key of keys) requireUnprotected(sqlite, key.source_id, key.run_id);
  const ids = changeIdsOf(sqlite, keys);
  for (const k of keys) {
    // a hold that its run's end released must not come back once the run is gone (db/caps.ts)
    sqlite.query("delete from budget_reservations where run_id = ? and exists (select 1 from runs r where r.source_id = ? and r.run_id = ? and r.org_id = budget_reservations.org_id and r.ended_at is not null and r.ended_at <> coalesce(budget_reservations.ended_seen, '') and r.cost_usd is not null and r.measured_sessions = r.total_sessions and r.tampered = 0)").run(k.run_id, k.source_id, k.run_id);
    removeLog(sqlite, k.source_id, k.run_id);
    // a linked item still waiting under this run's work item (routes/tool_items.ts) goes with the run
    sqlite.query("delete from tool_items where source_id = '' and exists (select 1 from runs r where r.source_id = ? and r.run_id = ? and r.started_by = tool_items.run_id and coalesce(r.org_id, (select id from orgs where owner = 1)) = tool_items.org_id)").run(k.source_id, k.run_id);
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
type RetentionKind = (typeof RETENTION_KINDS)[number];
type Retention = Record<RetentionKind, number | null>;
const DAY_MS = 86_400_000;
/** Who gave an allowance that still stands, why, and what it was used for: kept until it ends, because it holds only while its giver may start work
 *  (routes/grants.ts liveHosts) and a run that goes on is not counted a second time. */
const LIVE_LEAVE = "kind in ('grant.give', 'grant.by', 'grant.used') and target in (select id from grants where taken_back_at is null and julianday(until) > julianday(?))";
// Goal intake and readback pin the current grant IDs, including grants older
// than the item. Retain one successful revision only while its grant exists.
// Project edits may be recorded by the Hub owner, so the repo revision is
// global by slug, just as in writerAccess. Member grants are tenant-local.
const LIVE_SCOPE = `(kind='member.scope' and result='ok' and
  id in (select max(a.id) from actions a where a.kind='member.scope' and a.result='ok' group by a.org_id,a.target)
  and exists (select 1 from member_scopes s join memberships m on m.org_id=s.org_id and m.user_id=s.user_id
    left join teams t on s.scope='team' and t.org_id=s.org_id and t.id=s.subject
    left join team_repos r on r.org_id=t.org_id and r.team_id=t.id
    left join team_members tm on tm.org_id=t.org_id and tm.team_id=t.id and tm.user_id=s.user_id
    join project_repos p on p.org_id=s.org_id and p.repo like '%/%'
      and lower(p.repo)=case when s.scope='repository' then s.subject else r.repo end
    where s.org_id=actions.org_id and s.user_id=actions.target and s.set_by=actions.actor
      and m.created_at<=s.set_at and s.set_at<=actions.ts
      and (s.scope='repository' or t.provisioned=0 or tm.user_id is not null)))
  or (kind='repo.scope_changed' and result='recorded' and
    id in (select max(a.id) from actions a where a.kind='repo.scope_changed' and a.result='recorded' group by a.target)
    and target in (select lower(p.repo) from project_repos p where p.repo like '%/%'))`;
// Retain the dispatch fence and its supporting receipts for the matching
// unresolved assignment. After settlement the normal retention policy applies.
const OPEN_GOAL = `kind in ('goal.worker_claim','goal.start','goal.plan_wait','goal.plan','goal.resume','goal.drive','goal.output',
  'queue.lease_receipt','queue.stage','queue.hold') and exists (select 1 from queue_items q
  where q.org_id = actions.org_id and q.state in ('queued','leased') and
    (q.id = actions.target and (q.kind='goal' or actions.kind in ('goal.worker_claim','goal.drive')) or
     q.kind='goal' and actions.kind='goal.plan' and q.id=json_extract(case when json_valid(actions.detail) then actions.detail end,'$.item') or
     q.kind='goal' and actions.kind='queue.lease_receipt' and q.id=json_extract(case when json_valid(actions.detail) then actions.detail end,'$.item_id')))`;
// Follow the exact named owner link only as long as its original receipt is
// needed. Plan decisions target the program, so the item comes from the decision.
// Completed work ages out normally. The separate immutable operation keys
// continue to fence an unconfirmed correction even when its audit expires.
const OPEN_OWNER = `kind='goal.owner_attribution' and exists (
  select 1 from actions r join queue_items q on q.org_id=r.org_id and q.kind='goal'
    and q.id=case when r.kind='goal.plan' then json_extract(case when json_valid(r.detail) then r.detail end,'$.item') else r.target end
  where r.org_id=actions.org_id and r.ts=actions.ts and r.target=actions.target
    and r.kind=actions.detail and r.kind in ('goal.start','goal.plan','goal.resume')
    and r.actor='owner' and r.result='ok' and r.id<actions.id and cast(r.id as text)=actions.result
    and q.state in ('queued','leased'))`;
// A repair that still waits is started from its newest row (server/follow.ts startWaitingRepairs).
const WAITING_REPAIR = `kind='delivery.repair' and result='waiting' and id in (select max(a.id) from actions a where a.kind='delivery.repair' group by a.org_id, lower(a.target))`;
/** Rows that are settings or marks kept as audit rows, and the record of the retention itself: never pruned. */
// Withdrawals (db/tenancy.ts withdrawConsent) outlive every retention rule: pruning one must never give an earlier consent back.
const KEPT_ACTIONS = "kind not in ('hub.queue_settings', 'switch.repair_by', 'switch.after_restart_by', 'switch.estate_by', 'run.publish_operation', 'authority.boundary', 'tenancy.org.deleted', 'tenancy.history_unreadable', 'queue.goal_closed_unknown', 'tenancy.history_left', 'delivery.merge_asked', 'delivery.merge_withdrawn', 'tenancy.history_moved', 'goal.challenge', 'goal.challenge_resolved', 'goal.runbook_proposed', 'goal.runbook_decided', 'proposal.expect', 'proposal.well', 'proposal.late') and kind not like 'retention.%' and kind not like 'learning.production%' and kind not like 'recovery.%' and actor <> 'service:authority'", KEPT_AUDIT = "action not like 'fixture.cleanup%'";

export function getRetention(sqlite: Database, org: string): Retention {
  const rows = sqlite.query("select kind, days from retention where org_id = ?").all(org) as { kind: RetentionKind; days: number }[];
  return Object.fromEntries(RETENTION_KINDS.map((k) => [k, rows.find((r) => r.kind === k)?.days ?? null])) as Retention;
}
/** An explicit team application keeps its own evidence boundary. A tenant-wide
 * sweeper and its ingestion cutoff cannot respect that boundary. */
export function hasTeamRetention(sqlite: Database, org: string): boolean {
  return !!sqlite.query("select 1 from actions where org_id = ? and kind = 'retention.team_applied' limit 1").get(org);
}

/** Sets some kinds (a whole number of days from 1 to 36500, or null to keep); a kind left out stays as it is. Returns why not, or null. */
export function setRetention(sqlite: Database, org: string, b: Record<string, unknown>, by: string, at = new Date()): string | null {
  const given = Object.entries(b);
  const unknown = given.find(([k]) => !(RETENTION_KINDS as readonly string[]).includes(k));
  if (unknown) return `${unknown[0]} is not one of ${RETENTION_KINDS.join(", ")}`;
  if (given.length === 0) return `name at least one of ${RETENTION_KINDS.join(", ")}`;
  const wrong = given.find(([, v]) => v !== null && !(Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 36_500));
  if (wrong) return `${wrong[0]} must be a whole number of days from 1 to 36500, or null to keep`;
  return sqlite.transaction(() => {
    if (given.some(([kind, days]) => (kind === "runs" || kind === "events") && days !== null) && hasTeamRetention(sqlite, org))
      return "This organisation has a team evidence policy. Review the teams before enabling an organisation-wide run or log sweep.";
    for (const [kind, days] of given) {
      sqlite.query("delete from retention where org_id = ? and kind = ?").run(org, kind);
      if (days !== null) sqlite.query("insert into retention (org_id, kind, days, set_by, set_at) values (?, ?, ?, ?, ?)").run(org, kind, days as number, by, at.toISOString());
    }
    return null;
  }).immediate();
}
/** The moment before which a kind is removed: `days` days ago. A record exactly that old is kept. */
const cutoff = (days: number, now: Date): string => new Date(now.getTime() - days * DAY_MS).toISOString();
// An organisation-wide sweep passes over a repository a team applied its own retention to, also after the repository moved here (requireUnprotected).
const NOT_ENROLLED = "not exists (select 1 from actions a where a.kind = 'retention.team_repo' and lower(a.target) = lower(trim(r.origin_repo)))";
const agedLogs = `select source_id, run_id from runs r where org_id = ? and ended_at is not null and julianday(last_event_at) < julianday(?) and exists (select 1 from events e where e.source_id = r.source_id and (e.run_id = r.run_id or (e.run_id = 'merge-queue-' || r.run_id and e.type = 'merge_queue.observed'))) and ${NOT_ENROLLED}`;
// A hold covers the run and its complete log, including any advisory stream.
type PreviewRow = Key & {
  repo: string; last_seq: number; tampered: number; conflict: number; started_at: string; ended_at: string | null; last_event_at: string | null;
  aged: number; has_log: number; log_aged: number;
};
const runKey = (row: Key) => JSON.stringify([row.source_id, row.run_id]);
const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function scopedHolds(inventory: unknown, org: string, team: string, repos: string[], rows: PreviewRow[], now: Date) {
  if (!plainObject(inventory) || inventory.version !== 1 || Object.keys(inventory).length !== 2 ||
      !Array.isArray(inventory.teams)) return null;
  const matches = inventory.teams.filter(entry => plainObject(entry) && entry.org === org && entry.team === team);
  const entry = matches[0];
  if (matches.length !== 1 || !entry || entry.complete !== true || Object.keys(entry).length !== 7 ||
      !Array.isArray(entry.repos) || !Array.isArray(entry.runs) || entry.runs.length !== rows.length ||
      entry.repos.length !== repos.length || !entry.repos.every((r: unknown) => typeof r === "string")) return null;
  const scope = new Set(entry.repos.map((r: string) => r.toLowerCase()));
  if (scope.size !== repos.length || repos.some(repo => !scope.has(repo.toLowerCase()))) return null;
  const { as_of, expires_at } = entry;
  if (typeof as_of !== "string" || typeof expires_at !== "string" ||
      parseBefore(as_of) !== as_of || parseBefore(expires_at) !== expires_at ||
      Date.parse(as_of) > now.getTime() || Date.parse(expires_at) <= now.getTime() ||
      Date.parse(expires_at) - Date.parse(as_of) > DAY_MS) return null;
  const records = new Map(rows.map(row => [runKey(row), row]));
  const held = new Set<string>();
  for (const item of entry.runs) {
    if (!plainObject(item) || Object.keys(item).length !== 5 || typeof item.source_id !== "string" ||
        typeof item.run_id !== "string" || typeof item.repo !== "string" || typeof item.held !== "boolean" ||
        !Number.isSafeInteger(item.last_seq)) return null;
    const key = runKey({ source_id: item.source_id, run_id: item.run_id }), row = records.get(key);
    if (!row || row.tampered || row.conflict || row.repo.toLowerCase() !== item.repo.toLowerCase() || Number(row.last_seq) !== item.last_seq ||
        [row.started_at, row.ended_at, row.last_event_at].some(value => {
          if (value === null) return false;
          const timestamp = parseBefore(value);
          return !timestamp || timestamp > as_of;
        })) return null;
    records.delete(key);
    if (item.held) held.add(key);
  }
  return records.size === 0 ? { held, as_of, expires_at } : null;
}

// The advisory stream has its own sequence and can change without advancing
// the signed run. Bind both complete streams and their receipt times.
function streamSnapshot(sqlite: Database, rows: PreviewRow[], asOf: string): string | null {
  const read = sqlite.query(`
    select source_id, run_id, seq, type, stage, ts, received_at, line_sha256, data from events
    where ${runEvents} order by run_id, seq
  `);
  const hash = createHash("sha256");
  for (const row of rows) {
    const stream = read.values(row.source_id, row.run_id, "merge-queue-" + row.run_id);
    for (const event of stream) {
      for (const raw of [event[5], event[6]]) {
        const stamp = typeof raw === "string" ? parseBefore(raw) : null;
        if (!stamp || stamp > asOf) return null;
      }
      hash.update(JSON.stringify(event) + "\n");
    }
  }
  return hash.digest("hex");
}

const retirementKey = (source: string, run: string) =>
  createHash("sha256").update(JSON.stringify([source, run])).digest("hex");

/** The marker survives removal of both events and their source. It also
 * fences a retained run whose log was retired. */
export function retiredStream(sqlite: Database, source: string, run: string): boolean {
  return !!sqlite.query("select 1 from actions where kind = 'retention.team_retired' and target = ? limit 1")
    .get(retirementKey(source, run));
}

// A run with existing human decisions, attachments, worker ownership or another
// dependency needs individual reconciliation. Do not sweep its side records.
function hasDependencies(sqlite: Database, row: Key): boolean {
  const { source_id, run_id } = row;
  for (const table of [...RUN_SIDE_TABLES, "run_trust", "risk_calls", "proof_asks", "issue_answers",
    "line_firings", "notice_record", "tool_calls"]) {
    if (sqlite.query(`select 1 from ${table} where run_id = ? and (source_id = ? or source_id is null) limit 1`).get(run_id, source_id))
      return true;
  }
  for (const table of ["store_leases", "store_timers", "store_inbox", "store_events", "store_late"]) {
    if (sqlite.query(`select 1 from ${table} where run = ? or run = ? limit 1`).get(run_id, source_id + "/" + run_id)) return true;
  }
  return !!sqlite.query(`
    select 1 from runs r where r.source_id = ? and r.run_id = ? and (
      r.tampered <> 0 or r.conflict <> 0 or
      exists (select 1 from events e where e.source_id = r.source_id and e.run_id = r.run_id
        and e.type in ('policy.decided','approval.recorded','deploy.recorded','change.linked')) or
      exists (select 1 from changes c where c.change_id = coalesce(r.change_id,r.run_id) and
        (c.org_id is null or c.org_id <> r.org_id or c.repo is null or lower(c.repo) <> lower(r.origin_repo)
          or c.decision_count > 0 or c.approval_count > 0 or c.deploy_status is not null)) or
      exists (select 1 from work_acks where run_id = r.run_id) or
      exists (select 1 from work_runs w left join work_index i on i.id = w.work_id
        where w.source_id = r.source_id and w.run_id = r.run_id and
          (i.id is null or i.state in ('queued','running','waiting') or i.bucket = 'needs')) or
      exists (select 1 from queue_items q where q.state in ('queued','leased') and
        (q.change_id = r.change_id or lower(q.repo) = lower(r.origin_repo)))
    ) limit 1
  `).get(source_id, run_id);
}

type TeamRetirement = { org: string; team: string; runs: Key[]; logs: Key[]; snapshot: string };
export function previewAge(sqlite: Database, org: string, team: string, days: number, now: Date, repos: string[], inventory?: unknown) {
  const before = cutoff(days, now);
  // Use the same two age clocks as retention. An absent log timestamp is
  // unknown for expiry even if the run itself has a usable end time.
  const rows = sqlite.query(`
    select r.source_id, r.run_id, r.origin_repo as repo, r.last_seq, r.tampered, r.conflict, r.started_at, r.ended_at, r.last_event_at,
      case when r.ended_at is not null and julianday(coalesce(r.last_event_at, r.ended_at)) < julianday(?) then 1 else 0 end as aged,
      case when exists (select 1 from events e where e.source_id = r.source_id and
        (e.run_id = r.run_id or (e.run_id = 'merge-queue-' || r.run_id and e.type = 'merge_queue.observed'))) then 1 else 0 end as has_log,
      case when r.ended_at is not null and julianday(r.last_event_at) < julianday(?) then 1 else 0 end as log_aged
    from runs r where r.org_id = ? and lower(r.origin_repo) in
      (select lower(repo) from team_repos where org_id = ? and team_id = ?)
    order by r.source_id, r.run_id
  `).all(before, before, org, org, team) as PreviewRow[];
  const aged = { runs: rows.filter(r => r.aged).length, logs: rows.filter(r => r.has_log && r.log_aged).length };
  const holds = scopedHolds(inventory, org, team, repos, rows, now);
  const streams = holds && streamSnapshot(sqlite, rows, holds.as_of);
  if (!holds || !streams) return { retirement: null, aged, expiring: null, protected: null, expiring_logs: null, protected_logs: null,
    hold_status: inventory === undefined ? "missing" : "unverified" };
  const candidates = rows.filter(r => !holds.held.has(runKey(r)));
  const expiring = candidates.filter(r => r.aged);
  const logs = candidates.filter(r => r.has_log && r.log_aged);
  const uncertain = candidates.some(r => r.has_log && r.ended_at !== null && !r.last_event_at);
  const policy = getRetention(sqlite, org);
  // Retiring a charge in the current UTC month could restore spending room.
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).getTime();
  const enrolled = sqlite.query("select org_id, detail from actions where kind = 'retention.team_repo' and lower(target) = ?");
  const sameScope = repos.every(repo => (enrolled.all(repo.toLowerCase()) as { org_id: string; detail: string }[]).every(row => {
    try { return row.org_id === org && JSON.parse(row.detail)?.team === team; } catch { return false; }
  }));
  const safe = sameScope && !uncertain && policy.runs === null && policy.events === null &&
    [...expiring, ...logs].every(r => Date.parse(r.started_at) < month && !hasDependencies(sqlite, r));
  const retirement: TeamRetirement | null = safe ? {
    org, team, runs: expiring, logs: logs.filter(r => !r.aged),
    snapshot: createHash("sha256").update(JSON.stringify([rows, holds.as_of, holds.expires_at, [...holds.held].sort(), streams])).digest("hex"),
  } : null;
  return {
    retirement, aged, hold_status: "matched", hold_as_of: holds.as_of, hold_expires_at: holds.expires_at,
    expiring: expiring.length, protected: holds.held.size,
    expiring_logs: uncertain ? null : logs.length,
    protected_logs: rows.filter(r => r.has_log && holds.held.has(runKey(r))).length,
  };
}

/** Only a freshly checked proposal under the caller's write transaction reaches
 * this function. A Change shared with any surviving run would cross the hold
 * boundary during refolding. Never treat such a Change as a deletable unit. */
export function retireTeam(sqlite: Database, plan: TeamRetirement) {
  if ([...plan.runs, ...plan.logs].some(row => hasDependencies(sqlite, row))) throw new Error("Dependent evidence");
  const selected = new Set(plan.runs.map(runKey));
  const affected = changeIdsOf(sqlite, plan.runs);
  if (affected.size) {
    const rest = (sqlite.query("select source_id, run_id from runs").all() as Key[]).filter(row => !selected.has(runKey(row)));
    for (const id of changeIdsOf(sqlite, rest)) if (affected.has(id)) throw new Error("Shared change evidence");
  }
  for (const row of [...plan.runs, ...plan.logs]) {
    if (sqlite.query("select 1 from runs where source_id = ? and run_id = ?").get(row.source_id, "merge-queue-" + row.run_id))
      throw new Error("Ambiguous advisory stream");
  }
  // A whole-run removal and a log-only removal have the same replay boundary.
  // This is inside the administrator's transaction, before any destructive step.
  const mark = sqlite.query(`insert into actions (ts, actor, kind, target, result, detail, org_id)
    values (?, 'service:retention', 'retention.team_retired', ?, 'ok', ?, ?)`);
  const at = new Date().toISOString();
  for (const row of [...plan.runs, ...plan.logs]) {
    for (const stream of [row.run_id, "merge-queue-" + row.run_id]) {
      if (!retiredStream(sqlite, row.source_id, stream))
        mark.run(at, retirementKey(row.source_id, stream), JSON.stringify({ team: plan.team }), plan.org);
    }
  }
  const counts = countFor(sqlite, plan.runs);
  for (const row of plan.logs) counts.events += removeLog(sqlite, row.source_id, row.run_id);
  if (plan.runs.length) dropRuns(sqlite, plan.runs, true);
  return { runs: counts.runs, events: counts.events, logs_only: plan.logs.length };
}

/** True when the events of this finished run would be removed again at once, so a runner that still has the log does not bring it back (server/ingest.ts). */
export function pastRetention(sqlite: Database, org: string | null, lastEventAt: string, now = new Date()): boolean {
  if (!org || hasTeamRetention(sqlite, org)) return false;
  const { runs, events } = getRetention(sqlite, org), days = Math.min(runs ?? Infinity, events ?? Infinity);
  return Number.isFinite(days) && Date.parse(lastEventAt) < now.getTime() - days * DAY_MS;
}

interface Pruned { org: string; kind: RetentionKind; before: string; removed: Record<string, number> }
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
      if ((kind === "runs" || kind === "events") && hasTeamRetention(sqlite, org)) return;
      if (kind === "runs") { // a run still going is left alone, however long it has run
        // A cap or a pool counts this UTC month's spend from these rows, so under one the month's runs stay until it ends.
        const capped = !!sqlite.query("select 1 x from spend_caps where org_id = ? union all select 1 x from team_pools where org_id = ?").get(org, org);
        const month = capped ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString() : "9999-01-01T00:00:00.000Z";
        const keys = doomed(`select source_id, run_id from runs r where org_id = ? and ended_at is not null and julianday(coalesce(last_event_at, ended_at)) < julianday(?) and julianday(started_at) < julianday(?) and ${NOT_ENROLLED}`, org, before, month);
        if (keys.length) { const c = countFor(sqlite, keys); removed = { runs: c.runs, events: c.events }; dropRuns(sqlite, keys); gone = keys; }
      } else if (kind === "events") {
        const keys = doomed(agedLogs, org, before);
        for (const k of keys) removed.events = (removed.events ?? 0) + dropRunEvents(sqlite, k.source_id, k.run_id);
        if (keys.length) removed.logs = keys.length;
      } else if (kind === "audit") {
        removed = {
          actions: drop(`delete from actions where org_id = ? and julianday(ts) < julianday(?) and ${KEPT_ACTIONS}
            and not (${LIVE_LEAVE}) and not (${LIVE_SCOPE}) and not (${OPEN_GOAL}) and not (${OPEN_OWNER}) and not (${WAITING_REPAIR})`, org, before, now.toISOString()),
          audit: drop(`delete from audit where org_id = ? and julianday(ts) < julianday(?) and ${KEPT_AUDIT}`, org, before),
        };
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
