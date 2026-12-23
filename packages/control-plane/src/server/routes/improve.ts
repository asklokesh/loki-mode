// GET /v1/improve/causes?repo=&since=: the "Why runs fail" view of the dashboard (loki improve). New file: no route owns cross-run failure causes.
// Read only, no new table: the records are computed from the events this server already stores, with the same functions `loki improve --json` uses
// (loki-ts metrics/improve.ts recordOf, metrics/improve_causes.ts causesOf). A receipt is added only for a repository in local_repos, at a path this
// route builds itself from that row's realpath and a run id that matches the run-id pattern. The `path` an event names is never opened: events can
// come from another machine.
//
// It also serves what a repository's loop holds and what Loki may do alone there (13.22.0): GET /v1/learning and the four acts on it (try a note or take it
// back; allow a kind of change or take that back). The loop, the policy and their sentences are loki-ts's (metrics/improve_loop.ts, ship/merge_policy.ts,
// metrics/scorecard.ts); here they are held to the caller's organisation, an act is for a person only, and each act leaves one audit row.
//
// And it reads reviews by itself (13.29.0): once a change's pull request is merged or closed (closed without merging too), what the reviewers wrote is stored as proposed notes
// (loki-ts util/pr_lessons.ts learnFromPr, which starts no model call; a proposed note reaches no run until a person approves it).
import { readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join, sep } from "node:path";
import type { Database } from "bun:sqlite";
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
import { approvalOn, approvedOnBase, approveLesson, learnFromPr, loadLessons, removeLesson, textSha, type LearnResult } from "../../../../../loki-ts/src/util/pr_lessons.ts";
import { stoppedFor } from "../stopper.ts";
import type { RouteCtx } from "./index.ts";
import { sameOrigin } from "./session_control.ts";
import { listedRepos } from "../repos.ts";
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
  learn: (repoDir: string, pr: string) => Promise<LearnResult>;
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
  learn: (d, pr) => learnFromPr(d, pr),
};

export const NO_CHECKOUT = "This repository has no checkout on the machine that serves this page. Its notes and what Loki may do alone are read where it is: loki improve loop, loki merge policy.";
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const why = (e: unknown): string => cleanQuoted(e instanceof Error ? e.message : String(e), 300);

/** The name an act is signed under: a signed-in person's own, the owner's, or, for an owner token that carries no name, this machine's account (as routes/ship.ts does). */
const signer = (): string => {
  const a = currentActor(), name = a?.kind === "user" && a.userId ? a.userId : actorLabel();
  return a?.kind !== "user" && personOf(name).startsWith("error:") ? userInfo().username : name; // a user's name that cannot be signed is refused, never swapped
};

const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/;
const READ_MS = 60_000;
const STARTED = new Date().toISOString();

/** What a look at a closed, unmerged pull request says in its note (the words learnFromPr's reasons use); how the read counts it apart. */
const CLOSED_WORDS = "was closed without merge";

/** One pass: every merged or closed pull request with a checkout here and no look yet, one at a time. A failed look is tried again when the
 *  pull request's state was read again after it, and once after this Hub starts again: a merged one's state is never read again. A closed, unmerged
 *  one is read like a merged one, and once more if it is later reopened and merged. */
export async function readReviews(db: Db, sqlite: Database, started = STARTED): Promise<void> {
  if (!approvalOn()) return; // a note would be read by runs with nobody's yes
  const owner = (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  const rows = sqlite.query("select c.org_id org_id, c.pr_url pr_url, p.state state, p.checked_at checked_at from changes c join pr_state p on p.pr_url = c.pr_url where lower(p.state) in ('merged', 'closed')").all() as { org_id: string | null; pr_url: string; state: string; checked_at: string }[];
  const seen = new Set<string>();
  for (const r of rows) {
    const m = PR_URL.exec(r.pr_url);
    if (!m) continue;
    const org = r.org_id ?? owner, repo = m[1]!, pr = Number(m[2]), key = `${org}\0${repo}\0${pr}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (org !== owner && tenantOf(db, repo) !== org) continue;
    if (stoppedFor(sqlite, { org })) continue;
    const look = sqlite.query("select state, note, at from learn_looks where org_id = ? and repo = ? and pr = ?").get(org, repo, pr) as { state: string; note: string | null; at: string } | null;
    const mergedSince = r.state.toLowerCase() === "merged" && !!look?.note?.includes(CLOSED_WORDS);
    if (look && !mergedSince && (look.state === "read" || (r.checked_at <= look.at && look.at >= started))) continue;
    const dir = repoDirsOf(db, repo)[0];
    if (!dir) continue;
    const row = (result: "intent" | "ok" | "failed", say: string): void => {
      audit(db, { kind: "learning.review.read", target: `${repo}#${pr}`, result, org, detail: JSON.stringify({ trace_id: null, source: null, run: null, goal: null, work: null, session: null, say }) });
    };
    row("intent", "read what the reviewers wrote");
    let state: "read" | "failed" = "read", added = 0, note: string | null = null;
    try {
      const got = await learningIo.learn(dir, `${repo}#${pr}`);
      added = got.added;
      note = got.reason ? cleanQuoted(got.reason, 300) : got.closed ? `${repo}#${pr} ${CLOSED_WORDS}` : null;
    } catch (e) {
      state = "failed";
      note = why(e);
    }
    sqlite.query("insert into learn_looks (org_id, repo, pr, state, added, note, at) values (?, ?, ?, ?, ?, ?, ?) on conflict (org_id, repo, pr) do update set state = excluded.state, added = excluded.added, note = excluded.note, at = excluded.at")
      .run(org, repo, pr, state, added, note, new Date().toISOString());
    row(state === "read" ? "ok" : "failed", note ?? `${added} notes proposed`);
  }
}

/** A note from a review that no run reads yet. The words are the reviewer's: data, shown as text. */
export interface ReviewNote { id: string; text: string; pr_url: string; number: number; /** the hash of the words shown: a yes counts only for them */ shown: string; /** where the note came from */ from: "review" | "taken_back" | "closed"; /** when it came to wait */ at: string }
export interface LearningRead { changes: number; notes_waiting: number; last_at: string | null; say: string }

/** The notes in one checkout that no run reads until a person says yes, of every repository or of one. */
function waitingIn(dir: string, repo: string | null): (ReviewNote & { repo: string })[] {
  if (!approvalOn()) return [];
  const proposed = loadLessons(dir).filter((l) => l.approval?.state === "proposed" && !!l.source?.pr && (!repo || l.source.pr.toLowerCase().startsWith(`${repo.toLowerCase()}#`)));
  const onBase = proposed.length ? approvedOnBase(dir) : new Set<string>();
  return proposed.filter((l) => !onBase.has(l.id)).map((l) => ({ repo: l.source.pr.split("#")[0]!, id: l.id, text: cleanQuoted(l.text, 4000), pr_url: l.source.pr_url, number: Number(l.source.pr.split("#")[1]), shown: textSha(l.text), from: l.id.startsWith("tb-") ? "taken_back" as const : l.kind === "rejected" ? "closed" as const : "review" as const, at: l.learned_at }));
}

/** Every note that waits, of every repository with a checkout here, for Needs you. A note is listed only from the checkout a yes or a no would act on. */
export function notesWaiting(db: Db): { org: string; repo: string; notes: ReviewNote[] }[] {
  if (!approvalOn()) return [];
  const out = new Map<string, { org: string; repo: string; notes: ReviewNote[] }>();
  for (const dir of new Set(listedRepos(db).map((r) => r.realpath))) {
    for (const { repo, ...note } of waitingIn(dir, null)) {
      if (!REPO_NAME.test(repo) || repoDirsOf(db, repo)[0] !== dir) continue;
      const held = out.get(repo.toLowerCase()) ?? { org: tenantOf(db, repo) ?? "", repo, notes: [] };
      held.notes.push(note);
      out.set(repo.toLowerCase(), held);
    }
  }
  return [...out.values()];
}

/** What GET /v1/learning says about the reviews of one repository. */
function reviewsOf(sqlite: Database, org: string, repo: string, dir: string | null): { read: LearningRead; review_notes: ReviewNote[] } {
  let changes = 0, closed = 0, last_at: string | null = null;
  try {
    // a closed pull request that is not Loki's was skipped, not read: it counts in neither number
    const got = sqlite.query("select count(*) n, sum(case when instr(coalesce(note, ''), ?) > 0 then 1 else 0 end) closed, max(at) last_at from learn_looks where org_id = ? and lower(repo) = lower(?) and state = 'read' and instr(coalesce(note, ''), 'is not a Loki PR') = 0").get(CLOSED_WORDS, org, repo) as { n: number; closed: number | null; last_at: string | null } | null;
    changes = Number(got?.n ?? 0);
    closed = Number(got?.closed ?? 0);
    last_at = got?.last_at ?? null;
  } catch { /* a store without the table has read nothing */ }
  const review_notes = dir ? waitingIn(dir, repo).map(({ repo: _, ...note }) => note) : [];
  const n = review_notes.length;
  const waits = `${n} ${n === 1 ? "note waits" : "notes wait"} for you.`;
  const counted = changes ? `Read ${changes} pull ${changes === 1 ? "request" : "requests"}: ${changes - closed} merged, ${closed} closed without merging. ${waits}` : n ? waits : "Loki has read no review yet.";
  const say = approvalOn() ? counted : "Loki does not read reviews by itself here: LOKI_PR_LESSONS_APPROVAL is off, so a run would read a note nobody approved.";
  return { read: { changes, notes_waiting: n, last_at, say }, review_notes };
}

/** The /v1/learning routes. */
function mountLearning(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite ?? ctx.db.$client;
  let reading = false;
  // the app other machines reach is a second one of this process: one pass is enough
  const timer = ctx.far ? null : setInterval(() => {
    if (reading) return;
    reading = true;
    // a closed database ends the loop
    void readReviews(ctx.db, sqlite).catch((e) => {
      if (/closed/i.test(String(e))) clearInterval(timer!);
      else process.stderr.write(`loki-control: reading reviews: ${why(e)}\n`);
    }).finally(() => { reading = false; });
  }, READ_MS);
  timer?.unref?.();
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
    const reviews = reviewsOf(sqlite, tenantOf(ctx.db, repo) ?? "", repo, dir ?? null);
    if (!dir) return c.json({ repo, local: false, say: NO_CHECKOUT, ...reviews });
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
    return c.json({ repo, local: true, loop, alone, people, can_act, ...reviews, ...said });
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
  // a review's note: a person's yes or no to the words shown, bound to them; an edited note is read again first
  const onNote = (c: Context, kind: string, done: (dir: string, id: string) => Said): Promise<Response> => {
    let shown = "";
    return act(c, kind, (body) => { shown = typeof body["shown"] === "string" ? body["shown"] : ""; return c.req.param("id") ?? ""; }, async (dir, id) => {
      const l = loadLessons(dir).find((x) => x.id === id);
      if (!l || l.approval?.state !== "proposed") return { ok: false, say: "This note does not wait any more. Read the page again." };
      if (!shown || l.approval.text_sha256 !== shown || textSha(l.text) !== shown) return { ok: false, say: "This note changed since you read it. Read it again." };
      return done(dir, id);
    });
  };
  const gone = { ok: false, say: "This note is not here any more. Read the page again." };
  ctx.app.post("/v1/learning/reviews/:id/approve", (c) => onNote(c, "learning.review.approve", (dir, id) => (approveLesson(dir, id) ? { ok: true, say: "Approved. Later runs of this repository read this note." } : gone)));
  ctx.app.post("/v1/learning/reviews/:id/drop", (c) => onNote(c, "learning.review.drop", (dir, id) => (removeLesson(dir, id) ? { ok: true, say: "Dropped. Runs never read this note." } : gone)));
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
