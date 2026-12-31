// What a repository's loop holds and what Loki may do alone there, served since 13.22.0: GET /v1/learning and the acts on it (try a note, accept advice, refuse a proposal or take
// one back; allow a kind of change or take that back). The loop, the policy and their sentences are loki-ts's (metrics/improve_loop.ts, ship/merge_policy.ts,
// metrics/scorecard.ts); here they are held to the caller's organisation, an act is for a person only, and each act leaves one audit row.
//
// The reviewer's score on the repository's own taken back changes is served with it, and a person confirms one of its cases here; the files are the ones
// `loki review eval` reads and writes in the repository's record on this machine.
//
// And it reads reviews by itself (13.29.0): once a change's pull request is merged or closed (closed without merging too), what the reviewers wrote is stored as proposed notes
// (loki-ts util/pr_lessons.ts learnFromPr, which starts no model call; a proposed note reaches no run until a person approves it).
import { createHash, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { agreementOf, markIn, readMarks } from "../../../../../loki-ts/src/metrics/improve_data.ts";
import { BLAME_RULES_V, blameKey } from "../../../../../loki-ts/src/metrics/blame.ts";
import { readRunDir, recordOf } from "../../../../../loki-ts/src/metrics/improve.ts";
import { runsRoot } from "../../../../../loki-ts/src/commands/run_status.ts";
import { runDirFor } from "../diffstat.ts";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import type { Db } from "../../db/migrate.ts";
import { startRight, tenantOf, tokenScopesNow, viewNow } from "../../db/tenancy.ts";
import { heldTo } from "../../db/company.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { browserEnded, ROUTE_SCOPES } from "../auth.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit, recordAction } from "../audit.ts";
import { decide, loopView, type LoopAct } from "../../../../../loki-ts/src/metrics/improve_loop.ts";
import { cardParts, checksPart, peopleRecord, type CardParts, type ChecksPart } from "../../../../../loki-ts/src/metrics/scorecard.ts";
import { personOf } from "../../../../../loki-ts/src/ship/ledger.ts";
import { allowAlone, aloneState, takeBackAlone } from "../../../../../loki-ts/src/ship/merge_policy.ts";
import { cleanQuoted } from "../../../../../loki-ts/src/util/redact.ts";
import { caseOf, mayUse, type EvalCase } from "../../../../../loki-ts/src/commands/review_eval.ts";
import { missRows } from "../../../../../loki-ts/src/commands/review_misses.ts";
import { recordDir, repoId, writeAtomic } from "../../../../../loki-ts/src/util/repo_record.ts";
import { approvalOn, approvedOnBase, approveLesson, END_HELP, learnFromPr, lessonStanding, parseEnd, loadDropped, loadDroppedNotes, loadLessons, removeLesson, restoreLesson, takeBackApproval, textSha, type ApprovalSaid, type LearnResult } from "../../../../../loki-ts/src/util/pr_lessons.ts";
import { stoppedFor } from "../stopper.ts";
import type { RouteCtx } from "./index.ts";
import { sameOrigin } from "./session_control.ts";
import { listedRepos } from "../repos.ts";
import { repoDirsOf } from "./workspace.ts";
import { acceptedStartFor, goalPlanCandidate, liveGoalAssignment, offlineReceiverCurrent, pairedGoalPins, retainedOwnerGoal } from "./queue.ts";
import { retainedGoalDecision } from "./programs.ts";
import { retainedLocalRecovery } from "./ship.ts";
import { repeatedNameProblem, signedRecordProblem } from "../../../../../loki-ts/src/util/receipt_signer.ts";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What loki-ts answers, as far as this route reads it: every `can` is stripped for a caller who may not act. */
export interface LearningLoop { candidates: { can: string[] }[] }
export interface LearningAlone { kinds: { can: string[]; say?: string }[] }
type Said = { ok: boolean; say: string; reach_complete?: boolean };
export interface LearningIo {
  loopView: (repoDir: string) => Promise<LearningLoop>;
  decide: (repoDir: string, id: string, what: LoopAct, by: string) => Promise<Said>;
  aloneState: (repoDir: string) => Promise<LearningAlone>;
  allowAlone: (repoDir: string, kind: string, by: string) => Promise<Said>;
  takeBackAlone: (repoDir: string, kind: string, a: { by: string | null; why: string }) => Promise<Said>;
  cardParts: (repoDir: string) => Promise<CardParts | null>;
  peopleRecord: (p: CardParts) => Promise<unknown>;
  checks: (repoDir: string, rows: CardParts["rows"]) => Promise<ChecksPart | null>;
  learn: (repoDir: string, pr: string) => Promise<LearnResult>;
  missRows: typeof missRows;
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
  checks: (d, rows) => checksPart(d, rows),
  missRows: (d) => missRows(d),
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
export interface ReviewNote { id: string; text: string; pr_url: string; number: number; /** the hash of the words shown: a yes counts only for them */ shown: string; /** where the note came from */ from: "review" | "taken_back" | "closed"; /** when it came to wait */ at: string; /** the reviewer test made from a taken back change; null when none was proposed */ case?: NoteCase | null }
export interface NoteCase { id: string; state: "proposed" | "confirmed"; bug: string; /** the hash of what a yes is for */ shown: string; since: string | null }
export interface ScoreRow { arm: string; model: string | null; runs: number; found: number; of: number; extra: number | null; usd: number | null }
export interface ReviewerScores { at: string; cases: number; rows: ScoreRow[] }
export interface LearningRead { changes: number; notes_waiting: number; last_at: string | null; say: string }

/** Where the record is, without making one: reading a page writes nothing and asks no other machine. */
const evalDir = (dir: string): string => join(recordDir(repoId(dir)), "review-eval");
const readJson = (path: string): unknown => { try { return JSON.parse(readFileSync(path, "utf8")) as unknown; } catch { return null; } };
const caseShown = (c: EvalCase): string => createHash("sha256").update(`${c.bug ?? ""}\n${c.base}\n${c.head}`).digest("hex");

/** The case file of one taken back note, or null when there is none that holds the format. Only a note's id names a file. */
function caseFile(dir: string, id: string): { path: string; raw: Record<string, unknown>; c: EvalCase } | null {
  if (!/^tb-[0-9a-f]{12}$/.test(id)) return null;
  const path = join(evalDir(dir), "cases", `${id}.json`), raw = readJson(path), c = caseOf(raw);
  return typeof c === "string" || c.id !== id ? null : { path, raw: raw as Record<string, unknown>, c };
}

function noteCase(dir: string, id: string): NoteCase | null {
  const f = caseFile(dir, id);
  if (!f) return null;
  const since = f.raw["confirmed_at"];
  return { id, state: f.c.confirmed ? "confirmed" : "proposed", bug: cleanQuoted(f.c.bug ?? "", 600), shown: caseShown(f.c), since: typeof since === "string" ? since : null };
}

const isCount = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isMeasure = (v: unknown): boolean => v === null || isCount(v);

/** scores.json of `loki review eval report`; null for a missing file or any other format. */
export function scoresOf(v: unknown): ReviewerScores | null {
  if (!isObj(v) || v["format"] !== "loki-review-eval-scores/1" || typeof v["at"] !== "string" || !isCount(v["cases"]) || !Array.isArray(v["rows"])) return null;
  const rows: ScoreRow[] = [];
  for (const r of v["rows"] as unknown[]) {
    if (!isObj(r) || typeof r["arm"] !== "string" || !(r["model"] === null || typeof r["model"] === "string") || ![r["runs"], r["found"], r["of"]].every(isCount) || !isMeasure(r["extra"]) || !isMeasure(r["usd"])) return null;
    rows.push({ arm: cleanQuoted(r["arm"], 20), model: r["model"] === null ? null : cleanQuoted(r["model"] as string, 100), runs: r["runs"] as number, found: r["found"] as number, of: r["of"] as number, extra: r["extra"] as number | null, usd: r["usd"] as number | null });
  }
  return { at: v["at"], cases: v["cases"] as number, rows };
}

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
  // one lookup reads every checkout's git config, so a repository with many notes is looked up once
  const acting = new Map<string, string | undefined>();
  const actsOn = (repo: string): string | undefined => { if (!acting.has(repo)) acting.set(repo, repoDirsOf(db, repo)[0]); return acting.get(repo); };
  for (const dir of new Set(listedRepos(db).map((r) => r.realpath))) {
    for (const { repo, ...note } of waitingIn(dir, null)) {
      if (!REPO_NAME.test(repo) || actsOn(repo) !== dir) continue;
      const held = out.get(repo.toLowerCase()) ?? { org: tenantOf(db, repo) ?? "", repo, notes: [] };
      held.notes.push(note);
      out.set(repo.toLowerCase(), held);
    }
  }
  return [...out.values()];
}

/** The review notes of one repository that a person dropped and can bring back. */
function droppedIn(dir: string, repo: string): { id: string; text: string; dropped_at: string }[] {
  const mine = `${repo.toLowerCase()}#`;
  return loadDroppedNotes(dir).filter(({ note }) => note.kind !== "receipt" && typeof note.source?.pr === "string" && note.source.pr.toLowerCase().startsWith(mine))
    .map(({ note, dropped_at }) => ({ id: note.id, text: cleanQuoted(note.text, 4000), dropped_at }));
}

/** A note a person said yes to. `read`: false when no run reads it, and `say` then says why; ids stay out of the words. */
export interface ApprovedNote { id: string; text: string; pr_url: string; number: number; at: string | null; read: boolean; say: string }
function approvedIn(dir: string, repo: string): ApprovedNote[] {
  const all = loadLessons(dir), standing = lessonStanding(dir), clip = (id: string): string => cleanQuoted((all.find((l) => l.id === id)?.text ?? "a newer note").replace(/\s+/g, " "), 160), mine = `${repo.toLowerCase()}#`;
  return all.filter((l) => l.approval?.state === "approved" && l.kind !== "receipt" && l.kind !== "run" && typeof l.source?.pr === "string" && l.source.pr.toLowerCase().startsWith(mine)).map((l) => {
    const st = standing(l), edited = l.approval!.text_sha256 !== textSha(l.text), older = (l.approval!.replaces ?? []).filter((id) => all.some((x) => x.id === id));
    const say = [st.replaced_by ? `Replaced by: "${clip(st.replaced_by)}". No run reads this one.` : st.end?.state === "past" ? `Ended: ${st.end.say}. No run reads it.` : edited ? "Its words changed after the yes, so no run reads it." : "Later runs read it.", ...(st.end && st.end.state !== "past" && !st.replaced_by ? [`${st.end.say[0]!.toUpperCase()}${st.end.say.slice(1)}${st.end.state === "unread" ? ", so runs still read it" : ""}.`] : []), ...older.map((id) => `It replaces: "${clip(id)}".`)].join(" ");
    return { id: l.id, text: cleanQuoted(l.text, 4000), pr_url: l.source.pr_url, number: Number(l.source.pr.split("#")[1]), at: l.approval!.at ?? null, read: !st.stopped && !edited, say };
  });
}
/** The end that stands after a yes, as a sentence; empty when there is none. */
const endSay = (dir: string, l: Parameters<ReturnType<typeof lessonStanding>>[0]): string => {
  const e = lessonStanding(dir)(l).end;
  return e ? ` ${e.say[0]!.toUpperCase()}${e.say.slice(1)}${e.state === "unread" ? ", so runs read it until it can be" : ""}.` : "";
};
/** What a person said with the yes, from the body of the press: only notes this page lists as approved can be named. */
function saidWith(dir: string, body: Record<string, unknown>): ApprovalSaid | string {
  const ids = body["replaces"] ?? [];
  if (!Array.isArray(ids) || !ids.every((x): x is string => typeof x === "string")) return "Name the older notes this one replaces by choosing them on the page.";
  const known = ids.length ? new Set(approvedIn(dir, String(body["repo"])).map((n) => n.id)) : new Set<string>();
  if (ids.some((x) => !known.has(x))) return "An older note you chose is not among the approved ones any more. Read the page again.";
  const typed = body["until"] ?? "", until = typeof typed === "string" && typed.trim() ? parseEnd(typed) : null;
  if (typeof typed !== "string" || (typed.trim() && !until)) return `Not approved: ${END_HELP}.`;
  return { replaces: ids, ...(until ? { until } : {}) };
}

/** What GET /v1/learning says about the reviews of one repository. */
function reviewsOf(sqlite: Database, org: string, repo: string, dir: string | null): { read: LearningRead; review_notes: ReviewNote[]; reviewer_scores: ReviewerScores | null; dropped: ReturnType<typeof droppedIn>; approved?: ApprovedNote[] } {
  let changes = 0, closed = 0, last_at: string | null = null;
  try {
    // a closed pull request that is not Loki's was skipped, not read: it counts in neither number
    const got = sqlite.query("select count(*) n, sum(case when instr(coalesce(note, ''), ?) > 0 then 1 else 0 end) closed, max(at) last_at from learn_looks where org_id = ? and lower(repo) = lower(?) and state = 'read' and instr(coalesce(note, ''), 'is not a Loki PR') = 0").get(CLOSED_WORDS, org, repo) as { n: number; closed: number | null; last_at: string | null } | null;
    changes = Number(got?.n ?? 0);
    closed = Number(got?.closed ?? 0);
    last_at = got?.last_at ?? null;
  } catch { /* a store without the table has read nothing */ }
  const review_notes = dir ? waitingIn(dir, repo).map(({ repo: _, ...note }) => (note.from === "taken_back" ? { ...note, case: noteCase(dir, note.id) } : note)) : [];
  const reviewer_scores = dir ? scoresOf(readJson(join(evalDir(dir), "scores.json"))) : null;
  const n = review_notes.length;
  const waits = dir ? `${n} ${n === 1 ? "note waits" : "notes wait"} for you.` : "Whether a note waits for you cannot be read without the checkout.";
  const counted = changes ? `Read ${changes} pull ${changes === 1 ? "request" : "requests"}: ${changes - closed} merged, ${closed} closed without merging. ${waits}` : n ? waits : "Loki has read no review yet.";
  const say = approvalOn() ? counted : "Loki does not read reviews by itself here: LOKI_PR_LESSONS_APPROVAL is off, so a run would read a note nobody approved.";
  return { read: { changes, notes_waiting: n, last_at, say }, review_notes, reviewer_scores, dropped: dir ? droppedIn(dir, repo) : [], ...(dir ? { approved: approvedIn(dir, repo) } : {}) };
}

const OFFLINE_ADMISSION = "learning.offline_admission";
const OFFLINE_OBSERVATION = "learning.offline_rehearsal";
const OFFLINE_RECOVERY = "learning.offline_recovery";
const OFFLINE_WORKER = "learning.offline_worker";
const OFFLINE_ACTOR = "service:offline-rehearsal";
const offlineKeys = new WeakMap<Database, KeyObject>();
const offlineWorkerKeys = new WeakMap<Database, KeyObject>();
const SHA256 = /^[0-9a-f]{64}$/;
const TRACE = /^(?!0+$)[0-9a-f]{32}$/;
const QUEUE_ITEM = /^q-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OFFLINE_USER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

interface OfflineIdentity {
  host: string; org: string; repo: string; actor: string; installation_id: number; repository_id: number;
  invocation_id: string; item_id: string; trace_id: string; request_sha256: string; expectation_sha256: string;
}
interface OfflineAdmission extends Omit<OfflineIdentity, "item_id"> {
  queue_item_id: string; change: string; project: string;
  receiver_sha256?: string; receiver_scope_id?: number;
  receiver_authorization?: { actor: string; role: string; grant_id: number; granted_by: string; scope: string };
  approval: { id: string; actor: string; action: string; approved_at: string };
}
const OFFLINE_FIELDS = ["host", "org", "repo", "actor", "installation_id", "repository_id", "invocation_id", "item_id", "trace_id", "request_sha256", "expectation_sha256"] as const;
const OFFLINE_HASHES = ["measurement_sha256", "broker_sha256", "retained_failure_sha256", "evidence_sha256"] as const;
const MEASUREMENT = ["metric", "before_errors", "after_errors", "window_seconds"] as const;
const OFFLINE_SIGNED_FIELDS = new Set<string>([...OFFLINE_FIELDS, ...OFFLINE_HASHES, ...MEASUREMENT, "schema", "scope", "signature", "recovery"]);
const RECOVERY_RECORDS = ["hold", "miss", "repair", "effect"] as const;
const RECOVERY_DIGESTS = ["action_sha256", "release_sha256", "order_ref", "boundary_sha256", "installation_sha256", "evidence_sha256"] as const;
const RECOVERY_FIELDS = [...RECOVERY_RECORDS, ...RECOVERY_DIGESTS, "authority_id", "actor", "authority_at", "project", "move"] as const;
type OfflineRecovery = Record<typeof RECOVERY_FIELDS[number], string>;
type OfflineBinding = OfflineIdentity & { approval_id: string; project: string; change: string; receiver_sha256?: string;
  receiver_scope_id?: number; receiver_actor?: string; receiver_grant_id?: number };
const WORKER_IDENTITY = ["item_id", "org", "repo", "trace_id", "invocation_id"] as const;
const OFFLINE_WORKER_FIELDS = new Set<string>([...WORKER_IDENTITY, "schema", "scope", "lease_epoch", "result_sha256", "program_sha256", "consent_sha256", "signature"]);
const storedOffline = (db: Db, org: string, item: string, kind: string) =>
  db.$client.query("select target, detail, result from actions where org_id = ? and target = ? and kind = ? and actor = ? limit 2")
    .all(org, item, kind, OFFLINE_ACTOR) as { target: string; detail: string | null; result: string }[];
const currentOfflineGrant = (db: Db, p: OfflineIdentity) =>
  db.$client.query("select id, actor, ts from actions where org_id = ? and target = ? and kind = 'member.scope' and result = 'ok' order by id desc limit 1")
    .get(p.org, p.actor) as { id: number; actor: string; ts: string } | null;

/** The worker can preflight the proposed result under its live lease. Staging
 * and learning always require the stored terminal result, without reactivating the lease. */
export function offlineProgramConsent(db: Db, item: string, invocation: string, program: string, pending?: { result: string }) {
  return readOfflineConsent(db, item, invocation, program, pending);
}

/** Private simulation owner review only. This projection never supplies a
 * worker completion, and cannot be used by the staging or learning readers. */
export function inspectOfflineLossConsent(db: Db, item: string, invocation: string, program: string, result: string) {
  const actor = currentActor();
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || actor?.kind !== "owner" || actor.browser || !result)
    throw new Error("A detached rehearsal owner is required.");
  return readOfflineConsent(db, item, invocation, program, undefined, result);
}

function readOfflineConsent(db: Db, item: string, invocation: string, program: string, pending?: { result: string }, lost?: string) {
  const sql = db.$client;
  const invalid = (): never => { throw new Error("The offline worker approval chain is unavailable."); };
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const digest = (v: unknown): v is string => typeof v === "string" && SHA256.test(v) && !/^0+$/.test(v);
  return sql.transaction(() => {
    const receipt = retainedOwnerGoal(sql, invocation), goal = receipt?.goal_request, a = receipt?.goal_assignment;
    if (!goal?.assignment || !a || !digest(program) || a.item !== item || a.lease_epoch !== 1 ||
        !digest(a.worker_claim_sha256) || !digest(goal.checkout_sha256)) return invalid();
    const { org, repo, requester, trace_id, worker_claim_sha256: claim, expectation_sha256 } = a;
    const intake = storedOffline(db, org, item, OFFLINE_ADMISSION);
    if (intake.length !== 1 || intake[0]?.result !== "bound" || !intake[0].detail) return invalid();
    const admitted = JSON.parse(intake[0].detail) as OfflineBinding;
    if (admitted.actor !== requester || admitted.invocation_id !== invocation || admitted.repo !== repo ||
        admitted.org !== org || admitted.item_id !== item || admitted.trace_id !== trace_id ||
        admitted.project !== a.project || admitted.change !== a.change || admitted.request_sha256 !== a.request_sha256 ||
        admitted.expectation_sha256 !== expectation_sha256 || admitted.receiver_sha256 !== a.receiver_sha256 ||
        goal.assignment.receiver_sha256 !== a.receiver_sha256 || !offlineReceiverCurrent(sql, admitted)) return invalid();
    const row = sql.query("select state,result,finished_at,held_cause from queue_items where id=? and org_id=? and repo=? and ref=? and trace_id=? and kind='start' and attempts=0 and lease_epoch=1")
      .get(item, org, repo, a.change, trace_id) as { state: string; result: string | null; finished_at: string | null; held_cause: string | null } | null;
    if (!row || (pending && (row.state !== "leased" || row.result !== null || row.finished_at !== null ||
        liveGoalAssignment(sql, a)?.assignment_sha256 !== goal.assignment.assignment_sha256))) return invalid();
    const awaitingOwner = lost !== undefined && row.state === "queued";
    if (lost !== undefined) {
      if (!a.receiver_sha256 || (awaitingOwner ? row.held_cause !== "unknown_act" || row.result !== null || row.finished_at !== null
          : row.state !== "done" || row.result !== lost)) return invalid();
    } else if (!pending && (row.state !== "done" || (a.receiver_sha256 &&
        (!sql.query("select 1 from actions where org_id=? and target=? and kind='queue.complete' and result='done'").get(org, item) ||
         sql.query("select 1 from actions where org_id=? and target=? and kind='queue.paired_settled'").get(org, item))))) return invalid();
    const bytes = pending ? pending.result : lost ?? row.result, end = pending || awaitingOwner ? new Date().toISOString() : row.finished_at;
    if (!end || !bytes || repeatedNameProblem(bytes, "offline result")) return invalid();
    const result: unknown = JSON.parse(bytes);
    if (!isObj(result) || Object.keys(result).length !== (a.receiver_sha256 === undefined ? 4 : 6) ||
        result.receiver_sha256 !== a.receiver_sha256 || result.claim_sha256 !== claim ||
        (a.receiver_sha256 === undefined ? result.output_sha256 !== undefined : !digest(result.output_sha256)) ||
        !digest(result.merge_sha256) || !digest(result.artifact_sha256) ||
        typeof result.merge_commit !== "string" || !/^(?!0+$)[0-9a-f]{40}$/.test(result.merge_commit)) return invalid();
    const target = "program-" + goal.goal_sha256.slice(0, 16);
    const rows = sql.query(`select id,ts,actor,kind,target,org_id,result,detail from actions where org_id=? and
        ((target=? and kind in ('goal.worker_claim','goal.start','goal.drive','goal.resume')) or
         (${goalPlanCandidate})) order by id limit 7`).all(org, item, target, item, invocation, goal.assignment.assignment_sha256) as
      { id: number; ts: string; actor: string; kind: string; target: string; org_id: string; result: string; detail: string }[];
    const kinds = ["goal.worker_claim", "goal.start", "goal.drive", "goal.plan", "goal.resume", "goal.drive"];
    if (rows.length !== kinds.length) return invalid();
    const details = rows.map((row, i) => {
      if (row.kind !== kinds[i] || row.result !== (i === 0 ? "bound" : "ok") ||
          row.actor !== ([0, 2, 5].includes(i) ? "service:offline-merge-worker@" + org : "owner") ||
          !Number.isFinite(Date.parse(row.ts)) || !(Date.parse(row.ts) <= Date.parse(rows[i + 1]?.ts ?? end)) ||
          !row.detail || repeatedNameProblem(row.detail, "offline approval")) return invalid();
      const detail: unknown = JSON.parse(row.detail);
      return isObj(detail) ? detail : invalid();
    });
    const held = details[0]!, start = details[1]!, resume = details[4]!, revision = resume.plan_revision;
    const physical = pairedGoalPins(start);
    if (a.receiver_sha256 && (!physical || !isDeepStrictEqual(physical, pairedGoalPins(resume)))) return invalid();
    if (held.scope !== "offline_local_worker" || held.worker !== "offline-merge-worker" || !digest(held.admission_sha256) ||
        !Object.entries(a).every(([k,v]) => held[k] === v) || !digest(revision) || !digest(resume.hub_plan_sha256) ||
        retainedGoalDecision(sql, goal, revision, expectation_sha256) !== rows[3]!.id ||
        resume.approval_action !== rows[3]!.id || start.watch_id === resume.watch_id) return invalid();
    for (const i of [1, 4]) {
      const open = details[i]!, drive = details[i + 1]!;
      if (typeof open.watch_id !== "string" || !/^rq-[0-9]{14}-[a-f0-9]{8}$/.test(open.watch_id) ||
          open.provider !== "claude" || open.model !== "sonnet" || open.request_ref !== invocation ||
          open.goal_sha256 !== goal.goal_sha256 || open.checkout_sha256 !== goal.checkout_sha256 ||
          open.assignment_sha256 !== goal.assignment.assignment_sha256 ||
          drive.accepted_action !== rows[i]!.id || drive.watch_id !== open.watch_id || drive.assignment_sha256 !== open.assignment_sha256)
        return invalid();
    }
    if (a.receiver_sha256 !== undefined) {
      const [output, extra] = sql.query(
        "select id,ts,actor,result,detail from actions where org_id=? and target=? and kind='goal.output' limit 2"
      ).all(org, item) as { id: number; ts: string; actor: string; result: string; detail: string | null }[];
      const time = output ? Date.parse(output.ts) : NaN;
      if (!output || extra || output.id <= rows[5]!.id || output.actor !== "service:offline-merge-worker@" + org ||
          output.result !== "recorded" || !Number.isFinite(time) || new Date(time).toISOString() !== output.ts ||
          time < Date.parse(rows[5]!.ts) || time > Date.parse(end) || !output.detail ||
          repeatedNameProblem(output.detail, "offline worker output") ||
          createHash("sha256").update(output.detail).digest("hex") !== result.output_sha256) return invalid();
      const detail: unknown = JSON.parse(output.detail);
      if (!isObj(detail) || typeof detail.integrated_head !== "string" || !/^(?!0+$)[a-f0-9]{40}$/.test(detail.integrated_head) ||
          !digest(detail.composite_sha256) || output.detail !== JSON.stringify({
            assignment_sha256: goal.assignment.assignment_sha256, watch_id: resume.watch_id, claim_sha256: claim,
            plan_revision: revision, hub_plan_sha256: resume.hub_plan_sha256, integrated_head: detail.integrated_head,
            composite_sha256: detail.composite_sha256, receiver_sha256: a.receiver_sha256,
          })) return invalid();
    }
    const chain = rows.map((r,i) => [r.id, r.ts, r.actor, r.kind, r.target, r.org_id, r.result, details[i]]);
    return { consent_sha256: hash([program, claim, receipt, ...chain]), watch_id: start.watch_id, resume_watch_id: resume.watch_id,
      assignment_sha256: goal.assignment.assignment_sha256, hub_plan_sha256: resume.hub_plan_sha256, plan_revision: revision,
      ...(typeof result.output_sha256 === "string" ? { output_sha256: result.output_sha256 } : {}) };
  })();
}

function offlineItem(db: Db, p: OfflineIdentity, workerJson?: string, release?: string): boolean {
  if (!QUEUE_ITEM.test(p.item_id) || !REPO_NAME.test(p.repo) || !OFFLINE_USER.test(p.actor) || p.actor === "owner" ||
      tenantOf(db, p.repo) !== p.org || startRight(db, p.org, p.actor, [p.repo]) !== "ok" ||
      !acceptedStartFor(db.$client, p.org, p.actor, p.invocation_id, p.item_id)) return false;
  const currentScope = heldTo(db, p.org, p.actor)?.repos;
  if (currentScope?.length !== 1 || currentScope[0] !== p.repo) return false;
  const row = db.$client.query("select org_id, repo, trace_id, kind, state, attempts, lease_epoch, result from queue_items where id = ?")
    .get(p.item_id) as { org_id: string; repo: string; trace_id: string; kind: string; state: string; attempts: number; lease_epoch: number; result: string | null } | null;
  if (!row || row.org_id !== p.org || row.repo !== p.repo || row.trace_id !== p.trace_id || row.kind !== "start") return false;
  if (workerJson === undefined) return !release && row.state === "queued" && row.attempts === 0 && row.lease_epoch === 0;
  const key = offlineWorkerKeys.get(db.$client);
  if (!key || row.state !== "done" || row.attempts !== 0 || row.lease_epoch !== 1 || !row.result ||
      Buffer.byteLength(workerJson) > 1200 || repeatedNameProblem(workerJson, "offline worker")) return false;
  const worker: unknown = JSON.parse(workerJson);
  return isObj(worker) && worker.schema === "loki.linked-worker/1" && worker.scope === "offline_simulation" &&
    Object.keys(worker).every(k => OFFLINE_WORKER_FIELDS.has(k)) &&
    WORKER_IDENTITY.every(k => worker[k] === p[k]) && worker.lease_epoch === row.lease_epoch &&
    worker.result_sha256 === createHash("sha256").update(row.result).digest("hex") &&
    !signedRecordProblem(worker, "offline worker", key) && JSON.parse(row.result).artifact_sha256 === release &&
    typeof worker.program_sha256 === "string" && typeof worker.consent_sha256 === "string" &&
    offlineProgramConsent(db, p.item_id, p.invocation_id, worker.program_sha256).consent_sha256 === worker.consent_sha256;
}

/** Records the fixture's exact authorized association in the audit store. This is never called by an HTTP handler. */
export function bindOfflineAdmission(db: Db, a: OfflineAdmission): void {
  const { queue_item_id: item_id, approval, ...input } = a;
  const p = Object.fromEntries(OFFLINE_FIELDS.map(k => [k, k === "item_id" ? item_id : input[k]])) as unknown as OfflineIdentity;
  if (p.host !== "github.enterprise.test" || ![p.installation_id, p.repository_id].every(n => Number.isSafeInteger(n) && n > 0) ||
      !TRACE.test(p.trace_id) || !SHA256.test(p.request_sha256) || !SHA256.test(p.expectation_sha256) || !offlineItem(db, p))
    throw new Error("Offline admission does not match the scoped queued start.");
  const grant = currentOfflineGrant(db, p);
  const queue = db.$client.query("select ref from queue_items where id = ?").get(item_id) as { ref: string } | null;
  if (!grant || String(grant.id) !== approval.id || approval.action !== "member.scope" || approval.actor === p.actor || grant.actor !== `user:${approval.actor}@${p.org}` ||
      grant.ts !== approval.approved_at || queue?.ref !== a.change || !a.change.startsWith(p.repo + "#") ||
      !db.$client.query("select 1 from project_repos where org_id = ? and project_id = ? and repo = ?").get(p.org, a.project, p.repo))
    throw new Error("Offline admission lacks its distinct repository scope grant.");
  db.$client.transaction(() => {
    const prior = storedOffline(db, p.org, item_id, OFFLINE_ADMISSION);
    const viewer = a.receiver_authorization;
    if (a.receiver_sha256 === undefined ? viewer !== undefined : !viewer || viewer.role !== "viewer" ||
        viewer.scope !== "repository_read_only" || viewer.granted_by !== approval.actor ||
        viewer.actor === approval.actor || viewer.actor === p.actor)
      throw new Error("Offline admission lacks its original receiver viewer.");
    const binding = { ...p, approval_id: approval.id, project: a.project, change: a.change,
      ...(viewer ? { receiver_sha256: a.receiver_sha256, receiver_scope_id: a.receiver_scope_id,
        receiver_actor: viewer.actor, receiver_grant_id: viewer.grant_id } : {}) };
    if (!offlineReceiverCurrent(db.$client, binding) || (a.receiver_scope_id !== undefined &&
        (!a.receiver_sha256 || a.receiver_scope_id <= grant.id)))
      throw new Error("Offline admission lacks its separate receiver authorization.");
    const detail = JSON.stringify(binding);
    if (prior.length === 1 && prior[0]!.result === "bound" && prior[0]!.detail === detail) return;
    if (prior.length) throw new Error("Offline admission conflicts with an earlier association.");
    recordAction(db.$client, { kind: OFFLINE_ADMISSION, actor: OFFLINE_ACTOR, target: item_id, org: p.org, result: "bound", detail });
  }).immediate();
}

/** In-process opt-in with an independently delivered public key. No production process, route, env var, owner or path opts in. */
export function enableOfflineLearning(db: Db, pinned: KeyObject, workerKey?: KeyObject): void {
  if (pinned.type !== "public" || pinned.asymmetricKeyType !== "ed25519" ||
      (offlineKeys.has(db.$client) && !offlineKeys.get(db.$client)!.equals(pinned))) throw new Error("Offline learning needs its pinned independent public key.");
  if (workerKey && (workerKey.type !== "public" || workerKey.asymmetricKeyType !== "ed25519" || workerKey.equals(pinned) ||
      (offlineWorkerKeys.has(db.$client) && !offlineWorkerKeys.get(db.$client)!.equals(workerKey))))
    throw new Error("Offline learning needs its separate pinned worker public key.");
  if (workerKey) offlineWorkerKeys.set(db.$client, workerKey);
  offlineKeys.set(db.$client, pinned);
}

function confirmedRecovery(db: Db, p: OfflineBinding, raw: unknown): raw is OfflineRecovery {
  if (!isObj(raw) || Object.keys(raw).length !== RECOVERY_FIELDS.length ||
      !RECOVERY_FIELDS.every(k => typeof raw[k] === "string")) return false;
  const r = raw as OfflineRecovery, grant = currentOfflineGrant(db, p);
  const order = createHash("sha256").update(JSON.stringify([p.invocation_id, p.request_sha256, "A"])).digest("hex");
  if (!grant || String(grant.id) !== p.approval_id || grant.actor !== `user:${r.actor}@${p.org}` ||
      r.project !== p.project || !OFFLINE_USER.test(r.actor) || !/^hub-recovery-[1-9]\d*$/.test(r.authority_id) ||
      !Number.isFinite(Date.parse(r.authority_at)) || new Date(r.authority_at).toISOString() !== r.authority_at ||
      !(Date.parse(grant.ts) <= Date.parse(r.authority_at) && Date.parse(r.authority_at) <= Date.now()) ||
      !RECOVERY_RECORDS.every(k => /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(r[k])) ||
      new Set(RECOVERY_RECORDS.map(k => r[k])).size !== RECOVERY_RECORDS.length ||
      !RECOVERY_DIGESTS.every(k => SHA256.test(r[k]) && !/^0+$/.test(r[k])) ||
      r.order_ref !== order || r.move !== "offline-order-" + order.slice(0, 24)) return false;
  return retainedLocalRecovery(db, { org: p.org, repo: p.repo, project: p.project, item: p.item_id, requester: p.actor,
    invocation: p.invocation_id, change: p.change, trace_id: p.trace_id, request_sha256: p.request_sha256,
    hold: r.hold, miss: r.miss, action_sha256: r.action_sha256 },
    { id: r.authority_id, actor: r.actor, at: r.authority_at, action_sha256: r.action_sha256 });
}

function offlineObservation(db: Db, raw: string): Record<string, unknown> | null {
  const key = offlineKeys.get(db.$client);
  if (!key || Buffer.byteLength(raw) > 3800) return null;
  try {
    if (repeatedNameProblem(raw, "offline learning")) return null;
    const p: unknown = JSON.parse(raw);
    if (!isObj(p) || p.schema !== "loki.linked-learning/1" || p.scope !== "offline_simulation" ||
        Object.keys(p).some(k => !OFFLINE_SIGNED_FIELDS.has(k)) ||
        OFFLINE_HASHES.some(k => typeof p[k] !== "string" || !SHA256.test(p[k] as string) || /^0+$/.test(p[k] as string)) ||
        !isObj(p.signature) || Object.keys(p.signature).length !== 3 || p.signature.alg !== "EdDSA" ||
        typeof p.signature.kid !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(p.signature.kid) ||
        typeof p.signature.sig !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(p.signature.sig) ||
        signedRecordProblem(p, "offline learning", key)) return null;
    if (p.metric !== "order_errors" || p.before_errors !== 1 || p.after_errors !== 0 ||
        typeof p.window_seconds !== "number" || !Number.isFinite(p.window_seconds) || p.window_seconds < 1) return null;
    const identity = p as unknown as OfflineIdentity;
    const prior = storedOffline(db, identity.org, identity.item_id, OFFLINE_ADMISSION);
    if (prior.length !== 1 || prior[0]!.result !== "bound" || !prior[0]!.detail) return null;
    const binding = JSON.parse(prior[0]!.detail) as OfflineBinding;
    const workers = storedOffline(db, identity.org, identity.item_id, OFFLINE_WORKER);
    if (workers.length !== 1 || workers[0]!.result !== "observed" || !workers[0]!.detail ||
        !OFFLINE_FIELDS.every(k => binding[k] === identity[k]) ||
        !confirmedRecovery(db, binding, p.recovery) || p.measurement_sha256 === p.retained_failure_sha256 ||
        !offlineItem(db, identity, workers[0]!.detail, p.recovery.release_sha256)) return null;
    return p;
  } catch { return null; }
}

/** Attach independently verified evidence to an existing synthetic intake. The queue is read-only. */
export function attachOfflineLearning(db: Db, signedJson: string, workerJson?: string): void {
  db.$client.transaction(() => {
    let workerTarget: { org: string; item: string } | undefined;
    if (workerJson !== undefined) {
      if (Buffer.byteLength(workerJson) > 1200 || repeatedNameProblem(workerJson, "offline worker"))
        throw new Error("Invalid offline worker receipt.");
      const worker: unknown = JSON.parse(workerJson);
      if (!isObj(worker) || typeof worker.org !== "string" || typeof worker.item_id !== "string")
        throw new Error("Invalid offline worker receipt.");
      workerTarget = { org: worker.org, item: worker.item_id };
      const existing = storedOffline(db, worker.org, worker.item_id, OFFLINE_WORKER);
      if (!existing.length) recordAction(db.$client, { kind: OFFLINE_WORKER, actor: OFFLINE_ACTOR, target: worker.item_id, org: worker.org, result: "observed", detail: workerJson });
      else if (existing.length !== 1 || existing[0]!.result !== "observed" || existing[0]!.detail !== workerJson)
        throw new Error("Offline worker receipt conflicts with saved proof.");
    }
    const record = offlineObservation(db, signedJson);
    if (!record) throw new Error("Offline learning observation is untrusted or does not match the scoped intake.");
    const org = record.org as string, item = record.item_id as string;
    if (workerTarget && (workerTarget.org !== org || workerTarget.item !== item))
      throw new Error("Offline worker receipt belongs to a different intake.");
    // The audit store clips details at 2000 characters. Keep both pieces in
    // this transaction and verify the original signed object again on read.
    const parts = [[OFFLINE_OBSERVATION, JSON.stringify({ ...record, recovery: null })],
      [OFFLINE_RECOVERY, JSON.stringify(record.recovery)]] as const;
    const prior = parts.map(([kind]) => storedOffline(db, org, item, kind));
    if (prior.every((rows, i) => rows.length === 1 && rows[0]!.result === "observed" && rows[0]!.detail === parts[i]![1])) return;
    if (prior.some(rows => rows.length) || parts.some(([, detail]) => Buffer.byteLength(detail) > 1900))
      throw new Error("Offline learning observation conflicts with the saved receipt or exceeds its size limit.");
    for (const [kind, detail] of parts)
      recordAction(db.$client, { kind, actor: OFFLINE_ACTOR, target: item, org, result: "observed", detail });
  }).immediate();
}

function offlineRead(ctx: RouteCtx, c: Context): Response {
  const { db } = ctx, headers = { "cache-control": "no-store" };
  const repo = c.req.query("repo") ?? "", item = c.req.query("item"), a = currentActor();
  if (!REPO_NAME.test(repo) || repo !== repo.toLowerCase() || c.req.queries("repo")?.length !== 1 ||
      (item !== undefined && (!QUEUE_ITEM.test(item) || c.req.queries("item")?.length !== 1)))
    return c.json({ error: "Name the repository and a valid rehearsal item.", code: "bad_rehearsal_ref" }, 400, headers);
  const org = tenantOf(db, repo);
  const view = a?.kind === "user" ? viewNow(db, a.tokenId) : null;
  if (!org || !a || a.kind === "service" || browserEnded(db, a) || (a.kind === "user" &&
      (!view || a.orgId !== org || view.orgs[0] !== org || (view.repos !== null && !view.repos.includes(repo)) ||
        tokenScopesNow(db, a.tokenId)?.includes("runs:read") !== true)))
    return c.json({ error: "No rehearsal in this repository.", code: "rehearsal_missing" }, 404, headers);
  if (!offlineKeys.has(db.$client)) return c.json({ state: "unavailable", observations: [] }, 200, headers);
  const sql = db.$client, bindings = item ? storedOffline(db, org, item, OFFLINE_ADMISSION)
    : sql.query("select target, detail, result from actions where org_id = ? and kind = ? and actor = ? and json_valid(detail) and json_extract(detail, '$.repo') = ? order by id desc limit 20")
      .all(org, OFFLINE_ADMISSION, OFFLINE_ACTOR, repo) as { target: string; detail: string | null; result: string }[];
  const observations: Record<string, unknown>[] = [];
  let held = false;
  const active = new Set<string>();
  for (const stored of bindings) {
    let pin: OfflineIdentity;
    try { pin = JSON.parse(stored.detail ?? "null") as OfflineIdentity; } catch { held = true; continue; }
    if (!pin || pin.repo !== repo || pin.org !== org || pin.item_id !== stored.target || !QUEUE_ITEM.test(pin.item_id) ||
        (item !== undefined && pin.item_id !== item)) continue;
    if (active.has(pin.item_id)) { held = true; continue; }
    active.add(pin.item_id);
    if (stored.result !== "bound") { held = true; continue; }
    const signed = storedOffline(db, org, pin.item_id, OFFLINE_OBSERVATION);
    const recovery = storedOffline(db, org, pin.item_id, OFFLINE_RECOVERY);
    if (!signed.length && !recovery.length) {
      if (storedOffline(db, org, pin.item_id, OFFLINE_WORKER).length) held = true;
      continue;
    }
    const body = signed[0]?.detail, note = recovery[0]?.detail;
    if (signed.length !== 1 || recovery.length !== 1 || signed[0]?.result !== "observed" ||
        recovery[0]?.result !== "observed" || !body || !note ||
        repeatedNameProblem(body, "offline learning") || repeatedNameProblem(note, "offline recovery")) {
      held = true; continue;
    }
    let got: Record<string, unknown> | null;
    try {
      const stored = JSON.parse(body);
      got = stored.recovery === null && stored.item_id === pin.item_id && stored.org === org && stored.repo === repo
        ? offlineObservation(db, JSON.stringify({ ...stored, recovery: JSON.parse(note) })) : null;
    } catch { held = true; continue; }
    if (!got) { held = true; continue; }
    const { signature: _signature, ...view } = got;
    observations.push(view);
  }
  if (item && active.size === 0) return c.json({ error: "No rehearsal in this repository.", code: "rehearsal_missing" }, 404, headers);
  return c.json({ state: held ? "held" : observations.length ? "observed" : "pending", observations }, 200, headers);
}

type Found = Awaited<ReturnType<typeof missRows>>;
type Misses = Exclude<Found, { error: string }> | { say: string };
const missesUnread = (e: unknown): string => `The bug fixes of this repository could not be read: ${why(e)}`;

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
  if (timer) ctx.onClose?.(() => clearInterval(timer));
  /** The owner reads every repository; anyone else, those of their own organisation. */
  const inOrg = (repo: string): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || (!!a.orgId && tenantOf(ctx.db, repo) === a.orgId);
  };
  const notFound = { error: "repository not found", code: "repo_not_found" };

  ctx.app.get("/v1/learning/rehearsals", (c) => offlineRead(ctx, c));
  ctx.app.get("/v1/learning", async (c) => {
    const repo = c.req.query("repo") ?? "";
    if (!REPO_NAME.test(repo)) return c.json({ error: "name the repository as owner/name", code: "repo_required" }, 400);
    if (!inOrg(repo)) return c.json(notFound, 404);
    const dir = repoDirsOf(ctx.db, repo)[0];
    const reviews = reviewsOf(sqlite, tenantOf(ctx.db, repo) ?? "", repo, dir ?? null);
    if (!dir) return c.json({ repo, local: false, say: NO_CHECKOUT, ...reviews });
    const said: { loop_say?: string; alone_say?: string; people_say?: string; checks_say?: string } = {};
    let loop: LearningLoop | null = null, alone: LearningAlone | null = null, people: unknown = null;
    try { loop = await learningIo.loopView(dir); } catch (e) { said.loop_say = `What Loki learned here could not be read: ${why(e)}`; }
    try { alone = await learningIo.aloneState(dir); } catch (e) { said.alone_say = `What Loki may do alone here could not be read: ${why(e)}`; }
    // checks absent from the answer: this repository has no run record here. null: it could not be read.
    let parts: CardParts | null = null, checks: (ChecksPart & { outcomes_not_read: number }) | null | undefined;
    const checksUnread = (e: unknown): void => { checks = null; said.checks_say = `Which checks earned their time could not be read: ${why(e)}`; };
    try {
      parts = await learningIo.cardParts(dir);
      people = parts ? await learningIo.peopleRecord(parts) : null;
    } catch (e) {
      said.people_say = `What people's own changes show could not be read: ${why(e)}`;
      if (!parts) checksUnread(e);
    }
    if (parts) try {
      const got = await learningIo.checks(dir, parts.rows);
      checks = got ? { ...got, outcomes_not_read: parts.unread, rows: got.rows.map((x) => ({ ...x, name: cleanQuoted(x.name, 600) })) } : undefined;
    } catch (e) { checksUnread(e); }
    // a viewer reads and nothing else, so no button is offered to them
    const a = currentActor(), can_act = !a || a.kind === "owner" || (a.kind === "user" && a.scopes.includes("work:start"));
    if (!can_act) {
      if (loop) loop = { ...loop, candidates: loop.candidates.map((x) => ({ ...x, can: [] })) };
      if (alone) alone = { ...alone, kinds: alone.kinds.map((x) => ({ ...x, can: [] })) };
    }
    // nobody is offered a button its route refuses: these two are declared "machine" (ROUTE_SCOPES), which no role holds
    if (a && a.kind !== "owner" && loop) {
      const listed = (w: string): boolean => (w !== "replay" && w !== "keep") || ROUTE_SCOPES.some(([m, p, s]) => m === "POST" && p === `/v1/learning/lessons/:id/${w}` && a.scopes.includes(s));
      loop = { ...loop, candidates: loop.candidates.map((x) => ({ ...x, can: x.can.filter(listed) })) };
    }
    // letting a kind merge without a reviewer is an administrator's; taking it back is not
    const admin = !a || a.kind === "owner" || a.scopes.includes("org:admin");
    if (can_act && !admin && alone) alone = { ...alone, kinds: alone.kinds.map((x) => (x.can.includes("allow") ? { ...x, can: x.can.filter((w) => w !== "allow"), say: `${x.say ?? ""} An administrator can allow it.`.trim() } : x)) };
    // each bug fix, the change that let the bug in and what its checks did: read only, so a viewer gets it too
    let misses: Misses;
    try {
      const got = await learningIo.missRows(dir);
      misses = "error" in got ? { say: missesUnread(got.error) } : { complete: got.complete, rows: got.rows.map((r) => ({ ...r, say: cleanQuoted(r.say, 600), checks: r.checks.map((x) => ({ ...x, why: cleanQuoted(x.why, 600) })) })) };
    } catch (e) { misses = { say: missesUnread(e) }; }
    return c.json({ repo, local: true, loop, alone, people, can_act, checks, misses, ...reviews, ...said });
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
    const reach = got.reach_complete === undefined ? {} : { reach_complete: got.reach_complete };
    row(got.ok ? "ok" : "refused", got.say, org);
    if (!got.ok) return c.json({ error: got.say, code: "refused", ...reach }, 409);
    return c.json({ ok: true, say: got.say, ...reach });
  };
  const kindOf = (body: Record<string, unknown>): string => (typeof body["kind"] === "string" ? body["kind"].slice(0, 100) : "");

  /** The page shows the note's words, never its id: the sentence says "The note". */
  const byName = async (id: string, done: Promise<Said>): Promise<Said> => {
    const got = await done;
    return { ...got, say: got.say.replaceAll(id, "The note") };
  };
  ctx.app.post("/v1/learning/lessons/:id/try", (c) => act(c, "learning.lesson.try", () => c.req.param("id"), (dir, id, by) => byName(id, learningIo.decide(dir, id, "try", by))));
  for (const what of ["accept", "refuse", "replay", "keep"] as const) ctx.app.post(`/v1/learning/lessons/:id/${what}`, (c) => act(c, `learning.lesson.${what}`, () => c.req.param("id") ?? "", (dir, id, by) => byName(id, learningIo.decide(dir, id, what, by))));
  ctx.app.post("/v1/learning/lessons/:id/take-back", (c) => act(c, "learning.lesson.take_back", () => c.req.param("id"), (dir, id, by) => byName(id, learningIo.decide(dir, id, "take_back", by))));
  // a review's note: a person's yes or no to the words shown, bound to them; an edited note is read again first
  const onNote = (c: Context, kind: string, done: (dir: string, id: string, body: Record<string, unknown>) => Said): Promise<Response> => {
    let shown = "", given: Record<string, unknown> = {};
    return act(c, kind, (body) => { given = body; shown = typeof body["shown"] === "string" ? body["shown"] : ""; return c.req.param("id") ?? ""; }, async (dir, id) => {
      const l = loadLessons(dir).find((x) => x.id === id);
      if (!l || l.approval?.state !== "proposed") return { ok: false, say: "This note does not wait any more. Read the page again." };
      if (!shown || l.approval.text_sha256 !== shown || textSha(l.text) !== shown) return { ok: false, say: "This note changed since you read it. Read it again." };
      return done(dir, id, given);
    });
  };
  const gone = { ok: false, say: "This note is not here any more. Read the page again." };
  /** Whether the body of a press asks to undo it. */
  const undoes = async (c: Context): Promise<boolean> => {
    try { const v = JSON.parse(await c.req.text()) as unknown; return isObj(v) && v["undo"] === true; } catch { return false; /* act() refuses a body it cannot read */ }
  };
  const approve = (c: Context): Promise<Response> => onNote(c, "learning.review.approve", (dir, id, body) => {
    const said = saidWith(dir, body);
    if (typeof said === "string") return { ok: false, say: said };
    let l: ReturnType<typeof approveLesson>;
    try { l = approveLesson(dir, id, undefined, said); } catch (e) { return { ok: false, say: `Not approved: ${why(e).replaceAll(id, "this note")}` }; }
    const n = said.replaces?.length ?? 0;
    return l ? { ok: true, say: `Approved. Later runs here are told this once, at their start.${n ? ` ${n === 1 ? "The older note is" : `The ${n} older notes are`} kept, and no run reads ${n === 1 ? "it" : "them"}.` : ""}${endSay(dir, l)}` } : gone;
  });
  /** `undo` on the approve route: the yes is taken back, and what the note replaced is read again. */
  const takeBackYes = (c: Context): Promise<Response> => {
    let repo = "";
    return act(c, "learning.review.take_back", (body) => { repo = String(body["repo"]); return c.req.param("id") ?? ""; }, async (dir, id) => {
      if (!approvalOn()) return { ok: false, say: "Not taken back: LOKI_PR_LESSONS_APPROVAL is off here, so runs would go on reading the note." };
      const got = approvedIn(dir, repo).some((n) => n.id === id) ? takeBackApproval(dir, id) : null;
      if (!got) return { ok: false, say: "No yes stands for this note any more. Read the page again." };
      const back = got.back.length ? ` ${got.back.length === 1 ? "The older note it replaced is" : `The ${got.back.length} older notes it replaced are`} not replaced any more.` : "";
      return { ok: true, say: `${approvedOnBase(dir).has(id) ? "Taken back, but the guidance in the repository still carries this note, so runs still read it: take its line out there." : "Taken back. The note waits for a yes again, and no run reads it until then."}${back}` };
    });
  };
  ctx.app.post("/v1/learning/reviews/:id/approve", async (c) => ((await undoes(c)) ? takeBackYes(c) : approve(c)));
  /** `undo` on the drop route: the note comes back to wait. No words are shown with it, so there is nothing to bind a yes to. */
  const bringBack = (c: Context): Promise<Response> => {
    let repo = "";
    return act(c, "learning.review.bring_back", (body) => { repo = String(body["repo"]); return c.req.param("id") ?? ""; }, async (dir, id) => {
      if (!approvalOn()) return { ok: false, say: "Not brought back: LOKI_PR_LESSONS_APPROVAL is off here, so a run would read the note before anyone said yes." };
      if (droppedIn(dir, repo).some((n) => n.id === id) && restoreLesson(dir, id)) return { ok: true, say: "Brought back. It waits for your yes before any run reads it." };
      if (loadDropped(dir).includes(id) && !loadDroppedNotes(dir).some((e) => e.note.id === id)) return { ok: false, say: "The words of this note were not kept when it was dropped, so it cannot be brought back." };
      return { ok: false, say: "This note is not among the dropped ones any more. Read the page again." };
    });
  };
  ctx.app.post("/v1/learning/reviews/:id/drop", async (c) => {
    return (await undoes(c)) ? bringBack(c) : onNote(c, "learning.review.drop", (dir, id) => (removeLesson(dir, id) ? { ok: true, say: "Dropped. Runs never read this note. You can bring it back from Dropped." } : gone));
  });
  // a taken back change becomes a test for the reviewer: a person's yes to the case as shown (act() refuses a run, an agent and a service)
  ctx.app.post("/v1/learning/reviews/:id/case", (c) => {
    let shown = "";
    return act(c, "learning.review.case", (body) => { shown = typeof body["shown"] === "string" ? body["shown"] : ""; return c.req.param("id") ?? ""; }, async (dir, id) => {
      const f = caseFile(dir, id);
      if (!f) return { ok: false, say: "This case is not here any more. Read the page again." };
      const kept = { ok: true, say: mayUse(f.c) ? "Kept as a test for the reviewer. It counts the next time the reviewer is scored." : `Kept as a test for the reviewer. It is not used until a person runs loki review eval permit ${id} in the repository.` };
      if (f.c.confirmed) return kept;
      if (shown !== caseShown(f.c)) return { ok: false, say: "This case changed since you read it. Read it again." };
      writeAtomic(f.path, `${JSON.stringify({ ...f.raw, confirmed: true, confirmed_at: new Date().toISOString() }, null, 2)}\n`);
      return kept;
    });
  });
  ctx.app.post("/v1/learning/alone/allow", (c) => act(c, "learning.alone.allow", kindOf, (dir, kind, by) => learningIo.allowAlone(dir, kind, by)));
  ctx.app.post("/v1/learning/alone/take-back", (c) => act(c, "learning.alone.take_back", kindOf, (dir, kind, by) => learningIo.takeBackAlone(dir, kind, { by, why: "in the Hub" })));
}

const NOT_HERE = "Marks are kept with the run's folder, and it is not on the machine that serves this page. Mark it there: loki improve mark.";
/** A person's right or wrong on why a run was held, on the run page: the same record, file and rules as `loki improve mark` (metrics/improve_data.ts). */
function mountMarks(ctx: RouteCtx): void {
  const mayMark = (): boolean => { const a = currentActor(); return !!a && !isAgentActor(a) && (a.kind === "owner" || (a.kind === "user" && a.scopes.includes("work:start"))); };
  const read = (source: string, run: string) => {
    const dir = runDirFor(ctx.db, source, run)?.repoReal ?? null;
    if (!dir) return { local: false as const, say: NOT_HERE };
    const env = { ...process.env, LOKI_DIR: "" }; // the run is in the folder's own .loki, whatever this server was started with
    let rec: ReturnType<typeof recordOf>;
    try { rec = recordOf(readRunDir(runsRoot(env, dir), run)); } catch (e) { return { local: false as const, say: `The records of this run could not be read: ${why(e)}` }; }
    const marks = readMarks(dir).filter((m) => m.run_id === run && m.rules_v === BLAME_RULES_V);
    const markOf = (target: "blame" | "finding", key: string): "right" | "wrong" | null => marks.findLast((m) => m.target === target && m.key === key)?.mark ?? null;
    const all = agreementOf(dir, { env });
    return {
      local: true as const, dir, env, can_mark: mayMark(),
      blame: rec.blame ? { say: rec.blame.primary.plain, mark: markOf("blame", blameKey(rec.blame)) } : null,
      findings: rec.findings.map((f, i) => ({ n: i + 1, say: cleanQuoted(f.text, 600), mark: markOf("finding", f.key) })),
      agreement: { blame: { right: all.blame.all.right, n: all.blame.all.n }, findings: { right: all.findings.right, n: all.findings.n } },
    };
  };
  const shown = (got: ReturnType<typeof read>): Record<string, unknown> => {
    if (!got.local) return got;
    const { dir: _dir, env: _env, ...rest } = got;
    return rest;
  };
  ctx.app.get("/v1/runs/:source/:run/why", (c) => c.json(shown(read(c.req.param("source"), c.req.param("run")))));
  ctx.app.post("/v1/runs/:source/:run/mark", async (c) => {
    const no = (status: 400 | 403 | 409, code: string, say: string): Response => c.json({ error: say, code }, status);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return no(400, "bad_content_type", "content-type must be application/json");
    if (!sameOrigin(c)) return no(403, "origin_not_allowed", "origin not allowed");
    if (!mayMark()) return no(403, "person_only", "only a person can do this; a run, an agent or a service cannot");
    const b = (await c.req.json().catch(() => null)) as { item?: unknown; mark?: unknown } | null;
    const item = b?.item === "blame" ? "blame" : typeof b?.item === "number" && Number.isInteger(b.item) && b.item > 0 ? String(b.item) : null;
    if (item === null || (b?.mark !== "right" && b?.mark !== "wrong")) return no(400, "bad_body", "item must be blame or a finding number, and mark right or wrong");
    const source = c.req.param("source"), run = c.req.param("run"), got = read(source, run);
    if (!got.local) return no(409, "refused", got.say);
    const out = markIn(got.dir, [run, item, b.mark], { env: got.env });
    audit(ctx.db, { kind: "run.mark", target: `${source}/${run}`, result: out.code === 0 ? "ok" : "refused", detail: JSON.stringify({ item, mark: b.mark }) });
    return out.code === 0 ? c.json(shown(read(source, run))) : no(409, "refused", cleanQuoted(out.stderr.split("\n")[0] ?? "", 300));
  });
}

export function mount(ctx: RouteCtx): void {
  mountLearning(ctx);
  mountMarks(ctx);
}
