// Loki Hub read routes: GET /v1/work (runs grouped into pieces of work), GET /v1/work/:id (one piece of work with its attempts), GET /v1/runners (one runner per reporting source) and
// GET /v1/runs/:source/:run/checks (what holds a run's label, with the named file's diff).
// New file: no existing route module owns work grouping, runners or the checks view; runs.ts and diffstat.ts keep the per-run reads they share.
// Every route is read-only. A scoped token sees only its organisation's repositories (the same repos list /v1/runs uses; the checks route is
// checked by tenancyGuard through runInOrg). /v1/work counts every run in scope and pages the list by cursor, with a fixed number of queries per request, never one per run.
import { rowsAhead } from "../../db/reads.ts";
import { sameOrigin } from "./session_control.ts";
import { and, asc, desc, eq, inArray, like, sql, type SQL } from "drizzle-orm";
import type { Context } from "hono";
import { createCipheriv, createDecipheriv, hash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hubApproval, hubGoalRequest, outcomeId, programKey, readJson, type ProgramRecord } from "../../../../../loki-ts/src/plan/record.ts";
import { parseOnce } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { approvedSlugOnHost, ghHost } from "../../../../../loki-ts/src/util/code_host.ts";
import { readOriginUrl } from "../../../../../loki-ts/src/util/engine_origin.ts";
import { VALID_PROVIDERS } from "../../../../../loki-ts/src/runner/types.ts";
import type { EventEnvelope } from "../../../../../loki-ts/src/engine10/types.ts";
import { events, localRepos, prOutcomes, prState, runs, runTrust, workAcks, workIndex, workRuns } from "../../db/schema.ts";
import { hasTable, type Db } from "../../db/migrate.ts";
import { actorLabel } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { askedView, currentActor, runInOrg, viewOf } from "../auth.ts";
import { covers, heldTo, within, type View } from "../../db/company.ts";
import { AUTHORITY_ACTOR, orgRepos, ownerOrg, startRight, tenantOf, type ScopedActor } from "../../db/tenancy.ts";
import { fileDiffFor, readRunJson, runDirFor, type FileDiff } from "../diffstat.ts";
import { canonicalIssueRef } from "../../../../../loki-ts/src/engine10/events.ts";
import { displayLabel, holdClassOf, isSignInStep, WORDS_PR_NEXT } from "../../../../../loki-ts/src/engine10/hold_labels.ts";
import { readResult } from "../integrity.ts";
import { answerStands } from "../answers.ts";
import { diedSay } from "../reconcile.ts";
import { readRunControl } from "../../../../../loki-ts/src/util/run_control.ts";
import { stoppedFor } from "../stopper.ts";
import { appsDir, childEnv } from "../spawn.ts";
import { notLocalSentence, runBaseOf, runFolderOf, wordsFolder } from "../repos.ts";
import { DISPLAY_TYPES, displayFactsFor, displayFor, holdingItems, liveInfo, loadEvents, parseRun, runDetail, runFilterQuery, runFilterSql, statementOf, titleOf, type HoldingItem, type RunFilter, utcText } from "../runs.ts";
import { requestedOutcomeHistory, requestedRehearsalStages, goalCheckouts, goalInRepo, goalOfChange, goalOutcomeFinish, closeRepairOf, proposeRepairOf, rehearsalStillMissed, type GoalView } from "./programs.ts";
import { costPerVerified, labelVersions, outcomeClass } from "./stats.ts";
import { goalAssignmentProgress, hasLeaseEpoch, hasStartReceipts, hubQueues, localCheckoutMatches, localGoalCheckoutReady, localDependencyOption, requestedDependency, localItemPin, localObserverOption, localReceiverOption, localWriterOption, queueEnds, requestedReceiver, retainedOwnerGoal, writerHome, type QueueEnd } from "./queue.ts";
import { canStart } from "./start.ts";
import { folderSources } from "./workspace.ts";
import { dirHeld, folderCount, heldFor, resultLines, shownOf, storyOf, whoOf, type PrOfWork, type ResultLines } from "../result_lines.ts";
import { actionsOf, deliveriesRead, deliveryNeeds, deliveryRepos, heldDeployNeeds, hostAsk, jobRepos, mayDistrust, noQueue, wideRepos } from "./needs.ts";
import { wideNeeds } from "./wide.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { proofMissing, proofSaid, toldBy, sigOf, type SigState, everyRow, INDEX_PAGE_MAX, indexFacets, PROOFS, queryIndex, refreshRuns, repoCounts, runsOfPieces, untitled, SORTS, STATES, syncWork, waitingRows, fromQueue, type IndexQuery, type IndexRow } from "../work_index.ts";
import { actRefusal } from "./decisions.ts";
import { workDeploymentHistory } from "./ship.ts";
import { collectProgramOutcome, outcomeInbox } from "../../../../../loki-ts/src/ship/program_deploy.ts";
import { damagedRuns } from "../../db/unreadable.ts";

export const WORK_MAX_ATTEMPTS = 50, HIDDEN_EXAMPLES = 5;
/** The checks route lists at most CHECKS_MAX_ITEMS items and reads a diff (one git spawn, at most 20 kB) for the first CHECKS_MAX_DIFFS named files only. */
export const CHECKS_MAX_ITEMS = 200, CHECKS_MAX_DIFFS = 20;
const BUCKETS = new Set(["needs", "running", "delivered", "history", "all"]);
export type Row = typeof runs.$inferSelect;
export const keyOf = (r: { sourceId: string; runId: string }): string => `${r.sourceId}/${r.runId}`;

// ---- The hidden rule: a run that is a Loki command line recorded as a task, not work ----
/** Top-level `loki` commands (autonomy/loki main dispatcher). A task whose first word is not one of these is never hidden. */
const COMMANDS = new Set(("start run quick chat edit diff monitor demo wow factory tour quickstart welcome setup init stop cleanup pause steer cancel resume status why next " +
  "stats dashboard web docker preview deploy ship open logs serve api sandbox notify import github issue watch cockpit export assets backlog workspace config provider " +
  "reset memory compound checkpoint cp rollback backup restore merge policy council dogfood projects enterprise voice secrets doctor models sentrux setup-skill watchdog " +
  "audit compliance review ultracode optimize modernize heal verify keys spec intent grill mcp runs undo acp migrate cluster worktree wt agent agents template state " +
  "metrics cost estimate trust trust-metrics syslog telemetry otel remote rc trigger plan try failover analyze onboard explain docs wiki control magic ci test report crash " +
  "share proof receipt outcomes secure own handoff bench context ctx code version kpis help route").split(" "));
/** Commands that, typed alone, can only be a command (they read or report; none of them is a task in one word). */
const SOLO = new Set(["doctor", "status", "version", "help", "stats", "logs", "kpis", "metrics", "outcomes", "runs", "telemetry", "otel", "syslog", "dashboard"]);
/** Second words that name a subcommand. */
const SUBWORDS = new Set(["start", "stop", "status", "path", "get", "set", "show", "list", "ls", "help", "serve", "explain", "init", "check", "verify", "add", "remove", "rm", "open", "tail", "clear", "reset", "export", "import", "doctor"]);
const FLAG = /^--?[A-Za-z0-9][A-Za-z0-9_-]*(=\S*)?$/;
const SLUG = /^[a-z0-9]+(?:[-_./:#=][a-z0-9]+)+$/;
/** True when the whole task reads as a Loki command line: an optional "loki", a known command, then flags or a known subcommand, then only flags,
 *  numbers or slugs with separators ("route start fix-the-login-bug", "doctor --json", "config path", "status --help"). Conservative: an
 *  uppercase letter, a plain word after the subcommand, more than six words or more than 100 characters is a task, never hidden. */
export function commandShaped(title: string | null): boolean {
  const t = (title ?? "").trim().replace(/^loki\s+/, "");
  if (!t || t.length > 100 || /[A-Z]/.test(t)) return false;
  const w = t.split(/\s+/);
  if (w.length > 6 || !COMMANDS.has(w[0]!)) return false;
  if (w.length === 1) return SOLO.has(w[0]!);
  if (!FLAG.test(w[1]!) && !SUBWORDS.has(w[1]!)) return false;
  return w.slice(2).every((x) => FLAG.test(x) || SLUG.test(x) || /^\d+$/.test(x));
}
/** A run is hidden only when it has no issue ref, no pull request and no sealed receipt, its task came from text (or is unknown), and its task is command-shaped. */
export function hiddenRun(r: { issueRef: string | null; prUrl: string | null; taskSource: string | null }, title: string | null, hasReceipt: boolean): boolean {
  return !r.issueRef && !r.prUrl && !hasReceipt && (r.taskSource === null || r.taskSource === "text") && commandShaped(title);
}

// ---- GET /v1/work ----
/** The label pills over a list: a piece of work by the label of its newest attempt. */
export const LABELS: Record<string, (label: string) => boolean> = {
  review: (l) => l === "TESTED", verified: (l) => l === "VERIFIED",
  work: (l) => /^(NOT PROVEN|SPEC CONFLICT|UNVERIFIED|FAILED|TAMPERED)/.test(l) || l.includes("NOT CHECKED") || l.includes("UNATTESTED"),
};
/** change: only the piece of work one of whose attempts carries this change id (or whose item id is this), for GET /v1/work/:id.
 *  limit and cursor page the list (newest first); the counts, the results and the facets always cover every run in scope.
 *  repo: owner/name, or the name of a folder whose runs name no repository. label: one of LABELS.
 *  goals: the long goals the caller may see. A goal's row stands for its part runs: they are left out of the list and the counts, and the goal is counted on its own
 *  list. A runner, person, model or period picks runs, so under one of those the parts are listed as work and the goals are not. */
export interface WorkQuery extends RunFilter { harmParts?: number; goals?: readonly GoalView[]; label?: string; bucket?: string; repo?: string; q?: string; include_hidden?: boolean; view?: View; change?: string; limit?: number; cursor?: string; /** the repositories of each card of Needs you about recurring jobs */ jobs?: readonly (readonly string[])[]; /** the repositories (host/owner/name) of the deploys held for a yes on this machine, one entry for each, for its owner: counted in needs (the caller reads them) */ heldDeploys?: readonly string[]; /** also list what is odd (at most 100), for Needs you */ withOdd?: boolean; /** list rows: no holds, and lines only where a row's own words need them */ slim?: boolean; /** only these pieces of work, by id, read from the work index (work_index.ts): the page of an indexed list */ only?: readonly string[] }
const changeOf = (r: Row): string => r.changeId ?? r.runId;
const chunk = <T,>(xs: T[], n = 400): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const asEnv = (r: typeof events.$inferSelect): EventEnvelope => ({ v: 1, seq: r.seq, ts: r.ts, run: r.runId, type: r.type, stage: r.stage, data: r.data }) as EventEnvelope;
export const WORK_PAGE = 100, WORK_PAGE_MAX = 200, FACET_MAX = 200, WORK_SLIM_ATTEMPTS = 3;

/** Events of the given runs, by run key, in seq order: one query per 400 run ids, never one per run. */
export function eventsOf(db: Db, rows: Row[], where: ReturnType<typeof and>): Map<string, EventEnvelope[]> {
  const want = new Set(rows.map(keyOf)), out = new Map<string, EventEnvelope[]>();
  for (const ids of chunk([...new Set(rows.map((r) => r.runId))])) {
    for (const e of db.select().from(events).where(and(inArray(events.runId, ids), where)).orderBy(asc(events.runId), asc(events.seq)).all()) {
      const k = keyOf(e);
      if (!want.has(k)) continue;
      const list = out.get(k) ?? [];
      list.push(asEnv(e)); out.set(k, list);
    }
  }
  return out;
}

/** Who a piece of work waits on, and why in one sentence. Null: nobody. */
export interface Waiting { on: "answer" | "review" | "decide" | "start_again" | "next_step" | "check" | "paused" | "held" | "unknown" | "look"; why: string; /** its process ended before the run did */ died?: true }
/** A new app this Hub made: its folder's own name and the full path on the machine that runs the Hub (empty for anybody but the owner: no server path leaves the machine). */
export interface AppRef { name: string; folder: string }
/** Something stands out about a run: its record was edited after it was signed, the watch paused it, or Loki refused requests it made. */
export interface Odd { kind: "edited" | "paused" | "refused"; say: string; /** with kind edited: which of the two it is */ record?: "edited" | "unsigned"; /** with kind paused or refused: the places that were refused, at most 20 */ places?: string[] }
export const EDITED_SAY = "This run's record was changed after Loki signed it. Do not merge it.";
export const UNSIGNED_SAY = "This run says it is done, but its record is not signed, so nothing here shows that it is. Do not merge it on this record alone.";
export const DISTRUSTED_SAY = "A person marked this run as not trusted. Do not merge it.";
/** What stands out about a record that does not hold: changed after it was signed, or never signed. */
export const recordSay = (verdict: string): string => (verdict.toUpperCase().startsWith("UNVERIFIED") ? UNSIGNED_SAY : EDITED_SAY);
export const refusedSay = (n: number): string => `Loki refused ${n} ${n === 1 ? "request" : "requests"} to places it was not allowed to reach.`;
const OK_VERDICT = /^(VERIFIED|ALREADY_SATISFIED)/, INTEGRITY_VERDICT = /^(TAMPERED|UNVERIFIED)/, STOPPED_VERDICT = /^(STOPPED|CANCELLED)/;
/** The one rule for what waits on a person, over the newest attempt of a piece of work (and nothing a browser remembers), in this order:
 *  a record that was edited or is unverified, a run the watch paused, a question, a merged or closed pull request (ends the wait), a pull request a person has to review,
 *  TESTED items to decide, a turn that is Loki's (it waits in Needs you because nobody else will press it), a stop by a person, and a finished run with nothing left.
 *  A later attempt replaces the work's newest attempt, and a person's acknowledgement (stored with who and when) holds for that attempt only.
 *  A person's mark "not trusted" comes before every advice to use the work: an edited record that has it no longer waits, an open pull request or items to approve wait with
 *  "do not merge it", and nothing it made is called delivered. A question with an answer that stands is being worked on; a finished new app of this Hub waits to be looked at. */
export function waitingOf(a: { verdict: string; pr: string | null | undefined; hasPr: boolean; outcome: { command?: unknown; ended?: unknown; next?: unknown; label?: unknown; asks_host?: unknown } | null; paused?: string | null; app?: boolean; distrusted?: boolean; /** what to say when its process ended before the run did */ died?: string | null; answered?: boolean; /** it was started from words, so the same words go on with its pull request, on the machine it ran on */ words?: boolean; checks?: PrChecks | null }): { bucket: "needs" | "running" | "delivered" | "history"; waiting: Waiting | null } {
  const v = a.verdict.toUpperCase(), who = whoOf(a);
  if (a.distrusted && INTEGRITY_VERDICT.test(v)) return { bucket: "history", waiting: null };
  if (INTEGRITY_VERDICT.test(v)) return { bucket: "needs", waiting: { on: "check", why: recordSay(v) } };
  if (a.paused) return { bucket: "needs", waiting: { on: "paused", why: a.paused } };
  if (v.startsWith("SPEC_CONFLICT") && a.answered) return { bucket: "running", waiting: null };
  if (v.startsWith("SPEC_CONFLICT")) return { bucket: "needs", waiting: { on: "answer", why: "Loki has one question for you." } };
  if (a.hasPr && a.pr === "merged") return { bucket: "delivered", waiting: null };
  if (a.hasPr && a.pr === "closed") return { bucket: "history", waiting: null };
  if (a.distrusted && who === "you" && !isSignInStep(a.outcome)) return { bucket: "needs", waiting: { on: "check", why: DISTRUSTED_SAY } };
  if (who === "you" && a.hasPr) return { bucket: "needs", waiting: { on: "review", why: a.pr ? (a.checks && (a.checks.red.length || a.checks.running.length) ? checkSay(a.checks) : "Review and merge the pull request.") : "The Hub has not read its pull request from GitHub yet. Look at it there to see whether it still needs you." } };
  const asks = a.outcome?.asks_host as { name?: unknown; host?: unknown } | undefined;
  if (typeof asks?.host === "string") return { bucket: "needs", waiting: { on: "start_again", why: `${String(asks.name)} can go on with it once a person says yes to sending the code to ${asks.host}.` } };
  if (isSignInStep(a.outcome)) return { bucket: "needs", waiting: { on: "start_again", why: "Your AI provider did not take the sign-in. Sign in again or add credit, then start it again." } };
  if (who === "you") return { bucket: "needs", waiting: { on: "decide", why: "The run left items that need a decision." } };
  if (who === "loki" && a.words && a.hasPr && !String(a.outcome?.command ?? "").startsWith("loki start --resume")) return { bucket: "needs", waiting: a.distrusted ? { on: "check", why: DISTRUSTED_SAY } : { on: "start_again", why: `${WORDS_PR_NEXT}.` } };
  if (who === "loki") return { bucket: "needs", waiting: { on: "start_again", why: LOKIS_TURN } };
  if (a.died && !a.distrusted) return { bucket: "needs", waiting: { on: "start_again", why: a.died, died: true } }; // nobody stopped it, so it does not leave quietly for the history
  if (STOPPED_VERDICT.test(v) || a.outcome?.ended === "stopped") return { bucket: "history", waiting: null };
  if (OK_VERDICT.test(v) && !a.hasPr && a.distrusted) return { bucket: "history", waiting: null };
  if (OK_VERDICT.test(v) && !a.hasPr && a.app) return { bucket: "needs", waiting: { on: "look", why: "Your app is built and its checks pass. Try it on the machine that runs this Hub, then mark it as seen." } };
  if (OK_VERDICT.test(v) && !a.hasPr) return { bucket: "delivered", waiting: null };
  if (typeof a.outcome?.command === "string" && a.outcome.command) return { bucket: "needs", waiting: { on: "next_step", why: typeof a.outcome.next === "string" && a.outcome.next ? a.outcome.next : "The run ended with a step Loki can take." } };
  return { bucket: "history", waiting: null };
}

/** Said of work Loki can go on with. A run whose own next step says another run would not help is told by that step instead (listWork). */
const LOKIS_TURN = "Loki's turn. Start it again; it works on what is left.";
/** One thing a goal waits for. kind question: asked in words (a part's question carries its run); approval: lines Loki proposes to drop; hold: a stop that needs a person elsewhere. */
export interface GoalWait { id: string; kind: "question" | "approval" | "hold" | "plan" | "outcome"; why: string; asked: string | null; run_id: string | null; lines: string[]; /** when it asked; null when only the run it belongs to can say, or nothing does */ since: string | null }
const goalText = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);
const goalSentence = (s: string): string => { const said = s.trim().replace(/[.\s]+$/, ""); return `${said.charAt(0).toUpperCase()}${said.slice(1)}${/[?!]$/.test(said) ? "" : "."}`; };
/** The observer's file the collector last refused, by repository and goal, until a later one is recorded. */
export const refusedReadings = new Map<string, string>();
const refusedReadingWords = (g: GoalView): string => {
  const refused = refusedReadings.get(`${g.repo}/${g.program_id}`);
  return refused ? ` The observer's last file was refused: ${goalSentence(refused)}` : "";
};
/** An overdue reading says nothing about the time since the last one, so it never claims the target was not missed. */
const readingDueSay = (g: GoalView, lastMissed: boolean): string =>
  `A new outcome reading is due. ${lastMissed ? "The last one missed the target and no longer counts." : "The last one no longer counts."}${refusedReadingWords(g)}`;
/** The one decision of what a goal waits for: each open question of its parts, each ask of its ledger nobody answered, and what holds it when nothing else does.
 *  The badge, the sentence and the cards of Needs you all count these, so they are one number. Never empty. */
export function goalWaits(g: GoalView): GoalWait[] {
  if (g.state === "finished") {
    const outcome = goalOutcomeFinish({ state: g.state, outcome_required: g.outcome_required, ledger: g.ledger });
    const where = outcome?.environment ?? g.outcome_breach?.environment;
    const unread = g.outcome_breach?.unread && outcome?.state !== "missed";
    return outcome?.state === "missed" || rehearsalStillMissed(outcome) || g.outcome_breach ? [{ id: `goal:${g.program_id}:outcome`, kind: "outcome",
      why: unread ? `Whether a signed miss is still open in ${g.outcome_breach!.environment} could not be read. Review the goal's evidence.`
        : `The build ended and the measured target was missed${where ? ` in ${where}` : ""}. ${g.outcome_breach?.proposed
          ? "Loki proposed a repair: accept it in Proposals to start the work." : "Review the evidence and recovery guidance."}${refusedReadingWords(g)}`,
      asked: null, run_id: null, lines: [], since: null }]
      : outcome && "reading_due_at" in outcome && outcome.reading_due_at ? [{ id: `goal:${g.program_id}:reading`, kind: "outcome",
        why: readingDueSay(g, outcome.state === "stale_missed"),
        asked: null, run_id: null, lines: [], since: outcome.reading_due_at }] : [];
  }
  const out: GoalWait[] = [], at = (id: unknown): string | null => g.asked_at?.[String(id)] ?? null;
  for (const q of (Array.isArray(g.questions) ? g.questions : []) as Record<string, unknown>[]) {
    const run_id = goalText(q.run_id), asked = goalText(q.question);
    if (!run_id || !asked) continue;
    out.push({ id: `goal:${g.program_id}:${run_id}`, kind: "question", why: "A part of this goal stopped on a question. The other parts go on.", asked, run_id, lines: [], since: null });
  }
  const ledger = g.ledger as { asks?: { open?: unknown }; lines?: { id: string; text: string; proposed_drop?: string }[] } | undefined;
  const asks = (ledger?.asks?.open ?? []) as Record<string, unknown>[];
  for (const a of Array.isArray(asks) ? asks : []) {
    const said = goalText(a.text);
    if (!said || a.kind === "repository" || a.kind === "hold" || a.kind === "plan") continue; // what holds the goal, and its plan, are said once, below
    if (a.kind === "drop") {
      for (const l of (ledger?.lines ?? []).filter((x) => x.proposed_drop)) {
        if (out.some((n) => n.lines[0] === l.id)) continue;
        out.push({ id: `goal:${g.program_id}:${l.id}`, kind: "approval", why: `Loki proposes to leave a line out: ${goalSentence(l.text)} Its reason: ${goalSentence(l.proposed_drop!)}`, asked: null, run_id: null, lines: [l.id], since: at(a.id) });
      }
      continue;
    }
    out.push({ id: `goal:${g.program_id}:${String(a.id)}`, kind: "question", why: "Loki asked this about the goal itself.", asked: goalSentence(said), run_id: null, lines: [], since: at(a.id) });
  }
  if (g.plan_waits === true) out.push({ id: `goal:${g.program_id}:plan`, kind: "plan", why: `Its plan is ready. Read it and change or drop a line, ${g.wanted === "held" ? "then say go and continue the goal." : "or say go. It builds by itself when the time is up."}`, asked: null, run_id: null, lines: [], since: at("plan") });
  if (out.length === 0) {
    const waits = (g.waiting_for as { reason?: unknown } | null | undefined)?.reason;
    const why = goalText(g.held) ?? (waits === "login" ? "Sign in to your AI provider again, then it goes on" : goalText(g.stop_reason) ?? "It waits for a person");
    out.push({ id: `goal:${g.program_id}`, kind: "hold", why: goalSentence(why), asked: null, run_id: null, lines: [], since: at("hold") });
  }
  return out;
}

/** The run's own lines, with whose turn it is and what comes next as the queue has it: the run was written before the queue held the work or put it off. Pure. */
export function afterQueue(lines: ResultLines | null, q: QueueEnd | null): ResultLines | null {
  if (!lines || !q) return lines;
  return { ...lines, who: q.ending === "not_now" ? "loki" : "you", next: q.why, command: null, nothing: false };
}

/** The run's own lines once a person marked it as not trusted: written before that, they may still say to merge it. The turn of a run Loki starts again stays Loki's. Pure. */
export const afterMark = (lines: ResultLines | null, distrusted: boolean): ResultLines | null =>
  !lines || !distrusted || lines.who !== "you" || isSignInStep(lines) ? lines : { ...lines, next: DISTRUSTED_SAY.replace(/\.$/, ""), command: null, nothing: false };

/** What can work when nobody can start the run again from this Hub (gone: cannotStartAgain), with no final full stop. Pure. */
export const goneNext = (gone: string): string =>
  gone.endsWith("from New work.") ? gone.slice(0, -1) : `${gone} Add the repository again under Repositories, or start the task from New work`;

/** Whether a next step sends a person to start the run again from this Hub. A line that warns first (Do not merge it, Do not use it) keeps its warning, and one that
 *  names the machine it ran on (WORDS_PR_NEXT) stays: it is true, and a start from New work would open a second pull request. */
const saysStart = (next: string): boolean => /\bstart it again\b/i.test(next) && !/^Do not |on the machine it ran on/.test(next);
/** Whether a run's lines promise another start of it, in words, as a command or as a button. */
const promisesStart = (l: ResultLines | null): boolean => !!l && (l.can_rerun || !!l.command?.startsWith("loki start") || saysStart(l.next));

/** The run's own lines when nobody can start it again from this Hub: no button and no start command stands, and a next step that named a start says what can work instead.
 *  Every other next step (review and merge it, take the secret out) stays as the run said it. Pure. */
export function afterGone(lines: ResultLines | null, gone: string | null): ResultLines | null {
  if (!lines || !gone || !promisesStart(lines)) return lines;
  if (saysStart(lines.next)) return { ...lines, next: goneNext(gone), command: null, can_rerun: false };
  return { ...lines, command: lines.command?.startsWith("loki start") ? null : lines.command, can_rerun: false };
}

/** waiting.why of a start_again that cannot start: the sentence that names what can work. Pure. */
export const goneWaiting = (w: Waiting | null, gone: string | null): Waiting | null =>
  w?.on === "start_again" && gone && saysStart(w.why) ? { on: "start_again", why: `${goneNext(gone)}.` } : w;

/** A piece of work with its lines and what it waits for as they stand when nobody can start it again; the Hub is asked only about one that promises a start. */
export function saidOf<T extends { latest: { source_id: string; run_id: string }; lines: ResultLines | null; waiting: Waiting | null }>(ctx: RouteCtx, w: T): T {
  if (w.waiting?.on !== "start_again" && !promisesStart(w.lines)) return w;
  const gone = cannotStartAgain(ctx, w.latest);
  return gone ? { ...w, lines: afterGone(w.lines, gone), waiting: goneWaiting(w.waiting, gone) } : w;
}

/** The same rule once the queue's own ending is known. ended: what waitingOf said of a run that ended, null for one that has not. An item held for a person, or one nobody
 *  can tell about, waits on them unless its pull request is settled or the run itself asks something first; an item that is not now, or back in the queue, waits on nobody:
 *  Loki goes on with it, so it is neither lost nor to be started again. */
export function withQueue(ended: ReturnType<typeof waitingOf> | null, q: QueueEnd | null, prState?: string | null): { bucket: "needs" | "running" | "delivered" | "history"; waiting: Waiting | null; later: QueueEnd | null } {
  const plain = { bucket: ended?.bucket ?? ("running" as const), waiting: ended?.waiting ?? null, later: null }, on = ended?.waiting?.on;
  if (!q || prState === "merged" || prState === "closed" || on === "check" || on === "answer" || on === "paused") return plain;
  if (q.ending !== "not_now") return { bucket: "needs", waiting: { on: q.ending, why: q.why }, later: null };
  return on === "review" || ended?.bucket === "delivered" ? plain : { bucket: "running", waiting: null, later: q };
}

/** What a run is doing that has not ended, or whose question was answered and which starts with the answer, in one word. Null: it ended, and its label says how. Work, the run's own
 *  page, Montrics and Runners all write or count by this one word: a run that is paused, or whose item is back in the queue, has no process at work and is never "running". */
export type Doing = "RUNNING" | "PAUSED" | "HELD" | "WAITING" | "ANSWERED";
export const doingOf = (a: { ended: boolean; answered?: boolean; paused: boolean; queue: QueueEnd | null }): Doing | null =>
  a.ended ? (a.answered ? "ANSWERED" : null) : a.paused ? "PAUSED" : !a.queue ? "RUNNING" : a.queue.ending === "not_now" ? "WAITING" : "HELD";
/** doingOf for any run of the store, everything it depends on read once: the older tries of a piece of work, and the runs a machine holds (routes/runners.ts). */
export function doingReader(db: Db): (r: { sourceId: string; runId: string; endedAt: string | null; traceId: string | null; changeId: string | null; orgId: string | null }) => Doing | null {
  const paused = new Set(pausedRuns(db, null).map((p) => `${p.source_id}/${p.run_id}`)), queueEnd = endsReader(db);
  return (r) => doingOf({ ended: !!r.endedAt, paused: paused.has(keyOf(r)), queue: r.endedAt ? null : queueEnd(r) });
}

/** A live run that waits for its provider: its newest event is session.waiting. Any later event says it went on; a pause is pausedRuns' to read; a run that ended
 *  (reconcile.ts ends one whose process is gone) waits for nothing. at: when the usage limit resets, or when the next try is, as the run said it. */
export interface WaitingRun { source_id: string; run_id: string; since: string; reason: "usage_limit" | "provider_away"; at: string | null }
export function waitingRuns(db: Db): WaitingRun[] {
  const rows = db.$client.query(`select p.source_id s, p.run_id r, p.ts ts, p.data d from events p where p.type = 'session.waiting'
    and p.seq = (select max(x.seq) from events x where x.source_id = p.source_id and x.run_id = p.run_id)
    and not exists (select 1 from runs z where z.source_id = p.source_id and z.run_id = p.run_id and z.ended_at is not null)`).all() as { s: string; r: string; ts: string; d: string }[];
  const out: WaitingRun[] = [];
  for (const x of rows) {
    let d: { reason?: unknown; resets_at?: unknown; tries_again_at?: unknown };
    try { d = JSON.parse(x.d) as typeof d; } catch { continue; }
    if (d.reason !== "usage_limit" && d.reason !== "provider_away") continue;
    const at = d.reason === "usage_limit" ? d.resets_at : d.tries_again_at;
    out.push({ source_id: x.s, run_id: x.r, since: x.ts, reason: d.reason, at: typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : null });
  }
  return out;
}
/** Why it waits and when it goes on, with the time left and never a clock time, so it reads the same in every time zone. A time that is past or unknown is not promised. */
export function waitingSay(w: Pick<WaitingRun, "reason" | "at">, now: number): string {
  const min = w.at ? Math.ceil((Date.parse(w.at) - now) / 60_000) : 0, hours = Math.round(min / 60);
  const left = min <= 0 ? null : min < 60 ? `in about ${min} ${min === 1 ? "minute" : "minutes"}` : hours < 48 ? `in about ${hours} ${hours === 1 ? "hour" : "hours"}` : `in about ${Math.round(hours / 24)} days`;
  if (w.reason === "provider_away") return `Your AI provider cannot be reached. Loki tries again ${left ?? "every few minutes"} and goes on by itself.`;
  return `Waiting for your AI provider's usage limit. ${left ? `It goes on by itself ${left}.` : "Loki tries again every few minutes and goes on by itself."}`;
}
/** The queue's reading of a run; else, for a live run that waits for its provider, the same "not now" with the wait's own sentence, so every page says WAITING by the
 *  one word it has. item "": no queue item holds it and its process is alive. */
function endsReader(db: Db, now = Date.now()): (r: { sourceId: string; runId: string; traceId: string | null; changeId: string | null; orgId: string | null }) => QueueEnd | null {
  const queued = queueEnds(db.$client), waits = new Map(waitingRuns(db).map((w) => [`${w.source_id}/${w.run_id}`, w]));
  return (r) => {
    const q = queued(r), w = q ? undefined : waits.get(keyOf(r));
    return w ? { ending: "not_now", item: "", why: waitingSay(w, now), since: w.since, until: w.at } : q;
  };
}

/** A run the watch paused (event watch.paused) that nobody has resumed or finished since, newest first, at most 100: the one reading of it, for the list and for Needs you.
 *  A pause holds a live run at its next stage, and going on writes no run.resumed: the next stage that starts is what says it went on. Only the newest pause of a run
 *  counts, and only while the run is alive: one whose process is gone cannot go on (reconcile.ts ends it). A person of one organisation sees the runs of theirs. */
export interface PausedRun { source_id: string; run_id: string; at: string; why: string | null }
export function pausedRuns(db: Db, actor: ReturnType<typeof currentActor>): PausedRun[] {
  const rows = db.$client.query(`select p.source_id s, p.run_id r, p.ts ts, p.data d from events p where p.type = 'watch.paused'
    and p.seq = (select max(x.seq) from events x where x.source_id = p.source_id and x.run_id = p.run_id and x.type = 'watch.paused')
    and not exists (select 1 from events y where y.source_id = p.source_id and y.run_id = p.run_id and y.seq > p.seq and y.type in ('run.resumed', 'run.completed', 'stage.started'))
    and not exists (select 1 from runs z where z.source_id = p.source_id and z.run_id = p.run_id and z.ended_at is not null)
    order by p.ts desc limit 100`).all() as { s: string; r: string; ts: string; d: string }[];
  const out: PausedRun[] = [];
  // whose each run is, read for all of them at once when the caller reads together
  const have = actor && actor.kind !== "owner" ? rowsAhead(db.$client) : undefined;
  if (have && rows.length) {
    const keys = new Set(rows.map((x) => `of ${x.s}/${x.r}`));
    for (const k of keys) have.set(k, null);
    for (const r of db.select({ s: runs.sourceId, r: runs.runId, org: runs.orgId, repo: runs.originRepo }).from(runs).where(inArray(runs.runId, rows.map((x) => x.r))).all()) if (keys.has(`of ${r.s}/${r.r}`)) have.set(`of ${r.s}/${r.r}`, { org: r.org, repo: r.repo });
  }
  for (const x of rows) {
    if (actor && actor.kind !== "owner" && !runInOrg(db, x.s, x.r, actor)) continue;
    let why: string | null = null;
    try { const w = (JSON.parse(x.d) as Record<string, unknown>).why; why = typeof w === "string" && w.trim() ? w.replace(/\s+/g, " ").trim() : null; } catch { /* an unreadable line says nothing */ }
    out.push({ source_id: x.s, run_id: x.r, at: x.ts, why });
  }
  return out;
}
export const pausedSay = (why: string | null): string => { const t = (why ?? "The watch saw something that stands out and paused the run").trim().replace(/[.\s]+$/, ""); return `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[?!]$/.test(t) ? "" : "."}`; };
/** Runs whose sessions had requests refused in the last 30 days (event network.summary), with how many and which places: newest first, at most 500 runs, 20 places each. */
export function refusedRuns(db: Db): Map<string, { n: number; places: string[] }> {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const out = new Map<string, { n: number; places: string[] }>();
  try {
    // the list is opened here, not in SQL: SQLite's functions that open a list have no form Postgres reads, and a damaged record says nothing on either store
    const rows = db.$client.query(`select s, r, f from (select source_id s, run_id r, ts, json_extract(case when json_valid(data) then data end, '$.refused') f
      from events where type = 'network.summary' and ts >= ?) t where f <> '[]' order by ts desc`).all(since) as { s: string; r: string; f: unknown }[];
    for (const x of rows) {
      let list: unknown = null;
      try { list = JSON.parse(String(x.f)); } catch { /* not a list */ }
      if (!Array.isArray(list)) continue;
      for (const e of list as ({ host?: unknown; count?: unknown } | null)[]) {
        if (!e || typeof e !== "object") continue;
        const k = `${x.s}/${x.r}`, v = out.get(k) ?? (out.size < 500 ? { n: 0, places: [] } : null);
        if (!v) break;
        v.n += Number(e.count ?? 1) || 0;
        if (typeof e.host === "string" && e.host && v.places.length < 20 && !v.places.includes(e.host)) v.places.push(e.host);
        out.set(k, v);
      }
    }
  } catch { /* a store without the table reads as nothing refused */ }
  for (const [k, v] of out) if (v.n <= 0) out.delete(k);
  return out;
}

/** Why a task in words cannot be started again from this Hub, by the places control.ts retryRun looks in; null when it can, and for an issue, which starts from its number. */
export function cannotStartAgain(ctx: RouteCtx, at: { source_id: string; run_id: string }): string | null {
  return heldFor(ctx.db, `gone ${at.source_id}/${at.run_id} ${!!hubQueues(ctx, false)}${!!hubQueues(ctx, true)} ${folderCount(ctx.db)}`, () => cannotStartNow(ctx, at));
}
function cannotStartNow(ctx: RouteCtx, at: { source_id: string; run_id: string }): string | null {
  const row = ctx.db.select({ issue: runs.issueRef, repo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, at.source_id), eq(runs.runId, at.run_id))).get();
  if (!row || row.issue || (row.repo && hubQueues(ctx, false)) || wordsFolder(ctx.db, at.source_id, at.run_id, row.repo)) return null;
  if (runBaseOf(ctx.db, at.source_id, at.run_id)?.kind === "checkout" && !hubQueues(ctx, true)) return null;
  return runFolderOf(ctx.db, at.source_id, at.run_id) ? "This task ran in Loki's own copy of the repository, and this computer has no other folder of it. Start the task again from New work." : notLocalSentence("retry");
}
// the one-call form: two of these for every run of a store, and the object form costs twice as much
const workHash = (identity: unknown): string => hash("sha256", JSON.stringify(identity), "hex");
const originHostOf = (r: Row): string | null => r.originHost;
const issueAlias = (ref: string): string => `issue:scope-${workHash(ref)}:`;
function ackKeys(id: string, change: string, issue: string | null, repo: string | null): string[] {
  const prior = issue && (canonicalIssueRef(issue, repo) ?? issue.toLowerCase());
  return [id, `change:${change}`, ...(prior ? [`issue:${prior}`] : [])];
}
/** Persisted host plus exact tenant and origin scope. A legacy slug records no host. */
const issueScope = (r: Row): { id: string; host: string | null; repositoryIssue: boolean } | null => {
  const ref = r.issueRef?.trim(), origin = r.originRepo?.toLowerCase() ?? null, host = originHostOf(r);
  if (!ref || r.conflict) return null;
  const url = /^https?:\/\/([a-z0-9.-]+(?::\d+)?)\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?:[/?#].*)?$/i.exec(ref);
  let urlHost: string | null = null;
  if (url) {
    try { urlHost = new URL(ref).host.toLowerCase().replace(/^www\.(?=github\.com$)/, ""); }
    catch { return null; }
  }
  if (urlHost && host && urlHost !== host) return null;
  const issue = url ? `${url[2]!.toLowerCase()}#${url[3]}` : canonicalIssueRef(ref, origin);
  if (!issue) return null;
  const namedRepo = /^([\w.-]+\/[\w.-]+)#\d+$/.exec(issue)?.[1];
  if (origin && namedRepo && origin !== namedRepo) return null;
  return { id: issueAlias(issue) + workHash([r.orgId, origin, host, urlHost && !host ? urlHost : null, host ? null : r.sourceId]),
    host, repositoryIssue: !!namedRepo };
};
/** True when the change id of a run is the id of another run of the same source: the run is a retry of that one (routes/control.ts retry of a task given in words). */
export type IsRun = (source: string, changeId: string) => boolean;
/** One piece of work: every attempt at one issue (any spelling of its reference), else the first run of a task given in words with every retry of it, else every run of one
 *  change id, else the run alone. The key of a retry is the key of its first run, so starting it again moves the same piece on. */
export const groupOf = (r: Row, isRun: IsRun): string => {
  if (r.issueRef) return issueScope(r)?.id ?? `run:${keyOf(r)}`;
  if (!r.changeId || r.changeId === r.runId) return `run:${keyOf(r)}`;
  return isRun(r.sourceId, r.changeId) ? `run:${r.sourceId}/${r.changeId}` : `change:${r.changeId}`;
};
/** The IsRun of a store, read once: over every run it holds, so a filtered list and a person's own list name a piece as the whole list does. */
export function retriedRuns(db: Db): IsRun {
  const first = new Set((db.$client.query("select distinct r.source_id s, r.change_id c from runs r join runs f on f.source_id = r.source_id and f.run_id = r.change_id where r.change_id <> r.run_id").all() as { s: string; c: string }[]).map((x) => `${x.s}/${x.c}`));
  return (source, changeId) => first.has(`${source}/${changeId}`);
}
/** The IsRun of a few pieces: each answer is one lookup by key, so a page of the index never reads every run (retriedRuns does). */
export function pointIsRun(db: Db): IsRun {
  const known = new Map<string, boolean>();
  return (source, changeId) => { const k = `${source}/${changeId}`; if (!known.has(k)) known.set(k, !!db.select({ r: runs.runId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, changeId))).get()); return known.get(k)!; };
}
/** A start that answers a pull request of Loki's own words its task with the branch it works on (util/pr_lessons.ts addressTask): loki/<the run that opened it>. */
const ADDRESS_TASK = /^(?:Address [^\n]{0,400}? on the branch|A check fails on the head commit of the branch|The branch) loki\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}?)(?=[.:]?(?:\s|$))/;
export const addressBase = (task: unknown): string | null => (typeof task === "string" ? ADDRESS_TASK.exec(task)?.[1] ?? null : null);
/** The piece of a branch whose first run this store does not hold. */
export const addressPiece = (r: Row, base: string): string =>
  `address:${workHash([r.orgId, r.originRepo?.toLowerCase() ?? null, originHostOf(r), originHostOf(r) ? null : r.sourceId, base])}`;
const sameHome = (a: Row, b: Row): boolean => a.orgId === b.orgId && originHostOf(a) === originHostOf(b) &&
  (!!originHostOf(a) || a.sourceId === b.sourceId) && (a.originRepo ?? "").toLowerCase() === (b.originRepo ?? "").toLowerCase();
/** Every address start of one pull request is an attempt of the piece that owns it (the run of the branch), not a piece of its own; only within one organisation
 *  and repository. Without that run here, the starts of one branch are one piece among themselves. Returns the runs that are address starts. */
function foldAddressStarts(db: Db, groups: Map<string, Row[]>, rows: Row[], isRun: IsRun): Set<string> {
  const bases = new Map<string, string>();
  const textual = rows.filter((r) => !r.issueRef && (r.taskSource === null || r.taskSource === "text"));
  for (const [k, evs] of eventsOf(db, textual, and(eq(events.type, "stage.completed"), eq(events.stage, "intake")))) {
    const base = addressBase((evs[0]?.data as Record<string, unknown> | undefined)?.["task"]);
    if (base) bases.set(k, base);
  }
  const byRun = new Map<string, Row[]>();
  if (bases.size) for (const r of rows) byRun.set(r.runId, [...(byRun.get(r.runId) ?? []), r]);
  for (const [g, list] of bases.size ? [...groups] : []) {
    const first = list[0]!, base = list.map((r) => bases.get(keyOf(r))).find((b) => !!b);
    if (g.startsWith("issue:") || !base || list.some(r => !sameHome(r, first))) continue;
    const owners = byRun.get(base)?.filter((o) => !bases.has(keyOf(o)) && sameHome(o, first)) ?? [];
    const into = owners.length === 1 ? groupOf(owners[0]!, isRun) : addressPiece(first, base);
    if (into === g) continue;
    groups.set(into, [...(groups.get(into) ?? []), ...list].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || a.sourceId.localeCompare(b.sourceId) || a.runId.localeCompare(b.runId)));
    groups.delete(g);
  }
  return new Set(bases.keys());
}
/** How good a word reads, for one rule: a start that only answered a pull request never lifts the label of the piece. */
const readRank = (word: string): number => (/^(VERIFIED|ALREADY)/.test(word) ? 3 : word.startsWith("TESTED") ? 2 : /^(FAILED|TAMPERED)/.test(word) ? 0 : 1);
const asCursor = (r: Row): string => Buffer.from(JSON.stringify([r.startedAt ?? "", r.sourceId, r.runId])).toString("base64url");
// Opaque because a bounded scan can end on an unconfirmed candidate. The
// seek anchor never discloses that row, and a different viewer cannot reuse it.
const assignedCursorKey = randomBytes(32);
const assignedCursorTTL = 15 * 60_000;
type AssignedAnchor = [created: string, item: string];
function assignedCursor(scope: Buffer, anchor: AssignedAnchor): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", assignedCursorKey, iv);
  cipher.setAAD(scope);
  const sealed = Buffer.concat([cipher.update(JSON.stringify([...anchor, Date.now() + assignedCursorTTL])), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
}

function assignedAnchor(scope: Buffer, cursor: string): AssignedAnchor | null {
  if (!/^[A-Za-z0-9_-]{40,384}$/.test(cursor)) return null;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) return null;
    const cipher = createDecipheriv("aes-256-gcm", assignedCursorKey, bytes.subarray(0, 12));
    cipher.setAAD(scope);
    cipher.setAuthTag(bytes.subarray(12, 28));
    const [created, item, expiry] = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8"));
    if (typeof created !== "string" || typeof item !== "string" || !Number.isSafeInteger(expiry) || expiry <= Date.now()) return null;
    return [created, item];
  } catch { return null; }
}

/** True when run a is after the cursor in the list's order (newest start first, then source and run id). */
function afterCursor(r: Row, cursor: string): boolean {
  try {
    const [t, s, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [string, string, string], at = r.startedAt ?? "";
    return at < t || (at === t && (r.sourceId > s || (r.sourceId === s && r.runId > id)));
  } catch { return false; }
}

/** The runs of one repository. Owner/Name and owner/name are one (GitHub ignores case); a run that recorded no repository is in the one its issue names, else in the
 *  folder it was made in, which a name without a slash means (as it means any owner's repository of that name). */
function inRepo(db: Db, repo: string) {
  const r = repo.toLowerCase(), named = sql`(${runs.originRepo} is null and substr(lower(${runs.issueRef}), 1, ${r.length + 1}) = ${`${r}#`})`;
  if (r.includes("/")) return sql`(lower(${runs.originRepo}) = ${r} or ${named})`;
  const folders = folderSources(db, r);
  return sql`(lower(${runs.originRepo}) = ${r} or substr(lower(${runs.originRepo}), length(${runs.originRepo}) - ${r.length}) = ${`/${r}`} or ${folders.length ? sql`(${runs.originRepo} is null and ${inArray(runs.sourceId, folders)})` : sql`1 = 0`})`;
}

/** True when the repository is one of this person's organisation (or of the company it is in), held people only theirs: listed for the organisation, or holding a run they may read. */
function seesRepo(db: Db, who: ScopedActor, repo: string): boolean {
  if (!who.orgId) return false;
  const r = repo.toLowerCase(), is = (full: string): boolean => (r.includes("/") ? full === r : full === r || full.endsWith(`/${r}`));
  const orgs = [who.orgId, ...(who.company?.orgs ?? [])];
  const listed = orgs.flatMap((o) => (o === who.orgId && who.repos !== null ? who.repos : orgRepos(db, o))).some((x) => is(x.toLowerCase()));
  if (listed) return true;
  return db.selectDistinct({ org: runs.orgId, repo: runs.originRepo }).from(runs).where(inRepo(db, r)).all()
    .some((x) => covers({ orgs: [who.orgId], repos: who.repos }, x.org, x.repo) || (x.org !== null && who.company !== null && who.company.orgs.includes(x.org)));
}

export interface PrRead { state: string; draft: boolean | null; merged_at: string | null; checked_at: string }
/** The host checks of an open pull request as the Needs page last read them (routes/needs.ts). Memory only: the store keeps no check state. */
export interface PrChecks { red: string[]; running: string[]; at: number }
export const checkReads = new Map<string, PrChecks>();
const CHECKS_HELD_MS = 10 * 60_000;
/** Null when nothing is red or running, or the read is old: an old read says nothing rather than guess. */
export const checksHeld = (url: string | null | undefined, now = Date.now()): PrChecks | null => {
  const c = url ? checkReads.get(url) : undefined;
  return c && (c.red.length || c.running.length) && now - c.at < CHECKS_HELD_MS ? c : null;
};
/** The same, for a record of one organisation: a run that names a pull request of another organisation's repository learns nothing of its checks. */
export const checksFor = (db: Db, org: string | null | undefined, url: string | null | undefined): PrChecks | null =>
  checksHeld(url) ? checksReadFor(db, org, url) : null; // memory first: the lists ask this for every row
/** The same gate and age limit, also for a read with nothing red or running; null only when there is no fresh read this organisation may see. */
export const checksReadFor = (db: Db, org: string | null | undefined, url: string | null | undefined): PrChecks | null => {
  const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(url ?? "")?.[1];
  const c = url ? checkReads.get(url) : undefined;
  const held = c && Date.now() - c.at < CHECKS_HELD_MS ? c : null;
  return held && repo && tenantOf(db, repo) === (org || ownerOrg(db)) ? held : null;
};
/** One sentence for a check that holds a merge; red wins over running. A check name is outside text: shown, cleaned and cut, never run. */
export const checkSay = (c: PrChecks): string => {
  const names = c.red.length ? c.red : c.running;
  const first = (names[0] ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029`]/g, "").slice(0, 80);
  const name = names.length > 1 ? `${first} and ${names.length - 1} more` : first;
  return c.red.length ? `A check is red: ${name}. Do not merge yet.` : `A check is still running: ${name}. Wait for it.`;
};
/** The Work and Montrics pages read the same pull request states. Keep the underlying outcomes beside them
 *  so a caller that also needs the review history does not read the ledger twice. Both queries use the same
 *  URL set from the caller's scope, as one bound value for SQLite and the PostgreSQL adapter. */
export function prSnapshot(db: Db, urls: readonly string[]) {
  const prs = new Map<string, PrRead>();
  const outcomes: (typeof prOutcomes.$inferSelect)[] = [];
  if (!urls.length) return { prs, outcomes };
  const selected = sql`(select value from json_each(${JSON.stringify(urls)}))`;
  for (const x of db.select().from(prState).where(sql`${prState.prUrl} in ${selected}`).all()) {
    prs.set(x.prUrl, { state: x.state, draft: x.draft === null ? null : x.draft === 1, merged_at: x.mergedAt, checked_at: x.checkedAt });
  }
  // Older stores have no accuracy ledger. Explicit PR state wins, a missing merge date can come from either record.
  if (hasTable(db.$client, "pr_outcomes")) for (const x of db.select().from(prOutcomes).where(sql`${prOutcomes.prUrl} in ${selected}`).all()) {
    outcomes.push(x);
    const have = prs.get(x.prUrl);
    if (have) have.merged_at ??= x.mergedAt;
    else if (x.state) prs.set(x.prUrl, { state: x.state, draft: null, merged_at: x.mergedAt, checked_at: x.checkedAt });
  }
  return { prs, outcomes };
}

export function prReads(db: Db, urls: readonly string[]): Map<string, PrRead> {
  return prSnapshot(db, urls).prs;
}
/** Where a piece of work stands: its list, what it waits for, and what was read to say so. later: its queue item, when Loki comes back to it by itself. doing: the one word for a newest attempt that has not ended (doingOf). */
export interface Stand { bucket: "needs" | "running" | "delivered" | "history"; waiting: Waiting | null; later: QueueEnd | null; queue: QueueEnd | null; ack: { by: string; at: string } | null; app: AppRef | null; distrusted: boolean; answered: boolean; doing: Doing | null }
/** The folder this Hub made for a new app (spawn.ts appsDir), read once: its own name and path when p is one. */
export function appFolders(): (p: string | undefined, originRepo: string | null) => AppRef | null {
  const root = ((): string => { try { return realpathSync(appsDir()); } catch { return appsDir(); } })();
  return (p, originRepo) => (p && !originRepo && p.startsWith(`${root}${sep}`) ? { name: basename(p), folder: p } : null);
}
/** The one decision of what a piece of work waits for, with everything it depends on read once: waitingOf over its newest attempt, then the queue's ending, then a person's
 *  mark. The list, the badge, the cards of Needs you (listWork) and Montrics (montrics_facts.ts) all ask this, so what waits is one number. */
export function standReader(db: Db, now = Date.now()): (a: { id: string; latest: Row; verdict: string; pr: string | null | undefined; hasPr: boolean; outcome: Record<string, unknown> | null; paused?: string | null; prUrl?: string | null }) => Stand {
  const queueEnd = endsReader(db, now), acks = new Map(db.select().from(workAcks).all().map((a) => [a.workId, a]));
  const marked = new Set(db.select({ s: runTrust.sourceId, r: runTrust.runId }).from(runTrust).where(eq(runTrust.state, "not_trusted")).all().map((x) => `${x.s}/${x.r}`));
  const homes = new Map(db.select({ s: localRepos.sourceId, p: localRepos.realpath }).from(localRepos).all().map((x) => [x.s, x.p])), appOf = appFolders();
  const viewer = currentActor(), showsPath = !viewer || viewer.kind === "owner";
  const died = new Map((db.$client.query("select target t, detail d from actions where kind = 'run.stopped' order by id").all() as { t: string; d: string | null }[]).map((x) => [x.t, x.d]));
  const told = new Set((db.$client.query("select target t from actions where kind = 'run.stop' and result = 'ok'").all() as { t: string }[]).map((x) => x.t));
  // a person's Stop or pause that the process did not live to write down still stands
  const asked = (r: Row): boolean => { const folder = runFolderOf(db, r.sourceId, r.runId), c = folder ? readRunControl(join(folder, ".loki", "runs", r.runId), {}) : null; return c === "pause" || c === "cancel"; };
  // a part of a long goal is started again by its goal, and a run a standing stop covers was stopped by a person
  const diedOf = (r: Row): string | null => r.verdict === "STOPPED" && died.has(`${r.sourceId}/${r.runId}`) && !told.has(`${r.sourceId}/${r.runId}`) && !asked(r) && !r.changeId?.startsWith("program-") && !stoppedFor(db.$client, { org: r.orgId ?? "", run: r.runId }) ? diedSay(died.get(`${r.sourceId}/${r.runId}`) ?? null) : null;
  return (a) => {
    const r = a.latest, made = appOf(homes.get(r.sourceId), r.originRepo), distrusted = marked.has(keyOf(r));
    const read = { app: made && !showsPath ? { ...made, folder: "" } : made, distrusted };
    if (!r.endedAt && a.paused) return { ...read, bucket: "needs", waiting: { on: "paused", why: a.paused }, later: null, queue: null, ack: null, answered: false, doing: "PAUSED" };
    const answered = !!r.endedAt && a.verdict.toUpperCase().startsWith("SPEC_CONFLICT") && answerStands(db, r.sourceId, r.runId, now);
    const queue = queueEnd(r), w = withQueue(r.endedAt ? waitingOf({ verdict: a.verdict, pr: a.pr, hasPr: a.hasPr, outcome: a.outcome, app: !!made, distrusted, answered, words: !r.issueRef, checks: checksFor(db, r.orgId, a.prUrl), died: diedOf(r) }) : null, queue, a.pr);
    const doing = doingOf({ ended: !!r.endedAt, answered: answered && w.bucket === "running", paused: false, queue: w.later ?? (w.waiting?.on === queue?.ending ? queue : null) });
    const ack = w.waiting ? ackKeys(a.id, changeOf(r), r.issueRef, r.originRepo)
      .map(key => acks.get(key)).find(mark => mark?.sourceId === r.sourceId && mark.runId === r.runId) : undefined;
    if (ack && ack.runId === r.runId && ack.sourceId === r.sourceId) return { ...read, bucket: "history", waiting: null, later: w.later, queue, ack: { by: ack.actor, at: ack.at }, answered, doing };
    return { ...read, ...w, queue, ack: null, answered, doing };
  };
}

/** The attempt whose pull request speaks for a piece: the newest that has one, unless that one was closed and an earlier one was merged. */
export function prRunOf<R extends { prUrl: string | null }>(newestFirst: readonly R[], stateOf: (url: string) => string | null | undefined): R | undefined {
  const newest = newestFirst.find((r) => !!r.prUrl);
  return newest && stateOf(newest.prUrl!) === "closed" ? newestFirst.find((r) => !!r.prUrl && stateOf(r.prUrl) === "merged") ?? newest : newest;
}
export interface Item { id: string; list: Row[]; /** its attempts that are not starts answering a pull request (all when there is none): what names it */ own: Row[]; latest: Row; /** the attempt the piece is told by: the one whose pull request was merged, whatever a later one did, else the newest */ shown: Row; bucket: "needs" | "running" | "delivered" | "history"; waiting: Waiting | null; ack: { by: string; at: string } | null; odd: Odd | null; hidden: boolean; app: AppRef | null; trust: "not_trusted" | null; /** how the queue stands on its newest attempt, when its item went back there */ queue: QueueEnd | null; doing: Doing | null }
/** Every piece of work the given runs make, with what each waits for and what was read to say so: the one derivation the list (listWork) and the work index (syncWork) share. rows must hold every attempt of each piece they name. */
export function derive(db: Db, q: WorkQuery, rows: Row[], knownIsRun?: IsRun) {
  const verdictOf = (r: Row): string => String(readResult({ verdict: r.verdict, tampered: r.tampered === 1, attested: r.attested === 1, sig_checked: r.sigChecked === 1 }).word ?? "UNKNOWN");
  const groups = new Map<string, Row[]>();
  const isRun = knownIsRun ?? retriedRuns(db);
  for (const r of rows) { const g = groupOf(r, isRun); const list = groups.get(g) ?? []; list.push(r); groups.set(g, list); }
  const addresses = foldAddressStarts(db, groups, rows, isRun);
  if (q.change !== undefined) for (const [g, list] of groups) if (g !== q.change && !list.some((r) => changeOf(r) === q.change || r.runId === q.change)) groups.delete(g);
  // runner, person and model keep a piece that has an attempt by them; the period keeps a piece whose newest attempt started in it.
  const by = runFilterSql({ ...q, since: undefined });
  const byKeys = by ? new Set(db.select({ sourceId: runs.sourceId, runId: runs.runId }).from(runs).where(by).all().map(keyOf)) : null;
  for (const [g, list] of groups) if ((byKeys && !list.some((r) => byKeys.has(keyOf(r)))) || (q.since && (list[0]!.startedAt ?? "") < utcText(q.since))) groups.delete(g);
  const latests = [...groups.values()].map((l) => l[0]!);

  // A single run with no issue, no pull request and a text task may be a Loki command typed as a task: its title and seal decide (hiddenRun).
  const alone = new Set([...groups.values()].filter((l) => l.length === 1).map((l) => keyOf(l[0]!)));
  const maybeHidden = latests.filter((r) => alone.has(keyOf(r)) && !r.issueRef && !r.prUrl && (r.taskSource === null || r.taskSource === "text"));
  const titles = new Map<string, string | null>();
  const readTitles = (rs: Row[]): void => { for (const [k, evs] of eventsOf(db, rs.filter((r) => !titles.has(keyOf(r))), and(eq(events.type, "stage.completed"), eq(events.stage, "intake")))) titles.set(k, titleOf(evs[0]?.data as Record<string, unknown> | undefined)); for (const r of rs) if (!titles.has(keyOf(r))) titles.set(keyOf(r), null); };
  readTitles(maybeHidden);
  const sealed = new Set(maybeHidden.length ? eventsOf(db, maybeHidden, eq(events.type, "receipt.sealed")).keys() : []);

  // The pull request of a piece of work is the newest attempt's that has one: a later attempt that opened none does not take it away, and neither does one that was closed when an earlier one was merged.
  const prs = prReads(db, [...new Set([...groups.values()].flat().map((r) => r.prUrl).filter((u): u is string => !!u))]);
  const prOf = (list: Row[]) => prRunOf(list, (u) => prs.get(u)?.state);
  // The outcome event of every finished newest attempt, in one chunked query: it says whether a person stopped the run and what its next step is.
  const finished = latests.filter((r) => r.endedAt);
  const outcomes = finished.length ? eventsOf(db, finished, eq(events.type, "outcome")) : new Map<string, EventEnvelope[]>();
  const outcomeOf = (r: Row): Record<string, unknown> | null => (outcomes.get(keyOf(r))?.findLast((e) => e.type === "outcome")?.data as Record<string, unknown> | undefined) ?? null;
  const pausedBy = new Map(pausedRuns(db, currentActor()).map((p) => [`${p.source_id}/${p.run_id}`, { say: pausedSay(p.why), at: p.at }]));
  const refusedBy = refusedRuns(db), standOf = standReader(db), doing = doingReader(db);

  const items: Item[] = [];
  for (const [id, list] of groups) {
    const latest = list[0]!, prRun = prOf(list), prUrl = prRun?.prUrl, pr = prUrl ? prs.get(prUrl) : undefined;
    const pausedSaid = latest.endedAt ? undefined : pausedBy.get(keyOf(latest))?.say;
    const issueRef = latest.issueRef ?? list.find((r) => !!r.issueRef)?.issueRef ?? null; // an address start of an issue's pull request is still that issue's work
    const own = list.filter((r) => !addresses.has(keyOf(r)));
    const stand = standOf({ id, latest: { ...latest, issueRef }, verdict: verdictOf(latest), pr: pr?.state, hasPr: !!prUrl, outcome: outcomeOf(latest), paused: pausedSaid, prUrl }), { bucket, waiting, ack } = stand;
    const refused = refusedBy.get(keyOf(latest)), distrust = stand.distrusted;
    const record = verdictOf(latest).toUpperCase().startsWith("UNVERIFIED") ? "unsigned" : "edited";
    const odd: Odd | null = distrust ? null : waiting?.on === "check" || (latest.endedAt && INTEGRITY_VERDICT.test(verdictOf(latest))) ? { kind: "edited", say: recordSay(verdictOf(latest)), record } : pausedSaid ? { kind: "paused", say: pausedSaid, ...(refused ? { places: refused.places } : {}) } : refused ? { kind: "refused", say: refusedSay(refused.n), places: refused.places } : null;
    let shown = shownOf({ latest, prRun: prRun ?? null, prState: pr?.state, bucket, distrust });
    const base = addresses.has(keyOf(shown)) ? own.find((r) => !!r.endedAt) : undefined;
    if (base && !(shown.endedAt && readRank(verdictOf(shown)) < readRank(verdictOf(base)))) shown = base;
    items.push({ id, list, own: own.length ? own : list, latest, shown, bucket, waiting, ack, odd, app: stand.app, trust: distrust ? "not_trusted" : null, hidden: list.length === 1 && hiddenRun(latest, titles.get(keyOf(latest)) ?? null, sealed.has(keyOf(latest))), queue: stand.queue, doing: stand.doing });
  }
  return { groups, by, items, titles, readTitles, prs, prOf, outcomeOf, pausedBy, refusedBy, doing, verdictOf, isRun };
}

/** Why the queue started a run, in one sentence. self: nobody pressed, Loki took it itself (a standing take, a rule). Null when the item is gone or came a way not listed here. */
function startedSay(db: Db, r: Row): { self: boolean; say: string } | null {
  const q = fromQueue(db, r);
  if (!q) return null;
  const kind = q.via.split(":")[0]!, by = q.by && q.by !== "owner" ? q.by : null;
  if (kind === "take") return { self: true, say: by ? `Loki took this issue under the standing take of ${by}.` : "Loki took this issue under a standing take." };
  if (kind === "holes") return q.by ? { self: true, say: `Loki started this fix of known holes under the rule of ${by ?? "the owner"}.` } : { self: false, say: "A fix of known holes, started from the Hub." };
  if (kind === "repair") return { self: false, say: `A repair of change ${q.via.slice(q.via.lastIndexOf("#") + 1)} that was taken back.` };
  const say = STARTED_FROM[kind];
  return say ? { self: false, say } : null;
}
const STARTED_FROM: Readonly<Record<string, string>> = {
  signal: "Started from a proposal.", playbook: "Started from a playbook.", book: "Started from the book.", point: "Started from a point on a preview.", remark: "Started from a remark that came too late for its run.",
  a2a: "Handed over by another agent.", start: "Started from the Hub.", "start-issues": "Started from the Hub.", talk: "Started from the Hub.", chat: "Started from the Hub.", finding: "A fix of known holes, started from the Hub.",
};

export function listWork(db: Db, q: WorkQuery) {
  const where = and(
    q.repo ? inRepo(db, q.repo) : undefined,
    q.view ? within(q.view, runs.orgId, runs.originRepo) : undefined,
  );
  // Every run in scope is read, so a count is a count of the store and never of a sample, and the newest attempt of a piece of work is the newest even when
  // a person, model or runner filter would not keep it. The filters choose pieces afterwards. The lookups below run once for all groups, in chunks.
  const rows = q.only ? runsOfPieces(db, q.only, where) : db.select().from(runs).where(where).orderBy(desc(runs.startedAt), asc(runs.sourceId), asc(runs.runId)).all();
  const { groups, by, items, titles, readTitles, prs, prOf, pausedBy, refusedBy, doing, verdictOf } = derive(db, q, rows, q.only ? pointIsRun(db) : undefined);
  const damaged = damagedRuns(db.$client), whole = items.filter((w) => !w.list.some((r) => damaged.has(keyOf(r)))); // a piece with an unreadable record is left out
  const hiddenItems = whole.filter((w) => w.hidden), shown = q.include_hidden ? whole : whole.filter((w) => !w.hidden);
  // A goal and its parts are one thing on every list and in every count: the goal's row stands for the part runs, whatever list they would be on.
  const goals = by || q.since ? [] : (q.goals ?? []).filter((g) => !q.repo || goalInRepo(g, q.repo));
  const partOf = (w: Item, of: readonly GoalView[]): boolean => { const id = goalOfChange(w.latest.changeId); return !!id && of.some((g) => g.program_id === id); };
  const counts = { needs: 0, running: 0, delivered: 0, history: 0, all: 0, held_deploys: 0, odd: 0 };
  for (const w of [...shown.filter((x) => !partOf(x, goals)), ...goals]) { if ("program_id" in w && w.bucket === "needs") counts.needs += goalWaits(w).length; else counts[w.bucket]++; counts.all++; }
  // a paused run waits for a person also when it is a part of a goal, an older attempt or not listed: Needs you shows each of them, so each is counted
  const pausedCounted = new Set(shown.filter((w) => w.waiting?.on === "paused" && !partOf(w, goals)).map((w) => keyOf(w.latest)));
  counts.needs += [...groups.values()].flat().filter((r) => pausedBy.has(keyOf(r)) && !pausedCounted.has(keyOf(r))).length;
  const oddItems = shown.filter((x) => x.odd && !partOf(x, goals));
  counts.odd = oddItems.length;
  // a deploy is nobody's run: under a runner, person, model or period it is not counted, as the goals are not
  const asked = q.repo?.toLowerCase();
  counts.held_deploys = by || q.since ? 0 : (q.heldDeploys ?? []).filter((k) => !asked || k.toLowerCase() === asked || k.toLowerCase().endsWith(`/${asked}`)).length;
  const jobCards = by || q.since ? 0 : (q.jobs ?? []).filter((rs) => !asked || rs.some((k) => k === asked || k.endsWith(`/${asked}`))).length;
  counts.needs += counts.held_deploys + jobCards + (q.harmParts ?? 0);

  // How much was verified, and what that cost: stats.ts outcomeClass and costPerVerified, the ones every report uses, over pieces of work instead of runs. A piece is its
  // newest attempt with the cost of all of them, so work that never became verified counts against the cost of what did.
  const priced = shown.map((w) => ({ ...w.latest, costUsd: w.list.every((r) => typeof r.costUsd === "number") ? w.list.reduce((n, r) => n + r.costUsd!, 0) : null }));
  const done = priced.filter((r) => r.endedAt), per = costPerVerified(labelVersions(db, done)), r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
  const results = {
    since: q.since ?? null, pieces: shown.length, ended: done.length, running: shown.length - done.length, verified: done.filter((r) => outcomeClass(r) === "verified").length, unchecked: done.filter((r) => outcomeClass(r) === "unchecked").length,
    spend_usd: r6(priced.reduce((n, r) => n + (r.costUsd ?? 0), 0)), unpriced: priced.filter((r) => r.costUsd === null).length, cost_per_verified_usd: per.value, cost_per_verified_n: per.n,
  };

  const needle = (q.q ?? "").trim().toLowerCase();
  // words that find a run by what stands out about it: paused, refused (and each place), a record that was edited or is not signed
  const searchWords = (w: Item): string[] => {
    const refused = refusedBy.get(keyOf(w.latest));
    return [...(w.waiting?.on === "paused" || w.odd?.kind === "paused" ? ["paused"] : []), ...(refused ? ["refused", ...refused.places] : []), ...(w.odd?.kind === "edited" ? [w.odd.record === "unsigned" ? "not signed" : "edited"] : [])];
  };
  if (needle) readTitles(shown.flatMap((w) => w.list));
  const wordsFor = (w: Item): string | null => w.own.map((r) => titles.get(keyOf(r)) ?? null).find((t) => !!t) ?? null;
  const titleFor = (w: Item): string => wordsFor(w) ?? w.latest.issueRef ?? untitled(w.list.map((r) => r.originRepo).find((o) => !!o) ?? null, w.latest.startedAt);
  const listed = !q.bucket || q.bucket === "all" ? null : q.bucket;
  const goalsFound = goals.filter((g) => !needle || `${g.goal} ${g.repo} ${g.origin ?? ""}`.toLowerCase().includes(needle)); // a part is listed as work when the search finds it and not its goal
  let matched = shown
    .filter((w) => (!listed || w.bucket === listed) && !partOf(w, goalsFound))
    .filter((w) => !needle || [titleFor(w), w.latest.issueRef ?? "", w.latest.originRepo ?? "", w.latest.runId, ...searchWords(w)].some((s) => s.toLowerCase().includes(needle)));
  const labelled = q.label ? LABELS[q.label] : undefined;
  if (labelled) {
    const ends = matched.map((w) => w.shown).filter((r) => r.endedAt), evs = eventsOf(db, ends.filter((r) => verdictOf(r) === "NOT_PROVEN"), inArray(events.type, DISPLAY_TYPES));
    matched = matched.filter((w) => w.shown.endedAt && labelled(String(verdictOf(w.shown) === "NOT_PROVEN" ? displayFor(db, w.shown.sourceId, w.shown.runId, "NOT_PROVEN", evs.get(keyOf(w.shown)) ?? []).display_label || "NOT_PROVEN" : verdictOf(w.shown)).toUpperCase().replace(/_/g, " ")));
  }
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.floor(q.limit!) : WORK_PAGE, 1), WORK_PAGE_MAX);
  const from = q.cursor ? matched.findIndex((w) => afterCursor(w.latest, q.cursor!)) : 0;
  const page = from < 0 ? [] : matched.slice(from, from + limit), more = from >= 0 && from + limit < matched.length;

  // The page's own reads: titles, the display events of NOT PROVEN attempts, the stage of running ones.
  const pageRows = page.flatMap((w) => w.list);
  readTitles(pageRows);
  const partial = page.flatMap((w) => [...w.list.slice(0, WORK_MAX_ATTEMPTS), ...(w.list.indexOf(w.shown) >= WORK_MAX_ATTEMPTS ? [w.shown] : [])]).filter((r) => r.endedAt && verdictOf(r) === "NOT_PROVEN");
  const displayEvs = partial.length ? eventsOf(db, partial, inArray(events.type, DISPLAY_TYPES)) : new Map<string, EventEnvelope[]>();
  const running = page.map((w) => w.latest).filter((r) => !r.endedAt);
  const stageEvs = running.length ? eventsOf(db, running, like(events.type, "stage.%")) : new Map<string, EventEnvelope[]>();
  const statements = eventsOf(db, pageRows, inArray(events.type, ["run.started", "run.completed"]));
  const statementFor = (r: Row) => statementOf(statements.get(keyOf(r)) ?? [], r.model);
  const attempts = q.slim ? WORK_SLIM_ATTEMPTS : WORK_MAX_ATTEMPTS;
  const label = (r: Row, now = doing(r)): { label: string; reason: string | null; holds: { kind: string; raw: string }[] | null } => {
    if (now) return { label: now, reason: null, holds: null };
    const d = displayFor(db, r.sourceId, r.runId, verdictOf(r), displayEvs.get(keyOf(r)) ?? statements.get(keyOf(r)) ?? []);
    return { label: d.display_label || verdictOf(r), reason: d.display_reason, holds: d.holds };
  };
  const work = page.map((w) => {
    const queue = w.queue && (w.waiting?.on === w.queue.ending || (w.queue.ending === "not_now" && w.bucket === "running")) ? w.queue : null;
    const latest = w.latest, shown = w.shown, lp = parseRun(latest), l = label(shown, w.doing), costs = w.list.map((r) => r.costUsd), prRun = prOf(w.list), pr = prRun?.prUrl ? prs.get(prRun.prUrl) : undefined;
    const issueAttempt = w.list.find(r => r.issueRef);
    const issue = issueAttempt ? issueScope(issueAttempt) : null;
    // a list row needs the run's words only to say why Loki's own turn would not help; delivery and the story are read where they are shown
    const story = (): ResultLines | null => (q.slim ? resultLines(db, shown.sourceId, shown.runId, pr?.state ?? null) : storyOf(db, { shown: { source: shown.sourceId, run: shown.runId }, later: shown === latest ? null : { source: latest.sourceId, run: latest.runId, at: latest.endedAt, verdict: verdictOf(latest) }, pr: prRun?.prUrl ? { url: prRun.prUrl, state: pr?.state ?? null, merged_at: pr?.merged_at ?? null } : null }));
    const lines = latest.endedAt && !w.doing && (!q.slim || w.waiting?.why === LOKIS_TURN) ? afterMark(afterQueue(story(), queue), w.trust === "not_trusted") : null;
    return {
      id: w.id, change_id: changeOf(latest), issue_ref: latest.issueRef, title: titleFor(w), origin_repo: w.list.map((r) => r.originRepo).find((o) => !!o) ?? null,
      ...(issue?.repositoryIssue ? { issue_host: issue.host } : {}),
      label: l.label, reason: l.reason, lowered: parseRun(shown).lowered, holds: l.holds, bucket: w.bucket, waiting: w.waiting?.why === LOKIS_TURN && lines && !lines.can_rerun ? { on: w.waiting.on, why: goalSentence(lines.next) } : w.waiting, queue, ack: w.ack, odd: w.odd, app: w.app, trust: w.trust, lines, attempts: w.list.length,
      cost_usd_total: costs.every((c) => typeof c === "number") ? r6((costs as number[]).reduce((a, b) => a + b, 0)) : null,
      pr: prRun?.prUrl ? { url: prRun.prUrl, state: pr?.state ?? null, draft: pr?.draft ?? parseRun(prRun).pr_draft, checked_at: pr?.checked_at ?? null, merged_at: pr?.merged_at ?? null } : null,
      shown: { source_id: shown.sourceId, run_id: shown.runId },
      latest: {
        source_id: latest.sourceId, run_id: latest.runId, status: lp.status, current_stage: latest.endedAt ? null : liveInfo(stageEvs.get(keyOf(latest)) ?? []).current_stage,
        started_at: latest.startedAt, ended_at: latest.endedAt, cost_usd: lp.cost_usd, elapsed_s: lp.elapsed_s, pr_url: latest.prUrl, ...(latest.startedBy?.startsWith("job:") ? { job: latest.startedBy.slice(4) } : {}), started: startedSay(db, latest), ...statementFor(latest),
      },
      runs: w.list.slice(0, attempts).map((r) => { const x = parseRun(r); return { source_id: r.sourceId, run_id: r.runId, change_id: changeOf(r), started_at: r.startedAt, label: (r === shown && !w.doing ? l : r === latest ? label(r, w.doing) : label(r)).label, cost_usd: x.cost_usd, elapsed_s: x.elapsed_s, ...statementFor(r) }; }),
    };
  });
  // What is odd, for Needs you: the pieces of work, newest first, at most 100, with their titles.
  let odd_list: { id: string; change_id: string; title: string; origin_repo: string | null; run: { source_id: string; run_id: string }; odd: Odd; at: string | null }[] = [];
  if (q.withOdd) {
    const shownOdd = oddItems.slice(0, 100);
    readTitles(shownOdd.map((w) => w.latest));
    odd_list = shownOdd.map((w) => ({ id: w.id, change_id: changeOf(w.latest), title: titleFor(w), origin_repo: w.list.map((r) => r.originRepo).find((o) => !!o) ?? null, run: { source_id: w.latest.sourceId, run_id: w.latest.runId }, odd: w.odd!, at: (w.odd!.kind === "paused" ? pausedBy.get(keyOf(w.latest))?.at : null) ?? w.latest.endedAt ?? w.latest.startedAt }));
  }
  return {
    odd_list, work, goals: labelled || q.cursor ? [] : goalsFound.filter((g) => !listed || g.bucket === listed), counts, results, total: matched.length, runs: matched.reduce((n, w) => n + w.list.length, 0), next_cursor: more ? asCursor(page[page.length - 1]!.latest) : null,
    hidden: { count: hiddenItems.length, examples: [...new Set(hiddenItems.map((w) => titleFor(w)))].slice(0, HIDDEN_EXAMPLES) },
    considered: rows.length,
  };
}

/** The people, models, runners and repositories the store holds, with how many runs each has, so a filter box offers every value and not the ones on screen.
 *  Scope (a scoped token's organisation) applies; the filters do not, or choosing one value would hide the rest. */
export function workFacets(db: Db, view: View | undefined) {
  const scope = view ? within(view, runs.orgId, runs.originRepo) : undefined;
  const n = sql<number>`count(*)`;
  const by = (col: any) => db.select({ value: col, n }).from(runs).where(and(scope, sql`${col} is not null`)).groupBy(col).orderBy(desc(n), asc(col)).limit(FACET_MAX + 1).all() as { value: string; n: number }[];
  const cut = <T,>(xs: T[]): { values: T[]; more: boolean } => ({ values: xs.slice(0, FACET_MAX), more: xs.length > FACET_MAX });
  const runners = db.select({ value: runs.runnerId, name: sql<string | null>`max(${runs.runnerName})`, n }).from(runs).where(and(scope, sql`${runs.runnerId} is not null`)).groupBy(runs.runnerId).orderBy(desc(n), asc(runs.runnerId)).limit(FACET_MAX + 1).all() as { value: string; name: string | null; n: number }[];
  return { actors: cut(by(runs.actor)), models: cut(by(runs.model)), runners: cut(runners), repos: cut(by(runs.originRepo)) };
}

// ---- GET /v1/runs/:source/:run/checks ----
/** One item that holds the label. id and raw: the decisions route's id and the receipt's own line. A check that did not run also carries what the
 *  run recorded about it (its test.result event): the command (cmd), the folder it runs in when the check's name and the command pin it (cwd), and
 *  why it did not run (why), each null when the run did not record it. */
export interface CheckItem { id: string; kind: string; class: string; plain: string; file: string | null; raw: string; holds: true; diff: FileDiff | null; cmd?: string | null; cwd?: string | null; why?: string | null; advice?: HoldingItem["advice"] /* JUDGE: end-of-run advice {next, can_another_run_help, why} */ }
/** The folder a check's command runs in, when its name ("vitest:backend/tests/x.test.ts") ends with the path its command names ("tests/x.test.ts"):
 *  the part of the name before that path. Null when the two do not pin one folder (the command names no such path, or the name is the path). */
export function checkFolder(name: string, cmd: string): string | null {
  const path = name.includes(":") ? name.slice(name.indexOf(":") + 1) : name;
  for (const tok of cmd.split(/\s+/).filter((t) => t.includes("/"))) {
    if (tok !== path && path.endsWith(`/${tok}`)) { const dir = path.slice(0, path.length - tok.length - 1); return /^[A-Za-z0-9._@()[\]-][A-Za-z0-9._@()[\]/ -]{0,200}$/.test(dir) && !dir.split("/").includes("..") ? dir : null; }
  }
  return null;
}
export function runChecks(db: Db, source: string, run: string, withDiff: boolean) {
  const d = runDetail(db, source, run);
  if (!d) return null;
  // The same holding items the decisions route and GET /v1/work read (runs.ts holdingItems): what the run's own label counts, nothing else.
  let dlItems: ReturnType<typeof displayLabel>["items"] = [];
  const evs = loadEvents(db, source, run);
  if (d.effective_verdict === "NOT_PROVEN") { try { dlItems = displayLabel(displayFactsFor(db, source, run, evs)).items; } catch { dlItems = []; } }
  const hold = holdingItems(d.not_proven_plain, dlItems), held = new Set(hold.map((h) => h.raw));
  const results = new Map<string, Record<string, unknown>>();
  for (const e of evs) if (e.type === "test.result" && typeof e.data?.["name"] === "string") results.set(e.data["name"] as string, e.data as Record<string, unknown>);
  const items: CheckItem[] = [], seen = new Set<string>();
  const groups = new Map<string, { kind: string; plain: string; count: number }>();
  let disclosed = 0, diffs = 0, cut = 0;
  for (const h of d.not_proven_plain) {
    if (held.has(h.raw)) continue;
    disclosed++;
    const g = groups.get(h.kind) ?? { kind: h.kind, plain: h.plain, count: 0 };
    g.count++; groups.set(h.kind, g);
  }
  for (const h of hold) {
    const file = h.file ?? fileOfLine(h.kind, h.raw);
    const k = file !== null ? `file:${file}` : `plain:${h.kind}\n${h.raw}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (items.length >= CHECKS_MAX_ITEMS) { cut++; continue; }
    const tr = h.kind === "check not run" && file ? results.get(file) : undefined;
    if (tr) {
      const cmd = typeof tr["cmd"] === "string" ? (tr["cmd"] as string).slice(0, 2000) : null, why = typeof tr["reason"] === "string" ? (tr["reason"] as string).slice(0, 600) : null;
      items.push({ id: h.id, kind: h.kind, class: holdClassOf(h.kind), plain: h.plain, file, raw: h.raw, holds: true, diff: null, cmd, cwd: cmd ? checkFolder(file!, cmd) : null, why, ...(h.advice ? { advice: h.advice } : {}) });
      continue;
    }
    // A check name is not a file in the checkout: only a path is diffed.
    const read = file !== null && h.kind !== "check not run" && withDiff && diffs < CHECKS_MAX_DIFFS;
    if (read) diffs++;
    items.push({ id: h.id, kind: h.kind, class: holdClassOf(h.kind), plain: h.plain, file, raw: h.raw, holds: true, diff: read ? fileDiffFor(db, source, run, file!) : null, ...(h.advice ? { advice: h.advice } : {}) });
  }
  return { items, ...(cut ? { items_cut: cut } : {}), disclosed: { count: disclosed, groups: [...groups.values()] } };
}
/** The file or check a hold line names: the text after its first ": " when a known rule matched it (kind is not "other"), as displayLabel's items do. */
const fileOfLine = (kind: string, raw: string): string | null => (kind !== "other" && kind !== "disclosure" && raw.includes(": ") ? raw.slice(raw.indexOf(": ") + 2).trim().slice(0, 160) || null : null);

/** What this Hub can do from the page that asked: act (the run action routes are registered here and the caller is the owner on this machine), queue (the
 *  work queue routes are on) and, for one attempt, repo_local (this Hub can act on the run; null when no attempt was named). The UI's
 *  canDo reads these to draw a control that cannot succeed as disabled, with the reason. */
export interface WorkCaps { assigned_goals?: boolean; local_goal_consent?: boolean; act: boolean; queue: boolean; repo_local: boolean | null; /** this viewer may start work from this page */ start: boolean; /** when start is false: one line that says who can */ start_who: string | null }
/** What the caller may read of their own organisation, undefined for the owner, who sees every one. The marks of /ack are written in it, so a company's
 *  reader makes none in another. */
export const ownView = (): View | undefined => viewOf(currentActor()) ?? undefined;
/** An older client named only the run id. A shared id cannot confirm which source the person reviewed. */
export const uniqueAckRun = (db: Db, run: string): boolean =>
  db.select({ source: runs.sourceId }).from(runs).where(eq(runs.runId, run)).limit(2).all().length === 1;

function removeAck(db: Db, work: NonNullable<ReturnType<typeof pieceFor>>, by: string, at: string): boolean {
  const { source_id, run_id } = work.latest;
  const removed = db.delete(workAcks).where(and(inArray(workAcks.workId, ackKeys(work.id, work.change_id, work.issue_ref, work.origin_repo)),
    eq(workAcks.sourceId, source_id), eq(workAcks.runId, run_id), eq(workAcks.actor, by), eq(workAcks.at, at))).returning().all();
  if (!removed.length) return false;
  audit(db, { kind: "work.unack", target: work.id, result: "ok", detail: JSON.stringify({ source_id, run_id }) });
  refreshRuns(db, [{ s: source_id, r: run_id }]);
  return true;
}

function canReadAckAttempt(db: Db, work: NonNullable<ReturnType<typeof pieceFor>>, view: View | undefined): boolean {
  return !view || !!db.select({ id: runs.runId }).from(runs).where(and(eq(runs.sourceId, work.latest.source_id),
    eq(runs.runId, work.latest.run_id), within(view, runs.orgId, runs.originRepo))).get();
}
/** True for the person whose machine this is: the owner, asking from this machine on the Hub's own router. Only they stop, resume, retry or decide a deploy from the page. */
export const ownerHere = (ctx: RouteCtx, c: Parameters<RouteCtx["peerIsLoopback"]>[0]): boolean => {
  const a = currentActor();
  return ctx.act === ctx.app && ctx.peerIsLoopback(c) && (!a || a.kind === "owner");
};
/** True for a person who may start work from this page: the owner on this machine, or, on a Hub other machines reach, one who may hand work to its queue or to the computer of the Hub. On a Hub only this
 *  machine reaches, POST /v1/start is the owner's alone (auth.ts ROUTE_SCOPES and REMOTE_SCOPES), so nobody else is offered it there. */
export const mayStart = (ctx: RouteCtx, c: Parameters<RouteCtx["peerIsLoopback"]>[0]): boolean => {
  const who = currentActor();
  return ownerHere(ctx, c) || (ctx.act !== ctx.app && !!ctx.sqlite && canStart(ctx.sqlite, !!ctx.queue) && (!who || who.kind === "owner" || who.scopes.includes("work:start")));
};
/** A goal and its parts are one thing: the piece that holds a goal's part runs (they share the change id program-<id>) is the goal's row and card. */
export const goalPieces = (goals: readonly Pick<GoalView, "program_id">[]): string[] => goals.map((g) => `change:program-${g.program_id}`);
/** Repositories that two or more open goals change. Only what a goal's record names counts: its origin, and the other repositories it lists. A goal with no
 *  known origin is counted as unread, never matched by folder name. Services inside a repository are not known. */
export function goalOverlaps(goals: readonly GoalView[]) {
  const by = new Map<string, { program_id: string; goal: string }[]>();
  let unread = 0, open = 0;
  for (const g of goals) {
    if (g.bucket !== "needs" && g.bucket !== "running") continue;
    open++;
    const more = Array.isArray(g.changes_repos) ? g.changes_repos.filter((r): r is string => typeof r === "string") : [];
    if (!g.origin) unread++;
    for (const repo of new Set([...(g.origin ? [g.origin] : []), ...more].map((r) => r.toLowerCase()))) {
      const list = by.get(repo) ?? [];
      if (!list.some((x) => x.program_id === g.program_id)) by.set(repo, [...list, { program_id: g.program_id, goal: g.goal }]);
    }
  }
  return { shared: [...by].filter(([, list]) => list.length > 1).sort(([a], [b]) => a.localeCompare(b)).map(([repo, list]) => ({ repo, goals: list })), unread: open > 1 ? unread : 0 }; // one open goal has nothing to be compared with
}
/** The goals GET /v1/programs read in the folders of this machine, for the person whose machine it is; a scoped token sees only runs. */
export const goalsSeenBy = (ctx: RouteCtx, c: Parameters<RouteCtx["peerIsLoopback"]>[0]): readonly GoalView[] => (ownerHere(ctx, c) ? ctx.goals?.rows ?? [] : []);

/** Corroborate a finished local assignment on the exact run and checkout. */
function workGoalAssignment(ctx: RouteCtx, attempt: { source_id: string; run_id: string }) {
  const { sqlite, db } = ctx;
  if (!sqlite || currentActor()?.kind !== "owner") return;
  try {
    return sqlite.transaction(() => {
      const matching = db.select().from(runs).where(eq(runs.runId, attempt.run_id)).limit(2).all();
      const [run] = matching;
      if (matching.length !== 1 || !run || run.sourceId !== attempt.source_id || run.tampered || run.conflict ||
          !run.orgId || !run.originRepo || !run.traceId || !run.startedBy) return;
      const item = /^queue:(q-[a-f0-9-]{36})$/.exec(run.startedBy)?.[1];
      const program = goalOfChange(run.changeId);
      if (!item || !program || (run.goalId && run.goalId !== program)) return;
      const claims = sqlite.query("select detail from actions where org_id=? and target=? and kind='goal.worker_claim' and result='bound' limit 2")
        .all(run.orgId, item) as { detail: string }[];
      if (claims.length !== 1) return;
      const own = parseOnce(claims[0]!.detail, "local goal claim") as { invocation?: unknown; scope?: unknown };
      if (own.scope !== "local_goal_worker" || typeof own.invocation !== "string") return;
      const retained = retainedOwnerGoal(sqlite, own.invocation);
      const a = retained?.goal_assignment, request = retained?.goal_request;
      if (!a || !request?.assignment || a.org !== run.orgId || a.repo !== run.originRepo ||
          a.item !== item || a.trace_id !== run.traceId || program !== a.goal_sha256.slice(0, 16)) return;
      const progress = goalAssignmentProgress(sqlite, item);
      if (!progress || !["committed", "settled"].includes(progress.phase) || progress.worker_claim_sha256 !== a.worker_claim_sha256) return;
      const folders = goalCheckouts(db, ctx.repoDir), dir = realpathSync(ctx.repoDir);
      const folder = folders.find(f => f.dir === dir);
      if (!folder || folders.filter(f => f.name === folder.name).length !== 1 ||
          !localCheckoutMatches(sqlite, a, dir, request.checkout_sha256)) return;
      const record = readJson(join(dir, ".loki", "milestones", program + ".json")) as unknown as ProgramRecord | null;
      if (!record || typeof record.goal !== "string" || record.spec_sha256 !== a.goal_sha256 || programKey(record.goal) !== a.goal_sha256 ||
          !isDeepStrictEqual(hubGoalRequest(record.hub_request, dir, record.goal), request) ||
          record.waves.flatMap(wave => Object.values(wave.parts)).filter(part => part.run_id === attempt.run_id).length !== 1) return;
      const approval = hubApproval(record, a.expectation_sha256);
      if (!approval || approval.approved_revision !== progress.plan_revision || approval.hub_plan_sha256 !== progress.hub_plan_sha256) return;
      return { program_id: program, checkout: folder.name, repo: a.repo, item_id: item,
        assignment_sha256: request.assignment.assignment_sha256, change_id: run.changeId,
        source_id: attempt.source_id, run_id: attempt.run_id };
    })();
  } catch { return undefined; }
}
/** One piece of work as the list shows it, by its id, its change id or the id of any of its attempts, found through the work index so no request reads every run. The reader's scope applies. */
export function pieceFor(db: Db, id: string, view: View | undefined): ReturnType<typeof listWork>["work"][number] | undefined {
  syncWork(db);
  const scope = view ? within(view, workIndex.orgId, workIndex.originRepo) : undefined;
  const direct = db.select({ id: workIndex.id }).from(workIndex).where(and(scope, eq(workIndex.id, id))).get();
  const exactRun = /^run:([^/]+)\/([^/]+)$/.exec(id);
  const byAttempt = (where: SQL | undefined) => db.selectDistinct({ id: workRuns.workId }).from(workRuns)
    .innerJoin(runs, and(eq(runs.sourceId, workRuns.sourceId), eq(runs.runId, workRuns.runId)))
    .innerJoin(workIndex, eq(workIndex.id, workRuns.workId))
    .where(and(scope, view ? within(view, runs.orgId, runs.originRepo) : undefined, where)).limit(2).all();
  const alias = id.startsWith("issue:") ? issueAlias(id.slice("issue:".length)) : null;
  const candidates = exactRun ? byAttempt(and(eq(runs.sourceId, exactRun[1]!), eq(runs.runId, exactRun[2]!)))
    : direct ? [direct]
    : alias ? db.select({ id: workIndex.id }).from(workIndex).where(and(scope, like(workIndex.id, alias + "%"))).limit(2).all()
    : byAttempt(sql`${runs.changeId} = ${id} or ${runs.runId} = ${id}`);
  if (candidates.length !== 1) return undefined;
  const piece = candidates[0]!.id;
  return listWork(db, { include_hidden: true, only: [piece], view }).work.find(w => w.id === piece);
}
/** The story of one attempt read by itself: its own pull request, else the merged one of its work. */
function ownStory(db: Db, source: string, run: string, piece: { url: string; state: string | null } | null): ResultLines | null {
  if (!resultLines(db, source, run)) return null; // not ended
  const url = db.select({ u: runs.prUrl }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.u ?? (piece?.state === "merged" ? piece.url : null), read = url ? prReads(db, [url]).get(url) : undefined;
  return storyOf(db, { shown: { source, run }, pr: url ? { url, state: read?.state ?? null, merged_at: read?.merged_at ?? null } : null });
}
/** A row of GET /v1/work without what only the page of one piece reads (?full=1 gives the whole row). */
const listRow = <T extends { lines: unknown; holds: unknown }>(w: T): Omit<T, "lines" | "holds"> => { const { lines: _lines, holds: _holds, ...rest } = w; return rest; };
const cell = (v: unknown): string => { const t = v === null || v === undefined ? "" : String(v); return `"${(/^[=+\-@\t\r]/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"`; };
/** The filtered list as CSV: one line a piece of work, in the order asked, every piece the filters keep. */
export const workCsv = (rows: readonly IndexRow[], sig: (r: IndexRow) => SigState, missing?: (r: IndexRow) => string | null | undefined): string => [
  ["State", "Closed because", "Title", "Repository", "Proof", "Asked by", "Started", "Updated", "Cost (USD)", "Attempts", "Risk", "Work id"].map(cell).join(","),
  ...rows.map((r) => [r.state, r.closedBecause, r.title, r.originRepo, proofSaid(r.proofLabel, r.proofProven, r.proofTotal, sig(r), missing?.(r)), r.askedBy, r.startedAt, r.updatedAt, r.costUsd, r.attempts, r.risk, r.id].map(cell).join(",")),
].join("\n") + "\n";
/** What a piece of work has beside what the list of runs says of it: the six states and the proof with its count, from the index, and what is missing where every promise is met. */
const indexed = (r: IndexRow, sig: SigState, missing: string | null | undefined) => ({
  state: r.state, closed_because: r.closedBecause, proof: { label: r.proofLabel, proven: r.proofProven, total: r.proofTotal, sig, ...(missing !== undefined ? { missing } : {}) }, asked_by: r.askedBy, started_at: r.startedAt, updated_at: r.updatedAt, state_since: r.stateSince,
  risk: r.risk, harm: r.harm, due_at: r.dueAt, goal_id: r.goalId, hidden: r.hidden === 1,
});

/** Once a minute, take the signed window the configured observer left for any goal on this machine, so no person has to submit each one.
 * It reads the observer's file and writes only Loki's own signed record; a report the engine refuses is said once in the server log. */
function mountOutcomeCollection(ctx: RouteCtx): void {
  if (ctx.far || !ctx.loopback) return; // the files are on this machine, and one app of the process runs the timers
  const taken = new Set<string>(), said = new Set<string>();
  let busy = false;
  const pass = async (): Promise<void> => {
    for (const { dir, name: repo } of goalCheckouts(ctx.db, ctx.repoDir)) {
      let names: string[];
      try { names = readdirSync(join(dir, ".loki", "milestones")); } catch { continue; }
      for (const name of names) {
        const program = /^([a-f0-9]{16})\.json$/.exec(name)?.[1];
        if (!program) continue;
        const got = await collectProgramOutcome(dir, program, childEnv(), (digest) => taken.has(`${dir}/${program}/${digest}`));
        if (ctx.sqlite) closeRepairOf(ctx.sqlite, ctx.db, dir, program);
        // Nothing to take and no file there: the reason said of the last file is over, whoever recorded the reading since.
        if (!got && !existsSync(outcomeInbox(dir, program, childEnv()).path)) refusedReadings.delete(`${repo}/${program}`);
        if (!got) continue;
        if (got.state === "admitted") {
          taken.add(`${dir}/${program}/${got.digest}`); refusedReadings.delete(`${repo}/${program}`);
          if (ctx.sqlite) proposeRepairOf(ctx.sqlite, ctx.db, dir, program);
        }
        else refusedReadings.set(`${repo}/${program}`, got.say);
        const line = `loki-control: outcome of goal ${program}: ${got.say} (repository ${repo})`;
        if (!said.has(line)) { said.add(line); process.stdout.write(`${new Date().toISOString()} ${line}\n`); }
      }
    }
  };
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void pass().catch((e: unknown) => { process.stderr.write(`loki-control: collecting outcomes failed: ${e instanceof Error ? e.message : String(e)}\n`); }).finally(() => { busy = false; });
  }, 60_000);
  timer.unref();
  ctx.onClose?.(() => clearInterval(timer));
}

export function mount(ctx: RouteCtx): void {
  mountOutcomeCollection(ctx);
  const { app, db } = ctx;
  // This Hub can act on a run: its folder, the base its worktree was cut from, or a queue a runner of its repository takes from.
  const canReach = (at: { source_id: string; run_id: string }): boolean => runFolderOf(db, at.source_id, at.run_id) !== null || runBaseOf(db, at.source_id, at.run_id) !== null
    || (hubQueues(ctx, false) && !!db.select({ o: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, at.source_id), eq(runs.runId, at.run_id))).get()?.o);
  const goalOperator = () => {
    const user = currentActor();
    return process.env.LOKI_HUB_GOALS === "1" && ctx.act !== ctx.app && ctx.tenancy && ctx.queue &&
      ctx.sqlite && hasStartReceipts(ctx.sqlite) && hasLeaseEpoch(ctx.sqlite) && user?.kind === "user" &&
      user.userId && user.userId !== "owner" && user.scopes.includes("work:start") && user.repos?.length ? user : null;
  };
  // Only the currently assigned destinations. Never send a folder, token or another member's projects.
  app.get("/v1/goal-options", c => {
    const user = goalOperator();
    if (!user?.userId || !ctx.sqlite || !mayStart(ctx,c) || startRight(db,user.orgId,user.userId,[]) !== "ok")
      return c.json({ error: "Scoped goal intake is unavailable." }, 403);
    const grant = ctx.sqlite.query("select actor from actions where org_id=? and target=? and kind='member.scope' and result='ok' order by id desc limit 1")
      .get(user.orgId, user.userId) as { actor: string } | null;
    const scope = new Set(grant && grant.actor !== user.label && grant.actor !== AUTHORITY_ACTOR ? heldTo(db,user.orgId,user.userId)?.repos : []);
    const destinations = ctx.sqlite.query("select project_id as project,repo from project_repos where org_id=? order by repo,project_id")
      .all(user.orgId) as { project:string; repo:string }[];
    let checkout: string | undefined;
    try {
      const repo = approvedSlugOnHost(readOriginUrl(ctx.repoDir));
      if (repo && localGoalCheckoutReady(ctx.repoDir, repo)) checkout = repo;
    } catch { /* The owner can restore the checkout before an operator submits. */ }
    const home = checkout && writerHome(ctx.repoDir);
    return c.json({ operator: user.userId, providers: [...VALID_PROVIDERS],
      destinations: destinations.filter(({repo}) => scope.has(repo) && user.repos?.includes(repo)).map(destination => {
        // A receiver is never a standalone destination, including while
        // its principal checkout is unavailable.
        const dependency = localDependencyOption(ctx.sqlite!, user.orgId, destination.project, destination.repo, user.userId!);
        if (dependency === null) return null;
        const receiver = localReceiverOption(ctx.sqlite!, ctx.repoDir, user.orgId, destination.project, destination.repo, user.userId!);
        if (receiver === null) return null;
        if (destination.repo !== checkout) return { ...destination, checkout_ready: false };
        if (receiver) return { ...destination, receiver };
        const single = { ...destination, checkout_ready: true, ...localObserverOption(user.orgId, destination.project, destination.repo) };
        if (dependency) return single.observer ? { ...single, dependency } : null;
        if (destination.repo !== home) return single;
        const workspace = localWriterOption(ctx.sqlite!, ctx.repoDir, user.orgId, destination.project, destination.repo, user.userId!);
        return workspace ? { ...single, workspace } : single;
      }).filter(destination => destination !== null) }, 200, { "cache-control": "no-store" });
  });
  const capsOf = (c: Parameters<RouteCtx["peerIsLoopback"]>[0], at: { source_id: string; run_id: string } | null): WorkCaps => {
    const act = ownerHere(ctx, c), start = mayStart(ctx, c);
    const start_who = start ? null : ctx.act === ctx.app ? "Only the owner of this Hub, on the machine that runs it, can start here." : "Only the owner of this Hub, on the machine that runs it, or a person who was given leave to start work can start it.";
    return { act, ...(start && goalOperator() ? { assigned_goals: true } : {}), local_goal_consent: act && start && currentActor()?.kind === "owner" && hasStartReceipts(ctx.sqlite), queue: !!ctx.queue, repo_local: at ? canReach(at) : null, start, start_who };
  };
  // Reading the list is what keeps its pull requests true, on a shared Hub too: no page has to ask for that on the machine that runs Loki.
  const readPrs = (c: Parameters<RouteCtx["peerIsLoopback"]>[0]): boolean => probeAllowed(ctx, c) && !!ctx.prs?.read().checking;
  const SORT_DIRS = ["asc", "desc"];
  /** The list the new pages draw: from the work index, by state, sort and direction, in pages by cursor, with counts by state that add up to the whole. */
  /** Both work lists say which open goals change one repository, on their first page and for the whole Hub only. */
  const overlapsOf = (c: Context, view: unknown, cursor: string | undefined) => {
    const o = view || cursor ? null : goalOverlaps(goalsSeenBy(ctx, c));
    return o && (o.shared.length || o.unread) ? { goal_overlaps: o } : {};
  };
  const listIndexed = (c: Context, q: Record<string, string>) => {
    if (q.state !== undefined && q.state !== "all" && !(STATES as readonly string[]).includes(q.state)) return c.json({ error: `state must be all or one of ${STATES.join(", ")}` }, 400);
    if (q.sort !== undefined && !(SORTS as readonly string[]).includes(q.sort)) return c.json({ error: `sort must be one of ${SORTS.join(", ")}` }, 400);
    if (q.dir !== undefined && !SORT_DIRS.includes(q.dir)) return c.json({ error: "dir must be asc or desc" }, 400);
    if (q.proof !== undefined && !(PROOFS as readonly string[]).includes(q.proof)) return c.json({ error: `proof must be one of ${PROOFS.join(", ")}` }, 400);
    if (q.format !== undefined && q.format !== "csv") return c.json({ error: "format must be csv" }, 400);
    if (q.include_hidden !== undefined && !["0", "1"].includes(q.include_hidden)) return c.json({ error: "include_hidden must be 0 or 1" }, 400);
    const person = (q.person ?? q.actor ?? "").trim();
    if ((q.repo ?? "").length > 200 || (q.q ?? "").length > 200 || person.length > 200) return c.json({ error: "repo, person and q are at most 200 characters" }, 400);
    if (q.limit !== undefined && !/^[1-9][0-9]{0,3}$/.test(q.limit)) return c.json({ error: `limit must be a whole number from 1 to ${INDEX_PAGE_MAX}` }, 400);
    if (q.since !== undefined && !Number.isFinite(Date.parse(q.since))) return c.json({ error: "since must be a date" }, 400);
    const asked = askedView(c, db);
    if (asked instanceof Response) return asked;
    syncWork(db);
    const ask: IndexQuery = { state: q.state, sort: q.sort, dir: q.dir, repo: q.repo || undefined, person: person || undefined, proof: q.proof, q: q.q, since: q.since, include_hidden: q.include_hidden === "1", view: asked.view };
    // the page draws a goal's own row only under these filters (WorkList.tsx goalsFor), so only then does that row stand for its parts
    const needle = (q.q ?? "").trim().toLowerCase(), r = q.repo;
    if (!asked.view && !person && !q.proof && !q.since && q.include_hidden !== "1") ask.folded = goalPieces(goalsSeenBy(ctx, c).filter((g) => (!r || goalInRepo(g, r)) && (!needle || `${g.goal} ${g.repo} ${g.origin ?? ""}`.toLowerCase().includes(needle))));
    if (q.format === "csv") return c.text(workCsv(everyRow(db, ask), (r) => { const at = toldBy(db, r); return sigOf(db, at.source_id, at.run_id); }, (r) => proofMissing(db, r, toldBy(db, r))), 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="work.csv"' });
    const a = queryIndex(db, { ...ask, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor || undefined });
    const full = q.full === "1";
    const page = new Map(listWork(db, { include_hidden: true, only: a.rows.map((r) => r.id), view: asked.view,
      limit: Math.max(a.rows.length, 1), slim: !full }).work.map((w) => [w.id, w]));
    const work = a.rows.flatMap((r) => { const w = page.get(r.id); return w ? [{ ...(full ? w : listRow(w)), title: r.title, ...indexed(r, sigOf(db, w.shown.source_id, w.shown.run_id), proofMissing(db, r, w.shown)) }] : []; });
    const first = !q.cursor, checking = first && readPrs(c);
    return c.json({ checking, states: a.states, total: a.total, next_cursor: a.next_cursor, hidden: { count: a.hidden }, work, ...(first ? { facets: indexFacets(db, asked.view) } : {}), ...overlapsOf(c, asked.view, q.cursor), caps: capsOf(c, null) });
  };
  app.get("/v1/work", async (c) => {
    const q = c.req.query();
    // a person asking for a repository outside what they may see is told what they are told for one that does not exist: a list of zeros would read as their own, empty
    const who = currentActor();
    if (q.repo && q.repo.length <= 200 && who && who.kind !== "owner" && !seesRepo(db, who, q.repo)) return c.json({ error: "There is no repository with this name that you can see.", code: "repo_unknown" }, 404);
    if (q.state !== undefined || q.sort !== undefined || q.dir !== undefined || q.format !== undefined || q.person !== undefined || q.proof !== undefined) return listIndexed(c, q);
    if (q.label !== undefined && !Object.hasOwn(LABELS, q.label)) return c.json({ error: `label must be ${Object.keys(LABELS).join(", ")}` }, 400);
    if (q.bucket !== undefined && !BUCKETS.has(q.bucket)) return c.json({ error: "bucket must be needs, running, delivered, history or all" }, 400);
    if (q.include_hidden !== undefined && !["0", "1"].includes(q.include_hidden)) return c.json({ error: "include_hidden must be 0 or 1" }, 400);
    if ((q.repo ?? "").length > 200 || (q.q ?? "").length > 200) return c.json({ error: "repo and q are at most 200 characters" }, 400);
    if (q.limit !== undefined && !/^[1-9][0-9]{0,3}$/.test(q.limit)) return c.json({ error: `limit must be a whole number from 1 to ${WORK_PAGE_MAX}` }, 400);
    const asked = askedView(c, db);
    if (asked instanceof Response) return asked;
    // the goals are this machine's own: a list asked for by organisation or company counts what the company page counts, and nothing beside it
    const view = asked.view, checking = !q.cursor && readPrs(c);
    const held = view || !ownerHere(ctx, c) ? [] : heldDeployNeeds(ctx).map((n) => n.repo ?? "");
    // a list asked for by organisation or company holds work only, as the company page counts it
    if (!c.req.query("org") && !c.req.query("company")) await deliveriesRead(ctx);
    const jobs = c.req.query("org") || c.req.query("company") ? [] : [...jobRepos(ctx.jobs?.needs(c) ?? []), ...wideRepos(wideNeeds(ctx, currentActor())), ...deliveryRepos(deliveryNeeds(ctx))];
    const goals = view ? [] : goalsSeenBy(ctx, c), parts = new Set(goalPieces(goals));
    syncWork(db);
    // a part that holds a harm keeps its own card in Needs you, so it is counted beside its goal
    const harmParts = parts.size ? waitingRows(db, { view, repo: q.repo || undefined }).filter((x) => x.harm && parts.has(x.id)).length : 0;
    const full = q.full === "1";
    const listed = listWork(db, { slim: !full, heldDeploys: held, jobs, goals, harmParts, label: q.label, bucket: q.bucket, repo: q.repo || undefined, q: q.q, include_hidden: q.include_hidden === "1", view, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor || undefined, ...runFilterQuery(q) });
    return c.json({ checking, ...listed, work: listed.work.map((w) => { const said = saidOf(ctx, w); return full ? said : listRow(said); }), ...(q.cursor ? {} : { facets: workFacets(db, view) }), ...overlapsOf(c, view, q.cursor), caps: capsOf(c, null) });
  });
  // The pieces of work counted per repository, for the list of repositories: the same scope and the same folding as the list, with no row read. Before /v1/work/:id.
  app.get("/v1/work/counts", (c) => {
    if (c.req.query("by") !== "repo") return c.json({ error: "by must be repo" }, 400);
    const asked = askedView(c, db);
    if (asked instanceof Response) return asked;
    syncWork(db);
    return c.json({ repos: repoCounts(db, { view: asked.view, folded: asked.view ? undefined : goalPieces(goalsSeenBy(ctx, c)) }) });
  });
  // A person says "I have seen this" about a piece of work that waits on them. The server keeps who and when, so every browser agrees; the mark holds for the
  // attempt it was given on (the body names it, so a person never marks an attempt they have not seen), and a later attempt puts the work back in front of people. Only work that is waiting can be marked.
  const ackable = (c: Parameters<RouteCtx["peerIsLoopback"]>[0]) => (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json") && sameOrigin(c) && probeAllowed(ctx, c);
  app.post("/v1/work/:id/ack", async (c) => {
    if (!ackable(c)) return c.json({ error: "acknowledging needs a JSON request from this machine or with the Hub's token", code: "ack_refused" }, 403);
    const id = c.req.param("id");
    if (!id || id.length > 300) return c.json({ error: "work id must be 1 to 300 characters", code: "bad_work_id" }, 400);
    const body = (await c.req.json().catch(() => null)) as { run_id?: unknown; attempt?: { source_id?: unknown; run_id?: unknown } | null; undo?: { by?: unknown; at?: unknown } | null } | null;
    const exact = body?.attempt !== undefined, seen = exact ? body?.attempt?.run_id : body?.run_id, source = body?.attempt?.source_id;
    if (typeof seen !== "string" || !seen || seen.length > 300 || (exact && (typeof source !== "string" || !source || source.length > 300 || body?.run_id !== undefined)))
      return c.json({ error: "Name the source and attempt you reviewed.", code: "bad_run_id" }, 400);
    const undo = body?.undo, undoBy = undo?.by, undoAt = undo?.at;
    if (undo !== undefined && (!exact || typeof undoBy !== "string" || !undoBy || typeof undoAt !== "string" || !undoAt))
      return c.json({ error: "Name the mark you want to put back.", code: "bad_mark" }, 400);
    const no = actRefusal(db, "see", id);
    if (no) return c.json(no.body, no.status);
    const view = ownView(), w = pieceFor(db, id, view);
    // an exact write names the piece itself (its id, or its issue), never one of its runs or changes
    if (!w || !canReadAckAttempt(db, w, view) || (exact && w.id !== id && !id.startsWith("issue:")))
      return c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
    if (w.latest.run_id !== seen || (exact && w.latest.source_id !== source)) return c.json({ error: "The current attempt changed. Review it first.", code: "newer_attempt", run_id: w.latest.run_id }, 409);
    if (!exact && !uniqueAckRun(db, seen)) return c.json({ error: "This attempt id has more than one source. Refresh the Hub before marking it.", code: "ambiguous_attempt" }, 409);
    if (typeof undoBy === "string" && typeof undoAt === "string") {
      if (w.ack?.by !== undoBy || w.ack.at !== undoAt || !removeAck(db, w, undoBy, undoAt))
        return c.json({ error: "The saved mark changed. Refresh the work before putting it back.", code: "ack_changed" }, 409);
      return c.json({ ok: true, work_id: w.id, source_id: w.latest.source_id, run_id: seen });
    }
    if (w.bucket !== "needs") return c.json({ error: "Nothing is waiting on a person for this work.", code: "not_waiting" }, 409);
    const row = { workId: w.id, sourceId: w.latest.source_id, runId: w.latest.run_id, actor: actorLabel(), at: new Date().toISOString() };
    db.insert(workAcks).values(row).onConflictDoUpdate({ target: workAcks.workId, set: row }).run();
    audit(db, { kind: "work.ack", target: w.issue_ref ? `issue:${w.issue_ref}` : w.id, result: "ok", detail: JSON.stringify({ source_id: row.sourceId, run_id: row.runId }) });
    refreshRuns(db, [{ s: w.latest.source_id, r: w.latest.run_id }]);
    return c.json({ ok: true, work_id: w.id, source_id: row.sourceId, run_id: row.runId, by: row.actor, at: row.at });
  });
  // Old browsers issued a bare DELETE. With retries, their screen cannot identify the mark.
  app.delete("/v1/work/:id/ack", (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "this needs the Hub's token or a request from this machine", code: "ack_refused" }, 403);
    const no = actRefusal(db, "see", c.req.param("id"));
    if (no) return c.json(no.body, no.status);
    const view = ownView(), w = pieceFor(db, c.req.param("id"), view);
    if (!w || !canReadAckAttempt(db, w, view)) return c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
    if (w.attempts !== 1 || !uniqueAckRun(db, w.latest.run_id))
      return c.json({ error: "Refresh the Hub to put back a mark on an exact attempt.", code: "ambiguous_attempt" }, 409);
    if (w.ack) removeAck(db, w, w.ack.by, w.ack.at);
    return c.json({ ok: true, work_id: w.id });
  });
  // One piece of work by its change id (any attempt's, so the page still opens after a retry that took a new id) or its item id, with every
  // attempt, newest first, and what this Hub can do for it (caps). The same rows and rules as GET /v1/work; a scoped token sees only its repositories.
  app.get("/v1/work/assigned-requests", (c) => {
    const actor = currentActor(), sqlite = ctx.sqlite;
    const headers = { "Cache-Control": "private, no-store" };
    const missing = () => c.json({ error: "The original goal request could not be confirmed.", code: "goal_request_unavailable" }, 404, headers);
    if (!sqlite || actor?.kind !== "user" || !actor.userId || isAgentActor(actor) ||
        !actor.scopes.includes("runs:read") || !actor.scopes.includes("work:start") || actor.repos === null) return missing();
    const query = c.req.queries(), item = c.req.query("item"), request = c.req.query("request"), cursor = c.req.query("cursor");
    if (Object.entries(query).some(([key, values]) => !["item", "request", "cursor"].includes(key) || values.length !== 1) ||
        ((item === undefined) !== (request === undefined)) || (item !== undefined && cursor !== undefined) ||
        (item !== undefined && (!/^q-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item) ||
          !/^req-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(request!)))) return missing();
    try {
      return sqlite.transaction(() => {
        const limit = 25, budget = 100;
        const repos = JSON.stringify([...new Set(actor.repos!)].sort());
        const scope = Buffer.from(JSON.stringify(["loki.assigned-requests/1", actor.orgId, actor.userId, repos]));
        const anchor = cursor === undefined ? null : assignedAnchor(scope, cursor);
        if (cursor !== undefined && !anchor) return missing();
        const rows = sqlite.query(`select * from queue_items where org_id=? and kind='goal' and
          json_extract(case when json_valid(request) then request end, '$.by')=?
          and repo in (select value from json_each(?))
          ${item !== undefined ? "and id=?" : anchor ? "and (created_at<? or (created_at=? and id>?))" : ""}
          order by created_at desc, id asc limit ?`)
          .all(actor.orgId, actor.userId, repos, ...(item !== undefined ? [item] : anchor ? [anchor[0], anchor[0], anchor[1]] : []),
            item === undefined ? budget + 1 : 2) as Parameters<typeof localItemPin>[1][];
        const mapRow = (row: (typeof rows)[number]) => {
          if (!row.repo || !actor.repos!.includes(row.repo)) return [];
          try {
            const pin = localItemPin(sqlite, row);
            if (!pin || pin.requester !== actor.userId || pin.org !== actor.orgId || pin.repo !== row.repo ||
                (request !== undefined && request !== "req-" + pin.invocation)) return [];
            const { metric, baseline, direction, target, window_seconds } = pin.agreement;
            const host = item === undefined ? null : ghHost();
            const progress = goalAssignmentProgress(sqlite, row.id);
            const dependency = requestedDependency(sqlite, ctx.repoDir, row, pin, progress);
            const receiver = item !== undefined && pin.receiver ? requestedReceiver(sqlite, ctx.repoDir, row, pin, progress) : undefined;
            const phase = receiver === null ? "reconcile" : progress?.phase ?? (row.state === "queued" && !row.held_cause ? "queued"
              : row.state === "cancelled" && row.lease_epoch === 0 ? "cancelled" : "reconcile");
            return [{ item_id: row.id, request_ref: "req-" + pin.invocation, repo: row.repo, project: pin.project,
              ...(host ? { repo_key: `${host}/${pin.repo}` } : {}),
              ...(receiver !== undefined ? { receiver } : {}),
              ...(dependency ? { dependency } : {}),
              title: pin.goal.slice(0, 180), created_at: row.created_at, updated_at: progress?.updated_at ?? row.updated_at, phase,
              agreement: { metric, baseline, direction, target, window_seconds }, agreement_sha256: outcomeId(pin.agreement),
              observer_configured: !!pin.agreement.observer,
              ...(!pin.receiver || receiver ? requestedOutcomeHistory(sqlite, row.id, pin, progress, receiver ?? undefined) : undefined),
              ...(item !== undefined ? { rehearsal_delivery: requestedRehearsalStages(sqlite, row.id, pin, progress, receiver ?? undefined) } : {}) }];
          } catch { return []; }
        };
        const requests: ReturnType<typeof mapRow> = [];
        let scanned = 0;
        for (const row of rows.slice(0, budget)) {
          scanned += 1;
          requests.push(...mapRow(row));
          if (requests.length === limit) break;
        }
        if (item !== undefined && requests.length !== 1) return missing();
        const last = rows[scanned - 1];
        const next_cursor = item === undefined && last && scanned < rows.length
          ? assignedCursor(scope, [last.created_at, last.id]) : null;
        return c.json({ requests, limited: next_cursor !== null, next_cursor }, 200, headers);
      })();
    } catch { return missing(); }
  });
  app.get("/v1/work/:id", (c) => {
    const id = c.req.param("id");
    if (!id || id.length > 300) return c.json({ error: "work id must be 1 to 300 characters", code: "bad_work_id" }, 400);
    const asked = askedView(c, db);
    if (asked instanceof Response) return asked;
    const w = pieceFor(db, id, asked.view);
    if (!w) return c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
    const row = db.select().from(workIndex).where(eq(workIndex.id, w.id)).get(); // the page shows the state and the proof the lists show
    const said = saidOf(ctx, w);
    const goal_assignment_link = !asked.view ? workGoalAssignment(ctx, w.shown) : undefined;
    const resolved_issue_alias = id.startsWith("issue:") && !id.startsWith("issue:scope-") && id !== w.id ? id : undefined;
    if (goal_assignment_link || resolved_issue_alias) c.header("Cache-Control", "no-store");
    return c.json({ work: row ? { ...said, ...indexed(row, sigOf(db, w.shown.source_id, w.shown.run_id), proofMissing(db, row, w.shown)) } : said, checking: readPrs(c), caps: capsOf(c, w.shown),
      ...(resolved_issue_alias ? { resolved_issue_alias } : {}),
      ...(goal_assignment_link ? { goal_assignment_link } : {}) });
  });
  // The four lines of a finished run as the engine words them, whose turn it is, anything odd about it, and the buttons this viewer may press for it.
  app.get("/v1/runs/:source/:run/result", (c) => {
    const source = c.req.param("source"), run = c.req.param("run"), a = currentActor();
    if (a && a.kind !== "owner" && !runInOrg(db, source, run, a)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    if (!runDetail(db, source, run)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const w = pieceFor(db, `run:${source}/${run}`, ownView());
    // the newest attempt and the one the work is told by read the story of the whole work; an older attempt reads its own, and that the work was merged when it was
    const isRun = (x: { source_id: string; run_id: string } | undefined): boolean => x?.source_id === source && x.run_id === run;
    const mine = w && (isRun(w.latest) || isRun(w.shown)) ? w : null;
    const gone = cannotStartAgain(ctx, { source_id: source, run_id: run });
    const own = mine ? mine.lines : ownStory(db, source, run, w?.runs.some(isRun) ? w.pr : null);
    const odd = mine?.odd ?? null;
    const seen = mine?.waiting && mine.latest.source_id === source && mine.latest.run_id === run ? { work: mine.id, source_id: source, run_id: run } : null;
    const asks = mine?.trust === "not_trusted" ? null : hostAsk(db, own, db.select({ o: runs.orgId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.o ?? null, seen), lines = afterGone(asks?.lines ?? own, gone);
    const deployment_history = mine?.trust === "not_trusted" ? undefined : workDeploymentHistory(ctx, c, source, run);
    if (deployment_history) c.header("Cache-Control", "private, no-store");
    return c.json({ lines, odd, stand_in: asks?.ask ?? null, actions: actionsOf({ asking: asks?.ask.said === false, run: { source_id: source, run_id: run }, on: mine?.waiting?.on ?? null, died: mine?.waiting?.died, lines: mine ? own : null /* as in needs.ts: a start that cannot work is a button that is off, with its reason */, odd, prUrl: mine?.pr?.url ?? null, canAct: ownerHere(ctx, c), canDistrust: mayDistrust(), distrusted: mine?.trust === "not_trusted", queue: mine?.queue ?? null, noQueue: noQueue(ctx), gone }),
      ...(deployment_history ? { deployment_history } : {}) });
  });
  // DB reads plus, for a named changed file, a git diff in the run's discovered checkout. The diff is read only for the owner on a server where the
  // bearer token is the gate or the peer is loopback (probeAllowed, as the spawning reads); a scoped token gets the items with diff null.
  app.get("/v1/runs/:source/:run/checks", (c) => {
    const a = currentActor();
    const r = runChecks(db, c.req.param("source"), c.req.param("run"), (!a || a.kind === "owner") && probeAllowed(ctx, c));
    return r ? c.json(r) : c.json({ error: "run not found", code: "run_not_found" }, 404);
  });
}
