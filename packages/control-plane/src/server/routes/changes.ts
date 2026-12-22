// A1 CHANGE GRAPH: GET /v1/changes and GET /v1/changes/:id. Read-only, served wherever the runs routes are (ctx.app: every bind, bearer-gated
// by tokenGuard when a token is set). New file: no route file owned changes. PR state is joined from the pr_state cache when read, never stored.
import type { Context } from "hono";
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { hubEnv, logTail, spawnStart, StartRequests } from "../spawn.ts";
import { repositories } from "./ship.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import type { Db } from "../../db/migrate.ts";
import { changes, prState, runs } from "../../db/schema.ts";
import { askedView } from "../auth.ts";
import { within, type View } from "../../db/company.ts";
import { changeFacts, type ChangeFact } from "../changes.ts";
import { parseRun, runFilterQuery, runFilterSql } from "../runs.ts";
import { diffStatFor, fileDiffFor, runDirFor } from "../diffstat.ts";
import { listWork, ownView } from "./work.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { readRunnerBaseId } from "../../../../../loki-ts/src/e10ext/runner_report.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";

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
function changeRow(db: Db, asked: string, view?: View): ChangeRow | null {
  // A saved link from before a run was joined to its issue's Change names the run: it opens the Change the run is in now.
  const id = db.select().from(changes).where(eq(changes.changeId, asked)).get() ? asked : (db.select({ c: runs.changeId }).from(runs).where(eq(runs.runId, asked)).limit(1).get()?.c ?? asked);
  const r = db.select().from(changes).where(eq(changes.changeId, id)).get();
  if (!r) return null;
  if (view && !db.select({ c: changes.changeId }).from(changes).where(and(eq(changes.changeId, id), onlyOf(view))).get()) return null;
  return r;
}
export function changeDetail(db: Db, asked: string, view?: View) {
  const r = changeRow(db, asked, view);
  if (!r) return null;
  const id = r.changeId;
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

// E3 UPDATE AND CHECK AGAIN: a pull request that is behind its target gets one run of `loki address <ref> --watch --once --update --post`, which works in a fresh
// clone at the pull request's head (commands/issues_watch.ts), never in the person's checkout.
// The Hub only starts it and keeps two audit rows; the command's own last "loki: " line is the answer, and it says what was pushed or that nothing was.
const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;
const UPDATE_KINDS = ["change.update.started", "change.update.ended"] as const;
type UpdateState = "running" | "updated" | "not_updated" | "up_to_date";
/** The state a sentence of updateWords (util/pr_lessons.ts) says. */
const stateOfSay = (say: string): UpdateState => (/^Updated on /.test(say) ? "updated" : /^Already up to date /.test(say) ? "up_to_date" : "not_updated");
/** The answer in a finished update's log: its own sentence, else the last line it wrote. */
const sayOfLog = (lines: readonly string[]): string | null => {
  const last = [...lines].reverse();
  const own = last.find((l) => /^loki: (Updated on|Not updated|Already up to date) /.test(l) || /^loki: Not updated:/.test(l));
  if (own) return own.replace(/^loki: /, "");
  const line = last.find((l) => l.trim() !== "")?.replace(/^loki address (--watch|\S+ \S+): /, "").replace(/^loki(?: address)?: /, "").replace(/[.\s]+$/, "");
  return line ? `Not updated: ${line}. Look at the pull request.` : null;
};
const clipSay = (s: string): string => s.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);

export function mount(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite ?? ctx.db.$client, requests = ctx.requests ?? new StartRequests(null), updating = new Set<string>();
  /** The pull request of a change as owner/repo#N, only when it is still open on this Hub's reading (a merged or closed one cannot be updated). */
  const prOf = (r: ChangeRow): { ref: string; repo: string } | { why: string } => {
    const m = r.prUrl ? PR_URL.exec(r.prUrl) : null;
    if (!m) return { why: r.prUrl ? "Loki cannot read or update a pull request on this host yet." : "This change has no pull request yet." };
    const st = prStates(ctx.db, [r.prUrl])?.get(r.prUrl!)?.state;
    if (st === "merged" || st === "closed") return { why: `Its pull request is ${st}, so there is nothing to update.` };
    return { ref: `${m[1]}#${m[2]}`, repo: m[1]! };
  };
  const byHand = (ref: string): string => `loki address ${ref} --watch --once --update --post`;
  /** Whether this caller may start an update of this change from this Hub now, and the folder it would run in. */
  const mayUpdate = (c: Context, r: ChangeRow): { ok: true; ref: string; dir: string } | { ok: false; why: string; status: 403 | 409; code?: "agent_refused" | "not_here" } => {
    const a = currentActor();
    if (a && (isAgentActor(a) || a.kind === "service")) return { ok: false, why: "An agent cannot do this for a person.", status: 403, code: "agent_refused" };
    const pr = prOf(r);
    if ("why" in pr) return { ok: false, why: pr.why, status: 409 };
    // It runs with the sign-ins of the machine this Hub is on, so only the person it belongs to may start it, there (lines.ts atHome)
    if (!ctx.peerIsLoopback(c) || (a && a.kind !== "owner")) return { ok: false, why: `Updating uses the sign-ins of the machine that runs this Hub, so only the person it belongs to can do it, on that machine. On a machine of yours: ${byHand(pr.ref)}`, status: 403, code: "not_here" };
    const named = repositories(ctx.repoDir, pr.repo), exact = named.find((x) => x.key.endsWith(`/${pr.repo}`) || x.key === pr.repo), dir = (exact ?? (named.length === 1 ? named[0] : undefined))?.dir;
    if (!dir) return { ok: false, why: "This repository is not on the machine that runs this Hub, so the Hub cannot update it. On a machine where you are signed in to GitHub: " + byHand(pr.ref), status: 409 };
    if (updating.has(r.changeId)) return { ok: false, why: "An update of this pull request is running now.", status: 409 };
    return { ok: true, ref: pr.ref, dir };
  };
  const lastUpdate = (changeId: string): { at: string; state: UpdateState; say: string } | null => {
    const row = sqlite.query("select ts, kind, detail, result from actions where target = ? and kind in (?, ?) order by id desc limit 1").get(changeId, ...UPDATE_KINDS) as { ts: string; kind: string; detail: string | null; result: string } | null;
    if (!row) return null;
    let say = "";
    try { say = String((JSON.parse(row.detail ?? "{}") as { say?: unknown }).say ?? ""); } catch { say = ""; }
    if (row.kind === UPDATE_KINDS[0]) return updating.has(changeId) ? { at: row.ts, state: "running", say: clipSay(say) } : { at: row.ts, state: "not_updated", say: "Not known whether it finished: the Hub stopped while it ran. Look at the pull request." };
    return { at: row.ts, state: stateOfSay(say), say: clipSay(say) };
  };
  ctx.app.post("/v1/changes/:id/update", async (c) => {
    // JSON only, as every route that changes something: a page of another site cannot send it without asking first
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const row = changeRow(ctx.db, c.req.param("id") ?? "", asked.view);
    if (!row) return c.json({ error: "change not found", code: "change_not_found" }, 404);
    const may = mayUpdate(c, row);
    if (!may.ok) return c.json({ ok: false, say: may.why, request: null, ...(may.code ? { code: may.code } : {}) }, may.status);
    const last = row.lastRunId && row.lastSourceId ? traceOfRun(ctx.db, row.lastSourceId, row.lastRunId) : null;
    const ids = (say: string) => JSON.stringify({ trace_id: last ?? traceOfAct(null, `change:${row.changeId}`), source: row.lastSourceId, run: row.lastRunId, goal: null, work: row.changeId, session: null, say: clipSay(say) });
    const argv = [ctx.startBin ?? "loki", "address", may.ref, "--watch", "--once", "--update", "--post"];
    const who = actorLabel(), r = requests.open({ kind: "change.update", target: may.ref, cwd: may.dir });
    r.command = argv.slice(1).join(" ");
    updating.add(row.changeId);
    const ended = (code?: number | null, signal?: NodeJS.Signals | null): void => {
      requests.exited(r, code, signal);
      updating.delete(row.changeId);
      const say = sayOfLog(logTail(r.log, 40)) ?? `Not updated: loki stopped${code ? ` with code ${code}` : signal ? ` on ${signal}` : ""} and said nothing. Look at the pull request.`;
      audit(ctx.db, { actor: who, kind: UPDATE_KINDS[1], target: row.changeId, result: stateOfSay(say) === "not_updated" ? "refused" : "ok", org: row.orgId, detail: ids(say) });
    };
    const ran = await (ctx.spawnImpl ?? spawnStart)(argv, may.dir, ended, { LOKI_CONTROL: "0", ...hubEnv(c.req.url) }, r.log ? { logFile: r.log } : {});
    if ("error" in ran) {
      updating.delete(row.changeId);
      audit(ctx.db, { actor: who, kind: UPDATE_KINDS[0], target: row.changeId, result: "refused", org: row.orgId, detail: ids(ran.error) });
      return c.json({ ok: false, say: clipSay(ran.error), request: null }, 409);
    }
    r.pid = ran.pid;
    audit(ctx.db, { actor: who, kind: UPDATE_KINDS[0], target: row.changeId, result: "ok", org: row.orgId, detail: ids(`Update of ${may.ref} started by ${who}.`) });
    return c.json({ ok: true, say: "Updating the branch now. It is merged with its target, checked again and pushed only if the check holds. The result shows here when it ends.", request: r.id });
  });

  // S4: the files of one piece of work and, for one file, its patch. Reads git in the folder of the attempt on this machine (diffstat.ts, the checks view's own reader);
  // the Hub stores no patch. A folder that is not here answers here:false and no patch. Lines are masked with the same redactor as every log line. Only the owner on a
  // machine the Hub trusts reads a patch (as GET /v1/runs/:source/:run/checks); anyone who may see the work reads its file list.
  ctx.app.get("/v1/work/:id/diff", (c) => {
    const id = c.req.param("id");
    if (!id || id.length > 300) return c.json({ error: "work id must be 1 to 300 characters", code: "bad_work_id" }, 400);
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const w = listWork(ctx.db, { include_hidden: true, view: asked.view ?? ownView(), change: id }).work[0];
    if (!w) return c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
    const at = w.latest, here = runDirFor(ctx.db, at.source_id, at.run_id) !== null, stat = here ? diffStatFor(ctx.db, at.source_id, at.run_id) : null;
    const base = { work_id: w.id, here, base: stat?.base ?? null, head: stat?.head ?? null };
    const file = c.req.query("file");
    if (file === undefined) {
      const say = !here ? "The folder of this work is not on the machine that runs this Hub, so there is no patch here." : stat ? null : "This attempt did not record the two commits to compare, so there are no files to list.";
      return c.json({ ...base, files: stat?.files ?? [], added: stat?.added ?? 0, removed: stat?.removed ?? 0, say, code: !here ? "no_patch_here" : stat ? null : "no_range" });
    }
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ ...base, file, patch: null, say: "A patch is shown only to the owner of this Hub.", code: "not_allowed" }, 403);
    if (!here) return c.json({ ...base, file, patch: null, say: "The folder of this work is not on the machine that runs this Hub, so there is no patch here.", code: "no_patch_here" });
    if (!probeAllowed(ctx, c)) return c.json({ ...base, file, patch: null, say: "A patch is read only on the machine that runs this Hub, or with the Hub's token.", code: "not_allowed" }, 403);
    const more = Number.parseInt(c.req.query("lines") ?? "", 10), d = fileDiffFor(ctx.db, at.source_id, at.run_id, file, Number.isFinite(more) ? more : undefined);
    if (!d) return c.json({ ...base, file, patch: null, say: "This file is not one of the files this attempt changed, or git could not read it.", code: "no_such_file" }, 404);
    return c.json({ ...base, file, patch: { added: d.added, removed: d.removed, truncated: d.truncated, lines: d.lines.map((l) => redactSecrets(l)) }, say: null, code: null });
  });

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
    if (!d) return c.json({ error: "change not found", code: "change_not_found" }, 404);
    const row = changeRow(ctx.db, d.change_id, asked.view), may = row ? mayUpdate(c, row) : null;
    return c.json({ ...d, update: { can: may?.ok === true, why: may && !may.ok ? may.why : null, last: lastUpdate(d.change_id) } });
  });
}

/** The trace the run of a change shares (runs.trace_id), or null when it was not recorded. */
function traceOfRun(db: Db, source: string, run: string): string | null {
  return db.select({ t: runs.traceId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.t ?? null;
}
