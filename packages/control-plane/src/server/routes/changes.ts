// A1 CHANGE GRAPH: GET /v1/changes and GET /v1/changes/:id. Read-only, served wherever the runs routes are (ctx.app: every bind, bearer-gated
// by tokenGuard when a token is set). New file: no route file owned changes. PR state is joined from the pr_state cache when read, never stored.
import { fromAhead } from "../../db/reads.ts";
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
import { askedView, personKey } from "../auth.ts";
import { within, type View } from "../../db/company.ts";
import { changeFacts, changeLowered, type ChangeFact } from "../changes.ts";
import { loadEvents, parseRun, promiseView, readingOrderView, runFilterQuery, runFilterSql, utcText } from "../runs.ts";
import { blobsAt, diffGap, diffStatFor, filePatchFor, gitDirFor, runDirFor, sinceLinesFor, type DiffStat } from "../diffstat.ts";
import { namesPath, readingInputs, readingRows, type FileKind } from "../../../../../loki-ts/src/engine10/pr_body.ts";
import { listWork, ownView } from "./work.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { readRunnerBaseId } from "../../../../../loki-ts/src/e10ext/runner_report.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import type { Database } from "bun:sqlite";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeFor } from "../diffstat.ts";
import { defaultGh } from "../repos.ts";
import { stoppedFor } from "../stopper.ts";
import { askAgain, headMoved } from "./stations.ts";
import { switchOn } from "./switches.ts";
import { hasStartReceipts, keepStartReceipt, readOperationReceipt, reserveStartReceipt } from "./queue.ts";
import { readTries } from "../../../../../loki-ts/src/features/attempts.ts";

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
    q.since ? gte(changes.lastSeen, utcText(q.since)) : undefined, q.until ? lt(changes.lastSeen, utcText(q.until)) : undefined, changeRunsMatch(q));
  const total = db.select({ n: sql<number>`count(*)` }).from(changes).where(where).get()?.n ?? 0;
  const rows = db.select().from(changes).where(where).orderBy(desc(changes.lastSeen), asc(changes.changeId)).limit(limit).offset(offset).all();
  const pr = prStates(db, rows.map((r) => r.prUrl));
  return { changes: rows.map((r) => ({ ...parseChange(r, pr), lowered: changeLowered(db, r.changeId) })), total, next_cursor: offset + rows.length < total ? String(offset + rows.length) : null };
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
    lowered: changeLowered(db, r.changeId),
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

export interface WaitingChange { id: string; repo: string; base: string; head: string; pr_url: string | null }
const PLAIN_ID = /^[\w.-]{1,200}$/;
/** The base and head the latest run of a change recorded, read from its receipt on this machine; null when that folder is not here. */
export function rangeOfRun(sqlite: Database, source: string, run: string): { base: string; head: string } | null {
  if (!PLAIN_ID.test(run) || run.includes("..")) return null;
  const at = fromAhead(sqlite, `path ${source}`, () => sqlite.query("select realpath from local_repos where source_id = ?").get(source) as { realpath: string } | null);
  if (!at) return null;
  try {
    const r = JSON.parse(readFileSync(join(at.realpath, ".loki", "runs", run, "receipt.json"), "utf8")) as { base_sha?: unknown; head_sha?: unknown };
    return typeof r.base_sha === "string" && typeof r.head_sha === "string" ? { base: r.base_sha, head: r.head_sha } : null;
  } catch { return null; }
}
const waitingRowsOf = (sqlite: Database, org: string) => sqlite.query("select w.change_id id, w.origin_repo repo, c.pr_url pr_url, w.latest_source source, w.latest_run run from work_index w join changes c on c.change_id = w.change_id left join pr_state p on p.pr_url = c.pr_url where (w.org_id = ? or (w.org_id is null and ? = (select id from orgs where owner = 1 limit 1))) and w.waiting_on in ('review', 'decide') and c.pr_url is not null and (p.state is null or lower(p.state) not in ('merged', 'closed'))").all(org, org) as { id: string; repo: string | null; pr_url: string | null; source: string; run: string }[];
/** The open changes of Loki that wait for a person's yes, of one organisation. A change whose run is not on this machine has no head to name and is left out. */
export function waitingChanges(sqlite: Database, org: string): WaitingChange[] {
  return waitingRowsOf(sqlite, org).flatMap((w) => {
    const range = rangeOfRun(sqlite, w.source, w.run);
    return range ? [{ id: w.id, repo: w.repo ?? "", pr_url: w.pr_url, ...tipOf(sqlite, org, w.id, range) }] : [];
  });
}
/** The base and head of a change now: those of Loki's newest update of the branch its latest run delivered, else the run's own. */
export function tipOf(sqlite: Database, org: string, change: string, run: { base: string; head: string }): { base: string; head: string } {
  return (sqlite.query("select base, head from change_updates where org_id = ? and change_id = ? and was = ? and head is not null order by at desc limit 1").get(org, change, run.head) as { base: string; head: string } | null) ?? run;
}
const KEEP_MS = 60_000;

// The updates this Hub runs now, one per change; the app other machines reach shares the store, so it ends them too. go: a file the update looks for right before
// it pushes (util/pr_lessons.ts), so one whose signal did not arrive, or that an earlier process of this Hub started, pushes nothing after a stop.
interface Going { org: string; go: string | null; pid: number; stopped: boolean }
const going = new WeakMap<Database, Map<string, Going>>();
const goingOf = (sqlite: Database): Map<string, Going> => { let m = going.get(sqlite); if (!m) going.set(sqlite, (m = new Map())); return m; };
/** Ends one update with what it started (it leads a process group); returns why it could not be reached. */
function endUpdate(g: Going): string | null {
  g.stopped = true;
  if (g.go) rmSync(g.go, { force: true });
  if (g.pid <= 1) return null;
  try { process.kill(-g.pid, "SIGTERM"); return null; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH" ? null : (e as Error).message; }
}
/** Stop everything ends the updates too; org null is every organisation. Returns what could not be reached. */
export function endUpdates(sqlite: Database, dir: string | null, org: string | null): string[] {
  const missed: string[] = [], own = goingOf(sqlite);
  for (const [id, g] of own) if (org === null || g.org === org) { const why = endUpdate(g); if (why) missed.push(`the update of ${id}: ${why}`); }
  try {
    for (const f of dir ? readdirSync(dir) : []) if (f.endsWith(".go") && (org === null || readFileSync(join(dir!, f), "utf8") === org)) rmSync(join(dir!, f), { force: true });
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") missed.push(`updates of an earlier process: ${(e as Error).message}`); }
  return missed;
}

export function mount(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite ?? ctx.db.$client, requests = ctx.requests ?? new StartRequests(null), updating = goingOf(sqlite);
  /** The pull request of a change as owner/repo#N, only when it is still open on this Hub's reading (a merged or closed one cannot be updated). */
  const prOf = (r: ChangeRow): { ref: string; repo: string } | { why: string } => {
    const m = r.prUrl ? PR_URL.exec(r.prUrl) : null;
    if (!m) return { why: r.prUrl ? "Loki cannot update a pull request on this host yet." : "This change has no pull request yet." };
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
    if (!dir) return { ok: false, why: "This Hub's computer has no copy of this repository, so it cannot update this pull request. You can update the branch on GitHub instead.", status: 409 };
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
    const body = await c.req.json<{ request_id?: unknown }>().catch(() => null);
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const row = changeRow(ctx.db, c.req.param("id") ?? "", asked.view);
    if (!row) return c.json({ error: "change not found", code: "change_not_found" }, 404);
    const may = mayUpdate(c, row);
    if (!may.ok) return c.json({ ok: false, say: may.why, request: null, code: may.code ?? "update_refused" }, may.status);
    const claim = reserveStartReceipt(sqlite, body?.request_id, ["change_update", row.changeId]);
    if ("refused" in claim) return c.json(claim.refused.body, claim.refused.status as 400 | 409);
    keepStartReceipt(sqlite, claim.id, { mode: "change_update", state: "recorded" });
    const started = await startOn(row, may, c.req.url, undefined, claim.id);
    if ("error" in started) {
      keepStartReceipt(sqlite, claim.id, { mode: "change_update", state: "refused" });
      return c.json({ ok: false, say: clipSay(started.error), request: null }, 409);
    }
    return c.json({ ok: true, say: "Updating the branch now. It is merged with its target, checked again and pushed only if the check holds. The result shows here when it ends.", request: started.request });
  });

  /** The one update of one change: the button and the keep-up pass both come here. */
  async function startOn(row: ChangeRow, may: { ref: string; dir: string }, url: string | undefined, then?: (say: string, stopped: boolean) => void, receipt: string | null = null): Promise<{ request: string } | { error: string }> {
    const last = row.lastRunId && row.lastSourceId ? traceOfRun(ctx.db, row.lastSourceId, row.lastRunId) : null;
    const ids = (say: string) => JSON.stringify({ trace_id: last ?? traceOfAct(null, `change:${row.changeId}`), source: row.lastSourceId, run: row.lastRunId, goal: null, work: row.changeId, session: null, say: clipSay(say) });
    const argv = [ctx.startBin ?? "loki", "address", may.ref, "--watch", "--once", "--update", "--post"];
    const who = actorLabel(), r = requests.open({ kind: "change.update", target: may.ref, cwd: may.dir });
    r.command = argv.slice(1).join(" ");
    const org = row.orgId ?? ownerOrgId(), own: Going = { org, go: requests.dir && r.log ? join(requests.dir, `${r.id}.go`) : null, pid: 0, stopped: false };
    if (own.go) try { writeFileSync(own.go, org, { mode: 0o600 }); } catch (e) { return { error: `the update could not be written down: ${(e as Error).message}` }; }
    updating.set(row.changeId, own);
    // a stop pressed on another Hub of this store is only in the store
    const watch = setInterval(() => { try { if (!own.stopped && stoppedFor(sqlite, { org })) endUpdate(own); } catch { clearInterval(watch); } }, 1000);
    watch.unref?.();
    const ended = (code?: number | null, signal?: NodeJS.Signals | null): void => {
      clearInterval(watch);
      if (own.go) rmSync(own.go, { force: true });
      requests.exited(r, code, signal);
      updating.delete(row.changeId);
      const said = sayOfLog(logTail(r.log, 40)), say = own.stopped && !(said && stateOfSay(said) === "updated") ? "Not updated: work was stopped. Look at the pull request." : said ?? `Not updated: loki stopped${code ? ` with code ${code}` : signal ? ` on ${signal}` : ""} and said nothing. Look at the pull request.`;
      audit(ctx.db, { actor: who, kind: UPDATE_KINDS[1], target: row.changeId, result: stateOfSay(say) === "not_updated" ? "refused" : "ok", org: row.orgId, detail: ids(say) });
      const result = stateOfSay(say);
      if (result !== "running") keepStartReceipt(sqlite, receipt, { mode: "change_update", state: "accepted", update_result: result });
      then?.(say, own.stopped);
      if (stateOfSay(say) !== "updated") return;
      headMoved(sqlite, org, row.changeId); // until the new head is known, no older answer counts for it
      void newTip(row, may.ref.split("#")[0]!, say).then((tip) => { if (tip) askAgain(sqlite, org, row.changeId, tip, clipSay(say)); }).catch(() => undefined);
    };
    const ran = await (ctx.spawnImpl ?? spawnStart)(argv, may.dir, ended, { LOKI_CONTROL: "0", ...hubEnv(url), ...(own.go ? { LOKI_UPDATE_GO: own.go } : {}) }, r.log ? { logFile: r.log } : {});
    if ("error" in ran) {
      clearInterval(watch);
      if (own.go) rmSync(own.go, { force: true });
      updating.delete(row.changeId);
      audit(ctx.db, { actor: who, kind: UPDATE_KINDS[0], target: row.changeId, result: "refused", org: row.orgId, detail: ids(ran.error) });
      then?.(`Not updated: ${ran.error}`, own.stopped);
      return { error: ran.error };
    }
    r.pid = ran.pid;
    if (!ctx.spawnImpl) own.pid = ran.pid; // a stand-in's number is nobody's process
    if (own.stopped) endUpdate(own); // stopped while it was starting
    audit(ctx.db, { actor: who, kind: UPDATE_KINDS[0], target: row.changeId, result: "ok", org: row.orgId, detail: ids(`Update of ${may.ref} started by ${who}.`) });
    return { request: r.id };
  }

  /** The two commits an update names by their first letters, in full, and the head it was made from; null when the code host does not say. */
  async function newTip(row: ChangeRow, repo: string, say: string): Promise<{ base: string; head: string; was: string } | null> {
    const m = /^Updated on .+? at ([0-9a-f]{12})\. .*? for head ([0-9a-f]{12})/.exec(say);
    const w = sqlite.query("select latest_source source, latest_run run from work_index where change_id = ? limit 1").get(row.changeId) as { source: string; run: string } | null;
    const was = w ? rangeOfRun(sqlite, w.source, w.run)?.head : undefined;
    if (!m || !was) return null;
    const full = async (short: string): Promise<string | null> => { const r = await (ctx.ghImpl ?? defaultGh)(["api", `repos/${repo}/commits/${short}`, "--jq", ".sha"]), sha = r.stdout.trim(); return r.code === 0 && /^[0-9a-f]{40}$/.test(sha) && sha.startsWith(short) ? sha : null; };
    const base = await full(m[1]!), head = await full(m[2]!);
    return base && head ? { base, head, was } : null;
  }

  // KEEP UP: with the switch keep_up on, a change that waits for a person is brought up to date once for each new tip of its target; a conflict is written and not tried again for that tip.
  // It runs with the sign-ins of this machine, so only the changes of the organisation that owns this Hub are updated.
  const ownerOrgId = (): string => (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  async function keepUp(): Promise<void> {
    const org = ownerOrgId();
    if (!org || !switchOn(sqlite, org, "keep_up") || stoppedFor(sqlite, { org })) return;
    for (const w of waitingRowsOf(sqlite, org)) {
      const row = changeRow(ctx.db, w.id), pr = row ? prOf(row) : null;
      if (!row || !pr || "why" in pr || updating.has(row.changeId)) continue;
      const range = rangeOfRun(sqlite, w.source, w.run);
      if (!range) continue;
      const target = (mergeFor(ctx.db, w.source, w.run)?.target ?? "").replace(/^origin\//, "");
      const ref = /^[\w./-]{1,100}$/.test(target) && !target.includes("..") ? target : "HEAD";
      const read = await (ctx.ghImpl ?? defaultGh)(["api", `repos/${pr.repo}/commits/${ref}`, "--jq", ".sha"]);
      const tip = read.code === 0 ? read.stdout.trim() : "";
      if (!/^[0-9a-f]{40}$/.test(tip) || tip === range.base) continue;
      if (sqlite.query("select 1 from change_updates where org_id = ? and change_id = ? and base = ?").get(org, row.changeId, tip)) continue;
      if (stoppedFor(sqlite, { org }) || !switchOn(sqlite, org, "keep_up")) return;
      if (updating.size > 0) return; // one at a time, a person's own update included; the others come with the next passes
      const named = repositories(ctx.repoDir, pr.repo), exact = named.find((x) => x.key.endsWith(`/${pr.repo}`) || x.key === pr.repo), dir = (exact ?? (named.length === 1 ? named[0] : undefined))?.dir;
      if (!dir) continue;
      // the row is the claim: a second Hub on this store finds it and leaves the change alone
      const claim = sqlite.query("insert into change_updates (org_id, change_id, base, at, result, note) values (?, ?, ?, ?, 'failed', ?) on conflict do nothing").run(org, row.changeId, tip, new Date().toISOString(), "Not known whether it finished.");
      if (claim.changes === 0) continue;
      await startOn(row, { ref: pr.ref, dir }, undefined, (say, stopped) => {
        // a stop is no answer about this tip: it is tried again once work goes on
        if (stopped && stateOfSay(say) === "not_updated") return void sqlite.query("delete from change_updates where org_id = ? and change_id = ? and base = ?").run(org, row.changeId, tip);
        const result = stateOfSay(say) !== "not_updated" ? "ok" : /conflict/i.test(say) ? "conflict" : "failed";
        sqlite.query("update change_updates set at = ?, result = ?, note = ? where org_id = ? and change_id = ? and base = ?").run(new Date().toISOString(), result, clipSay(say), org, row.changeId, tip);
      });
    }
  }
  let keeping = false;
  // the app other machines reach is a second one of this process: one pass is enough
  const timer = ctx.far ? null : setInterval(() => {
    if (keeping) return;
    keeping = true;
    // a closed database ends the loop
    void keepUp().catch((e) => {
      if (/closed/i.test(String(e))) clearInterval(timer!);
      else process.stderr.write(`loki-control: keeping changes up to date: ${e instanceof Error ? e.message : String(e)}\n`);
    }).finally(() => { keeping = false; });
  }, KEEP_MS);
  timer?.unref?.();
  if (timer) ctx.onClose?.(() => clearInterval(timer));
  /** What the keep-up pass last did for a change; on false leaves the button as it was. */
  const keptUp = (r: ChangeRow): { on: boolean; last: { at: string; result: string; note: string | null } | null } => {
    const org = ownerOrgId();
    if ((r.orgId && r.orgId !== org) || !switchOn(sqlite, org, "keep_up")) return { on: false, last: null };
    return { on: true, last: sqlite.query("select at, result, note from change_updates where org_id = ? and change_id = ? order by at desc limit 1").get(org, r.changeId) as { at: string; result: string; note: string | null } | null };
  };

  // S4: the files of one piece of work and, for one file, its patch. Reads git in the folder of the attempt on this machine (diffstat.ts, the checks view's own reader);
  // the Hub stores no patch. A folder that is not here answers here:false and no patch. Lines are masked with the same redactor as every log line. Only the owner on a
  // machine the Hub trusts reads a patch (as GET /v1/runs/:source/:run/checks); anyone who may see the work reads its file list, in reading order, with their own marks.
  const gone = "The work of this run is gone from this Hub's computer and from its runner, so there is no patch to show.";
  const personOnly = "Only a signed-in person can mark a file as read.";
  /** The signed-in person behind this request; null for an agent's credential, a run's token and an API token. */
  const personNow = () => {
    const a = currentActor();
    return a && (a.kind === "owner" || a.kind === "user") && !isAgentActor(a) ? a : null;
  };
  const orgNow = (): string => {
    const a = currentActor();
    return a && a.kind !== "owner" ? a.orgId : ownerOrgId();
  };
  type Mark = { path: string; blob: string; head: string; at: string };
  const marksOf = (workId: string): Map<string, Mark> => {
    const a = personNow();
    if (!a) return new Map();
    const rows = sqlite.query("select path, blob, head, at from review_reads where org_id = ? and work_id = ? and person = ?").all(orgNow(), workId, personKey(a)) as Mark[];
    return new Map(rows.map((r) => [r.path, r]));
  };
  type At = { source_id: string; run_id: string };
  /** Every file of the change in reading order. With git not readable here, the rows the run itself recorded. */
  function roadFiles(at: At, stat: DiffStat | null): { path: string; from: string | null; added: number; removed: number; kind: FileKind; why: string; promise: string | null }[] {
    const evs = loadEvents(ctx.db, at.source_id, at.run_id);
    const said = promiseView(evs), promises = said && "lines" in said ? said.lines.map((l) => l.line) : [];
    const promiseOf = (path: string): string | null => promises.find((l) => namesPath(l, path)) ?? null;
    if (!stat) return (readingOrderView(evs)?.rows ?? []).map((r) => ({ path: r.path, from: null, added: r.added, removed: r.deleted, kind: "code" as const, why: r.why, promise: promiseOf(r.path) }));
    const done = evs.findLast((e) => e.type === "run.completed")?.data["not_proven"];
    const notProven = Array.isArray(done) ? done.filter((x): x is string => typeof x === "string") : [];
    const git = gitDirFor(ctx.db, at.source_id, at.run_id), inputs = git ? readingInputs(git, stat.base, stat.head, notProven) : null;
    const ordered = inputs ? readingRows(...inputs, 0) : [];
    const listed = new Set(ordered.flatMap((r) => (r.from === null ? [r.path] : [r.path, r.from])));
    const rest = stat.files.filter((f) => !listed.has(f.path)).map((f) => ({ path: f.path, added: f.added ?? 0, deleted: f.removed ?? 0, why: "changed code", kind: "code" as const, from: null }));
    rest.sort((a, b) => b.added + b.deleted - (a.added + a.deleted) || a.path.localeCompare(b.path));
    return [...ordered, ...rest].map((r) => ({ path: r.path, from: r.from, added: r.added, removed: r.deleted, kind: r.kind, why: r.why, promise: promiseOf(r.path) }));
  }
  function foldsOf(files: ReturnType<typeof roadFiles>): { kind: "generated" | "moved"; files: number; added: number; removed: number; say: string }[] {
    return (["moved", "generated"] as const).flatMap((kind) => {
      const of = files.filter((f) => f.kind === kind);
      if (!of.length) return [];
      const added = of.reduce((n, f) => n + f.added, 0), removed = of.reduce((n, f) => n + f.removed, 0), n = of.length.toLocaleString("en-US");
      const say = kind === "moved" ? `${n} files only moved, 0 lines changed inside them.` : `${n} generated or lock files, ${(added + removed).toLocaleString("en-US")} lines. Nothing here was written by hand.`;
      return [{ kind, files: of.length, added, removed, say }];
    });
  }
  const workOf = (c: Context): { id: string; latest: At } | Response => {
    const id = c.req.param("id");
    if (!id || id.length > 300) return c.json({ error: "work id must be 1 to 300 characters", code: "bad_work_id" }, 400);
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const w = listWork(ctx.db, { include_hidden: true, view: asked.view ?? ownView(), change: id }).work[0];
    return w ?? c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
  };
  ctx.app.get("/v1/work/:id/diff", (c) => {
    const w = workOf(c);
    if (w instanceof Response) return w;
    const at = w.latest, here = runDirFor(ctx.db, at.source_id, at.run_id) !== null, stat = here ? diffStatFor(ctx.db, at.source_id, at.run_id) : null;
    const gap = stat ? null : diffGap(ctx.db, at.source_id, at.run_id);
    const base = { work_id: w.id, here, base: stat?.base ?? null, head: stat?.head ?? null };
    if (c.req.query("tries") !== undefined) {
      // Each try's diff goes to whoever may read the change's patch, and to nobody else.
      const who = currentActor();
      if ((who && who.kind !== "owner") || !probeAllowed(ctx, c)) return c.json({ work_id: w.id, tries: null, say: "The tries are shown only to someone who may read this change's patch.", code: "not_allowed" }, 403);
      const dir = runDirFor(ctx.db, at.source_id, at.run_id);
      const t = dir ? readTries(dir.runDir) : null;
      const tries = t ? { ...t, tries: t.tries.map((x) => ({ ...x, diff: x.diff === null ? null : redactSecrets(x.diff) })) } : null;
      return c.json({ work_id: w.id, tries, say: tries ? null : !dir ? "The tries of this run are not available on this Hub." : "No side by side record for this attempt.", code: tries ? null : "no_tries" });
    }
    const file = c.req.query("file");
    if (file === undefined) {
      const say = !here ? gone : stat ? null : gap === "no_commits" ? "This Hub has the record of this run but not its commits, so the files it changed are not measured here." : "This attempt did not record the two commits to compare, so there are no files to list.";
      const road = roadFiles(at, stat), marks = marksOf(w.id), git = stat && marks.size ? gitDirFor(ctx.db, at.source_id, at.run_id) : null;
      const blobs = git ? blobsAt(git, stat!.head) : null;
      const files = road.map((f) => {
        const m = marks.get(f.path);
        const read = !m || !blobs?.size ? ("unread" as const) : m.blob === (blobs.get(f.path) ?? "gone") ? ("read" as const) : ("changed" as const);
        return { ...f, read, read_at: m?.at ?? null };
      });
      const changed = files.filter((f) => f.read === "changed").length;
      const newest = [...marks.values()].map((m) => m.at).sort().at(-1);
      const since = blobs?.size && newest ? { at: newest, changed, say: changed ? `${changed} files changed since you read them.` : "Nothing changed since you read." } : null;
      return c.json({
        ...base, files, folds: foldsOf(road), added: stat?.added ?? null, removed: stat?.removed ?? null, say, code: !here ? "no_patch_here" : stat ? null : gap === "no_commits" ? "no_commits_here" : "no_range",
        since, read: { n: files.filter((f) => f.read === "read").length, of: files.length }, can_mark: personNow() ? true : personOnly,
      });
    }
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ ...base, file, patch: null, since: null, say: "A patch is shown only to the owner of this Hub.", code: "not_allowed" }, 403);
    if (!here) return c.json({ ...base, file, patch: null, since: null, say: gone, code: "no_patch_here" });
    if (!probeAllowed(ctx, c)) return c.json({ ...base, file, patch: null, since: null, say: "A patch is read only on the machine that runs this Hub, or with the Hub's token.", code: "not_allowed" }, 403);
    const d = filePatchFor(ctx.db, at.source_id, at.run_id, file, Number.parseInt(c.req.query("from") ?? "", 10), Number.parseInt(c.req.query("lines") ?? "", 10));
    if (!d) {
      if (stat?.files.some((f) => f.path === file)) return c.json({ ...base, file, patch: null, since: null, say: "This Hub could not read this file's change. Open the pull request to read it.", code: "patch_unreadable" });
      return c.json({ ...base, file, patch: null, since: null, say: "This file is not one of the files this attempt changed, or git could not read it.", code: "no_such_file" }, 404);
    }
    let since: { lines: string[] } | null = null;
    const mark = c.req.query("since") === "1" ? marksOf(w.id).get(file) : undefined;
    const git = mark && stat ? gitDirFor(ctx.db, at.source_id, at.run_id) : null;
    if (mark && git && mark.blob !== (blobsAt(git, stat!.head).get(file) ?? "gone")) {
      const lines = sinceLinesFor(ctx.db, at.source_id, at.run_id, file, mark.head);
      since = lines ? { lines: lines.map((l) => redactSecrets(l)) } : null;
    }
    return c.json({ ...base, file, patch: { added: d.added, removed: d.removed, lines: d.lines.map((l) => redactSecrets(l)), from: d.from, more: d.more }, since, say: null, code: null });
  });

  // A person's own mark per file: it holds git's id of the file, so it falls away only when the content changes. It changes no label and no state of the work.
  ctx.app.put("/v1/work/:id/read", async (c) => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const a = personNow();
    if (!a) return c.json({ error: personOnly, code: "person_only" }, 403);
    const w = workOf(c);
    if (w instanceof Response) return w;
    const body = (await c.req.json().catch(() => null)) as { file?: unknown; all?: unknown; read?: unknown; head?: unknown } | null;
    const all = body?.all === "generated" || body?.all === "moved" ? body.all : null;
    if (!body || typeof body.read !== "boolean" || (all === null && typeof body.file !== "string")) return c.json({ error: "send { file, read } or { all: \"generated\" or \"moved\", read }", code: "bad_body" }, 400);
    const at = w.latest, stat = diffStatFor(ctx.db, at.source_id, at.run_id), git = stat ? gitDirFor(ctx.db, at.source_id, at.run_id) : null;
    if (!stat || !git) return c.json({ error: gone, code: "no_patch_here" }, 409);
    if (typeof body.head === "string" && body.head !== stat.head) return c.json({ error: "The pull request changed since you read it. Read what changed, then answer again.", code: "head_moved" }, 409);
    const road = roadFiles(at, stat);
    const paths = road.filter((f) => (all ? f.kind === all : f.path === body.file)).map((f) => f.path);
    if (!all && !paths.length) return c.json({ error: "This file is not one of the files this attempt changed, or git could not read it.", code: "no_such_file" }, 404);
    const blobs = blobsAt(git, stat.head), org = orgNow(), person = personKey(a), now = new Date().toISOString(), read = body.read;
    // no blob list means git could not answer: a mark written then would call every file gone
    if (read && !blobs.size) return c.json({ error: "This Hub could not read this file's change. Open the pull request to read it.", code: "patch_unreadable" }, 409);
    sqlite.transaction(() => {
      for (const path of paths) {
        if (read) sqlite.query("insert into review_reads (org_id, work_id, person, path, blob, head, at) values (?, ?, ?, ?, ?, ?, ?) on conflict (org_id, work_id, person, path) do update set blob = excluded.blob, head = excluded.head, at = excluded.at").run(org, w.id, person, path, blobs.get(path) ?? "gone", stat.head, now);
        else sqlite.query("delete from review_reads where org_id = ? and work_id = ? and person = ? and path = ?").run(org, w.id, person, path);
      }
    })();
    return c.json({ files: paths.map((path) => ({ path, read: read ? "read" : "unread", read_at: read ? now : null })) });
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
    const askedUpdate = c.req.query("update_request"), actor = currentActor();
    const mayReadReceipt = !!row && ctx.peerIsLoopback(c) && (!actor || actor.kind === "owner");
    const receipt = mayReadReceipt && askedUpdate ? readOperationReceipt(sqlite, askedUpdate, ["change_update", d.change_id]) : null;
    const own = receipt?.state === "unconfirmed" ? receipt : receipt?.mode === "change_update" ? { state: receipt.state, result: receipt.update_result } : null;
    return c.json({ ...d, update: { can: may?.ok === true, why: may && !may.ok ? may.why : null, last: lastUpdate(d.change_id), keep: row ? keptUp(row) : { on: false, last: null },
      start_receipts: mayReadReceipt && hasStartReceipts(sqlite), ...(askedUpdate ? { own_receipt: own } : {}) } }, 200,
      askedUpdate ? { "cache-control": "no-store" } : {});
  });
}

/** The trace the run of a change shares (runs.trace_id), or null when it was not recorded. */
function traceOfRun(db: Db, source: string, run: string): string | null {
  return db.select({ t: runs.traceId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.t ?? null;
}
