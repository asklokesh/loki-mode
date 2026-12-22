// The shapes the numbers are made from. Pure data: no database and no fetch lives under loki-ts/src/measures.
export type MeasureId = "delivered" | "standing_known" | "standing" | "taken_back" | "too_early" | "pr_not_read" | "finished_no_pr" | "waiting" | "not_now" | "not_delivered" | "time_to_delivered" | "spent" | "unpriced" | "sessions" | "running" | "lost" | "deploys" | "rollbacks" | "deploys_held";
export interface Period { from: string; to: string }
export interface Scope { org?: string; team?: string; repo?: string; model?: string; person?: string; cause?: string; wait?: string }
export type Whose = "the task" | "the setup" | "the change" | "a person" | "Loki" | "not known";
export interface Try { source_id: string; run_id: string; n: number; started_at: string | null; ended_at: string | null; last_heard_at: string | null; state: "running" | "waiting" | "paused" | "lost" | "ended"; label: string; model: string | null; person: string | null; usd: number | null; partial_usd: number; agent_sessions: number; trace_id: string | null; cause: string | null; whose: Whose | null }
export interface Pr { url: string; state: "open" | "merged" | "closed" | null; merged_at: string | null; reverted: boolean | null; stayed: boolean | null; checked_at: string | null } // state null = not read
export interface Piece { id: string; title: string; org: string | null; teams: string[]; repo: string | null; asked_at: string | null; goal_id: string | null; tries: Try[]; pr: Pr | null; waiting: { on: "answer" | "review" | "decide" | "start_again" | "next_step" | "check" | "paused" | "held" | "unknown"; since: string | null; why: string } | null; /** set when Loki comes back to it by itself (its queue item is not now, or in the queue again) */ later?: { since: string | null; why: string } | null; /** a part of a long goal that has not ended: its newest try is not the end of the work */ goes_on?: boolean; /** set by a model or person scope: the newest try is another's, so how the work stands is counted there */ elsewhere?: boolean } // tries oldest first; a goal's own row has none
export interface Deploy { id: string; piece_id: string | null; org: string | null; repo: string | null; env: string | null; at: string; status: "live" | "taken_back" | "held" | "failed" }
export interface Facts { now: string; pieces: Piece[]; deploys: Deploy[]; read_at: { runs: string; prs: string | null }; late: { what: string; last: string }[]; removed_runs: number; /** id to the name people gave it */ names?: { orgs: Record<string, string>; teams: Record<string, string> } }
export interface Row { kind: "work" | "session" | "deploy"; id: string; piece_id: string | null; title: string; org: string | null; repo: string | null; result: string; tries: number; n: number | null; usd: number | null; priced: boolean; at: string | null; source_id: string | null; run_id: string | null; trace_id: string | null; pr_url: string | null; ms: number | null }
export interface Measure { id: MeasureId; name: string; say: string; event: string; rule: string; unmeasured: string; kind: Row["kind"]; now: boolean; unit: "count" | "usd" | "ms"; rows(f: Facts, s: Scope, p: Period): Row[] }
export interface Figure { id: MeasureId; name: string; value: number | null; n: number; of: number | null; text: string; note: string; change: string | null; rows: string; unmeasured: string | null }

/** The last n days as every reader means them (the page, the API with no dates, loki metrics): whole UTC days, today's included, so they name the same period and the
 *  question does not change all day. */
export function lastDays(n: number, now: number): Period {
  const day = 86_400_000, end = Math.floor(now / day) * day + day;
  return { from: new Date(end - n * day).toISOString(), to: new Date(end).toISOString() };
}
