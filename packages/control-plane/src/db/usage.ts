// What runs spent, added up in the store: the columns every metering figure is made of, and the calendar periods. New file: routes/cost.ts serves the figures
// and db/caps.ts holds a month's against a cap, and the command line, which sets caps, must not load the routes.
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "./migrate.ts";
import { runs } from "./schema.ts";

export const USAGE_COLS = {
  runs: sql<number>`count(*)`,
  unpriced: sql<number>`coalesce(sum(case when ${runs.costUsd} is null then 1 else 0 end), 0)`,
  pricedMicros: sql<number>`coalesce(sum(case when ${runs.costUsd} is not null then cast(round(${runs.costUsd} * 1000000) as integer) else 0 end), 0)`,
  partialMicros: sql<number>`coalesce(sum(case when ${runs.costUsd} is null then cast(round(${runs.partialUsd} * 1000000) as integer) else 0 end), 0)`,
  input: sql<number>`coalesce(sum(${runs.inputTokens}), 0)`, output: sql<number>`coalesce(sum(${runs.outputTokens}), 0)`,
  cacheRead: sql<number>`coalesce(sum(${runs.cacheReadTokens}), 0)`, cacheCreation: sql<number>`coalesce(sum(${runs.cacheCreationTokens}), 0)`,
  sessions: sql<number>`coalesce(sum(${runs.totalSessions}), 0)`, measured: sql<number>`coalesce(sum(${runs.measuredSessions}), 0)`,
  // runs whose run.started (seq 0 of the signed log; the outer columns are written qualified, since drizzle leaves them bare and they would bind to e) says the start was allowed with LOKI_BUDGET_OFFLINE=1 and no usage read
  unmetered: sql<number>`coalesce(sum(case when exists (select 1 from events e where e.source_id = "runs"."source_id" and e.run_id = "runs"."run_id" and e.seq = 0 and e.type = 'run.started' and json_extract(case when json_valid(e.data) then e.data end, '$.budget') = 'unmetered') then 1 else 0 end), 0)`,
};
export type UsageAgg = { runs: number; unpriced: number; pricedMicros: number; partialMicros: number; input: number; output: number; cacheRead: number; cacheCreation: number; sessions: number; measured: number; unmetered: number };
export const ZERO: UsageAgg = { runs: 0, unpriced: 0, pricedMicros: 0, partialMicros: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, sessions: 0, measured: 0, unmetered: 0 };
export const usageOf = (db: Db, where: SQL): UsageAgg => db.select(USAGE_COLS).from(runs).where(where).get() ?? ZERO;

/** The UTC calendar period (day, week from Monday, month) holding `at`; the same windows src/policies/engine.js periodWindow uses. */
export function meterPeriod(period: string, at: number): { since: string; until: string } | null {
  const d = new Date(at), y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate(), back = (d.getUTCDay() + 6) % 7;
  const w = period === "day" ? [Date.UTC(y, m, day), Date.UTC(y, m, day + 1)] : period === "week" ? [Date.UTC(y, m, day - back), Date.UTC(y, m, day - back + 7)] : period === "month" ? [Date.UTC(y, m, 1), Date.UTC(y, m + 1, 1)] : null;
  return w ? { since: new Date(w[0]!).toISOString(), until: new Date(w[1]!).toISOString() } : null;
}
