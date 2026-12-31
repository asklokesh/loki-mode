// The stored side of recurring jobs (lines in the code): the two tables of migration 0035 (lines, line_firings), by raw SQL with bound parameters. New file: no module owned a job
// that repeats. Every read takes the caller's organisation: null reads all (the owner), a value holds the query to that organisation's rows.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

export interface LineRow { id: string; org_id: string | null; repo: string; name: string; file: string; spec: string; spec_sha256: string; off: number; off_by: string | null; off_at: string | null; /** the version of the file a person said yes to, and who: nothing else ever starts */ approved_sha256: string | null; approved_by: string | null; approved_at: string | null; moved_from: string | null; first_read_at: string; read_at: string }
export interface FiringRow { id: string; line_id: string; org_id: string | null; due_at: string; fired_at: string | null; cause: "schedule" | "webhook" | "once"; by: string | null; late: number; /** starting: the row is written and the start has not answered yet */ state: "starting" | "fired" | "refused" | "skipped_off"; note: string | null; item_id: string | null; trace_id: string | null; source_id: string | null; run_id: string | null }
/** cost_usd is null when no session reported a price. */
export interface FiringRun { source_id: string; run_id: string; verdict: string | null; tampered: number; attested: number; sig_checked: number; reread: string | null; cost_usd: number | null; ended_at: string | null }

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
export const lineId = (repo: string, name: string): string => sha(`${repo}\n${name}`).slice(0, 16);
export const firingId = (line: string, dueAt: string): string => sha(`${line}\n${dueAt}`).slice(0, 16);
export const traceOfFiring = (line: string, dueAt: string): string => sha(`loki-line|${line}|${dueAt}`).slice(0, 32);

/** The organisation filter every read carries: null holds nothing back, a value (even "") holds the query to rows of exactly that organisation. */
const held = (org: string | null, col = "org_id"): { sql: string; args: string[] } => (org === null ? { sql: "", args: [] } : { sql: ` and ${col} = ?`, args: [org] });

/** Stores what a job file says now. first_read_at is written on insert only, and neither off nor the yes of a person is touched. A job moved from an old
 *  schedule is off from its first row on. */
export function upsertLine(sqlite: Database, l: { repo: string; name: string; org: string | null; file: string; spec: string; sha256: string; moved_from: string | null; at: string }): void {
  sqlite.query(`insert into lines (id, org_id, repo, name, file, spec, spec_sha256, off, moved_from, first_read_at, read_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(repo, name) do update set org_id = excluded.org_id, file = excluded.file, spec = excluded.spec, spec_sha256 = excluded.spec_sha256, moved_from = excluded.moved_from, read_at = excluded.read_at`)
    .run(lineId(l.repo, l.name), l.org, l.repo, l.name, l.file, l.spec, l.sha256, l.moved_from ? 1 : 0, l.moved_from, l.at, l.at);
}

/** Turns a job off. off_at is the time of the last change either way, so a job turned on does not fire the span it was off for. */
export function turnOff(sqlite: Database, id: string, by: string, at: string, org: string | null): boolean {
  const h = held(org);
  return sqlite.query(`update lines set off = 1, off_by = ?, off_at = ? where id = ?${h.sql}`).run(by, at, id, ...h.args).changes === 1;
}
/** Turns a job on: a person's yes to this one version of its file. */
export function turnOn(sqlite: Database, id: string, sha256: string, by: string, at: string, org: string | null): boolean {
  const h = held(org);
  return sqlite.query(`update lines set off = 0, off_by = null, off_at = ?, approved_sha256 = ?, approved_by = ?, approved_at = ? where id = ?${h.sql}`).run(at, sha256, by, at, id, ...h.args).changes === 1;
}
/** True when nobody has decided about this version of the file: it is neither the one a person said yes to, nor of a job a person left off. */
export const undecided = (l: LineRow, sha256: string): boolean => l.approved_sha256 !== sha256 && !(l.off === 1 && l.off_by !== null);

/** A clock that was wrong once leaves times that are not here yet. They would hold every start back until then, so they are brought to now. */
export function mendTimes(sqlite: Database, now: string): void {
  sqlite.query("update lines set first_read_at = ? where first_read_at > ?").run(now, now);
  sqlite.query("update lines set off_at = ? where off_at > ?").run(now, now);
}
/** Starts this Hub or another one wrote down before `before` and never finished: the process ended in between. One that became a run did start. */
export function mendStarts(sqlite: Database, before: string): void {
  sqlite.query("update line_firings set state = 'fired' where state = 'starting' and trace_id in (select trace_id from runs)").run();
  sqlite.query("update line_firings set state = 'refused', note = 'The Hub was stopped while it was starting this.' where state = 'starting' and fired_at < ?").run(before);
}

export function getLine(sqlite: Database, id: string, org: string | null): LineRow | null {
  const h = held(org);
  return (sqlite.query(`select * from lines where id = ?${h.sql}`).get(id, ...h.args) as LineRow | null) ?? null;
}

export function listLines(sqlite: Database, org: string | null): LineRow[] {
  const h = held(org);
  return sqlite.query(`select * from lines where 1 = 1${h.sql} order by repo, name`).all(...h.args) as LineRow[];
}

/** One firing, once: the unique row of line and due time. True only for the process whose insert changed a row. */
export function insertFiring(sqlite: Database, f: { line_id: string; org: string | null; due_at: string; fired_at: string; cause: FiringRow["cause"]; by: string | null; late: boolean; state: FiringRow["state"]; note: string | null; trace_id: string | null }): boolean {
  return sqlite.query(`insert or ignore into line_firings (id, line_id, org_id, due_at, fired_at, cause, by, late, state, note, trace_id) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(firingId(f.line_id, f.due_at), f.line_id, f.org, f.due_at, f.fired_at, f.cause, f.by, f.late ? 1 : 0, f.state, f.note, f.trace_id).changes === 1;
}

/** What happened to the start, written after the row that guards the due time. */
export function updateFiring(sqlite: Database, id: string, p: { state?: FiringRow["state"]; note?: string | null; item_id?: string | null; source_id?: string | null; run_id?: string | null; trace_id?: string }): void {
  const sets: string[] = [], args: (string | null)[] = [];
  for (const k of ["state", "note", "item_id", "source_id", "run_id", "trace_id"] as const) if (p[k] !== undefined) { sets.push(`${k} = ?`); args.push(p[k] ?? null); }
  if (sets.length) sqlite.query(`update line_firings set ${sets.join(", ")} where id = ?`).run(...args, id);
}

/** The newest due time up to now a schedule fired for (a once or a web call does not move the clock of the schedule). */
export function newestDue(sqlite: Database, lineId: string, org: string | null, now: Date): string | null {
  const h = held(org);
  return (sqlite.query(`select max(due_at) d from line_firings where line_id = ? and cause = 'schedule' and due_at <= ?${h.sql}`).get(lineId, now.toISOString().replace(/\.\d{3}Z$/, "Z"), ...h.args) as { d: string | null }).d;
}

export function firingsOf(sqlite: Database, lineId: string, org: string | null, limit = 10): FiringRow[] {
  const h = held(org);
  return sqlite.query(`select * from line_firings where line_id = ?${h.sql} order by due_at desc limit ?`).all(lineId, ...h.args, limit) as FiringRow[];
}

/** How many starts of a line did begin work: what leave.limit counts and what the page calls runs. */
export function startsOf(sqlite: Database, lineId: string): number {
  return (sqlite.query("select count(*) n from line_firings where line_id = ? and state in ('starting', 'fired')").get(lineId) as { n: number }).n;
}

/** True when this web call's id started work already for the line. One that was refused did not: sent again, it is tried again. */
export function webhookSeen(sqlite: Database, lineId: string, by: string): boolean {
  return sqlite.query("select 1 x from line_firings where line_id = ? and cause = 'webhook' and state <> 'refused' and by = ?").get(lineId, by) !== null;
}

/** The run a firing became: the runs row that carries the firing's trace id (the newest when a resume wrote more), else the run its queue item says. */
export function runOfFiring(sqlite: Database, f: Pick<FiringRow, "trace_id" | "item_id" | "source_id" | "run_id">, org: string | null): FiringRun | null {
  const h = held(org);
  if (f.trace_id) {
    const r = sqlite.query(`select source_id, run_id, verdict, tampered, attested, sig_checked, reread, case when measured_sessions > 0 then cost_usd end cost_usd, ended_at from runs where trace_id = ?${h.sql} order by started_at desc limit 1`).get(f.trace_id, ...h.args) as FiringRun | null;
    if (r) return r;
  }
  if (f.source_id && f.run_id) return (sqlite.query(`select source_id, run_id, verdict, tampered, attested, sig_checked, reread, case when measured_sessions > 0 then cost_usd end cost_usd, ended_at from runs where source_id = ? and run_id = ?${h.sql}`).get(f.source_id, f.run_id, ...h.args) as FiringRun | null) ?? null;
  return null;
}

/** Every start of a line with each run it led to: its cost when measured, and how its pull request ended. accepted_elsewhere: another attempt of the same
 *  change was merged. A start with no run read here comes back with nulls, which is not known. */
export function startValuesOf(sqlite: Database, lineId: string, org: string | null): { cost_usd: number | null; ended_at: string | null; verdict: string | null; tampered: number | null; pr_url: string | null; pr_state: string | null; accepted_elsewhere: number }[] {
  const h = held(org, "f.org_id"), hr = held(org, "r.org_id");
  const rows = sqlite.query(`select r.source_id, r.run_id, case when r.measured_sessions > 0 then r.cost_usd end cost_usd, r.ended_at, r.verdict, r.tampered, r.pr_url, p.state pr_state,
      case when exists (select 1 from runs o join pr_state q on q.pr_url = o.pr_url where r.change_id is not null and o.change_id = r.change_id and coalesce(o.org_id, '') = coalesce(r.org_id, '') and q.state = 'merged') then 1 else 0 end accepted_elsewhere
    from line_firings f left join runs r on (r.trace_id = f.trace_id or (r.source_id = f.source_id and r.run_id = f.run_id)) ${hr.sql}
      left join pr_state p on p.pr_url = r.pr_url
    where f.line_id = ? and f.state in ('starting', 'fired')${h.sql}`).all(...hr.args, lineId, ...h.args) as (ReturnType<typeof startValuesOf>[number] & { source_id: string | null; run_id: string | null })[];
  // firings that joined the same queued work share its run: it, and its cost, count once
  const seen = new Set<string>();
  return rows.filter((r) => { if (r.run_id === null) return true; const k = JSON.stringify([r.source_id, r.run_id]); return !seen.has(k) && !!seen.add(k); });
}

/** A run's cost counts when at least one of its sessions reported a price: with none, the 0 that is stored says nothing. */
const PRICED = "r.cost_usd is not null and r.measured_sessions > 0";
/** The last runs of a line that ended and have a measured cost, newest first. */
export function costedRuns(sqlite: Database, lineId: string, org: string | null, limit = 10): number[] {
  const h = held(org, "f.org_id");
  return (sqlite.query(`select r.cost_usd c from line_firings f join runs r on r.trace_id = f.trace_id where f.line_id = ?${h.sql} and r.ended_at is not null and ${PRICED} group by r.source_id, r.run_id, r.cost_usd order by max(f.due_at) desc limit ?`).all(lineId, ...h.args, limit) as { c: number }[]).map((x) => x.c);
}

/** The cost of every run of a line that has one: the sum and how many runs had one. */
export function usdOf(sqlite: Database, lineId: string, org: string | null): { sum: number; n: number } {
  const h = held(org, "f.org_id");
  // over runs, not firings: several firings can share one run's trace
  const r = sqlite.query(`select coalesce(sum(r.cost_usd), 0) s, count(*) n from runs r where ${PRICED} and r.trace_id in (select f.trace_id from line_firings f where f.line_id = ?${h.sql})`).get(lineId, ...h.args) as { s: number; n: number };
  return { sum: r.s, n: r.n };
}
