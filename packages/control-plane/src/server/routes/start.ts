// CPE-07: POST /v1/runs (and the /v1/start alias) starts a run. Registered on the loopback-only router, so a non-loopback bind never has it.
// Hub multi-issue start: POST /v1/repos/start-issues (plan 2026-12-09 section 10), on the same router and behind the same guards, in the same order.
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import type { StartPlan } from "../spawn.ts";
import { isLoopbackHost } from "../auth.ts";
import { askedOf } from "../answers.ts";
import { dbOf } from "../../db/migrate.ts";
import { audit, recordAction } from "../audit.ts";
import { basename, join, resolve } from "node:path";
import { parseRemote, writeBatch } from "../../../../../loki-ts/src/util/repo_record.ts";
import { processStartTime } from "../../../../../loki-ts/src/util/run_pid.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { keepRequest, keepsItself, priorStart } from "../../../../../loki-ts/src/wide/local_deps.ts";
import { checkCaps } from "../../db/caps.ts";
import { ownerOrg, tenantOf } from "../../db/tenancy.ts";
import { currentActor } from "../actor.ts";
import { stoppedFor } from "../stopper.ts";
import { syncWork } from "../work_index.ts";
import { checkMany, hubEnv, makeAppFolder, planMany, planStart, registryRepos, runCheck, spawnStart, START_BODY_MAX, spawnWatched, startAnswer, StartRequests, runFlags, type RunOpts } from "../spawn.ts";
import { addRepo, cloneGh, defaultGh, issueKey, liveLease, openLokiPrs, rememberRepo, repoPathsByName, resolveRepo, startFolder, makeRemote, originHasBranch, runFolderOf, webUrl } from "../repos.ts";
import { isAgentActor } from "../agent_actor.ts";
import { readOriginUrl } from "../../../../../loki-ts/src/util/engine_origin.ts";
import type { RouteCtx } from "./index.ts";
import { goalFolder } from "./programs.ts";
import { enqueueHubBrief, hubStart, hubStartIssues, queueSettings, type QueueResult } from "./queue.ts";

const ISSUE_TARGET = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;
export { issueKey };
/** /v1/start's in-flight keys. A plain task: the folder it runs in. An issue target: its repository in that folder (two issues of one repository
 *  planned from one folder would share that checkout), plus the issue's own key, which start-issues checks too. Every owner/repo#N target is
 *  planned from the same server folder, so keying it by the folder alone made one live start block every other repository. */
export function startKeys(target: string | undefined, cwd: string): string[] {
  const m = target ? ISSUE_TARGET.exec(target.trim()) : null;
  const key = m ? parseRemote(`https://github.com/${m[1]}`)?.key : null;
  return key ? [`cwd:${cwd}|${key}`, issueKey(key, Number(m![2]))] : [`cwd:${cwd}`];
}
/** True when keys clash with a start already in flight. Same key, or one folder twice: a plain task (`cwd:X`) clashes with any issue target planned in
 *  X (`cwd:X|<repo>`) and the other way round, so one folder still runs one Hub start at a time; two issue targets of different repositories in X
 *  do not clash with each other (each holds its own `cwd:X|<repo>`). */
export function startClash(keys: readonly string[], inflight: ReadonlySet<string>): boolean {
  for (const k of keys) {
    if (inflight.has(k)) return true;
    if (!k.startsWith("cwd:")) continue;
    const bar = k.indexOf("|");
    if (bar >= 0) { if (inflight.has(k.slice(0, bar))) return true; }
    else for (const f of inflight) if (f.startsWith(`${k}|`)) return true;
  }
  return false;
}
/** One issue's answer. A leased issue also names the run holding it and when that lease runs out at the latest (the page words it). */
export type IssueAnswer = { number: number; status: "started" | "skipped" | "refused"; reason: string | null; code: string | null; run_id?: string; until?: string; pr_url?: string };

/** A browser always sends Origin on a cross-site POST. Absent is a non-browser client (allowed, the peer check still applies); present must be a loopback http(s) origin. */
export function originOk(origin: string | undefined | null): boolean {
  if (origin === undefined || origin === null) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && isLoopbackHost(u.host);
  } catch { return false; }
}

/** Work asked for in a conversation (routes/chat.ts, routes/talk.ts) on a Hub with no queue. work is the change id it runs under, made from the line that asked: the
 *  same line is the same work, also after a restart. at: when that line was written. */
export interface HereWork { work: string; repo: string; at: string; /** owner/name#N when the issue itself is started, not words about it */ issue?: string }
export const hereWork = (line: string): string => `here-${line}`;
/** The road a yes in a conversation takes on this machine: the Start form's own, after what the person who asks may do. */
export interface StartsHere {
  /** why this person may not start work in this repository here and now, as a sentence with the next step; null when they may */
  why(repo: string): string | null;
  /** a run of this repository is starting or running from this Hub: the one folder rule of every start on this machine */
  busy(repo: string): boolean;
  /** The caller has claimed the line first and calls this in the same breath. Not ok: nothing runs, so the line may wait again. A throw says nothing either way: the claim stays, and ended() finds out. */
  start(w: HereWork & { goal: string; trace: string; url?: string; opts?: RunOpts; startedBy?: string; actor?: string }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** how it ended, once it did; null while it starts or runs */
  ended(w: HereWork): Promise<string | null>;
}
/** Held by the app that spawns (the loopback one), so the second app of the process shares its registry of starts in flight. */
const HERE = new WeakMap<Database, StartsHere>();
/** Null: this Hub starts nothing on its own machine, because other machines reach it by its own address. */
export const startsHere = (sqlite: Database): StartsHere | null => HERE.get(sqlite) ?? null;
export const NO_ROAD = "The queue of this Hub is off and it starts no work on its own machine, so nothing was started. Start the Hub with LOKI_QUEUE=control and a runner.";

/** Why a yes in a conversation could start nothing in this repository on a Hub whose queue is off; null when it can. */
export const hereRefusal = (sqlite: Database, repo: string): string | null => { const h = startsHere(sqlite); return h ? h.why(repo) : NO_ROAD; };

/** True when work can start from this Hub at all: through its queue, or on its own machine. */
export const canStart = (sqlite: Database, queue: boolean): boolean => queue || startsHere(sqlite) !== null;

/** The holder of a queue item that stands for work started on this machine: the queue is off, so no runner holds it, and its lease has no end. */
export const HERE_OWNER = "this-computer";
const BUSY_HERE = "Another run of this repository is starting or running on this computer. Start this again when it has ended.";
/** True while work of this repository runs here: self-started work then waits, because two runs in one checkout would collide. */
export function heldHere(sqlite: Database, queue: boolean, repo: string): boolean {
  const road = queue ? null : startsHere(sqlite);
  return !!road && (road.busy(repo) || !!sqlite.query("select 1 x from queue_items where lease_owner = ? and state = 'leased' and lower(repo) = lower(?)").get(HERE_OWNER, repo));
}
/** The one start of a brief from the Hub. Queue on: a queue item. Queue off: the same item, held by this computer and started here (LOKI_STARTED_BY names it, so
 *  every reader of the queue and of runs sees it). The item is the claim and is written before the start. begun: null once it began, else why it did not; the
 *  item of a start that never began is removed. A crash in between keeps the claim until settleHere looks. */
export function startBrief(sqlite: Database, queue: boolean, s: Parameters<typeof enqueueHubBrief>[1],
    claim?: { current(): boolean; accept(item: string): void }): QueueResult & { begun?: Promise<string | null> } {
  // The decision and a newly created item must commit together. Attaching to
  // some other open brief cannot satisfy an approval for this proposal.
  const take = (): QueueResult => {
    if (!claim) return enqueueHubBrief(sqlite, s);
    const changed: QueueResult = { status: 409, body: { code: "changed", error: "Review the current proposal and its existing work before starting." } };
    if (!claim.current()) return changed;
    const q = enqueueHubBrief(sqlite, s);
    return q.status === 200 ? changed : q;
  };
  if (queue) return claim ? sqlite.transaction(() => {
    const q = take();
    if (q.status === 201) claim.accept((q.body.item as { id: string }).id);
    return q;
  }).immediate() : enqueueHubBrief(sqlite, s);
  const road = startsHere(sqlite), no = road ? road.why(s.repo) : NO_ROAD;
  if (!road || no) return { status: 409, body: { error: no, code: "not_here" } };
  const at = new Date().toISOString(), drop = (id: string): void => void sqlite.query("delete from queue_items where id = ? and lease_owner = ?").run(id, HERE_OWNER);
  let id = "", trace = "";
  const r = sqlite.transaction((): QueueResult => {
    const q = take();
    if (q.status !== 201) return q;
    id = (q.body.item as { id: string }).id;
    sqlite.query("update queue_items set state = 'leased', lease_owner = ?, leased_at = ?, change_id = ? where id = ?").run(HERE_OWNER, at, hereWork(id), id);
    if (road.busy(s.repo)) { drop(id); id = ""; return { status: 409, body: { error: BUSY_HERE, code: "start_busy" } }; }
    trace = (sqlite.query("select trace_id t from queue_items where id = ?").get(id) as { t: string }).t;
    claim?.accept(id);
    return { status: 201, body: { item: { id, change_id: hereWork(id) }, deduped: false } };
  }).immediate();
  if (!id) return r;
  const begun = road.start({ work: hereWork(id), repo: s.repo, at, goal: s.brief, trace, opts: s.opts, startedBy: `queue:${id}`, actor: s.by })
    .then((x) => {
      if (x.ok) return null;
      sqlite.transaction(() => {
        if (claim) reopenUnstartedFeedback(sqlite, id);
        drop(id);
      }).immediate();
      return x.error;
    }, () => null); // a throw says nothing either way: the claim stays
  return { ...r, begun };
}
/** Only a definite failure to start releases the claim. An ambiguous start
 * stays linked to its original item. Invalidate the old confirmation on retry. */
function reopenUnstartedFeedback(sqlite: Database, id: string): void {
  sqlite.query(`update proposals set state = 'proposed', item_id = null, decided_at = null, decided_by = null,
    cause = json_set(cause, '$.revision', ?, '$.last_unstarted', ?), updated_at = ?
    where item_id = ? and kind = 'feedback' and state = 'accepted' and json_valid(cause)`)
    .run(randomBytes(16).toString("hex"), id, new Date().toISOString(), id);
}

/** Closes the items of work started here that ended, or never began. The timer's (routes/app.ts). */
export async function settleHere(sqlite: Database): Promise<void> {
  const road = startsHere(sqlite);
  if (!road) return;
  for (const q of sqlite.query(`select id, repo, change_id w, leased_at at, request from queue_items
    where lease_owner = ? and state = 'leased' and lease_token_sha256 is null and lease_expires_at is null and dedupe_key is null`)
    .all(HERE_OWNER) as { id: string; repo: string; w: string; at: string; request: string }[]) {
    const say = await road.ended({ work: q.w, repo: q.repo, at: q.at });
    if (say === null) continue;
    const now = new Date().toISOString(), failed = say.startsWith("No run began");
    sqlite.transaction(() => {
      const result = sqlite.query("update queue_items set state = ?, finished_at = ?, updated_at = ?, last_error = ? where id = ? and state = 'leased' and lease_owner = ? and lease_token_sha256 is null and lease_expires_at is null and dedupe_key is null")
        .run(failed ? "failed" : "done", now, now, failed ? say : null, q.id, HERE_OWNER);
      if (failed && result.changes && q.request.includes("signal:feedback-")) reopenUnstartedFeedback(sqlite, q.id);
    }).immediate();
  }
}
/** An older version queued work of the Hub's own on a Hub whose queue is off, where nothing takes it. Such an item never runs and no longer counts as taken: it
 *  is cancelled, its via renamed so no reader takes it for a start, and what waited for it may be started again. A queue that runners used is never touched. */
function dropUntaken(sqlite: Database): void {
  // where a runner ever took an item the queue is somebody's, off by a wrong start perhaps: it is left as it stands
  if (sqlite.query("select 1 x from queue_items where leased_at is not null and ifnull(lease_owner, '') <> ? union select 1 from runner_runs").get(HERE_OWNER)) return;
  const now = new Date().toISOString();
  const left = sqlite.query("select id, org_id org, json_extract(request, '$.via') via from queue_items where kind = 'start' and state = 'queued' and leased_at is null and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:') and json_valid(request)").all() as { id: string; org: string | null; via: string | null }[];
  for (const q of left) {
    if (!/^(take|repair|finding|signal|playbook|book|point|remark|a2a):|^holes$/.test(q.via ?? "")) continue;
    sqlite.transaction(() => {
      if (q.via!.startsWith("signal:feedback-") && !sqlite.query("select 1 from queue_items where id = ? and lease_epoch = 0 and attempts = 0").get(q.id)) return;
      const cancelled = sqlite.query("update queue_items set state = 'cancelled', finished_at = ?, updated_at = ?, last_error = ?, request = json_set(request, '$.via', ?) where id = ? and state = 'queued' and leased_at is null and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:')")
        .run(now, now, "Never started: the queue of this Hub is off. Start it again.", `was:${q.via}`, q.id);
      if (!cancelled.changes) return;
      if (q.via!.startsWith("signal:feedback-")) reopenUnstartedFeedback(sqlite, q.id);
      sqlite.query("update hole_findings set item_id = null, group_key = null where item_id = ?").run(q.id);
      sqlite.query("update scan_findings set state = 'open', item_id = null where item_id = ? and state = 'fixing'").run(q.id);
      sqlite.query("update book_edits set state = 'proposed', item_id = null where item_id = ?").run(q.id);
      sqlite.query("update preview_points set item_id = null where item_id = ?").run(q.id);
      if (q.via!.startsWith("repair:")) recordAction(sqlite, { actor: "loki", kind: "delivery.repair", target: q.via!.slice("repair:".length), result: "failed", org: q.org ?? "", detail: JSON.stringify({ say: "The repair never started: the queue of this Hub is off. Start it again.", item: null }) });
    })();
  }
}

/** How a piece of work ended, by its change id. ended is when the newest run ended; merged is true when the work index says the piece is merged. */
export interface WorkEnd { say: string; ended: string | null; merged: boolean; /** delivered or in history */ over: boolean; /** the question the newest run is stopped on; the work is not over */ asks: { source: string; run: string; question: string } | null }
/** Undefined: the index has no piece with this change id. Null: it has one and it still runs. */
function endOf(sqlite: Database, org: string, change: string): WorkEnd | null | undefined {
  const row = sqlite.query("select w.bucket bucket, w.state state, w.closed_because because, w.proof_label proof, r.ended_at ended, r.pr_url pr, w.latest_source source, w.latest_run run from work_index w left join runs r on r.source_id = w.latest_source and r.run_id = w.latest_run where w.org_id = ? and w.change_id = ? order by w.updated_at desc limit 1")
    .get(org, change) as { bucket: string; state: string; because: string | null; proof: string; ended: string | null; pr: string | null; source: string; run: string } | null;
  if (!row) return undefined;
  const over = row.bucket === "delivered" || row.bucket === "history";
  if (!over && !(row.bucket === "needs" && row.ended)) return null;
  const asks = over ? null : askedOf(dbOf(sqlite), row.source, row.run);
  const say = `${asks ? "Loki has a question before it can go on." : over ? `The work ended: ${(row.because ?? row.state).replace(/_/g, " ")}.` : `The work ended and waits for a person. Its proof: ${row.proof.replace(/_/g, " ")}.`}${row.pr ? ` Pull request: ${row.pr}` : ""}`;
  return { say, ended: row.ended, merged: row.state === "merged", over, asks };
}
/** An end from before the line that asked is of an earlier run of the same piece (an issue keeps its change id each time it is started): it says nothing about this start. */
export const endedBefore = (end: Pick<WorkEnd, "ended">, asked: string): boolean => end.ended !== null && Date.parse(end.ended) < Date.parse(asked);
/** Null while the piece runs or is not in the index. It reads the index as it stands: the caller brings it up to date (syncWork). */
export const workEndSay = (sqlite: Database, org: string, change: string): WorkEnd | null => endOf(sqlite, org, change) ?? null;

type Planned = { plan: Extract<StartPlan, { ok: true }>; target: string | undefined; body: unknown };
type Said = { status: 200 | 400 | 409 | 500; body: Record<string, unknown> };

export function mount(ctx: RouteCtx): void {
  const { act, db, repoDir, local } = ctx;
  // one registry for every Hub start (this file, control.ts retry and resume, and the issues list's "starting now" mark): routes/index.ts makes it
  const inflight = ctx.inflight ?? new Set<string>();
  const requests = ctx.requests ?? new StartRequests(null), watch = { requests, spawnImpl: ctx.spawnImpl ?? spawnStart, watchMs: ctx.startWatchMs ?? 0 };
  // The guards and planning both routes share: loopback JSON only, same-origin, a bounded body, a validated plan. A Response is a refusal.
  // HUB-QUEUE: after the loopback and origin guards, a start the queue takes (routes/queue.ts hubQueues) is enqueued, audited, and answered queued.
  const queued = async (c: Context, kind: string, f: (b: unknown) => QueueResult | null): Promise<Response | null> => {
    if (!ctx.queue || !local(c) || !originOk(c.req.header("origin"))) return null;
    const text = await c.req.text();
    let body: unknown;
    try { body = JSON.parse(text); } catch { return null; }
    const r = text.length > START_BODY_MAX ? null : f(body);
    if (!r) return null;
    audit(db, { kind, target: typeof (body as { target?: unknown; repo?: unknown } | null)?.target === "string" ? (body as { target: string }).target : String((body as { repo?: unknown } | null)?.repo ?? ""), result: r.status === 200 ? "queued" : "refused", detail: JSON.stringify(r.body).slice(0, 500) });
    return c.json(r.body, r.status);
  };
  const prepare = async (c: Context, kind: string): Promise<Planned | Response> => {
    if (!local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return c.json({ error: "body too large" }, 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return c.json({ error: "invalid JSON" }, 400); }
    const p = planHere(body, kind);
    return "plan" in p ? p : c.json(p.body, p.status);
  };
  /** The plan of one start on this machine, whichever road asks: the repository is one this Hub knows, the folder one a run may start in, and every option valid. */
  const planHere = (body: unknown, kind: string, folder?: string): Planned | Said => {
    const target = typeof (body as { target?: unknown } | null)?.target === "string" ? (body as { target: string }).target : undefined;
    // The dashboard sends the repository's name as it shows it (the GitHub name). When no known folder has that name, the name is resolved through the
    // checkouts Loki has seen and the origins their runs recorded; one match becomes the path, several stay ambiguous, none is refused as before.
    const b = body as { repo?: unknown; program?: unknown } | null, known = [repoDir, ...registryRepos(), ...(folder ? [folder] : [])];
    // a goal that is continued goes on in the folder that holds its record, also when two folders share that name (the Goals page then sends x/good) or the Hub has not listed it yet
    if (b?.program === true && typeof b.repo === "string" && b.repo !== "" && target) { const at = goalFolder(db, repoDir, b.repo, target); if (at) { known.push(at); b.repo = at; } }
    if (b && typeof b.repo === "string" && b.repo !== "" && !b.repo.includes("/") && !known.some((k) => basename(resolve(k)) === b.repo)) {
      const hits = repoPathsByName(db, b.repo);
      if (hits.length === 1) { known.push(hits[0]!); b.repo = hits[0]!; }
      else if (hits.length > 1) { audit(db, { kind, target, result: "refused", detail: `${hits.length} checkouts match ${b.repo}` }); return { status: 400, body: { error: `${hits.length} checkouts on this machine belong to ${b.repo}; start the run from the one you mean with loki start` } }; }
    }
    const plan = planStart(body, known, ctx.startBin);
    if (!plan.ok) { audit(db, { kind, target, result: "refused", detail: plan.error }); return { status: plan.status ?? 400, body: { error: plan.error } }; }
    return { plan, target, body };
  };
  type Refusal = { status: 403 | 409; code: "agent_refused" | "not_local" | "stopped"; error: string };
  /** Why nothing of this repository starts here now: a stop of everything or of its organisation, or a halted queue. Every start in this file asks this. */
  const stopHere = (repo: string | null): Refusal | null => {
    const sqlite = ctx.sqlite ?? (db as unknown as { $client: Database }).$client;
    if (!stoppedFor(sqlite, { org: tenantOf(db, repo) }) && !queueSettings(sqlite).halted) return null;
    return { status: 409, code: "stopped", error: "Everything on this Hub is stopped, so nothing starts until a person lifts the stop." };
  };
  /** Why this caller may not make a repository for the folder of this name now; null when they may. */
  const mayMake = (name: string): Refusal | null => {
    const a = currentActor(), org = ownerOrg(db);
    if (a && (isAgentActor(a) || a.kind === "service")) return { status: 403, code: "agent_refused", error: "An agent cannot do this for a person." };
    if (tenantOf(db, name) !== org || (a && a.kind !== "owner" && (a.orgId !== org || (a.repos !== null && !a.repos.includes(name.toLowerCase()))))) return { status: 403, code: "not_local", error: "You may not start work in this repository." };
    return stopHere(name);
  };
  /** One start on this machine, from its plan to the first true answer: the registry of starts in flight, the folder of a new app, the request and its log, the spawn and the audit row.
   *  POST /v1/start and a yes in a conversation both come through here. kept: the start is written down before its process exists, so a restart of this Hub finds it. */
  const begin = async (p: Planned, url: string | undefined, kept?: { work: string; starts: string | null; env: Record<string, string>; opened: (id: string) => void }): Promise<Said> => {
    const { plan, target } = p;
    const keys = startKeys(target, plan.cwd), free = () => { for (const k of keys) inflight.delete(k); };
    if (startClash(keys, inflight)) { audit(db, { kind: "run.start", target, result: "conflict", detail: "start already in flight" }); return { status: 409, body: { error: keys.length > 1 ? "a run of this repository is already starting or running from this folder, or this issue is already starting from this Hub" : "a run is already starting or running in this repo", code: "start_busy", retry_after_s: 20 } }; }
    for (const k of keys) inflight.add(k); // before the folder is made, so two presses at once cannot both start in it
    let repo: { repo_url: string; repo_say: string } | null = null;
    if (plan.newApp) {
      const wanted = (p.body as { make_repo?: unknown } | null)?.make_repo === true;
      const no = wanted ? mayMake(plan.newApp) : null;
      if (no) { free(); audit(db, { kind: "run.start", target, result: "refused", detail: no.error }); return { status: 409, body: { error: no.error, code: no.code } }; }
      const made = await makeAppFolder(plan.cwd);
      if (!made.ok) { free(); audit(db, { kind: "run.start", target, result: "refused", detail: made.error }); return { status: 409, body: { error: made.error } }; }
      rememberRepo(db, plan.cwd);
      if (wanted) { // before the run, so its work ends as a pull request; a failure starts nothing and leaves the folder free for the next start
        const r = await makeRemote(db, ctx.ghImpl ?? cloneGh, plan.cwd, plan.newApp);
        // a folder nobody used yet that has its repository: an earlier press made it and its run never began
        const there = !r.ok && r.code === "has_remote" && !!r.url;
        // a stop may have come while the code host answered
        const late = mayMake(plan.newApp);
        if (late || !(there || (r.ok && r.pushed))) { free(); const error = late?.error ?? (r.ok ? r.say : r.error); audit(db, { kind: "run.start", target, result: "refused", detail: error.slice(0, 500) }); return { status: 409, body: { error, ...(late ? { code: late.code } : {}) } }; }
        repo = { repo_url: r.url!, repo_say: r.ok ? r.say : r.error };
      }
    }
    const issueM = target ? ISSUE_TARGET.exec(target.trim()) : null;
    const b = p.body as RunOpts;
    const req = requests.open({ kind: "run.start", target: target ?? null, cwd: plan.cwd, issues: issueM ? [Number(issueM[2])] : [], opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles } });
    const at = kept?.starts ? { starts: kept.starts } : null, lost = kept && at ? keepRequest(at, kept.work, req.id) : null;
    if (lost !== null) { free(); audit(db, { kind: "run.start", target, result: "error", detail: lost }); return { status: 500, body: { error: lost } }; }
    kept?.opened(req.id);
    const spawnImpl = at && !ctx.spawnImpl ? ((argv: string[], ...rest) => spawnStart(keepsItself(at, req.id, argv), ...rest)) as typeof spawnStart : watch.spawnImpl;
    const r = await spawnWatched({ ...watch, spawnImpl }, req, plan.argv, plan.cwd, { ...plan.env, ...hubEnv(url), ...kept?.env }, free);
    if ("error" in r) { free(); audit(db, { kind: "run.start", target, result: "error", detail: r.error }); return { status: 500, body: { error: r.error } }; }
    const a = startAnswer(r.view, plan.newApp ? { folder: plan.cwd, app: plan.newApp } : {});
    if (repo) Object.assign(a.body, repo);
    audit(db, { kind: "run.start", target, result: r.view.state === "refused" ? "refused" : "started", detail: `pid ${r.view.pid}; request ${req.id}; ${r.view.command}${r.view.state === "refused" ? `; ${r.view.reason ?? ""}` : ""}`.slice(0, 2000) });
    return a;
  };
  const handler = async (c: Context) => {
    const q = await queued(c, "run.start", (b) => ((b as RunOpts | null)?.program === true || typeof (b as { new_app?: unknown } | null)?.new_app === "string" ? null : hubStart(ctx, b))); // a new app is made in a folder on this machine, so it never goes to the queue; HUB-QUEUE: a start for the work queue (routes/queue.ts); null: spawn here. A queue item is one run, so a long goal never goes there
    if (q) return q;
    const p = await prepare(c, "run.start");
    if (p instanceof Response) return p;
    const named = (p.body as { repo?: unknown } | null)?.repo;
    const stop = stopHere(ISSUE_TARGET.exec(p.target?.trim() ?? "")?.[1] ?? (typeof named === "string" ? named : null));
    if (stop) {
      audit(db, { kind: "run.start", target: p.target, result: "refused", detail: stop.error });
      return c.json({ error: stop.error, code: stop.code }, stop.status);
    }
    const r = await begin(p, c.req.url);
    return c.json(r.body, r.status);
  };
  if (ctx.sqlite && ctx.act === ctx.app && !ctx.far) {
    const sqlite = ctx.sqlite, starts = requests.dir ? join(requests.dir, "here") : null;
    /** The work this process starts or started: null until its request is open. */
    const mine = new Map<string, string | null>();
    // a line's own work id is never used again, so any start kept under it is this one; the day leaves room for a chat system whose clock differs
    const since = (at: string): string => new Date((Date.parse(at) || 0) - 86_400_000).toISOString();
    const prior = async (w: HereWork): Promise<boolean> => starts !== null && await priorStart({ starts }, w.work, since(w.at), startFolder(db, repoDir, w.repo)) !== null;
    const why = (repo: string): string | null => {
      const org = ownerOrg(db), a = currentActor();
      if (tenantOf(db, repo) !== org || (a && a.kind !== "owner" && (a.orgId !== org || (a.repos !== null && !a.repos.includes(repo.toLowerCase()))))) return "With its queue off this Hub starts work only in the repositories of its own organisation, and this is not one of those you may start work in.";
      const stop = stopHere(repo);
      if (stop) return stop.error;
      // the run asks again before it spends, under the same person, and may then spend no more than what is left
      const cap = checkCaps(db, { person: a?.kind === "user" ? a.userId : null, repo }).stop;
      if (cap) return `${cap}.`;
      return startFolder(db, repoDir, repo) ? null : `${repo} has no folder on the computer that runs this Hub, so add it under Repositories in the Hub first and then ask again.`;
    };
    if (!ctx.queue) dropUntaken(sqlite);
    HERE.set(sqlite, {
      why,
      busy(repo) { const folder = startFolder(db, repoDir, repo); return !!folder && startClash(startKeys(undefined, folder), inflight); },
      async start(w) {
        mine.set(w.work, null);
        try {
          if (await prior(w)) return { ok: true }; // begun just before this Hub was restarted: taken up, never started a second time
          const no = why(w.repo), a = currentActor();
          if (no) return { ok: false, error: no };
          const folder = startFolder(db, repoDir, w.repo)!, p = planHere({ ...w.opts, target: w.issue ?? maskForModel(w.goal), repo: folder }, "run.start", folder);
          const env = { LOKI_CHANGE_ID: w.work, LOKI_TRACE_ID: w.trace, ...(a?.kind === "user" && a.userId ? { LOKI_ACTOR: a.userId } : w.actor && w.actor !== "owner" ? { LOKI_ACTOR: w.actor } : {}), ...(w.startedBy ? { LOKI_STARTED_BY: w.startedBy } : {}) };
          const r = "plan" in p ? await begin(p, w.url, { work: w.work, starts, env, opened: (id) => { mine.set(w.work, id); } }) : p;
          return r.body.ok === true ? { ok: true } : { ok: false, error: String(r.body.error ?? "the start was refused") };
        } finally { if (mine.get(w.work) === null) mine.delete(w.work); }
      },
      async ended(w) {
        const id = mine.get(w.work);
        if (id === null) return null;
        syncWork(db);
        const end = endOf(sqlite, ownerOrg(db) ?? "", w.work);
        if (end !== undefined) return end?.say ?? null;
        const none = (reason: string | null): string => `No run began${reason ? `: ${reason.replace(/[.\s]+$/, "")}` : ", because this Hub was stopped while it was starting"}. Send your start line again to try once more.`;
        const rq = id ? requests.get(id) : undefined;
        if (rq) {
          requests.look(rq);
          const v = requests.view(rq);
          return v.runs.length || v.state === "starting" || v.state === "running" ? null : none(v.reason ?? "Loki ended before it");
        }
        return await prior(w) ? null : none(null);
      },
    });
  }
  // Check first: the same plan with --dry-run (flags validated, preflight run, provider, model and cap printed; no model call, nothing started).
  // An owner/repo#N target takes the route-only preview of bin/loki, which prints the route and does not read the issue or validate role values.
  act.post("/v1/start/check", async (c: Context) => {
    const p = await prepare(c, "run.check");
    if (p instanceof Response) return p;
    const { plan, target } = p;
    if (plan.argv[1] === "workspace") return c.json({ error: "Check first is not available for workspace runs" }, 400);
    if (plan.newApp) { const made = await makeAppFolder(plan.cwd); if (!made.ok) return c.json({ error: made.error }, 409); }
    const goal = plan.argv.at(-1) === "--program"; // the CLI's dry run has no goal preview and refuses the flag: the other options are checked, and the answer says so
    const r = await (ctx.checkImpl ?? runCheck)([...(goal ? plan.argv.slice(0, -1).filter((a) => a !== "--hub") : plan.argv), "--dry-run"], plan.cwd, plan.env);
    audit(db, { kind: "run.check", target, result: r.exit === 0 ? "ok" : "failed", detail: `exit ${r.exit}` });
    return c.json({ ok: r.exit === 0, exit: r.exit, output: goal ? `${r.output}\nA long goal has no preview: Loki plans its parts after you start it. Only the options above were checked.` : r.output });
  });
  act.post("/v1/runs", handler);
  act.post("/v1/start", handler);

  // POST /v1/repos/add {repo: "owner/name"} -> gh repo clone into the apps folder, so Start can pick it. 200 {repo, folder}; 409 {error} in gh's own words,
  // or "This repository is already on this machine." Loopback, same-origin, JSON, audited.
  act.post("/v1/repos/add", async (c: Context) => {
    const refuse = (status: 400 | 403 | 409 | 413, error: string, target?: string) => { audit(db, { kind: "repo.add", target, result: "refused", detail: error }); return c.json({ error }, status); };
    if (!local(c)) return refuse(403, "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(403, "origin not allowed");
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return refuse(413, "body too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { return refuse(400, "invalid JSON"); }
    const repo = (body as { repo?: unknown } | null)?.repo;
    if (typeof repo !== "string") return refuse(400, "Name the repository as owner/name, then press Add again.");
    const r = await addRepo(db, ctx.ghImpl ?? cloneGh, repo);
    audit(db, { kind: "repo.add", target: repo.slice(0, 200), result: r.ok ? "added" : "refused", detail: r.ok ? "cloned" : r.error });
    return r.ok ? c.json({ repo: r.repo, folder: r.folder }) : c.json({ error: r.error }, r.status);
  });

  // GET /v1/repos/remote?source=&run= or ?repo=<folder name>: whether this folder has a repository on a code host. POST {source, run or repo, name}: makes a
  // private one and pushes. The folder comes from this Hub's own records, never from a path in the request.
  const remoteFolder = (q: { source?: unknown; run?: unknown; repo?: unknown }): string | null => {
    if (typeof q.source === "string" && typeof q.run === "string") return runFolderOf(db, q.source, q.run);
    const hits = typeof q.repo === "string" && q.repo ? repoPathsByName(db, q.repo) : [];
    return hits.length === 1 ? hits[0]! : null;
  };
  const NO_FOLDER = "This work has no folder on the computer that runs this Hub.";
  act.get("/v1/repos/remote", async (c: Context) => {
    if (!ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host"))) return c.json({ error: "loopback requests only", code: "not_local" }, 403);
    const folder = remoteFolder({ source: c.req.query("source"), run: c.req.query("run"), repo: c.req.query("repo") });
    if (!folder) return c.json({ error: NO_FOLDER, code: "not_local" }, 409);
    const name = basename(folder), origin = readOriginUrl(folder), url = origin ? webUrl(origin) : null;
    const has = !!origin && await originHasBranch(folder), no = mayMake(name);
    return c.json({ has, url, name, can: !has && !no, why_not: has ? null : no?.error ?? null, say: has ? "This app has a repository on a code host." : "This app has no repository on a code host, so it has no pull request and nothing to merge." });
  });
  act.post("/v1/repos/remote", async (c: Context) => {
    const refuse = (status: 400 | 403 | 409 | 413 | 502, code: string, error: string, target?: string) => { audit(db, { kind: "repo.remote", target, result: "refused", detail: error.slice(0, 500) }); return c.json({ error, code }, status); };
    if (!local(c)) return refuse(403, "not_local", "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(403, "not_local", "origin not allowed");
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return refuse(413, "host_refused", "body too large");
    let body: { source?: unknown; run?: unknown; repo?: unknown; name?: unknown } | null;
    try { body = JSON.parse(text) as typeof body; } catch { return refuse(400, "host_refused", "invalid JSON"); }
    const folder = remoteFolder(body ?? {});
    if (!folder) return refuse(409, "not_local", NO_FOLDER);
    const no = mayMake(basename(folder));
    if (no) return refuse(no.status, no.code, no.error, basename(folder));
    const r = await makeRemote(db, ctx.ghImpl ?? cloneGh, folder, typeof body?.name === "string" ? body.name : basename(folder));
    return r.ok ? c.json({ ok: true, url: r.url, pushed: r.pushed, say: r.say }) : c.json({ error: r.error, code: r.code }, r.status);
  });

  // POST /v1/repos/start-issues {repo, numbers[], where: "managed"|"checkout", checkout?, per_run_usd? (absent, null or empty: no cost cap), parallel?, tries?}
  //   -> 200 {ok: true, pid, command, batch, issues: IssueAnswer[]} when at least one issue started (one detached loki start for all of them),
  //   -> 409 {ok: false, error, issues: IssueAnswer[]} when none did (each refused or skipped with its reason), other refusals {error} with 400/403/413/502/500.
  // Per issue: refused when it is already starting from this Hub (key: repository and number) or a live lease in the record holds it; skipped when an
  // open Loki pull request covers it (fail closed: no start when gh cannot list the open pull requests). One audit row per issue.
  act.post("/v1/repos/start-issues", async (c: Context) => {
    const kind = "run.start_issues";
    const q = await queued(c, kind, (b) => hubStartIssues(ctx, b)); // HUB-QUEUE: one queue item per issue instead of a spawn here
    if (q) return q;
    const refuse = (status: 400 | 403 | 413 | 500 | 502, error: string, target?: string) => { audit(db, { kind, target, result: status === 500 || status === 502 ? "error" : "refused", detail: error }); return c.json({ error }, status); };
    if (!local(c)) return refuse(403, "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(403, "origin not allowed");
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return refuse(413, "body too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { return refuse(400, "invalid JSON"); }
    const repo = (body as { repo?: unknown } | null)?.repo;
    const known = typeof repo === "string" ? resolveRepo(db, repo) : null;
    if (!known || !known.ownerName) return refuse(400, "repo is not a GitHub repository this machine knows", typeof repo === "string" ? repo.slice(0, 200) : undefined);
    const target = known.ownerName;
    const first = planMany(body, known.dir ? [known.dir] : [], ctx.startBin);
    if (!first.ok) return refuse(400, first.error, target);
    const m = checkMany(body);
    if (!m.ok) return refuse(400, m.error, target);
    const tries = (body as { tries?: unknown }).tries;
    const many = runFlags({ tries });
    if (!many.ok) return refuse(400, many.error, target);
    const covered = await openLokiPrs(ctx.ghImpl ?? defaultGh, known.ownerName);
    if (!covered) return refuse(502, "could not list the open pull requests with gh, so a start could open a duplicate; nothing was started", target);
    const stop = stopHere(target); // asked after the code host answered: a stop may have come meanwhile
    if (stop) {
      audit(db, { kind, target, result: "refused", detail: stop.error });
      return c.json({ error: stop.error, code: stop.code }, stop.status);
    }
    const answers: IssueAnswer[] = [], go: number[] = [];
    for (const n of m.b.numbers) {
      const lease = liveLease(known.dir, n), pr = covered.get(n);
      if (inflight.has(issueKey(known.key, n))) answers.push({ number: n, status: "refused", reason: "this issue is already starting or running from this Hub", code: "in_flight" });
      else if (lease) answers.push({ number: n, status: "refused", reason: `run ${lease.run_id} holds this issue (until ${lease.expires_at})`, code: "leased", run_id: lease.run_id, until: lease.expires_at });
      else if (pr?.cover === "ready") answers.push({ number: n, status: "skipped", reason: `its Loki pull request ${pr.url} is ready for review; review it there`, code: "covered_by_pr", pr_url: pr.url });
      else if (pr?.cover === "nothing_open") answers.push({ number: n, status: "skipped", reason: `its draft pull request ${pr.url} lists nothing left open; finish it or mark it ready there`, code: "draft_nothing_open", pr_url: pr.url });
      else if (pr) { answers.push({ number: n, status: "started", reason: `continues the draft ${pr.url} (${pr.open_holds} open item${pr.open_holds === 1 ? "" : "s"})`, code: "continue_draft", pr_url: pr.url }); go.push(n); }
      else { answers.push({ number: n, status: "started", reason: null, code: null }); go.push(n); }
    }
    const each = (result: (a: IssueAnswer) => string, detail: (a: IssueAnswer) => string) => { for (const a of answers) audit(db, { kind: "run.start_issue", target: `${target}#${a.number}`, result: result(a), detail: detail(a) }); };
    if (go.length === 0) {
      each((a) => a.status, (a) => a.reason ?? "");
      return c.json({ ok: false, error: "nothing was started", issues: answers }, 409);
    }
    const plan = planMany({ ...(body as object), numbers: go }, [known.dir!], ctx.startBin);
    if (!plan.ok) return refuse(400, plan.error, target);
    const keys = go.map((n) => issueKey(known.key, n));
    for (const k of keys) inflight.add(k);
    const req = requests.open({ kind: "run.start_issues", target, cwd: plan.cwd, recordDir: known.dir, issues: go, opts: { ...(m.b.per_run_usd === null ? {} : { budget: m.b.per_run_usd }), ...(tries === undefined ? {} : { tries }) } });
    const r = await spawnWatched(watch, req, plan.argv, plan.cwd, { ...plan.env, ...many.env, ...hubEnv(c.req.url) }, () => { for (const k of keys) inflight.delete(k); });
    if ("error" in r) {
      for (const k of keys) inflight.delete(k);
      each((a) => (a.status === "started" ? "error" : a.status), (a) => (a.status === "started" ? r.error : a.reason ?? ""));
      return c.json({ error: r.error }, 500);
    }
    const v = r.view, shown = v.command;
    if (v.state === "refused") { // the CLI refused at once: no issue of this click started, and each says so in the CLI's own words
      for (const a of answers) if (a.status === "started") { a.status = "refused"; a.reason = v.reason; a.code = "cli_refused"; }
      each((a) => a.status, (a) => (a.code === "cli_refused" ? `request ${req.id}; ${a.reason ?? ""}` : a.reason ?? ""));
      const x = startAnswer(v, { issues: answers });
      return c.json(x.body, x.status);
    }
    let batch: string | null = `hub-${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}-${randomBytes(3).toString("hex")}`;
    try { writeBatch(known.dir!, { id: batch, numbers: go, per_run_usd: m.b.per_run_usd, parallel: m.b.parallel, pid: v.pid, pid_start: processStartTime(v.pid) ?? "", created_at: new Date().toISOString(), where: m.b.where, checkout: m.b.checkout, ...(many.env.LOKI_E10_ATTEMPTS === undefined ? {} : { tries: Number(many.env.LOKI_E10_ATTEMPTS) }) }); } catch { batch = null; }
    each((a) => a.status, (a) => (a.status === "started" ? `pid ${v.pid}; request ${req.id}; batch ${batch ?? "not written"}; ${shown}` : a.reason ?? ""));
    const x = startAnswer(v, { batch, issues: answers });
    return c.json(x.body, x.status);
  });

  // GET /v1/start-requests/:id: what became of one start this Hub spawned (spawn.ts StartView). Loopback only, on the same router as the starts,
  // declared machine in auth.ts (its output is this machine's). 404 code request_not_found once the Hub restarted or it aged out (newest 200 kept).
  act.get("/v1/start-requests/:id", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "loopback only", code: "loopback_only" }, 403);
    const r = requests.get(c.req.param("id") ?? "");
    if (!r) return c.json({ error: "this start is not known to this Hub (it restarted since, or the start is older than its last 200)", code: "request_not_found" }, 404);
    requests.look(r);
    return c.json(requests.view(r));
  });
}
