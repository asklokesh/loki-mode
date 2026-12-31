// Records the Hub cannot read. New file: schema.ts describes the tables and migrate.ts opens the store; no db module owns what happens to a damaged cell.
// A damaged row never takes a page down and is never counted as passed: a damaged cell reads as UNREADABLE, the piece of work that holds it is left out of
// the lists and counted in a sentence, and a label of success on it is lowered to NOT_PROVEN. Nothing is deleted.
import { fromAhead } from "./reads.ts";
import { Database } from "bun:sqlite";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** What a JSON cell that cannot be read comes back as: an object with no fields a reader looks for. */
export const UNREADABLE: Readonly<Record<string, unknown>> = Object.freeze({ loki_unreadable: true });
let seen = 0; // cells that read as damaged since this process began: a new one makes the next look read the store again

/** The cell as JSON, or UNREADABLE; asObject: anything but an object is damage too (an event's data). */
export function readCell(text: unknown, asObject: boolean): unknown {
  try {
    const v = JSON.parse(String(text)) as unknown;
    if (!asObject || (v !== null && typeof v === "object" && !Array.isArray(v))) return v;
  } catch { /* damaged */ }
  seen++;
  return UNREADABLE;
}

export const runKeyOf = (source: string, run: string): string => `${source}/${run}`; // a source id has no slash
export const WHY_UNREADABLE = "sealed VERIFIED; a record of it in the Hub's database could not be read";
const SUCCESS = "('VERIFIED', 'ALREADY_SATISFIED')";
const looked = new WeakMap<object, { at: number; version: number; seen: number; runs: Set<string>; audit: number }>();

/** The damaged runs and audit entries of a store. Looked for again when another program wrote the file, when a reader met a damaged cell, and once a minute. */
function look(sqlite: Database): { runs: Set<string>; audit: number } {
  const lite = sqlite instanceof Database;
  const version = lite ? (sqlite.query("pragma data_version").get() as { data_version: number }).data_version : 0;
  const had = looked.get(sqlite), age = had ? Date.now() - had.at : 0; // below 0: the clock was set back, so the mark says nothing
  if (had && had.version === version && had.seen === seen && age >= 0 && age < (lite ? 60_000 : 30_000)) return had;
  const notObject = lite ? "case when json_valid(data) then json_type(data) != 'object' else 1 end" : "coalesce(json_typeof(loki_json(data)), '') <> 'object'";
  const notJson = (col: string): string => (lite ? `not json_valid(${col})` : `loki_json(${col}) is null`);
  const rows = sqlite.query(`select distinct source_id s, run_id r from events where ${notObject}
    union select source_id s, run_id r from runs where integrity_reasons is not null and ${notJson("integrity_reasons")}`).all() as { s: string; r: string }[];
  const audit = Number((sqlite.query(`select count(*) n from audit where ${notJson("detail")}`).get() as { n: number }).n);
  const now = { at: Date.now(), version, seen, runs: new Set(rows.map((x) => runKeyOf(x.s, x.r))), audit };
  looked.set(sqlite, now);
  if (rows.length) lower(sqlite, rows);
  return now;
}

/** A success label never stands on a damaged record: it is lowered where lists, counts and filters read it. */
function lower(sqlite: Database, rows: { s: string; r: string }[]): void {
  try {
    for (const { s, r } of rows) {
      sqlite.query(`update runs set verdict = 'NOT_PROVEN', reread = ? where source_id = ? and run_id = ? and verdict in ${SUCCESS}`).run(WHY_UNREADABLE, s, r);
      sqlite.query(`update changes set verdict = 'NOT_PROVEN' where last_source_id = ? and last_run_id = ? and verdict in ${SUCCESS}`).run(s, r);
      sqlite.query("update work_index set proof_label = 'not_proven' where proof_label in ('verified', 'tested') and id in (select work_id from work_runs where source_id = ? and run_id = ?)").run(s, r);
    }
  } catch (e) { process.stderr.write(`loki control: a label on a damaged record could not be lowered (${(e as Error).message.split("\n")[0]}). The record is still left out of the lists.\n`); }
}

export const damagedRuns = (sqlite: Database): ReadonlySet<string> => fromAhead(sqlite, "damaged", () => look(sqlite).runs);
export const damagedAudit = (sqlite: Database): number => look(sqlite).audit;
/** The work ids that hold a damaged run: a piece of work with one unreadable attempt is left out whole, so an older attempt never stands for it. */
export function damagedWork(sqlite: Database): ReadonlySet<string> {
  const out = new Set<string>();
  for (const key of damagedRuns(sqlite)) {
    const s = key.slice(0, key.indexOf("/")), r = key.slice(s.length + 1);
    const w = sqlite.query("select work_id w from work_runs where source_id = ? and run_id = ?").get(s, r) as { w: string } | null;
    out.add(w?.w ?? key);
  }
  return out;
}
/** The condition that leaves damaged runs out of a list; undefined when there are none. */
export function readableRuns(sqlite: Database, source: SQLWrapper, run: SQLWrapper): SQL | undefined {
  const keys = [...damagedRuns(sqlite)];
  return keys.length ? sql`${source} || '/' || ${run} not in (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})` : undefined;
}
/** The sentence a person reads; null when everything reads. */
export function unreadableSentence(work: number, audit: number): string | null {
  const parts = [
    work ? `${work} ${work === 1 ? "piece of work" : "pieces of work"} could not be read and ${work === 1 ? "is" : "are"} left out of the lists.` : "",
    audit ? `${audit} ${audit === 1 ? "entry" : "entries"} of the audit record could not be read.` : "",
  ].filter(Boolean);
  return parts.length ? `${parts.join(" ")} Nothing was deleted. To see ${work + audit === 1 ? "it" : "them"} again, restore the Hub's database from a copy.` : null;
}
