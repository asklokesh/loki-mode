// GET /v1/improve/causes?repo=&since=: the "Why runs fail" view of the dashboard (loki improve). New file: no route owns cross-run failure causes.
// Read only, no new table: the records are computed from the events this server already stores, with the same functions `loki improve --json` uses
// (loki-ts metrics/improve.ts recordOf, metrics/improve_causes.ts causesOf). A receipt is added only for a repository in local_repos, at a path this
// route builds itself from that row's realpath and a run id that matches the run-id pattern. The `path` an event names is never opened: events can
// come from another machine.
//
// It also serves what a repository's loop holds and what Loki may do alone there (13.22.0): GET /v1/learning and the four acts on it (try a note or take it
// back; allow a kind of change or take that back). The loop, the policy and their sentences are loki-ts's (metrics/improve_loop.ts, ship/merge_policy.ts,
// metrics/scorecard.ts); here they are held to the caller's organisation, an act is for a person only, and each act leaves one audit row.
import { readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join, sep } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { Context } from "hono";
import type { Db } from "../../db/migrate.ts";
import { events, localRepos, runs } from "../../db/schema.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { runFilterQuery, runKeysMatching } from "../runs.ts";
import type { EventEnvelope } from "../../../../../loki-ts/src/engine10/types.ts";
import { recordOf, runLessonIdsOf, type ImproveRecord } from "../../../../../loki-ts/src/metrics/improve.ts";
import { causesOf, escalationTopRank, sinceOf, type CausesReport } from "../../../../../loki-ts/src/metrics/improve_causes.ts";
import { runOwnerAlive } from "../../../../../loki-ts/src/util/run_pid.ts";
import { isDiscarded } from "../../../../../loki-ts/src/util/run_outputs.ts";
import { decide, loopView } from "../../../../../loki-ts/src/metrics/improve_loop.ts";
import { cardParts, peopleRecord, type CardParts } from "../../../../../loki-ts/src/metrics/scorecard.ts";
import { personOf } from "../../../../../loki-ts/src/ship/ledger.ts";
import { allowAlone, aloneState, takeBackAlone } from "../../../../../loki-ts/src/ship/merge_policy.ts";
import { cleanQuoted } from "../../../../../loki-ts/src/util/redact.ts";
import type { RouteCtx } from "./index.ts";
import { sameOrigin } from "./session_control.ts";
import { repoDirsOf } from "./workspace.ts";

/** The newest runs one answer reads. */
export const CAUSES_MAX_RUNS = 200;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Every file this route touches, so a test can see what it opened. */
export interface CausesIo {
  readFile: (path: string) => string;
  realpath: (path: string) => string;
  alive: (runDir: string) => boolean;
  discarded: (runsDir: string, runId: string) => boolean;
}
export const defaultCausesIo: CausesIo = {
  readFile: (p) => readFileSync(p, "utf8"),
  realpath: (p) => realpathSync(p),
  alive: (d) => runOwnerAlive(d),
  discarded: (root, id) => isDiscarded(root, id),
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
/** The repository part of an issue ref (owner/name#N), as the dashboard's sidebar names it. */
const issueRepo = (ref: string | null): string | null => (ref && /^[^/\s]+\/[^#\s]+#\d+$/.test(ref) ? ref.split("#")[0]! : null);

/** The receipt of one run of a local repository, or null. The path is built here (realpath + run id), contained in the run folder, and parsed as an object. */
function localReceipt(io: CausesIo, repoReal: string, runId: string): { receipt: Obj | null; runDir: string | null; root: string | null } {
  if (!RUN_ID.test(runId) || runId.includes("..")) return { receipt: null, runDir: null, root: null };
  let root: string, runDir: string;
  try {
    root = io.realpath(join(repoReal, ".loki", "runs"));
    runDir = io.realpath(join(root, runId));
    if (runDir !== join(root, runId)) return { receipt: null, runDir: null, root: null };
  } catch { return { receipt: null, runDir: null, root: null }; }
  try {
    const file = io.realpath(join(runDir, "receipt.json"));
    if (!file.startsWith(runDir + sep)) return { receipt: null, runDir, root };
    const j = JSON.parse(io.readFile(file)) as unknown;
    return { receipt: isObj(j) ? j : null, runDir, root };
  } catch { return { receipt: null, runDir, root }; }
}

/** The causes report for the stored runs (at most the newest CAUSES_MAX_RUNS), narrowed by repo and since. Never throws on a bad record: a run that
 *  cannot be read is skipped as unreadable. `repo` matches a run's origin repository (owner/name, or its name), the repository of its issue ref, the
 *  name of its local checkout, or its source id. */
export function causesFromDb(db: Db, q: { repo: string | null; since: string | null; keys?: ReadonlySet<string> }, io: CausesIo = defaultCausesIo, topRank: number = escalationTopRank()): CausesReport {
  const locals = new Map(db.select().from(localRepos).all().map((r) => [r.sourceId, r] as const));
  const want = q.repo;
  const rows = db.select({ sourceId: runs.sourceId, runId: runs.runId, originRepo: runs.originRepo, issueRef: runs.issueRef, startedAt: runs.startedAt, endedAt: runs.endedAt }).from(runs).all()
    .filter((r) => !q.keys || q.keys.has(`${r.sourceId}\0${r.runId}`)).filter((r) => want === null || r.originRepo === want || (r.originRepo ?? "").endsWith(`/${want}`) || issueRepo(r.issueRef) === want || locals.get(r.sourceId)?.name === want || r.sourceId === want)
    .sort((a, b) => ((b.startedAt ?? "") < (a.startedAt ?? "") ? -1 : (b.startedAt ?? "") > (a.startedAt ?? "") ? 1 : b.runId < a.runId ? -1 : b.runId > a.runId ? 1 : 0))
    .slice(0, CAUSES_MAX_RUNS);
  const records: ImproveRecord[] = [], eventsOf = new Map<string, { events: EventEnvelope[]; repo: string }>();
  for (const r of rows) {
    let rec: ImproveRecord;
    try {
      const evs: EventEnvelope[] = db.select().from(events).where(and(eq(events.sourceId, r.sourceId), eq(events.runId, r.runId))).orderBy(asc(events.seq)).all()
        .map((e) => ({ v: 1, seq: e.seq, ts: e.ts, run: e.runId, type: e.type, stage: e.stage, data: isObj(e.data) ? e.data : {} }));
      const local = locals.get(r.sourceId);
      let repoReal: string | null = null;
      if (local) { try { repoReal = io.realpath(local.realpath); } catch { repoReal = null; } }
      const lr = repoReal ? localReceipt(io, repoReal, r.runId) : { receipt: null, runDir: null, root: null };
      const alive = lr.runDir ? (() => { try { return io.alive(lr.runDir!); } catch { return false; } })() : r.endedAt === null;
      const discarded = lr.root ? (() => { try { return io.discarded(lr.root!, r.runId); } catch { return false; } })() : false;
      rec = recordOf({ run_id: r.runId, events: evs, receipt: lr.receipt, applied: [], alive, discarded, unreadable: evs.length === 0 });
      eventsOf.set(r.runId, { events: evs, repo: repoReal ?? "" });
    } catch {
      rec = recordOf({ run_id: r.runId, events: [], receipt: null, applied: [], alive: false, discarded: false, unreadable: true });
    }
    if (q.since && rec.at !== null && rec.at < q.since) continue;
    records.push(rec);
  }
  return causesOf(records, { topRank, hasRunLesson: (id) => { const x = eventsOf.get(id); return !!x && runLessonIdsOf(x.repo, x.events).length > 0; } });
}

/** What loki-ts answers, as far as this route reads it: every `can` is stripped for a caller who may not act. */
export interface LearningLoop { candidates: { can: string[] }[] }
export interface LearningAlone { kinds: { can: string[]; say?: string }[] }
type Said = { ok: boolean; say: string };
export interface LearningIo {
  loopView: (repoDir: string) => Promise<LearningLoop>;
  decide: (repoDir: string, id: string, what: "try" | "take_back", by: string) => Promise<Said>;
  aloneState: (repoDir: string) => Promise<LearningAlone>;
  allowAlone: (repoDir: string, kind: string, by: string) => Promise<Said>;
  takeBackAlone: (repoDir: string, kind: string, a: { by: string | null; why: string }) => Promise<Said>;
  cardParts: (repoDir: string) => Promise<CardParts | null>;
  peopleRecord: (p: CardParts) => Promise<unknown>;
}
/** The one seam between these routes and loki-ts, so a test can stand in for it. */
export const learningIo: LearningIo = {
  loopView: async (d) => loopView(d),
  decide: async (d, id, what, by) => decide(d, id, what, by),
  aloneState: (d) => aloneState(d),
  allowAlone: (d, kind, by) => allowAlone(d, kind, by),
  takeBackAlone: (d, kind, a) => takeBackAlone(d, kind, a),
  cardParts: (d) => cardParts(d),
  peopleRecord: async (p) => peopleRecord(p),
};

export const NO_CHECKOUT = "This repository has no checkout on the machine that serves this page. Its notes and what Loki may do alone are read where it is: loki improve loop, loki merge policy.";
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const why = (e: unknown): string => cleanQuoted(e instanceof Error ? e.message : String(e), 300);

/** The name an act is signed under: a signed-in person's own, the owner's, or, for an owner token that carries no name, this machine's account (as routes/ship.ts does). */
const signer = (): string => {
  const a = currentActor(), name = a?.kind === "user" && a.userId ? a.userId : actorLabel();
  return a?.kind !== "user" && personOf(name).startsWith("error:") ? userInfo().username : name; // a user's name that cannot be signed is refused, never swapped
};

/** The five /v1/learning routes. */
function mountLearning(ctx: RouteCtx): void {
  /** The owner reads every repository; anyone else, those of their own organisation. */
  const inOrg = (repo: string): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || (!!a.orgId && tenantOf(ctx.db, repo) === a.orgId);
  };
  const notFound = { error: "repository not found", code: "repo_not_found" };

  ctx.app.get("/v1/learning", async (c) => {
    const repo = c.req.query("repo") ?? "";
    if (!REPO_NAME.test(repo)) return c.json({ error: "name the repository as owner/name", code: "repo_required" }, 400);
    if (!inOrg(repo)) return c.json(notFound, 404);
    const dir = repoDirsOf(ctx.db, repo)[0];
    if (!dir) return c.json({ repo, local: false, say: NO_CHECKOUT });
    const said: { loop_say?: string; alone_say?: string; people_say?: string } = {};
    let loop: LearningLoop | null = null, alone: LearningAlone | null = null, people: unknown = null;
    try { loop = await learningIo.loopView(dir); } catch (e) { said.loop_say = `What Loki learned here could not be read: ${why(e)}`; }
    try { alone = await learningIo.aloneState(dir); } catch (e) { said.alone_say = `What Loki may do alone here could not be read: ${why(e)}`; }
    try {
      const parts = await learningIo.cardParts(dir);
      people = parts ? await learningIo.peopleRecord(parts) : null;
    } catch (e) { said.people_say = `What people's own changes show could not be read: ${why(e)}`; }
    // a viewer reads and nothing else, so no button is offered to them
    const a = currentActor(), can_act = !a || a.kind === "owner" || (a.kind === "user" && a.scopes.includes("work:start"));
    if (!can_act) {
      if (loop) loop = { ...loop, candidates: loop.candidates.map((x) => ({ ...x, can: [] })) };
      if (alone) alone = { ...alone, kinds: alone.kinds.map((x) => ({ ...x, can: [] })) };
    }
    // letting a kind merge without a reviewer is an administrator's; taking it back is not
    const admin = !a || a.kind === "owner" || a.scopes.includes("org:admin");
    if (can_act && !admin && alone) alone = { ...alone, kinds: alone.kinds.map((x) => (x.can.includes("allow") ? { ...x, can: x.can.filter((w) => w !== "allow"), say: `${x.say ?? ""} An administrator can allow it.`.trim() } : x)) };
    return c.json({ repo, local: true, loop, alone, people, can_act, ...said });
  });

  /** One act: the guards in order, the function, and one audit row whatever the answer. */
  const act = async (c: Context, kind: string, subject: (body: Record<string, unknown>) => string, run: (dir: string, what: string, by: string) => Promise<Said>): Promise<Response> => {
    let body: Record<string, unknown> = {};
    try { const v = JSON.parse(await c.req.text()) as unknown; if (isObj(v)) body = v; } catch { /* no body: no repository, refused below */ }
    const repo = typeof body["repo"] === "string" && REPO_NAME.test(body["repo"]) ? body["repo"] : "";
    const what = subject(body);
    const row = (result: "ok" | "refused", say: string, org?: string | null): void => {
      audit(ctx.db, { kind, target: `${repo || "-"}/${cleanQuoted(what, 100) || "-"}`, result, org, detail: JSON.stringify({ trace_id: null, source: null, run: null, goal: null, work: null, session: null, say }) });
    };
    const no = (status: 400 | 403 | 404 | 409, code: string, say: string, org?: string | null): Response => { row("refused", say, org); return c.json({ error: say, code }, status); };
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return no(400, "bad_content_type", "content-type must be application/json");
    if (!sameOrigin(c)) return no(403, "origin_not_allowed", "origin not allowed");
    const a = currentActor();
    if (!a || isAgentActor(a) || (a.kind !== "owner" && a.kind !== "user")) return no(403, "person_only", "only a person can do this; a run, an agent or a service cannot");
    if (!repo) return no(400, "repo_required", "name the repository as owner/name");
    if (!inOrg(repo)) return no(404, notFound.code, notFound.error);
    const org = tenantOf(ctx.db, repo);
    if (!what) return no(400, "kind_required", "name the kind of change", org);
    const dir = repoDirsOf(ctx.db, repo)[0];
    if (!dir) return no(409, "refused", NO_CHECKOUT, org);
    let got: Said;
    try { got = await run(dir, what, signer()); } catch (e) { return no(409, "refused", `That could not be done: ${why(e)}`, org); }
    if (!got.ok) return no(409, "refused", got.say, org);
    row("ok", got.say, org);
    return c.json({ ok: true, say: got.say });
  };
  const kindOf = (body: Record<string, unknown>): string => (typeof body["kind"] === "string" ? body["kind"].slice(0, 100) : "");

  /** The page shows the note's words, never its id: the sentence says "The note". */
  const byName = async (id: string, done: Promise<Said>): Promise<Said> => {
    const got = await done;
    return { ...got, say: got.say.replaceAll(id, "The note") };
  };
  ctx.app.post("/v1/learning/lessons/:id/try", (c) => act(c, "learning.lesson.try", () => c.req.param("id"), (dir, id, by) => byName(id, learningIo.decide(dir, id, "try", by))));
  ctx.app.post("/v1/learning/lessons/:id/take-back", (c) => act(c, "learning.lesson.take_back", () => c.req.param("id"), (dir, id, by) => byName(id, learningIo.decide(dir, id, "take_back", by))));
  ctx.app.post("/v1/learning/alone/allow", (c) => act(c, "learning.alone.allow", kindOf, (dir, kind, by) => learningIo.allowAlone(dir, kind, by)));
  ctx.app.post("/v1/learning/alone/take-back", (c) => act(c, "learning.alone.take_back", kindOf, (dir, kind, by) => learningIo.takeBackAlone(dir, kind, { by, why: "in the Hub" })));
}

export function mount(ctx: RouteCtx): void {
  mountLearning(ctx);
  ctx.app.get("/v1/improve/causes", (c) => {
    const rawSince = c.req.query("since") ?? null, repo = c.req.query("repo") || null;
    const since = rawSince === null || rawSince === "" ? null : sinceOf(rawSince, Date.now());
    if (rawSince && since === null) return c.json({ error: "since must be a count of days or hours (30d, 12h) or a date (YYYY-MM-DD)" }, 400);
    const keys = runKeysMatching(ctx.db, runFilterQuery({ runner: c.req.query("runner"), actor: c.req.query("actor"), model: c.req.query("model") })); // HUB FILTERS R2
    return c.json({ ...causesFromDb(ctx.db, { repo, since, ...(keys ? { keys } : {}) }), repo, since });
  });
}
