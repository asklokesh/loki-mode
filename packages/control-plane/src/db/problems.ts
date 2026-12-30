// The stored side of what an app's alerts name (table app_problems of migration 0036), by raw SQL with bound parameters. New file: db/lines.ts owns firings and
// nothing owned a problem that many alerts group into. One row for each job and problem key: however often the alert fires, it is one piece of work. Every read
// and write carries the caller's organisation: null holds nothing back (the owner), a value holds the query to rows of exactly that organisation.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

export type ProblemState = "watching" | "fix_proposed" | "live" | "stopped" | "still_happening" | "cannot_tell";
export interface ProblemRow { id: string; org_id: string | null; line_id: string; key: string; title: string; first_at: string; last_at: string; times: number; firing_id: string | null; live_at: string | null; count_before: number | null; count_after: number | null; since_live: number; checked_at: string | null; state: ProblemState; note: string | null }

export const problemId = (lineId: string, key: string): string => createHash("sha256").update(`${lineId}\n${key}`).digest("hex").slice(0, 16);
const held = (org: string | null): { sql: string; args: string[] } => (org === null ? { sql: "", args: [] } : { sql: " and org_id = ?", args: [org] });

/** One more arrival of a problem. fresh: the row is new, or it was stopped and starts again with times 1, so a piece of work is due; false: the arrival is only counted
 *  (times, last_at, and since_live when a fix is live). Written in one transaction, so two arrivals at once make one fresh row. */
export function noteAlert(sqlite: Database, a: { line_id: string; org: string | null; key: string; title: string; at: string }): { row: ProblemRow; fresh: boolean } {
  const id = problemId(a.line_id, a.key);
  const run = sqlite.transaction((): boolean => {
    const was = sqlite.query("select state from app_problems where id = ?").get(id) as { state: ProblemState } | null;
    if (!was) {
      sqlite.query("insert into app_problems (id, org_id, line_id, key, title, first_at, last_at, times, state) values (?, ?, ?, ?, ?, ?, ?, 1, 'watching')").run(id, a.org, a.line_id, a.key, a.title, a.at, a.at);
      return true;
    }
    if (was.state === "stopped") {
      sqlite.query("update app_problems set org_id = ?, title = ?, first_at = ?, last_at = ?, times = 1, firing_id = null, live_at = null, count_before = null, count_after = null, since_live = 0, checked_at = null, state = 'watching', note = null where id = ?").run(a.org, a.title, a.at, a.at, id);
      return true;
    }
    sqlite.query("update app_problems set times = times + 1, last_at = ?, since_live = since_live + case when live_at is null then 0 else 1 end where id = ?").run(a.at, id);
    return false;
  });
  const fresh = run();
  return { row: sqlite.query("select * from app_problems where id = ?").get(id) as ProblemRow, fresh };
}

/** The piece of work that stands for a problem. */
export function setFiring(sqlite: Database, id: string, firing: string, org: string | null): boolean {
  const h = held(org);
  return sqlite.query(`update app_problems set firing_id = ? where id = ?${h.sql}`).run(firing, id, ...h.args).changes === 1;
}

/** A first arrival whose work did not start (the job is off, stopped, or the start was refused) leaves nothing behind, so the next alert may start it. */
export function dropFresh(sqlite: Database, id: string, org: string | null): void {
  const h = held(org);
  sqlite.query(`delete from app_problems where id = ? and firing_id is null and times = 1${h.sql}`).run(id, ...h.args);
}

export function problemsOf(sqlite: Database, lineId: string, org: string | null): ProblemRow[] {
  const h = held(org);
  return sqlite.query(`select * from app_problems where line_id = ?${h.sql} order by last_at desc, id`).all(lineId, ...h.args) as ProblemRow[];
}

export function getProblem(sqlite: Database, id: string, org: string | null): ProblemRow | null {
  const h = held(org);
  return (sqlite.query(`select * from app_problems where id = ?${h.sql}`).get(id, ...h.args) as ProblemRow | null) ?? null;
}

/** What the closing check found: the state, the moment the fix went live, the counts read, and when it was looked at. Only the fields given change. */
export function setClosing(sqlite: Database, id: string, p: { state: ProblemState; live_at?: string | null; count_before?: number | null; count_after?: number | null; checked_at?: string | null; note?: string | null }, org: string | null, expected?: { firing: string | null; first_at: string; last_at?: string }): boolean {
  const sets = ["state = ?"], args: (string | number | null)[] = [p.state];
  for (const k of ["live_at", "count_before", "count_after", "checked_at", "note"] as const) if (p[k] !== undefined) { sets.push(`${k} = ?`); args.push(p[k] ?? null); }
  const h = held(org);
  const fence = expected ? ` and firing_id is ? and first_at = ? and org_id is ?${expected.last_at ? " and last_at = ?" : ""}` : "";
  return sqlite.query(`update app_problems set ${sets.join(", ")} where id = ?${h.sql}${fence}`).run(...args, id, ...h.args, ...(expected ? [expected.firing, expected.first_at, org, ...(expected.last_at ? [expected.last_at] : [])] : [])).changes === 1;
}
