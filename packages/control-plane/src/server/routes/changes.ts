// A1 CHANGE GRAPH: GET /v1/changes and GET /v1/changes/:id. Read-only, served wherever the runs routes are (ctx.app: every bind, bearer-gated
// by tokenGuard when a token is set). New file: no route file owned changes. PR state is joined from the pr_state cache when read, never stored.
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "../../db/migrate.ts";
import { changes, prState, runs } from "../../db/schema.ts";
import { askedView } from "../auth.ts";
import { within, type View } from "../../db/company.ts";
import { changeFacts, type ChangeFact } from "../changes.ts";
import { parseRun, runFilterQuery, runFilterSql } from "../runs.ts";
import { readRunnerBaseId } from "../../../../../loki-ts/src/e10ext/runner_report.ts";
import type { RouteCtx } from "./index.ts";

type ChangeRow = typeof changes.$inferSelect;
const prStates = (db: Db, urls: (string | null)[]): Map<string, { state: string; merged_at: string | null; checked_at: string }> => {
  const want = [...new Set(urls.filter((u): u is string => !!u))];
  if (want.length === 0) return new Map();
  return new Map(db.select().from(prState).where(inArray(prState.prUrl, want)).all().map((p) => [p.prUrl, { state: p.state, merged_at: p.mergedAt, checked_at: p.checkedAt }]));
};

export const parseChange = (r: ChangeRow, pr: ReturnType<typeof prStates>) => ({
  change_id: r.changeId, request_ref: r.requestRef, repo: r.repo, status: r.status, pr_url: r.prUrl, pr_state: r.prUrl ? (pr.get(r.prUrl) ?? null) : null,
  verdict: r.verdict, last_run: r.lastRunId && r.lastSourceId ? { source_id: r.lastSourceId, run_id: r.lastRunId } : null, run_count: r.runCount, tampered: r.tampered === 1,
  cost_usd: r.costUsd, partial_usd: r.partialUsd, measured_sessions: r.measuredSessions, total_sessions: r.totalSessions,
  input_tokens: r.inputTokens, output_tokens: r.outputTokens, cache_read_tokens: r.cacheReadTokens, cache_creation_tokens: r.cacheCreationTokens,
  decision_count: r.decisionCount, approval_count: r.approvalCount,
  deploy: r.deployStatus ? { status: r.deployStatus, environment: r.deployEnv, at: r.deployAt } : null,
  first_seen: r.firstSeen, last_seen: r.lastSeen,
});

export interface ChangeQuery { repo?: string; status?: string; since?: string; until?: string; limit?: number; cursor?: string; runner?: string; actor?: string; model?: string; /** tenancy: only Changes the caller may read */ view?: View } // HUB FILTERS R2: runner, actor, model
/** HUB FILTERS R2: a Change matches a runner, person or model filter when one of its runs does (runs.ts runFilterSql, the run list's own rule). */
function changeRunsMatch(q: ChangeQuery) {
  const w = runFilterSql({ ...(q.runner ? { runner: q.runner, localId: readRunnerBaseId(process.env) } : {}), ...(q.actor ? { actor: q.actor } : {}), ...(q.model ? { model: q.model } : {}) });
  return w ? sql`exists (select 1 from ${runs} where ${runs.changeId} = ${changes.changeId} and ${w})` : undefined;
}
/** A Change of theirs with no run they may not read: one with a run of another organisation (two forks, one issue) adds up both, so neither is shown it. */
const onlyOf = (v: View) => and(within(v, changes.orgId, changes.repo), sql`not exists (select 1 from ${runs} where ${runs.changeId} = ${changes.changeId} and (${runs.orgId} is null or not (${within(v, runs.orgId, runs.originRepo)}) or ${v.repos === null ? sql`1 = 0` : sql`${runs.originRepo} is null`}))`);
export function listChanges(db: Db, q: ChangeQuery) {
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.floor(q.limit!) : 50, 1), 200); // review N1: a fraction or junk never reaches SQL
  const offset = Math.min(Math.max(Number.parseInt(q.cursor ?? "0", 10) || 0, 0), 1_000_000_000); // opaque offset, as GET /v1/runs; clamped so SQLite never sees an out-of-range integer
  // a Change with a run of another organisation (two forks, one issue) adds up both, so neither is shown it, as changeDetail
  const own = q.view ? onlyOf(q.view) : undefined;
  const where = and(own, q.repo ? eq(changes.repo, q.repo) : undefined, q.status ? eq(changes.status, q.status) : undefined,
    q.since ? gte(changes.lastSeen, q.since) : undefined, q.until ? lt(changes.lastSeen, q.until) : undefined, changeRunsMatch(q));
  const total = db.select({ n: sql<number>`count(*)` }).from(changes).where(where).get()?.n ?? 0;
  const rows = db.select().from(changes).where(where).orderBy(desc(changes.lastSeen), asc(changes.changeId)).limit(limit).offset(offset).all();
  const pr = prStates(db, rows.map((r) => r.prUrl));
  return { changes: rows.map((r) => parseChange(r, pr)), total, next_cursor: offset + rows.length < total ? String(offset + rows.length) : null };
}

const factOut = (f: ChangeFact) => ({ ts: f.ts, source_id: f.source_id, run_id: f.run_id, seq: f.seq, from_stream: f.from_stream, counted: f.counted, in_signed_log: f.in_signed_log, source: f.source, signed: f.signed, not_counted_reason: f.not_counted_reason, data: f.data });
/** The Change with its runs (oldest first) and every change event that names it. decision_count, approval_count, deploy and the links count only
 *  events in a signed, untampered run log (in_signed_log true). Every other change event (an unsigned or running run, a line after the seal, a change
 *  stream) is listed with counted false and summed in the unsigned_* counts. C2: a deploy.recorded in a change stream whose data signature verifies
 *  (source performed:loki) counts, with in_signed_log false and signed true; each fact carries source and signed. Nothing may gate a decision, a merge or a deploy on the unsigned_* numbers
 *  or on an event with counted false: anyone who can reach ingest can write one. Null when the Change is unknown. */
export const DETAIL_RUNS = 200;
/** view (tenancy): the Change must be the caller's to read and hold no run that is not, else it is unknown to them. */
export function changeDetail(db: Db, asked: string, view?: View) {
  // A saved link from before a run was joined to its issue's Change names the run: it opens the Change the run is in now.
  const id = db.select().from(changes).where(eq(changes.changeId, asked)).get() ? asked : (db.select({ c: runs.changeId }).from(runs).where(eq(runs.runId, asked)).limit(1).get()?.c ?? asked);
  const r = db.select().from(changes).where(eq(changes.changeId, id)).get();
  if (!r) return null;
  if (view && !db.select({ c: changes.changeId }).from(changes).where(and(eq(changes.changeId, id), onlyOf(view))).get()) return null;
  const facts = changeFacts(db, id), of = (t: string) => facts.filter((f) => f.type === t).map(factOut);
  // review M1: the newest DETAIL_RUNS runs only (oldest first); run_count has the total and runs_truncated says when some are left out
  const newest = db.select().from(runs).where(eq(runs.changeId, id)).orderBy(desc(sql`coalesce(${runs.startedAt}, '')`), desc(runs.runId)).limit(DETAIL_RUNS).all().reverse();
  return {
    ...parseChange(r, prStates(db, [r.prUrl])),
    runs: newest.map(parseRun), runs_truncated: r.runCount > newest.length,
    unsigned_decision_count: facts.filter((f) => !f.in_signed_log && f.type === "policy.decided").length, unsigned_approval_count: facts.filter((f) => !f.in_signed_log && f.type === "approval.recorded").length,
    unsigned_deploy_count: facts.filter((f) => !f.counted && f.type === "deploy.recorded").length, unsigned_link_count: facts.filter((f) => !f.in_signed_log && f.type === "change.linked").length,
    policy_decisions: of("policy.decided"), approvals: of("approval.recorded"), deploys: of("deploy.recorded"), links: of("change.linked"),
  };
}

export function mount(ctx: RouteCtx): void {
  ctx.app.get("/v1/changes", (c) => {
    const q = c.req.query(), asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const rf = runFilterQuery({ runner: q.runner, actor: q.actor, model: q.model });
    return c.json(listChanges(ctx.db, { view: asked.view, repo: q.repo, status: q.status, since: q.since, until: q.until, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor, ...(rf.runner ? { runner: rf.runner } : {}), ...(rf.actor ? { actor: rf.actor } : {}), ...(rf.model ? { model: rf.model } : {}) }));
  });
  ctx.app.get("/v1/changes/:id", (c) => {
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const d = changeDetail(ctx.db, c.req.param("id"), asked.view);
    return d ? c.json(d) : c.json({ error: "change not found", code: "change_not_found" }, 404);
  });
}
