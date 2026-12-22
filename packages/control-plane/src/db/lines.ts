// The stored side of Lines: the two tables of migration 0035 (lines, line_firings), by raw SQL with bound parameters. New file: no module owned a job
// that repeats. Every read takes the caller's organisation: null reads all (the owner), a value holds the query to that organisation's rows.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

export interface LineRow { id: string; org_id: string | null; repo: string; name: string; file: string; spec: string; spec_sha256: string; off: number; off_by: string | null; off_at: string | null; moved_from: string | null; first_read_at: string; read_at: string }
export interface FiringRow { id: string; line_id: string; org_id: string | null; due_at: string; fired_at: string | null; cause: "schedule" | "webhook" | "once"; by: string | null; late: number; state: "fired" | "refused" | "skipped_off"; note: string | null; item_id: string | null; trace_id: string | null; source_id: string | null; run_id: string | null }
export interface FiringRun { source_id: string; run_id: string; verdict: string | null; cost_usd: number | null; ended_at: string | null }

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
export const lineId = (repo: string, name: string): string => sha(`${repo}\n${name}`).slice(0, 16);
export const firingId = (line: string, dueAt: string): string => sha(`${line}\n${dueAt}`).slice(0, 16);
export const traceOfFiring = (line: string, dueAt: string): string => sha(`loki-line|${line}|${dueAt}`).slice(0, 32);

/** The organisation filter every read carries: null holds nothing back, a value (even "") holds the query to rows of exactly that organisation. */
const held = (org: string | null, col = "org_id"): { sql: string; args: string[] } => (org === null ? { sql: "", args: [] } : { sql: ` and ${col} = ?`, args: [org] });

/** Stores what a line file says now. first_read_at is written on insert only and off is never touched. A line whose "when" was changed counts from this read
 *  (off_at), so a new schedule never fires a time that passed before it was written. Returns true when the line is new. */
export function upsertLine(sqlite: Database, l: { repo: string; name: string; org: string | null; file: string; spec: string; sha256: string; moved_from: string | null; at: string }): boolean {
  const id = lineId(l.repo, l.name);
  const had = sqlite.query("select 1 x from lines where id = ?").get(id) !== null;
  sqlite.query(`insert into lines (id, org_id, repo, name, file, spec, spec_sha256, moved_from, first_read_at, read_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(repo, name) do update set off_at = case when off = 0 and json_extract(spec, '$.when') is not json_extract(excluded.spec, '$.when') then excluded.read_at else off_at end, org_id = excluded.org_id, file = excluded.file, spec = excluded.spec, spec_sha256 = excluded.spec_sha256, moved_from = excluded.moved_from, read_at = excluded.read_at`)
    .run(id, l.org, l.repo, l.name, l.file, l.spec, l.sha256, l.moved_from, l.at, l.at);
  return !had;
}

/** Turns a line Off or On. off_at is the time of the last change either way, so a line turned On does not fire the span it was Off for. */
export function setOff(sqlite: Database, id: string, off: boolean, by: string | null, at: string, org: string | null): boolean {
  const h = held(org);
  return sqlite.query(`update lines set off = ?, off_by = ?, off_at = ? where id = ?${h.sql}`).run(off ? 1 : 0, by, at, id, ...h.args).changes === 1;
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

/** The newest due time a schedule fired for (a once or a web call does not move the clock of the schedule). */
export function newestDue(sqlite: Database, lineId: string, org: string | null): string | null {
  const h = held(org);
  return (sqlite.query(`select max(due_at) d from line_firings where line_id = ? and cause = 'schedule'${h.sql}`).get(lineId, ...h.args) as { d: string | null }).d;
}

export function firingsOf(sqlite: Database, lineId: string, org: string | null, limit = 10): FiringRow[] {
  const h = held(org);
  return sqlite.query(`select * from line_firings where line_id = ?${h.sql} order by due_at desc limit ?`).all(lineId, ...h.args, limit) as FiringRow[];
}

export function firingCount(sqlite: Database, lineId: string, org: string | null): number {
  const h = held(org);
  return (sqlite.query(`select count(*) n from line_firings where line_id = ?${h.sql}`).get(lineId, ...h.args) as { n: number }).n;
}

/** How many starts of a line did begin work: what leave.limit counts. */
export function startsOf(sqlite: Database, lineId: string): number {
  return (sqlite.query("select count(*) n from line_firings where line_id = ? and state = 'fired'").get(lineId) as { n: number }).n;
}

/** True when this web call's id was counted already for the line. */
export function webhookSeen(sqlite: Database, lineId: string, by: string): boolean {
  return sqlite.query("select 1 x from line_firings where line_id = ? and cause = 'webhook' and by = ?").get(lineId, by) !== null;
}

/** The run a firing became: the runs row that carries the firing's trace id (the newest when a resume wrote more), else the run its queue item says. */
export function runOfFiring(sqlite: Database, f: Pick<FiringRow, "trace_id" | "item_id" | "source_id" | "run_id">, org: string | null): FiringRun | null {
  const h = held(org);
  if (f.trace_id) {
    const r = sqlite.query(`select source_id, run_id, verdict, cost_usd, ended_at from runs where trace_id = ?${h.sql} order by started_at desc limit 1`).get(f.trace_id, ...h.args) as FiringRun | null;
    if (r) return r;
  }
  if (f.source_id && f.run_id) return (sqlite.query(`select source_id, run_id, verdict, cost_usd, ended_at from runs where source_id = ? and run_id = ?${h.sql}`).get(f.source_id, f.run_id, ...h.args) as FiringRun | null) ?? null;
  return null;
}

/** The last runs of a line that ended and have a measured cost, newest first. */
export function costedRuns(sqlite: Database, lineId: string, org: string | null, limit = 10): number[] {
  const h = held(org, "f.org_id");
  return (sqlite.query(`select r.cost_usd c from line_firings f join runs r on r.trace_id = f.trace_id where f.line_id = ?${h.sql} and r.ended_at is not null and r.cost_usd is not null order by f.due_at desc limit ?`).all(lineId, ...h.args, limit) as { c: number }[]).map((x) => x.c);
}

/** The cost of every run of a line that has one: the sum and how many runs had one. */
export function usdOf(sqlite: Database, lineId: string, org: string | null): { sum: number; n: number } {
  const h = held(org, "f.org_id");
  const r = sqlite.query(`select coalesce(sum(r.cost_usd), 0) s, count(r.cost_usd) n from line_firings f join runs r on r.trace_id = f.trace_id where f.line_id = ?${h.sql}`).get(lineId, ...h.args) as { s: number; n: number };
  return { sum: r.s, n: r.n };
}
