// E-08: Implement (ENGINE.md 4, 16). One session; the brief marks Wall tests read-only, names only the impacted tests. Afterwards any changed Wall file is restored (tests_reverted) and the exit is classified.
import { readEvents } from "../events.ts";
import { readReceiptJson } from "../hold_labels.ts";
import { migrationAsk } from "../../ship/migrations.ts";
import { installOwned, patchDepsInstall } from "../../project_model/install.ts";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { implementCostSplit } from "../../util/cost_breakdown.ts"; // IMPLEMENT-COST
import { dirname, join, relative } from "node:path";
import { closeToSessions, dropWithheld, proofWords, READERS_LEAD, setAside, transcriptFolders, transcriptsOf, withheldFile, withheldPath } from "../../util/withheld.ts";
import { withStagePrefix } from "../../features/lean_prefix.ts"; import { fragmentWriterOn, outOfRepoReask, outOfRepoTests } from "../../project_model/conventions.ts";
import { loadStandardsPacks, STD_LIMITS, standardsBlock, standardsConfigured, writePackSnapshot } from "../../util/knowledge.ts"; import { standardsEventError } from "../events.ts"; import { lessonsForBrief } from "../../util/pr_lessons.ts"; import { orgKnowledgeBlock } from "../../knowledge/knowledge.ts";
import { livePacks } from "../../metrics/improve_loop.ts";
import { saysUnfinished } from "../types.ts"; import { judgeMayRead, readCosts } from "./xreview.ts"; import { baseMergeBriefBlock, finishBaseMerge, mergedIn, readAgainst } from "../../util/base_guard.ts"; import { outcomesBrief } from "../../util/receipt_record.ts"; import { preflightBriefBlock } from "../../features/issue_preflight.ts"; import { FINISH_LINE, fixedRules, briefRecord, ISSUE_FINISH_LINE, TEXT_FINISH_LINE, issueRunBrief, pinnedTestUpdateEnabled, PLAN_HINT_LEAD, planHintsOn, proveByRunningBlock, thinImplementBrief, thinRoute, contractBlock, CONTRACT_MAX_LINES, repoRulesBlock, type BriefRecord } from "../../e10ext/context.ts"; import { pinnedTestUpdates } from "../../util/test_guard.ts";
import { fastTierModel } from "../../runner/model_downgrades.ts"; import { resolveClaudeModel, roleModel } from "../../util/claude_model.ts";
import { untouchedSinceIntake, wordsOnly } from "../../e10ext/preexisting_dirty.ts";
import { untouchedUntracked } from "../../features/untouched_untracked.ts";
import { orderContextBlock } from "../../util/context_pack.ts"; import { estateBrief } from "../../estate/plan_feed.ts";
import { loadRepoMap, namedFiles, wallEnabled } from "../sizing.ts"; import { alreadyBlock, alreadyThere, settleClaim, type AlreadyStop } from "../already_done.ts";
import { attemptModels, attemptsK, type ExtraAttemptsDeps } from "../../features/attempts.ts";
import { selectRelevantFiles } from "./plan.ts"; import { changedFiles, commandFor, runCheck, type VerifyCheck } from "./verify.ts"; import { loadProjectApi } from "../../project_model/resolve.ts"; import { suiteCmdsOpt } from "../../project_model/package_suite.ts"; import { planStopChecks } from "../../runner/stop_checks.ts";
import { treeFingerprint } from "../../util/anti_loop.ts"; import { projectGuidanceRead } from "../../runner/providers.ts"; import { CARD_BASE_ENV, CARD_RUN_DIR_ENV, compactCardOn, TASK_CARD_ENV, taskCardText } from "../../runner/compact_card.ts"; import { SPEC_EXAMPLE_CHECK, baseFacts, gaugeProof, keepProofScript, labelAsks, optionalAsk, ruleStatus, writeProofKit, PROOF_SCRIPT, PROVES_NOTHING_FIX, proofBaseCapOn, proofFacts, proofLoopMax, proofOnBase, proofRerunOn, provesNothing, provesNothingReason, rerunProof, unmetBrief, unusedNewFiles, worktreeTree, runSetupScript } from "../proof_rerun.ts"; import { ADJUDICATE_MIN_CONFIDENCE, ADJUDICATE_QUESTION, adjudicationOf, crossReview, declinedLines, disclosureLines, handBackReasons, linesNamed, rawFindings, issueLineCheck, modelReviewRan, type CrossReview, type FindingVerdict, type LineCheckRecord, type ReviewQuestion, checkedChange, buildReviewOf, mergeDefects, readLedger, readOn, sameFinding, saveLedger } from "./xreview.ts"; import type { Defect } from "../../util/label_gate.ts"; import { PROOF_SCRIPT_LINE } from "../../e10ext/context.ts"; import { bothCleanups, PROVER_SCRATCH_RECORD, writeExitCleanup, cleanupSessionScratch, createSessionScratch, type ScratchCleanup, scratchSessionEnv, type SessionScratch } from "../../runner/worker_proc.ts"; import { envCard } from "../../util/stack_tools.ts"; import { repoCardBrief, settleSetupCheck } from "../../e10ext/repomemory.ts"; import { capStopOf, classifyExitCause, maskFilesIn } from "../session.ts"; import { MAX_TURNS_EXIT } from "../../runner/worker_proc.ts"; // E-68 reuse: never re-classify exit codes here
import { DECIDE_REFUSED, decideChanges, decideSnapshot, questionCard } from "../../util/conflict_resume.ts"; // #746
import { type ContinueRecord, asUnfinishedConflict, compactionsOf, conflictNeedsTestOn, lacksFinishLine, resumeToFinish, watchdogKilled, resumeForPrecedence, adjudicateWallConflict, coverageFoldLines, coverageMode, coverageResumeEnabled, reaskFoldedClaims, resumeAfterAlreadyDone, resumeForProofScript, resumeForSelfReview, resumeNeverStop, resumeAfterConflict, resumeAfterEmptyDone, resumeForCoverage, runVerifiedFinish, namedSites, resumeForNamedSites, type NamedSitesRecord } from "../../util/conflict_resume.ts";
import { loopEnded } from "../../runner/retry_class.ts"; import { INTERRUPTED_BRIEF, interruptedSession, planChain, readSessionId } from "../../runner/session_resume.ts"; import { FRESH_INSTALL_ASK, issueAcceptanceCapOn, issueAcceptanceOf, runNames } from "../../util/intent_card.ts";
import { buildModelNow, buildPin, redoOnNext } from "../../runner/router/policy.ts";
import { defaultBudgetsOn, noProgressRounds, type ImplementExit, type RunContext, type SessionResult, type SessionRunOptions, type Stage, type StageResult, type TestMap, type TestRef, taskBlock } from "../types.ts";
import { resultTree, safeGit } from "../../util/safe_git.ts"; import { maskForModel } from "../../util/redact.ts"; import { runPickedChoice, sha256 } from "./seal.ts";
import { adviceBlock, assumptionOf, consultEnabled, judge, neverStopActive, runConsult, type NeverStopRecord } from "../../features/opus_consult.ts"; import { currentDiff } from "../../runner/session_resume.ts";
import { assumptionsBlock } from "../../features/spec_ambiguity.ts";
import { isTestFile, isTestSidePath } from "../../util/test_file_text.ts";
import { type FinishRecord, guardReviewTurn, type ReviewItem, reviewTurnGuardOn, selfReviewBrief, verifiedFinishBrief, verifiedFinishMaxTurns, verifiedFinishOn, selfReviewChecks, selfReviewMaxTurns, selfReviewMode, selfReviewWanted, settleItems, stripInventedReleaseRefs, treeStaged, type TurnGuardRecord } from "../../features/self_review.ts";
import { type DiffEntry, snapshotDiff } from "../../e10ext/treeswap.ts";
import { restoreTurnPaths, turnChangedPaths } from "../../features/self_review.ts"; import { VALUE_STEP } from "../../util/gauge.ts"; import { runProofAuthor, runValueAsk, type ProofAuthorRun } from "./prove.ts"; import { type AskedCall, outsideGaps, PROBE_SCRIPT, type ProductCall, tellingCalls, valueLine, valueParts, valueSteps, withValueSteps, ownProofOn, proverAsks, type ProofBase, type ProofCheck, type ProofRerun } from "../proof_rerun.ts"; import { cachedRerun, fallbackLines, noteProverScript, notRunBrief, reusePriorProof, reusedProofDidNotStart, SETUP_FILE, SETUP_FIX_FILE } from "../proof_rerun.ts"; // THIN-WRAP (#712)
import { CHECK_RECORDS_FILE, holdsCode } from "../../util/check_result.ts"; import { bytecodeRemovals, sweepRunBytecode } from "../../features/runner_config.ts";
import { noteBuilt, reviewRounds, startRounds, type RoundFact } from "../rounds_record.ts"; import { readUnderstand } from "./plan.ts"; import { briefBlock, reportNote } from "../../brief/brief.ts"; import { GUIDANCE_PATHS_ENV } from "../../runner/providers.ts";
/** RELEASE A: the acceptance lines the thin route counts: the issue's own list, else the promise lines the understand call wrote from what the request states.
 *  A title stand-in (proof_rerun.ts fallbackLines source "title") is not a line, so a request with nothing stated keeps the full route. */
export const statedLineCount = (intake: Record<string, unknown> | undefined, plan: unknown, env: NodeJS.ProcessEnv = process.env): number => { const own = issueAcceptanceOf(intake).length; if (own) return own; const f = fallbackLines(plan, intake, env); return f.source === "promise" ? f.lines.length : 0; };
/** RELEASE A: the files a run is known to concern before its build session (the brief's relevant files, the impacted tests, the plan's files and the files the
 *  understand call or its content search named), each once. They pick the nested instruction files (LOKI_E10_GUIDANCE_PATHS) and the REVIEW.md files the brief reads. */
export const knownFiles = (runDir: string, ...lists: readonly (readonly unknown[] | undefined)[]): string[] => [...new Set([...lists.flatMap((l) => l ?? []), ...(readUnderstand(runDir)?.files ?? [])].filter((f): f is string => typeof f === "string" && f !== ""))].slice(0, 200);

/** A reviewer's gap on a line that already has a passing check is handed back once per line: `handed` holds the numbers already handed back (and is added to here); a line seen again is a dispute, recorded and not handed back. */
export function gapOnce(handed: Set<number>, gaps: { n: number; line: string; reason: string }[], round: number): { handBack: { n: number; line: string; reason: string }[]; disputes: { line: string; reason: string; round: number }[] } {
  const handBack: { n: number; line: string; reason: string }[] = [], disputes: { line: string; reason: string; round: number }[] = [];
  for (const g of gaps) { if (handed.has(g.n)) disputes.push({ line: g.line, reason: g.reason, round }); else { handed.add(g.n); handBack.push(g); } }
  return { handBack, disputes };
}
/** REVIEW-CONVERGE: a finding body without its "cross-review flag (claude): " lead or a receipt hold lead, case folded with spaces collapsed, for matching. */
const findingKey = (t: string): string => t.replace(/^(?:reviewer finding still open after the fix: |cross-review \w+ \([^)]*\):\s*)/, "").replace(/\s+\(the acceptance check .*$/, "").replace(/\s+/g, " ").trim().toLowerCase();
/** REVIEW-CONVERGE: true when a finding repeats an open hold carried from the draft this run continues (continue.json holds): it names an acceptance line the hold
 *  names too (TWO READERS' 60-character rule), or the first 120 characters of one body are in the other. Pure. */
export function carriedFinding(finding: string, holds: readonly string[], asks: readonly string[]): boolean {
  const f = findingKey(finding), fl = linesNamed(finding, asks);
  return holds.some((h) => { const k = findingKey(h); if (!k || !f) return false; if (fl.length && linesNamed(h, asks).some((n) => fl.includes(n))) return true; return k.includes(f.slice(0, 120)) || f.includes(k.slice(0, 120)); });
}
/** REVIEW-CONVERGE: the one plain sentence a disagreement is put to the person as: the reviewer's own QUESTION line when it wrote one, else what the reviewer still
 *  reads as open, what the builder answered, and the two choices. Pure. */
export function questionSentence(finding: string, answer: string | null, asked: string | null): string {
  if (asked) return asked.replace(/\s+/g, " ").trim();
  const f = findingKey(finding) ? finding.replace(/^(?:cross-review \w+ \([^)]*\):\s*)/, "").replace(/\s+/g, " ").trim() : finding;
  return `The reviewer still reads this as open: "${f.slice(0, 220)}"${answer ? `; the builder left it as it is because: "${answer.replace(/\s+/g, " ").trim().slice(0, 220)}"` : "; the builder answered it in an earlier run and it came back unchanged"}. Accept the change as it is, or say what you want instead.`;
}
/** REVIEW-CONVERGE: which of the findings a follow-up read keeps open are a disagreement, not unfinished work: the builder declined it with a written reason, or
 *  it was already an open hold of the draft this run continues. Each becomes a question for the person; the rest stay findings as before. Pure. */
export function splitDisagreements(earlier: readonly string[], stillOpen: readonly number[] | null | undefined, answers: ReadonlyMap<number, string>, carried: (f: string) => boolean, asked: Readonly<Record<string, string>> | undefined, asks: readonly string[]): { questions: ReviewQuestion[]; open: number[] } {
  const questions: ReviewQuestion[] = [], open: number[] = [];
  for (const k of stillOpen ?? []) { const f = earlier[k - 1]; if (f === undefined) continue; const a = answers.get(k) ?? null; if (a !== null || carried(f)) questions.push({ finding: f, answer: a, question: questionSentence(f, a, asked?.[String(k)] ?? null), lines: linesNamed(f, asks) }); else open.push(k); }
  return { questions, open };
}
/** REVIEW-CONVERGE: the hold line a question becomes on review_state.still_open (closure.ts reviewHolds keeps it, so the label stays NOT PROVEN; hold_labels.ts shows
 *  it as a question for the person, never as work to rerun). */
export const QUESTION_HOLD_LEAD = "QUESTION: ";
/** COST-REPORT: the reviewer's dollars on its review.early event. A review runs as a child call (util/child_ledger.ts, counted in the run total through the
 *  ledger), so no `cost` event names it; this field attributes it, read from the result-cost file the reviewer wrote (providers/provider_cost.ts writeReviewerCost).
 *  Never summed by any total (runCost reads `cost` events and the ledger), so it cannot count twice. Absent when the reviewer reported no figure. */
export function reviewUsd(repoDir: string, xr: { cost_iteration?: string } | null | undefined): { usd?: number } {
  if (!xr?.cost_iteration) return {};
  try { const v = (JSON.parse(readFileSync(join(repoDir, ".loki", "metrics", `result-cost-${xr.cost_iteration}.json`), "utf8")) as { total_cost_usd?: unknown }).total_cost_usd; return typeof v === "number" && Number.isFinite(v) && v >= 0 ? { usd: v } : {}; } catch { return {}; }
}
/** An early read thrown away: its cost stays in the run's, and review.discarded says which read it was. */
function discardRead(ctx: RunContext, xr: CrossReview | null, costs: string[]): void {
  for (const id of readCosts(xr)) {
    costs.push(id);
    try { ctx.emit("review.discarded", "implement", { cost_iteration: id }); } catch { /* the split is a record only */ }
  }
}
/** The one resume text of a proof-loop round: the independent reviewer's whole findings first, then Loki's unmet acceptance lines, then what Loki runs next. "" when both are empty.
 *  proof=false: no proof script is withheld on this route, so no proof run is promised. */
export function combinedHandBack(found: string[], unmetText: string, proof = true): string {
  const t = handBackBody(found, unmetText, false); return t ? `${t}\n\n${handBackRuns(proof)}` : "";
}
function handBackBody(found: string[], unmetText: string, thin: boolean): string {
  const review = found.length ? [`An independent reviewer read your whole change and found ${found.length} problem${found.length === 1 ? "" : "s"}:`, "", ...found.map((n, i) => `${i + 1}. ${n}`), "", "Check each one against the code. Where the reviewer is right, fix the product (and the documentation when the two disagree)" + (thin ? "" : HANDBACK_PROOF_CLAUSE) + ". Close each finding where the code already is: when a finding says something has no caller, call it at the nearest existing call site or remove it. Add no mechanism the issue does not ask for. When the reviewer gave an input that shows a problem, add that exact input as a test in the repository's own tests, next to the tests for that code, and see it fail before your fix and pass after it. When the code you are fixing reads untrusted input (markup, an address, a query, a path, a file format), use the parser or escaping library this repository already depends on for it; do not replace a library call with matching you wrote yourself, and if the repository has no such dependency, say so in your reply. Where the reviewer is wrong, say why in one line and change nothing for it: write that line as `DECLINED <number>: <why>`, with the finding's number above, so the next review judges your reason. Every finding ends with a change or a DECLINED line. Do not remove or loosen an existing check. End with the same finish line as before."].join("\n") : "";
  return [review, unmetText].filter(Boolean).join("\n\n");
}
/** THIN-WRAP (#712): on the thin route the author never writes or repairs the proof. The one fix turn's text is the hand-back body built without the proof
 *  sentence, then this line, then what Loki runs next, so a hand-back of failing checks alone carries both. "" when there is nothing to hand back. */
export const THIN_FIX_LINE = "Fix the product. Do not write a proof script; Loki runs its own and withholds it. If one of these lines asks for something the issue does not, say so on a line starting CHECK WRONG <item number>: and leave it.";
export const HAND_BACK_RUNS_LINE = "After this turn Loki runs the proof, the tests and the comparison with the base commit again. Fix what is named above and run only the tests that cover your fix. Do not run a whole suite to show that a failure was there before your change and never check out the base commit: name the test in your reply, and Loki compares it with the base commit.";
const handBackRuns = (proof: boolean): string => proof ? HAND_BACK_RUNS_LINE : HAND_BACK_RUNS_LINE.replace("runs the proof, the tests and", "runs the tests and");
const HANDBACK_PROOF_CLAUSE = ", add a check for it to $LOKI_SCRATCH/loki-proof.sh under the acceptance item it belongs to, and run the proof again until it passes";
export function thinHandBack(found: string[], failing: string, proof = true): string { const t = handBackBody(found, failing, true); return t ? `${t}\n\n${THIN_FIX_LINE}\n\n${handBackRuns(proof)}` : ""; }
/** What the author is told when an independent proof failed: the text of each line of the request that is not shown yet. Never what the proof runs, nor its output. */
export function linesNotShown(checks: ProofCheck[], asks: readonly string[], twice = false): string {
  const items = [...new Set(checks.filter((c) => !c.ok).map((c) => Number(c.item)))].sort((a, b) => a - b);
  if (items.length === 0) return "";
  const text = (n: number): string => asks[n - 1] ?? "a part of the request with no line of its own";
  return [`Loki ran an independent proof of the request by itself, in a new empty directory, and ${items.length === 1 ? "this line is" : "these lines are"} not shown yet:`, "", ...items.slice(0, 40).map((n) => `- item ${n}: ${text(n)}`), "", "What the proof runs is withheld. Use the product the way a person would for each of these lines, from a clean start, find what does not happen as the line says, and fix it. End with the same finish line as before.", ...(twice ? ["", "Loki ran the proof twice on this code and these lines failed both times, so this is not a check that flickers."] : [])].join("\n");
}
/** The failing checks of Loki's own run of the independent proof script, for the session that wrote it: item, what the check proves, the end of its output. */
export function thinFailingText(checks: ProofCheck[]): string {
  const bad = checks.filter((c) => !c.ok); if (!bad.length) return "";
  return [`Loki ran the independent proof script by itself, in a new empty directory, and ${bad.length} check${bad.length === 1 ? "" : "s"} failed:`, "", ...bad.slice(0, 12).map((c) => `- item ${c.item}: ${c.what}${(c.printed ?? c.out) ? `\n  output: ${(c.printed ?? c.out ?? "").slice(-600).replace(/\n/g, "\n  ")}` : ""}`), "", "End with the same finish line as before."].join("\n");
}
/** The independent prover's entry-path checks (context.ts ENTRY_PATH_PROOF_LINE), counted for the proof.rerun event: how many Loki's run held and how many failed.
 *  A check's `what` is lower case with digits replaced by `#`, and keeps the item tag proofLines accepts ("item #: entry path: ..."), so the tag is allowed. Pure. */
export function entryChecks(checks: ProofCheck[]): { n: number; failed: number } {
  const mine = checks.filter((c) => /^(?:(?:item|line|acceptance(?: line| item)?|ask|criterion|ac|#)\s*[#\d]{0,3}\s*[:.)-]\s*)?entry path:/i.test(c.what.trim()));
  return { n: mine.length, failed: mine.filter((c) => !c.ok).length };
}
/** THIN-WRAP T6 (#712): the checks that passed in `before` and fail in `after`, keyed by acceptance item and description (proof_rerun.ts checkKey has already
 *  taken run-specific values out of `what`). A check absent from `after`, one failing in both, and one new in `after` are not listed. Pure. */
export function regressedChecks(before: ProofCheck[] | undefined, after: ProofCheck[] | undefined): string[] {
  const key = (c: ProofCheck): string => `${c.item}: ${c.what}`, ok1 = new Map<string, number>(), ok2 = new Map<string, number>(), bad2 = new Set<string>();
  for (const c of before ?? []) if (c.ok) ok1.set(key(c), (ok1.get(key(c)) ?? 0) + 1);
  for (const c of after ?? []) { if (c.ok) ok2.set(key(c), (ok2.get(key(c)) ?? 0) + 1); else bad2.add(key(c)); }
  return [...ok1.keys()].filter((k) => bad2.has(k) && (ok2.get(k) ?? 0) < ok1.get(k)!);
}
/** The checks that failed in one of two runs of one tree and passed in the other, keyed and counted like regressedChecks. Pure. */
export const flickerChecks = (a: ProofCheck[] | undefined, b: ProofCheck[] | undefined): string[] => [...new Set([...regressedChecks(a, b), ...regressedChecks(b, a)])];
/** A failed check whose own test runner printed that every test passed (says_passed, the count it printed): the check reads its runner wrongly. It never makes a line met. Pure. */
const selfSaid = (c: ProofCheck): number | null => {
  const n = c.says_passed ?? 0;
  return !c.ok && n > 0 ? n : null;
};
/** The checks whose failure the builder is asked about: not one that flickers, and not one that misreads its own test runner. Pure. */
export const steadyChecks = (checks: ProofCheck[], flicker: { has(key: string): boolean }): ProofCheck[] => checks.filter((c) => !flicker.has(`${c.item}: ${c.what}`) && selfSaid(c) === null);
/** What the session that wrote the proof is told about its checks that misread their own runner: item and what, never more output. A check is handed
 *  over once in a run (`handed` remembers it): one that still says passed after that turn is handed to nobody again. A flickering check has its own paragraph. */
export function selfSaidText(checks: ProofCheck[], flicker: { has(key: string): boolean }, handed: Set<string>): string {
  const fresh = checks.filter((c) => {
    const key = `${c.item}: ${c.what}`;
    return selfSaid(c) !== null && !flicker.has(key) && !handed.has(key);
  });
  if (fresh.length === 0) return "";
  for (const c of fresh) handed.add(`${c.item}: ${c.what}`);
  return ["These checks exited with a failure, and the test runner each of them started printed that every test passed, none failed and none was left out. So the check reads its runner's result wrongly. Make each one pass or fail by the exit code of the test runner, never by words in its output. Do not weaken what it checks.", "", ...fresh.map((c) => `- item ${c.item}: ${c.what}`)].join("\n");
}
/** The CHECK WRONG lines of an author reply (THIN_FIX_LINE asks for them), in order. */
export const checkWrongLines = (reply: string): string[] => reply.split("\n").map((l) => l.trim()).filter((l) => /^CHECK WRONG \d+:/.test(l)).slice(0, 20);

/** Which reader looks at the tree in a passing-proof round (loki-mode#692). "review": the first independent review. "follow": a follow-up review of what the last fix turn changed, while the
 *  last hand-back carried review findings (the caller folds that into changedSinceReview) and fewer than max follow-ups ran. "line-check": the acceptance line check, as before.
 *  max 0 (LOKI_E10_REVIEW_FOLLOW_MAX=0) never follows and the loop runs today's review plus line check in parallel, exactly as before this change. */
export function readerFor(s: { reviewOn: boolean; reviewed: boolean; changedSinceReview: boolean; followUps: number; max: number }): "review" | "follow" | "line-check" {
  if (s.reviewOn && !s.reviewed) return "review";
  if (s.reviewOn && s.reviewed && s.changedSinceReview && s.followUps < s.max) return "follow";
  return "line-check";
}
/** True when the round must also run the acceptance line check: always for the "line-check" reader, and for any reader whose review did not run (no reviewer, no room, a provider without one), so no tree is left unread. */
export const needsLineCheck = (reader: "review" | "follow" | "line-check", reviewRan: boolean): boolean => reader === "line-check" || !reviewRan;
/** LOKI_E10_REVIEW_FOLLOW_MAX: how many times review findings are handed back to the session (default unlimited (1 with LOKI_E10_DEFAULT_BUDGETS=1); the loop is bounded by the no-progress stop; 0 means they are never handed back). Every fix made in answer to one is read again. */
export const followMax = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number((env["LOKI_E10_REVIEW_FOLLOW_MAX"] ?? "").trim()); return (env["LOKI_E10_REVIEW_FOLLOW_MAX"] ?? "").trim() !== "" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : defaultBudgetsOn(env) ? 1 : Infinity; };
/** REVIEW-ROUNDS (FireLater#102, DELIVER-ENG D): on the thin route, how many more author turns a fix turn gets while the follow-up review of it still names DEFECT or
 *  UNMET findings (new ones, or earlier ones it lists as still open). LOKI_E10_REVIEW_EXTRA_ROUNDS, default no count limit; 1 when any limit is set (a hand-back
 *  limit or LOKI_E10_DEFAULT_BUDGETS=1); a number the user sets is honoured; 0 gives the one-turn route. LOKI_E10_REVIEW_FOLLOW_MAX=0
 *  turns it off too. The turn starts only while the run's dollar cap is not reached (ctx.overCap) and the implement window has room. */
export const reviewExtraRounds = (env: NodeJS.ProcessEnv = process.env): number => { const v = (env["LOKI_E10_REVIEW_EXTRA_ROUNDS"] ?? "").trim(), n = Number(v); return followMax(env) === 0 ? 0 : v !== "" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : Number.isFinite(followMax(env)) ? 1 : Infinity; }; // unset and with no hand-back limit set: no count limit; the thin loop ends on noProgressRounds() (decision reversed 2026-12-10, item 2)
/** True while the review findings may still be handed back: handBacks counts the hand-backs that carried review findings. An unmet acceptance line is handed back whatever this says. Pure. */
export const mayHandBack = (s: { handBacks: number; max: number }): boolean => s.handBacks < s.max;
/** SEAL-REUSE: the fields of a model read that seal needs to rebuild the review (notes already capped by xreview). */
export interface ReviewRead { notes: string[]; reasons: string[]; provider: string; reviewed_by?: string; reviewer_model?: string; same_vendor_default?: boolean }
export const readOf = (xr: CrossReview): ReviewRead => ({ notes: xr.notes, reasons: xr.reasons ?? [], provider: xr.provider, ...(xr.same_vendor_default && xr.provider !== "claude" ? { same_vendor_default: true } : {}),...(xr.reviewed_by ? { reviewed_by: xr.reviewed_by } : {}), ...(xr.reviewer_model ? { reviewer_model: xr.reviewer_model } : {}) });
/** True when a model review ran in this stage and the tree now differs from the tree the last review read: one more read of reviewedTree..tree is due, and nothing is handed back from it. Pure. */
export const needsClosingRead = (s: { reviewRan: boolean; tree: string; reviewedTree: string }): boolean => s.reviewRan && s.tree !== s.reviewedTree;
const UNTRUSTED_INPUT_RULE = "Code that reads untrusted input uses the parser or escaping library this repository already depends on for that format. Hand-written matching of such input is a defect unless the repository has no such dependency; then say so in your reply.";

/** A test file (a sealed Wall test) the implement session must not change: path is absolute, in the repo working tree; content is what to restore if it no longer matches. */
export interface ReadOnlyFile { path: string; content: string; }

/** Impacted tests: the intake test map narrowed to plan's relevant files, falling back to the task's named  files when Plan was skipped or found none (E-64's lean path; E-98c), plus the sealed Wall tests. */
export function impactedTests(ctx: RunContext): string[] {
  const o = ctx.outputs();
  const map = o.intake?.testmap as TestMap | undefined;
  const task = (o.intake?.task as string | undefined) ?? "";
  const relevantFiles = o.plan?.relevant_files as string[] | undefined;
  const relevant = relevantFiles?.length ? relevantFiles : namedFiles(task, loadRepoMap(o.intake?.repomap_ref as string | undefined));
  const fromMap = map ? ctx.tests.impacted(map, relevant).map((t) => t.path) : [];
  const wall = ((o.wall?.readOnlyFiles as ReadOnlyFile[] | undefined) ?? []).map((f) => relative(ctx.repoDir, f.path));
  return [...new Set([...fromMap, ...wall])];
}

export const briefCtx = (ctx: RunContext, model?: string): BriefRecord => briefRecord(ctx, { select: selectRelevantFiles, cmd: (t, repoDir) => { const c = commandFor(t, repoDir, loadProjectApi(repoDir)); return [c.cmd, c.args, c.interpreter, c.pkgRoot]; } }, model); // L021: a haiku or sonnet model adds the context pack
// Plan skipped: fixed lines (this one, then the folded coverage line), no per-task text, placed right after FIXED_RULES so every skipped-plan brief shares the same cache-stable prefix.
export const FOLD_PLAN_INSTRUCTION = "Before editing, write the files you will change and the test you will run, in at most 10 lines, then proceed.";
const REPRO_LINE = "If the task reports a bug, first add a new test function that reproduces it, run it and see it fail, then fix the code and run that test again.";
/** D1 STANDARDS PACKS: the applicable rules block for the first implement brief, "" when no pack is configured or no rule applies. Never throws:
 *  any error, an invalid pack or a rule cut for size is one stderr line and the run goes on with what loaded. Records standards.brief and keeps the
 *  packs as read now in the run directory, so the after-build check reads what this brief was built from. */
function standardsBriefFor(ctx: RunContext, taskPaths: string[]): string {
  try {
    const tried = livePacks(ctx.repoDir), configured = standardsConfigured(ctx.repoDir); // packs a person is trying or kept (metrics/improve_loop.ts)
    if (!configured && !tried.length) return "";
    const load = configured ? loadStandardsPacks(ctx.repoDir, process.env, undefined, ctx.baseSha) : { packs: [], rejected: [] };
    for (const p of tried) if (load.packs.length < STD_LIMITS.packs && !load.packs.some((q) => q.name === p.name)) load.packs.push(p); // a configured pack of the same name wins
    const b = standardsBlock(ctx.repoDir, load, taskPaths);
    writePackSnapshot(ctx.runDir, load);
    for (const r of load.rejected) process.stderr.write(`loki: standards pack ${r.source} rejected: ${r.reason}; the run continues without it\n`);
    if (b.record.dropped.length) process.stderr.write(`loki: standards: ${b.record.dropped.length} applicable rule(s) left out of the brief (cap ${b.record.cap} characters): ${b.record.dropped.slice(0, 5).join(", ")}${b.record.dropped.length > 5 ? ", ..." : ""}\n`);
    const data = b.record as unknown as Record<string, unknown>;
    if (standardsEventError("standards.brief", data) === null) ctx.emit("standards.brief", "implement", data);
    return b.text;
  } catch (e) { process.stderr.write(`loki: standards packs skipped: ${(e as Error).message.slice(0, 200)}\n`); return ""; }
}
/** RUNS-APP: what the reply says about running the product, from a line that starts with the words (a mid-sentence quote or the repeated template is not one). Recorded only. */
export function productRunSaid(reply: string): "ran" | "not run" | "none" {
  const said = reply.split("\n").map((l) => /^[\s`*]*(RAN PRODUCT|NOT RUN):(?!.*<(?:what you ran|each command you tried))\s*[`*]*[^\s`*]/.exec(l)?.[1]).findLast(Boolean);
  return said ? (said === "NOT RUN" ? "not run" : "ran") : "none";
}
export function buildImplementBrief(task: string, plan: string | null, impactedTests: string[], repoMap = "", spec: string | null = null, assumptions: unknown = undefined, remedy: unknown = undefined, issue: boolean | "text" = false, contract = ""): string {
  return withStagePrefix([ // FIXED_RULES leads and FINISH_LINE closes, both byte-identical per task
    fixedRules(process.env, issue), // Z2: the pinned-test rule, or the v11.139.0 text with LOKI_E10_PINNED_TEST_UPDATE=0; issue: the issue-run rules constant (e10ext/context.ts issueRules)
    UNTRUSTED_INPUT_RULE, // loki-mode#692: one fixed rule line in the cache-stable prefix, before any per-task text
    ...(plan ? [] : [FOLD_PLAN_INSTRUCTION, ...coverageFoldLines()]), // LOKI_E10_COVERAGE_RESUME fold (default): fixed bytes before any per-task text; turn and off add nothing (main's brief)
    ...taskBlock(task),
    ...(contract ? [contract] : []), // E10 FROZEN CONTRACT: per-task quoted lines after the task block, never in the prefix; "" adds nothing
    ...assumptionsBlock(assumptions),
    ...(spec ? [spec] : []), // SPEC-FIRST-INTENT: the user-edited spec is the authoritative intent; absent adds nothing
    plan ? (planHintsOn() ? `${PLAN_HINT_LEAD}\n${plan}` : `Follow this plan:\n${plan}`) : "No separate plan was made: plan the change yourself in this session, then implement it." + (process.env.LOKI_E10_REPRO === "1" ? " " + REPRO_LINE : ""), // TEN-QUALITY-08: default off, lean path only
    ...(repoMap ? [repoMap] : []),
    impactedTests.length ? `Impacted tests (a starting hint, not a limit): ${impactedTests.join(", ")}.` : "Impacted tests: none known; run the targeted tests for the code you change (Loki runs the repository's suite after you stop).",
    issue === "text" ? TEXT_FINISH_LINE : issue ? ISSUE_FINISH_LINE : FINISH_LINE, // "text": a text task on the work road is sent the road's lines with "task" for "issue" (types.ts taskWording)
  ].join("\n\n"));
}

/** Restores any read-only file the session changed or deleted; returns the paths restored, in order given. */
export function restoreReadOnly(files: ReadOnlyFile[]): string[] {
  const reverted: string[] = [];
  for (const f of files) {
    const current = existsSync(f.path) ? readFileSync(f.path, "utf8") : null;
    if (current !== f.content) {
      writeFileSync(f.path, f.content, "utf8");
      reverted.push(f.path);
    }
  }
  return reverted;
}

/** FC-43: the set verify.ts judges "empty diff" on, less the notes a person had here that the run left as they were (#353: they are not its change); an
 *  unreadable tree is "not empty" so the resume never fires on a guess. A person's code still counts: "already there" says the base does what was asked, and
 *  with their own uncommitted file in the folder that file may be what does it. */
function treeIsEmpty(ctx: RunContext): boolean {
  try {
    const intake = ctx.outputs().intake;
    const installed = installOwned(ctx.repoDir, intake?.install_created);
    const theirs = new Set([...untouchedUntracked(ctx.repoDir, intake?.preexisting_untracked_blobs), ...untouchedSinceIntake(ctx.repoDir, intake?.preexisting_dirty)].filter(wordsOnly));
    return changedFiles(ctx.repoDir, ctx.baseSha, (f) => installed(f) || theirs.has(f)).length === 0;
  } catch { return false; }
}

/** CW-12: the changes were made by an external client and arrive as a patch. Apply it to the tree the Wall already sealed against; no session runs and the exit is "external". */
export function applyExternalPatch(ctx: RunContext, patchPath: string): StageResult {
  try { safeGit(ctx.repoDir, ["apply", "--binary", "--whitespace=nowarn", patchPath]); } catch (e) { return { status: "failed", data: { exit: "error", external: true }, reason: `external patch does not apply: ${(e as Error).message.split("\n")[0]}` }; }
  const testsReverted = restoreReadOnly((ctx.outputs().wall?.readOnlyFiles as ReadOnlyFile[] | undefined) ?? []);
  return { status: "completed", data: { exit: "external", external: true, patch_sha256: sha256(readFileSync(patchPath, "utf8")), tests_reverted: testsReverted, impacted_tests: impactedTests(ctx), iteration_ids: [] } };
}

/** EXP-0010: the exact brief the first implement session got (saved by the stage); null when it was not saved. */
export const ATTEMPT_BRIEF_FILE = "implement-brief.txt";
export function savedImplementBrief(ctx: RunContext): string | null { try { return readFileSync(join(ctx.runDir, ATTEMPT_BRIEF_FILE), "utf8") || null; } catch { return null; } }
/** EXP-0010: what the extra attempts need beyond the brief, shared with the machine: the impacted-test set, the Wall's bytes, and verify's own runner for one test. */
export function attemptDeps(ctx: RunContext, k: number, brief: string, limitS: number, model?: string): ExtraAttemptsDeps {
  const readOnly = (ctx.outputs().wall?.readOnlyFiles as ReadOnlyFile[] | undefined) ?? [];
  return {
    k, brief, limitS, impacted: impactedTests(ctx), ...(model ? { model } : {}),
    wallPaths: readOnly.map((f) => relative(ctx.repoDir, f.path)), wallContent: Object.fromEntries(readOnly.map((f) => [relative(ctx.repoDir, f.path), f.content])),
    check: (c, t, sg, out) => { const tc = commandFor(t, c.repoDir, loadProjectApi(c.repoDir)); return runCheck(c, `${t.runner}:${t.path}`, tc.cmd, tc.args, sg, out as VerifyCheck[], { ...(tc.interpreter ? { interpreter: tc.interpreter } : {}), ...(tc.pkgRoot !== "." ? { cwd: tc.cwd } : {}) }); },
  };
}

/** The review turn guard's tests: the impacted tests of the applied files plus every applied test file (its runner from a mapped file with the same extension), at most TURN_MAX_CHECKS. */
const TURN_MAX_CHECKS = 6;
export function patchCheckRefs(ctx: RunContext, applied: string[], impacted: string[]): TestRef[] {
  const map = ctx.outputs().intake?.testmap as TestMap | undefined;
  const ext = (p: string): string => p.slice(p.lastIndexOf("."));
  const fromMap = map ? [...ctx.tests.impacted(map, applied.filter((f) => !isTestFile(f))), ...map.tests.filter((t) => impacted.includes(t.path) || applied.includes(t.path))] : [];
  const extra = applied.filter((f) => isTestFile(f)).filter((f) => !fromMap.some((t) => t.path === f)).flatMap((f): TestRef[] => { const r = map?.tests.find((t) => ext(t.path) === ext(f))?.runner ?? (map?.runners.length === 1 ? map.runners[0] : undefined); return r ? [{ runner: r, path: f }] : []; });
  const seen = new Set<string>();
  return [...extra, ...fromMap].filter((t) => !seen.has(t.path) && !!seen.add(t.path)).slice(0, TURN_MAX_CHECKS);
}
/** TG: reruns the tests of the review turn's edits (patchCheckRefs: the impacted tests of its paths plus its test files, capped) and takes the turn back when one
 * that passes without it fails with it. Runs quietly through verify's own runner. */
export async function reviewTurnGuard(ctx: RunContext, pre: DiffEntry[], wall: string[], signal: AbortSignal): Promise<TurnGuardRecord | null> {
  const quiet = Object.assign(Object.create(ctx) as RunContext, { emit: () => undefined });
  return guardReviewTurn(ctx.repoDir, ctx.baseSha!, pre, (paths) => patchCheckRefs(ctx, paths, impactedTests(ctx)), async (t) => {
    const tc = commandFor(t, ctx.repoDir, loadProjectApi(ctx.repoDir)), out: VerifyCheck[] = [];
    await runCheck(quiet, `turn:${t.runner}:${t.path}`, tc.cmd, tc.args, signal, out, { ...(tc.interpreter ? { interpreter: tc.interpreter } : {}), ...(tc.pkgRoot !== "." ? { cwd: tc.cwd } : {}), wall: new Set(wall) });
    const res = out[out.length - 1]?.result; return res === "fail" ? "fail" : res === "pass" || res === "flaky" ? "pass" : "not_run";
  });
}
/** THIN-WRAP (#712) T1 to T7: the independent proof, one review and at most one fix turn. `author` is the one author turn after the first session (null when no
 *  author session exists, as on --seal-existing): it is given the hand-back text and says whether the session was resumed. The caller owns the review closure
 *  and the closing read. No author turn is ever asked to write or repair the proof. */
export interface ThinProofDeps {
  scratch: SessionScratch | null /* the author's own directory; null when it had none (a request off the proof road, opencode) */; issue: string; cardLine: string | null; knownText: string | null; pathAppend?: string[]; limitS: number;
  fresh?: true; // the run may not reuse an earlier attempt's script: who wrote it is not recorded, so it never counts
  proofRounds: { exit: number | null; failed: number; seconds: number; base_seconds?: number }[];
  review: (tree: string, costTag?: string) => Promise<string[]>; mayHand: () => boolean;
  early?: EarlyReviewDeps; // REVIEW-BESIDE-PROOF: given only when the knob and the review are on; the first review's model call starts before T1
  author: ((found: string[], failing: string, text: string) => Promise<boolean>) | null; reply: () => string;
  /** REVIEW-ROUNDS: a follow-up review of what the last author turn changed; the findings to hand back (its DEFECT and UNMET findings plus the earlier ones it
   *  lists as still open), [] when none or when no model review read the tree before. extraRounds: how many such turns (reviewExtraRounds). */
  follow?: (tree: string) => Promise<string[]>; extraRounds?: number;
  rounds?: ReturnType<typeof reviewRounds>; // where an author turn waits for the next follow-up read (rounds_record.ts)
}
export interface ThinProofResult {
  proof_author: { status: "script" | "no script" | "not run"; reason?: string; reused_from?: string; outside?: true /* with reused_from: that attempt recorded that a separate session wrote it */; failed_here?: true /* with reused_from: a check of it fails on this tree, and that is the result: no other script may take its place */; reuse_failed?: string; iteration_ids: string[]; restored: string[]; created: string[]; rounds: number; undecided?: string[]; held?: string[] /* what holds the label: a reader is against the change and no second one agrees */; notes?: string[] /* the value ask, for the receipt */ };
  fix_turn: { undone: boolean; regressed?: string[]; paths: string[] } | null; still_open: string[] | null;
  review_rounds?: (RoundFact & { regressed?: string[] })[]; // REVIEW-ROUNDS: each extra author turn, in order (the facts rounds_record.ts keeps, one definition)
  review_discarded?: number; // REVIEW-BESIDE-PROOF: the early read was thrown away and the first review ran again in today's order
  scratch?: ScratchCleanup; // what was stopped and removed of the prover's own directory
}
/** REVIEW-BESIDE-PROOF (speed): the first review's prompt is the fixed text, the acceptance lines and the diff against base; nothing in it comes from the proof.
 *  So its model call (`read`) starts when the implementer ends and runs beside the prover; `use` records it at T3 exactly as the serial review would, and
 *  `discard` keeps only its cost. LOKI_E10_REVIEW_BESIDE_PROOF=0 gives the 11.197 order. */
export interface EarlyReviewDeps { read: (tree: string) => Promise<CrossReview | null>; use: (xr: CrossReview | null, tree: string) => string[]; discard: (xr: CrossReview | null) => void }
export const reviewBesideProofOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_REVIEW_BESIDE_PROOF"] ?? "").trim());
/** The early read is used only when the prover and Loki's own run left the repository as the read saw it: the tree is the same and nothing was put back
 *  (the reviewer reads the live checkout, so a read that overlapped a transient edit is never trusted). Pure. */
export const earlyReadUsable = (s: { tree0: string | null; tree: string | null; restored: string[]; created: string[]; runRestored: string[] }): boolean =>
  !!s.tree0 && s.tree === s.tree0 && s.restored.length === 0 && s.created.length === 0 && s.runRestored.length === 0;
/** The author turn left the tree Loki already measured: no file in the turn's diff and the same tree hash. Pure. */
export const sameTreeAsMeasured = (paths: readonly string[], before: string | null, after: string | null): boolean => paths.length === 0 && !!before && before === after;
/** A measurement that may stand for a second run of the same tree. A turn can change what git ignores (installed packages, a local database), so anything short of a whole pass is run again. */
export const passedWhole = (r: ProofRerun | null): boolean => !!r && r.exit === 0 && !r.refused && r.failed === 0 && !r.not_run && (r.checks ?? []).every((c) => c.ok);
export const thinNotRun = (reason: string): ThinProofResult => ({ proof_author: { status: "not run", reason, iteration_ids: [], restored: [], created: [], rounds: 0 }, fix_turn: null, still_open: null });
/** One run of Loki's own copy of the proof script on this tree, and on the base when it passes in full, with its events and its round on record. */
async function measureProof(ctx: RunContext, signal: AbortSignal, rounds: ThinProofDeps["proofRounds"], over?: ProofRerun /* the first run of this tree: only a run with more failing checks is recorded */): Promise<{ pr: ProofRerun | null; pb: ProofBase | null }> {
  const o = ctx.outputs();
  const entryMark = (pr: ProofRerun): Record<string, unknown> => { // fire marker only: entry checks held, failing, and a declined line in the kept script
    const e = entryChecks(pr.checks ?? []); let none = false; try { none = /^\s*# ENTRY none:/m.test(readFileSync(withheldFile(ctx.runDir, PROOF_SCRIPT), "utf8")); } catch { /* no kept script */ }
    return { entry: e.n, entry_failed: e.failed, ...(none ? { entry_none: true } : {}) };
  };
  sweepRunBytecode(ctx.repoDir, ctx.runDir, ctx.baseSha);
  const tidy = (): unknown => sweepRunBytecode(ctx.repoDir, ctx.runDir, ctx.baseSha, true); // what this run of the script wrote itself: gone, and its result stands
  const round = rounds.length, pr = await rerunProof(ctx.repoDir, ctx.runDir, signal), unseen = (s: { reason?: string }): string => proofWords(s.reason ?? ""); if (!pr) return { pr: null, pb: null };
  await gaugeProof(ctx.repoDir, ctx.runDir, ownBase(ctx), pr, labelAsks(ctx.provider, o.intake, o.plan, ctx.repoDir).asks, signal); // sets pr.gauges, which ruleStatus reads
  tidy();
  if (over && !(pr.failed > over.failed && !pr.not_run && !pr.refused && cachedRerun(ctx.repoDir, ctx.runDir)?.failed === pr.failed)) return { pr, pb: null }; // a run that was cut is not kept, so it is no result here either
  const pb = pr.exit === 0 && pr.failed === 0 ? await proofOnBase(ctx.repoDir, ctx.runDir, ownBase(ctx), pr, signal) : null;
  if (pb) ctx.emit("proof.base", "implement", { round: round + 1, available: pb.available, ...(pb.why ? { why: pb.why } : {}), seconds: pb.seconds, ...(pb.cached ? { cached: true } : {}), base_checks: pb.base_checks, base_proved: pb.base_proved, passing: pb.head_proved, also_pass_on_base: pb.same_total });
  rounds.push({ exit: pr.exit, failed: pr.failed, seconds: pr.seconds, ...(pb && !pb.cached ? { base_seconds: pb.seconds } : {}) }); { const la0 = labelAsks(ctx.provider, o.intake, o.plan, ctx.repoDir); ctx.emit("proof.rerun", "implement", { round: round + 1, exit: pr.exit, proved: pr.proved, failed: pr.failed, seconds: pr.seconds, ...(pr.not_run ? { not_run: pr.not_run, not_run_names: pr.not_run_names } : {}), ...(pr.restored?.length ? { restored: pr.restored } : {}), ...entryMark(pr), source: la0.source, statuses: ruleStatus(la0.asks, pr, proofBaseCapOn() ? pb : null, undefined, o.intake?.spec_sha256).map((s, i) => ({ line: s.line, status: s.status, checks: pr.lines[String(i + 1)]?.proved ?? 0, ...(s.reason ? { reason: unseen(s) } : {}) })) }); }
  return { pr, pb };
}
/** A continued run whose open items need no change in the code: no session builds or writes a proof. The stored proof script of the earlier attempt runs on this
 *  tree, and verify then runs the checks, the open one included. null: a check of the proof fails here, so it is the work of an ordinary build session, which
 *  is told only which lines of the request are not shown. A script that cannot start is written anew by the prover alone (sealExistingThin). */
async function checksOnly(ctx: RunContext, signal: AbortSignal, from: { dir: string; run_id: string; whole?: boolean /* the check of the whole pull request after a fix: what fails is its result, and the next start works on it */ }): Promise<StageResult | null> {
  if (baseMergeBriefBlock(ctx.outputs().intake)) return null; // git itself stopped on a conflict while intake merged the base: a session solves it
  const o = ctx.outputs(), rounds: ThinProofDeps["proofRounds"] = [], applied: StageResult = { status: "completed", data: { exit: "done", checks_only: true, impacted_tests: impactedTests(ctx), iteration_ids: [] } };
  const sd = createSessionScratch(ctx.runDir); process.once("exit", () => { if (existsSync(sd.dir)) writeExitCleanup(ctx.runDir, cleanupSessionScratch(sd)); });
  writeProofKit(sd.dir, labelAsks(ctx.provider, o.intake, o.plan, ctx.repoDir).asks);
  const reused = reusePriorProof(ctx.runDir, sd.dir), pr = reused && !signal.aborted ? (await measureProof(ctx, signal, rounds)).pr : null; cleanupSessionScratch(sd);
  if (!reused || reusedProofDidNotStart(pr)) return sealExistingThin(ctx, signal, applied);
  const failing = (pr!.checks ?? []).filter((c) => !c.ok);
  if (failing.length && !from.whole) { Object.assign(o.intake ?? {}, { task: (await import("../../commands/issues_run.ts")).failedCheckIsWork(ctx.runDir, String(o.intake?.task ?? ""), [...new Set(failing.map((c) => labelAsks(ctx.provider, o.intake, o.plan, ctx.repoDir).asks[Number(c.item) - 1] ?? "a part of the request with no line of its own"))], Object.values(pr!.lines).filter((l) => l.proved > 0 && l.failed === 0).length) }); return null; } // in place: every later reader of the request sees it
  const was = readReceiptJson(join(from.dir, "receipt.json")) as { proof?: { stands?: unknown } | null; not_proven?: unknown } | null;
  // the stored check stands in for a new outside session only when it was one, carried the change there, and still leaves nothing out of the change as it is now
  const outside = reused.outside === true && was?.proof?.stands === true && (await outsideGaps(ctx.repoDir, ctx.runDir, ownBase(ctx), pr!, String(o.intake?.task ?? ""), signal)) === "" && !signal.aborted;
  const held = readersHeld(was); // no session answers here, so what the readers left open stays open
  const change = checkedChange(was), built = buildReviewOf(readEvents(join(from.dir, "events.jsonl")).findLast((e) => e.type === "stage.completed" && e.stage === "implement")?.data, from.run_id);
  return { ...applied, data: { ...applied.data, proof_author: { status: "script", reused_from: reused.from, ...(outside ? { outside: true } : {}), ...(failing.length ? { failed_here: true } : {}), iteration_ids: [], restored: [], created: [], rounds: 0, ...(held.length ? { held } : {}) }, proof_rounds: rounds, ...(change ? { checked_change: { ...change, ...(built ? { build_review: built } : {}) } } : {}) } };
}
/** What the readers of the value ask left open, from a receipt. */
const readersHeld = (r: { not_proven?: unknown } | null): string[] => (Array.isArray(r?.not_proven) ? r.not_proven : []).filter((n): n is string => typeof n === "string" && n.startsWith(READERS_LEAD));
export async function thinProof(ctx: RunContext, signal: AbortSignal, d: ThinProofDeps): Promise<ThinProofResult> {
  const o = ctx.outputs();
  const itemsOf = (): string[] => proverAsks(ctx.provider, o.intake, o.plan, ctx.repoDir);
  if (d.scratch) rmSync(join(d.scratch.dir, PROOF_SCRIPT), { force: true }); // the proof Loki counts is the prover's: a script the author left never counts here
  dropWithheld(ctx.runDir, PROOF_SCRIPT);
  // The prover works in a directory of its own, which no turn of the author may read: its script, what it printed and what it tried stay out of the author's reach.
  const sd = createSessionScratch(ctx.runDir, PROVER_SCRATCH_RECORD);
  const atExit = (): void => { if (existsSync(sd.dir)) writeExitCleanup(ctx.runDir, cleanupSessionScratch(sd)); };
  process.once("exit", atExit);
  writeProofKit(sd.dir, itemsOf());
  if (d.scratch) for (const f of [SETUP_FILE, SETUP_FIX_FILE]) if (existsSync(join(d.scratch.dir, f))) copyFileSync(join(d.scratch.dir, f), join(sd.dir, f)); // what the repo card handed the author
  const measure = (): Promise<{ pr: ProofRerun | null; pb: ProofBase | null }> => measureProof(ctx, signal, d.proofRounds);
  const twice = new Set<string>(), flicker = new Map<string, ProofCheck>(); // the trees run a second time (never a third), and each check that did not say the same thing both times
  const handed = new Set<string>(); // each check that misread its own runner and was given to the prover: never given to anyone again in this run
  const keptProof = async (paths: readonly string[], before: string | null, last: ProofRerun | null): Promise<boolean> => { // true: the earlier result of this same tree stands, and no second run is made
    if (sweepRunBytecode(ctx.repoDir, ctx.runDir, ctx.baseSha).length) return false;
    const after = await worktreeTree(ctx.repoDir);
    if (!sameTreeAsMeasured(paths, before, after) || !last || !(passedWhole(last) || twice.has(after!))) return false;
    ctx.emit("proof.kept", "implement", { round: d.proofRounds.length, reason: "same tree", tree: after!.slice(0, 12) });
    return true;
  };
  const provers: string[] = [], transcripts = (): string[] => provers.flatMap((id) => transcriptsOf(readSessionId(ctx.repoDir, id)));
  const toAuthor = async (found: string[], failing: string, text: string): Promise<boolean> => {
    const reopen = closeToSessions([sd.dir]), back = setAside(transcripts(), withheldPath(ctx.runDir, "sessions"));
    try {
      return await d.author!(found, failing, text);
    } finally {
      back();
      reopen();
    }
  };
  const base = { issue: d.issue, cardLine: d.cardLine, knownText: d.knownText, hasAuthor: d.author !== null, scratch: sd, ...(d.pathAppend?.length ? { pathAppend: d.pathAppend } : {}), limitS: d.limitS, signal };
  const ids: string[] = [], restored: string[] = [], created: string[] = [], note = (r: ProofAuthorRun): void => { ids.push(r.iterationId); provers.push(r.iterationId); restored.push(...r.restored); created.push(...r.created); };
  // REVIEW-BESIDE-PROOF: the first review's model call starts now, on the tree the implementer left; it is always settled before this function returns
  sweepRunBytecode(ctx.repoDir, ctx.runDir, ctx.baseSha);
  const tree0 = d.early && !signal.aborted ? await worktreeTree(ctx.repoDir) : null, early = tree0 ? d.early!.read(tree0).catch(() => null) : null;
  let discarded = 0;
  try {
  // T1: a fresh prover session; it never sees the author's reply and anything it changes in the repository is put back
  // CONTINUE-FIX: a fix run runs the previous attempt's proof script (its recorded hash checked) in place of a new prover session; one that cannot start falls back
  let reused = d.fresh ? null : reusePriorProof(ctx.runDir, sd.dir), reuseFailed: string | null = null, pr1: ProofRerun | null = null, pb1: ProofBase | null = null;
  if (reused && !signal.aborted) { ({ pr: pr1, pb: pb1 } = await measure()); if (reusedProofDidNotStart(pr1)) { rmSync(join(sd.dir, PROOF_SCRIPT), { force: true }); dropWithheld(ctx.runDir, PROOF_SCRIPT); reuseFailed = reused.from; reused = null; pr1 = null; pb1 = null; } }
  const reports = reportNote(readUnderstand(ctx.runDir)?.answer?.acceptance);
  const specProof = ctx.outputs().intake?.spec_sha256
    ? "For a specification, use a distinct command for each criterion. " + SPEC_EXAMPLE_CHECK + " Add boundary cases in their own steps."
    : "";
  const pa1: ProofAuthorRun | null = reused ? null : await runProofAuthor(ctx, { ...base, extra: [specProof, reports].filter(Boolean).join("\n\n") }); if (pa1) note(pa1); let rounds = pa1 ? 1 : 0;
  // T2: Loki keeps its own copy of the prover's script and runs it; the base comparison when it passes in full
  let independent = !!pa1?.script && !signal.aborted && keepProofScript(sd.dir, ctx.runDir);
  if (independent) ({ pr: pr1, pb: pb1 } = await measure());
  // T2b: share one recovery turn between a missing deliverable and a check that could not start.
  // Only a completed independent session may repair an omission. A failed check is never an omission.
  let last1: ProofAuthorRun | null = pa1, pa1b: ProofAuthorRun | null = null;
  const cleanFinish = ({ session: { exit, killed, markers }, restored, created }: ProofAuthorRun): boolean =>
    exit === 0 && !killed && markers.finishLine === "done" && markers.specConflict === null && markers.alreadyDone === null &&
    !restored.length && !created.length;
  const missing = !!pa1?.missing && cleanFinish(pa1);
  if (pa1 && (missing || pr1?.not_run) && !signal.aborted) {
    if (!missing) try { copyFileSync(withheldFile(ctx.runDir, PROOF_SCRIPT), join(sd.dir, PROOF_SCRIPT)); } catch { /* the prover rewrites it */ }
    pa1b = await runProofAuthor(ctx, { ...base, extra: missing ? specProof : notRunBrief(pr1!), recoverMissing: missing, prior: { opts: pa1.opts, session: pa1.session }, suffix: "-rn" });
    if (pa1b.ran) {
      note(pa1b); rounds++; last1 = pa1b;
      if (!signal.aborted && pa1b.script && (!missing || cleanFinish(pa1b)) && keepProofScript(sd.dir, ctx.runDir)) {
        independent = true;
        ({ pr: pr1, pb: pb1 } = await measure());
      }
    }
  }
  // T2c: a failed check is measured once more on the same tree, and the worse of the two runs is the tree's result
  // cachedRerun: the first run finished and is this tree's kept result. A run that was cut has none to put back, and a second run that passes would stand alone.
  const measured = pr1 && !pr1.refused && !pr1.not_run && !signal.aborted && (pr1.checks ?? []).some((c) => !c.ok) && cachedRerun(ctx.repoDir, ctx.runDir) ? await worktreeTree(ctx.repoDir) : null;
  let bothRan = false, standingAt = 0, standing: string | null = null; // standing: the kept record of a tree that was run twice
  const touched: string[] = [], putBack = (): void => { if (standing !== null && standingAt === bytecodeRemovals(ctx.runDir) /* never a run made before a removal */) writeFileSync(withheldPath(ctx.runDir, "proof-rerun.json"), standing, { mode: 0o600 }); }; // an undone turn leaves the tree that was run twice: its result stands, seal makes no third run
  if (pr1 && measured && !twice.has(measured)) {
    twice.add(measured);
    const kept = withheldPath(ctx.runDir, "proof-rerun.json"), records = join(ctx.runDir, CHECK_RECORDS_FILE);
    const read = (f: string): string | null => existsSync(f) ? readFileSync(f, "utf8") : null;
    const keptWas = read(kept), recordsWas = read(records);
    const again = (await measureProof(ctx, signal, d.proofRounds, pr1)).pr;
    const result = again && !again.refused && !again.not_run && !signal.aborted && read(kept) !== keptWas ? again : null; // kept: it finished
    const worse = !!result && result.failed > pr1.failed;
    const differ = new Set(result ? flickerChecks(pr1.checks, result.checks) : []);
    for (const c of [...(pr1.checks ?? []), ...(result?.checks ?? [])]) if (!c.ok && differ.has(`${c.item}: ${c.what}`)) flicker.set(`${c.item}: ${c.what}`, c);
    // the kept record is the first run again, with the variables its test files were given
    if (!worse && keptWas !== null) writeFileSync(kept, keptWas, { mode: 0o600 });
    // a test file one run passed and the other did not is no result: verify runs it itself
    const stands = !result ? recordsWas : flicker.size ? (read(records) ?? "").split("\n").filter((l) => !l.includes('"by":"proof"')).join("\n") : null;
    if (stands !== null) writeFileSync(records, stands, { mode: 0o600 });
    else if (!result) rmSync(records, { force: true });
    if (result) ctx.emit("proof.kept", "implement", { round: d.proofRounds.length, reason: "worse of two runs", flicker: flicker.size, items: [...new Set([...flicker.values()].map((c) => Number(c.item)))] });
    touched.push(...(pr1.restored ?? []), ...(again?.restored ?? []));
    const other = worse ? pr1 : result;
    if (worse) pr1 = result!;
    // "failed both times" is said only when it is true of every line the builder hears: a run that stopped early may not have reached one
    bothRan = !!other && (pr1.checks ?? []).every((c) => c.ok || flicker.has(`${c.item}: ${c.what}`) || (other.checks ?? []).some((x) => !x.ok && x.item === c.item && x.what === c.what));
    standing = read(kept); standingAt = bytecodeRemovals(ctx.runDir);
  }
  const steady = (checks: ProofCheck[]): ProofCheck[] => steadyChecks(checks, flicker);
  // T3: the first review, whether or not the proof passed. Beside the proof: the early read is recorded here, so review.early still follows proof.rerun round 1;
  // when the prover or Loki's run touched the repository, or the tree moved, it is thrown away (its cost kept) and the review runs again in today's order.
  sweepRunBytecode(ctx.repoDir, ctx.runDir, ctx.baseSha);
  const tree = await worktreeTree(ctx.repoDir); let found: string[];
  if (early) {
    const xr = await early;
    if (!signal.aborted && earlyReadUsable({ tree0, tree, restored: [...(pa1?.restored ?? []), ...(pa1b?.restored ?? [])], created: [...(pa1?.created ?? []), ...(pa1b?.created ?? [])], runRestored: [...(pr1?.restored ?? []), ...touched] })) found = d.early!.use(xr, tree0!);
    else { d.early!.discard(xr); discarded = 1; found = tree && !signal.aborted ? await d.review(tree, "-2") : []; }
  } else found = tree && !signal.aborted ? await d.review(tree) : [];
  // T4: what the author hears: the review findings (while they may be handed back) and the text of each line the proof does not show. A line with no check, and a line whose every
  // passing check also passes on base, go to the prover (T7), never to the author.
  const handFound = d.mayHand() ? found : [], failing = pr1?.not_run ? "" : linesNotShown(steady(pr1?.checks ?? []), itemsOf(), bothRan), text = d.author ? thinHandBack(handFound, failing, !!pr1 && existsSync(withheldFile(ctx.runDir, PROOF_SCRIPT))) : "";
  // T5: the one author turn after the first session; T6: Loki's copy again, and the turn is undone when a check that passed before it fails after it
  let fix: ThinProofResult["fix_turn"] = null, stillOpen: string[] | null = null, pr2: ProofRerun | null = null, pb2: ProofBase | null = null, wrong: string[] = [];
  const revRounds: NonNullable<ThinProofResult["review_rounds"]> = []; // filled as each turn's facts are written; the last one after the closing read, which the stage runs when this has returned
  let stale = false; // a second run that gave no result: the last result held is then of an older tree and is never kept for this one
  if (text && d.author && !signal.aborted) {
    const pre = snapshotDiff(ctx.repoDir, ctx.baseSha); noteBuilt(ctx.runDir, ctx.repoDir, ctx.baseSha);
    if (await toAuthor(handFound, failing, text)) {
      const paths = turnChangedPaths(pre, snapshotDiff(ctx.repoDir, ctx.baseSha)); wrong = checkWrongLines(d.reply());
      if (pr1 && !signal.aborted && existsSync(withheldFile(ctx.runDir, PROOF_SCRIPT)) && !(await keptProof(paths, tree, pr1))) { ({ pr: pr2, pb: pb2 } = await measure()); stale = !pr2; } // Loki's own copy, never one from a directory a session works in
      const regressed = pr1 && pr2 ? regressedChecks(pr1.checks, pr2.checks).filter((k) => !flicker.has(k)) : [];
      if (regressed.length) { try { restoreTurnPaths(ctx.repoDir, ctx.baseSha, pre, paths); } catch { /* the closing read then reads what is left */ } putBack(); fix = { undone: true, regressed, paths }; stillOpen = handFound.map((f) => f.slice(0, 300)); }
      else fix = { undone: false, paths };
      d.rounds?.turn({ raised: handFound, declined: declinedLines(d.reply()).size, paths, kept: !fix.undone });
    }
  }
  // T6b REVIEW-ROUNDS (FireLater#102: two concrete reviewer findings were still open after the one fix turn, and the user was told to run loki start again):
  // while the follow-up review of the last author turn still names findings, up to extraRounds more author turns, each measured and undone like T6 when a
  // check that passed before it fails after it. Bounded by noProgressRounds() reads without fewer findings, the count, and the run's own room (an author turn that cannot resume ends it).
  let best = handFound.length, still = 0;
  for (let k = 0; k < (d.extraRounds ?? 0) && d.follow && d.author && fix && !fix.undone && !signal.aborted && ctx.overCap?.() !== true; k++) {
    const t = await worktreeTree(ctx.repoDir); if (!t || signal.aborted) break;
    const again = await d.follow(t); if (!again.length || signal.aborted || ctx.overCap?.() === true) break; // the follow-up read itself costs: check the cap again before the author turn
    if (again.length < best) { best = again.length; still = 0; } else if (++still >= noProgressRounds()) break;
    const before = pr2 ?? pr1, text = thinHandBack(again, "", !!before && existsSync(withheldFile(ctx.runDir, PROOF_SCRIPT))), pre = snapshotDiff(ctx.repoDir, ctx.baseSha);
    if (!text || !(await toAuthor(again, "", text))) break;
    const paths = turnChangedPaths(pre, snapshotDiff(ctx.repoDir, ctx.baseSha)); wrong = [...wrong, ...checkWrongLines(d.reply())];
    let prN: ProofRerun | null = null, pbN: ProofBase | null = null;
    if (before && !signal.aborted && existsSync(withheldFile(ctx.runDir, PROOF_SCRIPT)) && !(await keptProof(paths, t, stale ? null : before))) { ({ pr: prN, pb: pbN } = await measure()); stale = !prN; }
    const regressed = before && prN ? regressedChecks(before.checks, prN.checks).filter((k) => !flicker.has(k)) : [];
    if (regressed.length) { try { restoreTurnPaths(ctx.repoDir, ctx.baseSha, pre, paths); } catch { /* the closing read then reads what is left */ } putBack(); d.rounds?.turn({ raised: again, declined: declinedLines(d.reply()).size, paths, kept: false, recorded: (f) => revRounds.push({ ...f, regressed }) }); stillOpen = again.map((f) => f.slice(0, 300)); break; }
    d.rounds?.turn({ raised: again, declined: declinedLines(d.reply()).size, paths, kept: true, recorded: (f) => revRounds.push(f) }); fix = { undone: false, paths: [...new Set([...fix.paths, ...paths])] };
    if (prN) { pr2 = prN; pb2 = pbN; }
  }
  // T7 VALUE ASK, one loop, here because the prover's session and its scratch still exist. Loki picks calls that tell the change from what the proof leaves open, readers that never saw the change say what
  // each must give, and an agreed answer is one more step of the script. What no call reaches goes to the prover's session (resumed, never a new one while it has one). It ends when nothing is left, when the
  // prover adds nothing, after noProgressRounds() rounds in a row that closed nothing, or at an answer against the change: that is no fix turn for anyone here.
  const kept = withheldFile(ctx.runDir, PROOF_SCRIPT), read = (f: string): string => { try { return readFileSync(f, "utf8"); } catch { return ""; } }, inScratch = (): string => JSON.stringify([PROOF_SCRIPT, PROBE_SCRIPT].map((f) => read(join(sd.dir, f))));
  const known: ProductCall[] = [], asked: AskedCall[] = [], notes: string[] = [], lost: string[] = [];
  let last: ProofRerun | null = pr2 ?? pr1, lastBase = pr2 ? pb2 : pb1, lines = valueParts(read(kept)).lines, told = valueSteps([]), alike: string[] = [], tried = 0, best7 = Infinity, open7 = Infinity, still7 = 0, turns = 0, first = true;
  const keep = (author: string): boolean => { // the author's text with every step of Loki's after it: a turn of the prover drops none
    const whole = withValueSteps(author, lines); writeFileSync(join(sd.dir, PROOF_SCRIPT), whole ?? author, { mode: 0o700 }); const done = keepProofScript(sd.dir, ctx.runDir);
    if (lines.length && (whole === null || !done)) lost.push(`${READERS_LEAD}Loki could not put ${lines.length} step(s) of its own after the proof script`);
    return done;
  };
  const ownWork = !reused || reused.outside === true, valued = ownWork && ownProofOn() && holdsProduct(ctx); // readers add to a check from outside, never to one whose author nobody knows
  while (last && !fix?.undone && !signal.aborted && ctx.overCap?.() !== true) {
    sweepRunBytecode(ctx.repoDir, ctx.runDir, ctx.baseSha);
    const asks = itemsOf(), passes = !last.refused && last.exit === 0 && last.failed === 0, left = passes ? await outsideGaps(ctx.repoDir, ctx.runDir, ownBase(ctx), last, d.issue, signal) : "";
    if (passes && valued && !flicker.size && !signal.aborted) {
      const t = await tellingCalls(ctx.repoDir, ctx.runDir, ownBase(ctx), last, d.issue, known, left, signal), ask = still7 < noProgressRounds(); if (ask) known.push(...t.calls); tried = Math.max(tried, t.tried);
      alike = [...new Set(t.left.filter((x) => x.kind === "neighbour").map((x) => x.name))];
      const closed = t.left.length < open7; open7 = Math.min(open7, t.left.length); // a step that closes nothing is no progress: the calls of a probe have no end
      if (ask && (t.calls.length || first) && !signal.aborted) {
        const reopen = closeToSessions([sd.dir, ...(d.scratch ? [d.scratch.dir] : []), ...transcriptFolders(ctx.repoDir)]), back = setAside(transcripts(), withheldPath(ctx.runDir, "sessions")); // every session that saw the change left files: a reader opens none of them
        const va = await runValueAsk(ctx, { issue: d.issue, lines: asks, baseSha: ownBase(ctx), own: first, signal }, t.calls).finally(() => { back(); reopen(); });
        ids.push(...va.iterationIds); provers.push(...va.iterationIds); notes.push(...va.notes, ...(first ? va.left.map((l) => `value ask: no reader found a call for the line: ${l}`) : [])); first = false;
        asked.push(...va.asked); known.push(...va.asked.map((a) => a.call)); told = valueSteps(asked);
        const more = told.steps.map(valueLine).filter((l) => !lines.includes(l));
        if (more.length) { lines = [...lines, ...more]; if (keep(valueParts(read(kept)).author)) ({ pr: last, pb: lastBase } = await measure()); }
        if (!last || told.held.length || lost.length || told.steps.some((s) => !s.agrees)) break;
        if (more.length || t.calls.length) { still7 = more.length && closed ? 0 : still7 + 1; continue; }
      }
    }
    const noCheck = asks.flatMap((l, i) => { const e = last!.lines[String(i + 1)]; return optionalAsk(l) || (e && e.proved + e.failed + (e.not_run ?? 0) > 0 /* a step that could not run is a check of its line: the prover was told once already (T2b) */) ? [] : [i + 1]; });
    const facts = baseFacts(asks, last, lastBase), lastFailing = (last.checks ?? []).filter((c) => !c.ok && !c.what.startsWith(VALUE_STEP)); // the prover never hears what the readers want
    const fault = last.refused ? `Loki did not run your script: ${last.refused}.` : last.exit !== 0 && !(last.checks ?? []).some((c) => !c.ok) ? `Your script did not pass when Loki ran it (exit ${last.exit === null ? "none, it did not finish in time" : last.exit}) and no check failed. The end of its output:\n${last.tail.slice(-2000)}` : "";
    const misread = selfSaidText(lastFailing, flicker, handed), close = alike.filter((n) => !told.undecided.includes(n)), changed = turns === 0 ? fix : null;
    if (!(changed && (changed.paths.length > 0 || wrong.length > 0 || lastFailing.length > 0)) && !noCheck.length && !facts.length && !fault && !flicker.size && !misread && !left && !close.length) break; // nothing new for the prover
    const open = noCheck.length + facts.length + (fault ? 1 : 0) + (misread ? 1 : 0) + left.split("\n").filter(Boolean).length + close.length;
    if (open < best7) { best7 = open; still7 = 0; } else if (++still7 >= noProgressRounds()) break;
    const extra = [
      changed && changed.paths.length ? `After your script ran, the author changed: ${changed.paths.slice(0, 30).join(", ")}.` : "",
      changed && wrong.length ? `The author says these checks are wrong against the issue:\n${wrong.join("\n")}` : "",
      steady(lastFailing).length ? thinFailingText(steady(lastFailing)).replace(/\n\nEnd with the same finish line as before\.$/, "") : "",
      misread,
      flicker.size ? `These checks failed in one of two runs Loki made of your script on the same code, so they do not say the same thing each time. Make each one say the same thing every time: check what its line asks and nothing wider. Do not add a retry and do not weaken what it checks.\n\n${thinFailingText([...flicker.values()]).replace(/\n\nEnd with the same finish line as before\.$/, "")}` : "",
      noCheck.length ? `These acceptance items have no check in your script: ${noCheck.join(", ")}. Give each at least one real check of the product.` : "",
      left, ...facts, fault,
      close.length ? `No check of yours and no call in ${PROBE_SCRIPT} tells the program from one that ${close.join(", or from one that ")}. Add to ${PROBE_SCRIPT} calls with inputs for which the two give different results, and state no expected value.` : "",
    ].filter(Boolean).join("\n\n");
    try { writeFileSync(join(sd.dir, PROOF_SCRIPT), valueParts(read(kept)).author, { mode: 0o700 }); } catch { /* the prover rewrites it */ } // Loki's own copy, for a script that was reused too, without the readers' steps
    const was = inScratch(), pa2 = await runProofAuthor(ctx, { ...base, extra: last1 ? extra : [extra, reports].filter(Boolean).join("\n\n"), ...(last1 ? { prior: { opts: last1.opts, session: last1.session }, suffix: turns === 0 ? "-r" : `-r${turns + 1}` } : {}) }); // a reused script has no prover session to resume: a new one, given what Loki found
    if (!pa2.ran) break;
    note(pa2); rounds++; turns++; last1 = pa2;
    const same = inScratch() === was;
    if (signal.aborted || !pa2.script || !keep(valueParts(read(join(sd.dir, PROOF_SCRIPT))).author)) break;
    // the same script on the same tree, with a check that gave two results: a third run could pass by luck, so the kept result stands
    if (flicker.size && cachedRerun(ctx.repoDir, ctx.runDir)) { ctx.emit("proof.kept", "implement", { round: d.proofRounds.length, reason: "same tree" }); break; }
    ({ pr: last, pb: lastBase } = await measure());
    if (same || flicker.size || lost.length) break;
  }
  if (alike.length && tried) notes.push(`value ask: ${tried} call${tried === 1 ? " was" : "s were"} tried, and no answer to one tells this change from one that ${alike.join(", or from one that ")}`);
  const was = reused ? readReceiptJson(join(dirname(ctx.runDir), reused.from, "receipt.json")) as { tree?: unknown; not_proven?: unknown } | null : null; // the same change as the earlier attempt's: what its readers left open is not asked away
  const held = [...new Set([...told.held.map((h) => READERS_LEAD + h), ...lost, ...(was && was.tree === await worktreeTree(ctx.repoDir) ? readersHeld(was) : [])])]; notes.push(...told.notes.map((n) => `value ask: ${n}`));
  if (reused ? reused.outside : independent) noteProverScript(ctx.runDir);
  return { proof_author: { status: reused || independent ? "script" : "no script", ...(reused ? { reused_from: reused.from, ...(reused.outside ? { outside: true as const } : {}) } : {}), ...(reuseFailed ? { reuse_failed: reuseFailed } : {}), iteration_ids: ids, restored: [...new Set(restored)], created: [...new Set(created)], rounds, ...(told.undecided.length ? { undecided: told.undecided } : {}), ...(held.length ? { held } : {}), ...(notes.length ? { notes: [...new Set(notes)] } : {}) }, fix_turn: fix, still_open: stillOpen, review_rounds: revRounds, ...(discarded ? { review_discarded: discarded } : {}), scratch: cleanupSessionScratch(sd) };
  } finally {
    if (early) await early;
    if (existsSync(sd.dir)) cleanupSessionScratch(sd);
    process.off("exit", atExit);
    try { const into = withheldPath(ctx.runDir, "sessions"); setAside(transcripts(), into); if (existsSync(into)) maskFilesIn(into); } catch { /* no transcript is left where it was: setAside removes what it cannot move */ }
  }
}

/** The commit the run's own change is read against, as the seal reads it: with its target merged in, what the target brought is not the run's, so no session is asked to prove it. */
const ownBase = (ctx: RunContext): string => readAgainst(ctx, mergedIn(ctx.repoDir, ctx.baseSha, () => resultTree(ctx.repoDir), ctx.outputs().intake)).baseSha;
/** Whether the change holds product code. */
function holdsProduct(ctx: RunContext): boolean {
  let files: string[]; try { files = changedFiles(ctx.repoDir, ownBase(ctx), installOwned(ctx.repoDir, ctx.outputs().intake?.install_created)); } catch { return true; } // a change nobody could list is not one without code
  return files.some((f) => !isTestSidePath(f) && holdsCode(f));
}
/** OUTSIDE CHECK: true when a check written by a session that did not write the change is still missing and can be had. A run reads VERIFIED only on such a
 *  check, so every road that is not the thin one asks here. False when Loki runs no proof of its own, when the Wall left files, and when the change
 *  holds no product code (a deleted file counts as code), so not for a run that only merged its target in. The prove stage's scripts are no reason to skip it: nobody measures which branches they enter, so alone they never count. */
export function outsideDue(ctx: RunContext): boolean {
  const o = ctx.outputs();
  if (!proofRerunOn() || !ownProofOn() || (Array.isArray(o.wall?.files) && o.wall.files.length > 0)) return false;
  return holdsProduct(ctx);
}
/** The one way a road that is not thin starts that session: thinProof with a script of its own (`fresh`) and no review, which these roads have run or leave to the seal. */
const outsideProof = (ctx: RunContext, signal: AbortSignal, d: Pick<ThinProofDeps, "scratch" | "cardLine" | "knownText" | "pathAppend" | "proofRounds" | "author" | "reply">): Promise<ThinProofResult> =>
  thinProof(ctx, signal, { ...d, fresh: true, issue: (ctx.outputs().intake?.task as string | undefined) ?? "", limitS: implementStage.limitS, review: async () => [], mayHand: () => false });
/** The outside session for a run whose implement stage has ended with none: a Wall written beside the build that left no file, or an extra attempt that won over
 *  a first one that gave no script. No author turn is left there, so what the script finds is a hold and is handed to nobody. `rounds`: the proof runs so far. */
export async function outsideLate(ctx: RunContext, signal: AbortSignal, impl: Record<string, unknown>): Promise<Record<string, unknown>> {
  const rounds = [...((impl.proof_rounds as ThinProofDeps["proofRounds"] | undefined) ?? [])], card = envCard(ctx);
  const rec = await outsideProof(ctx, signal, { scratch: null, cardLine: card?.line ?? null, knownText: null, ...(card?.pathAppend.length ? { pathAppend: card.pathAppend } : {}), proofRounds: rounds, author: null, reply: () => "" });
  return { ...impl, proof_author: rec.proof_author, ...(rounds.length ? { proof_rounds: rounds } : {}), iteration_ids: [...((impl.iteration_ids as string[] | undefined) ?? []), ...rec.proof_author.iteration_ids] };
}
/** THIN-WRAP part 4 (#712): --seal-existing on an issue run (intake gives source "issue" only for an issue reference) goes through the same prover and review
 *  as a session run, so a sealed patch is measured the way a Loki change is. No author session exists, so nothing is handed back (T4 to T6 never run) and the
 *  findings reach the receipt only. Off the route the result is applyExternalPatch's, byte for byte. */
export async function sealExistingThin(ctx: RunContext, signal: AbortSignal, applied: StageResult): Promise<StageResult> {
  const o = ctx.outputs(), task = (o.intake?.task as string | undefined) ?? "", plan = (o.plan?.plan as string | undefined) ?? null, dev = roleModel("dev");
  if (!thinRoute(ctx.provider, o.intake?.source, statedLineCount(o.intake, o.plan), plan, dev ?? ctx.model) || !proofRerunOn() || signal.aborted) return applied;
  let scratch: SessionScratch; try { scratch = createSessionScratch(ctx.runDir); } catch { return applied; }
  { const sc = scratch, rd = ctx.runDir; process.once("exit", () => { if (existsSync(sc.dir)) writeExitCleanup(rd, cleanupSessionScratch(sc)); }); }
  writeProofKit(scratch.dir, labelAsks(ctx.provider, o.intake, o.plan, ctx.repoDir).asks); // the same kit the session path writes
  const known = repoCardBrief(ctx.repoDir, scratch.dir, process.env, null), card = envCard(ctx);
  let lastRead: { level: string; findings: number; tree: string; read: ReviewRead } | null = null; const cost: string[] = [], disclosed: string[] = [], discardedCosts: string[] = [], thinDefects: Defect[] = readLedger(ctx.runDir);
  const record = (xr: CrossReview | null, tree: string, beside = false): string[] => {
    cost.push(...readCosts(xr));
    const found = handBackReasons(xr), soft = disclosureLines(xr).length, raw = rawFindings(xr); ctx.emit("review.early", "implement", { level: xr?.level ?? "not_run", findings: raw, handed: found.length, soft, ...reviewUsd(ctx.repoDir, xr), ...(beside ? { beside: true } : {}) });
    if (modelReviewRan(xr)) { lastRead = { level: xr!.level, findings: raw, tree, read: readOf(xr!) }; addDisclosed(disclosed, xr); thinDefects.splice(0, thinDefects.length, ...mergeDefects(thinDefects, xr!.defects ?? [], true)); saveLedger(ctx.runDir, thinDefects); }
    return found;
  };
  const review = async (tree: string, costTag = ""): Promise<string[]> => record(await crossReview(ctx, "VERIFIED", tree, signal, true, undefined, costTag), tree);
  const early: EarlyReviewDeps | undefined = reviewBesideProofOn() ? { read: (tree) => crossReview(ctx, "VERIFIED", tree, signal, true), use: (xr, tree) => record(xr, tree, true), discard: (xr) => discardRead(ctx, xr, discardedCosts) } : undefined;
  const proofRounds: ThinProofDeps["proofRounds"] = [];
  const rec = await thinProof(ctx, signal, { scratch, issue: task, cardLine: card?.line ?? null, knownText: known?.text ?? null, ...(card?.pathAppend.length ? { pathAppend: card.pathAppend } : {}), limitS: implementStage.limitS, proofRounds, review, ...(early ? { early } : {}), mayHand: () => false, author: null, reply: () => "" });
  const endTree = (await worktreeTree(ctx.repoDir)) ?? "", read = lastRead as { level: string; findings: number; tree: string; read: ReviewRead } | null;
  const reviewState = read ? { level: read.level, findings: read.findings, follow: false, still_open: [], changed_unread: !!endTree && endTree !== read.tree, tree: read.tree, read: read.read, disclosed, ...(thinDefects.length ? { defects: thinDefects } : {}) } : null;
  const scratchRec = bothCleanups(cleanupSessionScratch(scratch), rec.scratch ?? null)!, data = (applied.data ?? {}) as Record<string, unknown>;
  return { ...applied, data: { ...data, thin: true, proof_author: rec.proof_author, ...(rec.review_discarded ? { review_discarded: rec.review_discarded } : {}), ...(proofRounds.length ? { proof_rounds: proofRounds } : {}), ...(reviewState ? { review_state: reviewState } : {}), ...(scratchRec.stopped.length || scratchRec.left.length || !scratchRec.removed ? { scratch_cleanup: scratchRec } : {}), iteration_ids: [...((data.iteration_ids as string[] | undefined) ?? []), ...rec.proof_author.iteration_ids, ...discardedCosts, ...cost] } };
}

/** review_state.disclosed: every LIMIT and INFO note a flag read left out of the hand-back, over all model reads of the run, de-duplicated, at most 10 finished lines. */
const addDisclosed = (into: string[], xr: CrossReview | null | undefined): void => { for (const l of disclosureLines(xr)) if (into.length < 10 && !into.includes(l)) into.push(l); };

export const implementStage: Stage = {
  name: "implement",
  targetS: 180,
  limitS: 480,

  async run(ctx: RunContext, signal: AbortSignal): Promise<StageResult> {
    rmSync(join(ctx.repoDir, ".loki", "supply-declared.json"), { force: true }); // T10 B3: never judge this run by a stale declaration
    if (ctx.externalPatch) { const applied = applyExternalPatch(ctx, ctx.externalPatch); if (applied.status === "completed" && applied.data?.exit === "external") { try { const files = safeGit(ctx.repoDir, ["apply", "--numstat", "-z", ctx.externalPatch]).split("\0").map((l) => l.split("\t").pop() ?? "").filter(Boolean), pd = await patchDepsInstall(ctx, files, signal); if (pd.length) applied.data = { ...applied.data, patch_install: pd }; } catch { /* the patch's files could not be listed: nothing more is installed */ } } return applied.status === "completed" && applied.data?.exit === "external" ? sealExistingThin(ctx, signal, applied) : applied; } // THIN-WRAP part 4: an applied patch on the thin route gets the same prover and review
    const only = await import("../../commands/issues_run.ts").then((m) => m.continuedWork(ctx.runDir)).catch(() => null);
    if (only?.checks_only) { const r = await checksOnly(ctx, signal, only); if (r) return r; }
    const prior = ctx.outputs();
    const task = (prior.intake?.task as string | undefined) ?? "";
    const decide = prior.intake?.decide as { summary: string; choices: string[] } | undefined, decideSnap = decide ? decideSnapshot(ctx.repoDir, ctx.baseSha) : null; // #746 Let Loki decide: the tree it starts from
    const plan = (prior.plan?.plan as string | undefined) ?? null;
    const impacted = impactedTests(ctx);
    const readOnly = (prior.wall?.readOnlyFiles as ReadOnlyFile[] | undefined) ?? [];
    const devPin = roleModel("dev"), planPin = roleModel("plan"); // ROLE-MODELS: a dev pin is exact; unset, nothing changes
    const startModel = buildModelNow(ctx); // the model policy's (runner/router/policy.ts)
    const bc = briefCtx(ctx, startModel);

    // CH-03: resume plan's session on the same model. Wall, verify and seal never join the chain. planChain owns eligibility; `!plan` here only keeps plan_chain out of the data when plan was skipped.
    const chain = !plan ? null : devPin || planPin ? planChain(ctx, resolveClaudeModel(startModel), resolveClaudeModel(planPin ?? fastTierModel(process.env))) : planChain(ctx, startModel, fastTierModel(process.env)); // ROLE-MODELS: the plan session ran on the plan role, so the chain compares resolved ids
    const own = interruptedSession(ctx, `${ctx.runId}-impl`); // a rerun continues its own killed session before any plan link
    const ownId = own && "id" in own ? own.id : undefined;
    const resumeId = ownId ?? (chain && "id" in chain ? chain.id : undefined);
    let planChainMode: string | undefined = ownId ? "resumed (interrupted session)" : chain ? (resumeId ? "resumed" : `fresh (${(chain as { why: string }).why})`) : undefined;
    let sessionResume: string | undefined = own ? (ownId ? "resumed" : `fresh (${(own as { why: string }).why})`) : undefined;
    const issue = issueRunBrief(ctx.provider, prior.intake?.source); // candidate 1: issue-run rules, block, lines and card; a text goal and opencode keep today's brief
    let scratch: SessionScratch | null = null; try { scratch = issue ? createSessionScratch(ctx.runDir) : null; } catch { scratch = null; } // Q1 RUN-SCRATCH: the session's own short scratch directory; any error means none
    if (scratch) { const sc = scratch, rd = ctx.runDir; process.once("exit", () => { if (existsSync(sc.dir)) writeExitCleanup(rd, cleanupSessionScratch(sc)); }); } // safety net: an aborted stage still leaves nothing running or on disk
    const attemptsNamed = (process.env.LOKI_E10_ATTEMPT_MODELS ?? "").trim() !== "", firstAttemptModel = attemptsK(startModel) > 0 && (!devPin || attemptsNamed) ? attemptModels()[0] : undefined; // ROLE-MODELS: under a dev pin only an explicit LOKI_E10_ATTEMPT_MODELS list (the narrower setting) names attempt 1, never the cascade default // LOKI_E10_ATTEMPT_MODELS entry 1: the first of the best-of-N attempts
    const implModel = firstAttemptModel ?? startModel; // the model the first session runs on
    const thin = thinRoute(ctx.provider, prior.intake?.source, statedLineCount(prior.intake, prior.plan), plan, implModel) && scratch !== null && proofRerunOn(); // THIN-WRAP (#712): LOKI_E10_THIN_WRAP=0 restores the 11.185.0 route
    const lessons = thin ? "" : lessonsForBrief(ctx.repoDir, ctx.runId, task, [...((prior.plan?.relevant_files as string[] | undefined) ?? []), ...impacted], ctx.runDir, ctx.baseSha); // R3: a proposed lesson is read only once approved, approval by merged guidance read from ctx.baseSha. T6: reviewer lessons plus run lessons on the relevant files or their impacted tests (util/pr_lessons.ts), tagged as used by this run and recorded in lessons-injected.json // THIN-WRAP: not sent on the thin route, so not read and not recorded as used
    const repoMap = thin ? "" : bc.text + lessons + (await orgKnowledgeBlock(ctx.repoDir, task, ctx.runDir)); // S41-10: up to 20 relevant files + impacted test commands, not the first 200 paths; the organisation block (knowledge/knowledge.ts) is there only for a repository a person connected
    const stdBrief = standardsBriefFor(ctx, [...bc.files, ...impacted, ...((prior.plan?.relevant_files as string[] | undefined) ?? [])]); // D1 STANDARDS PACKS: "" with no pack (one existence check), else the applicable rules as per-task untrusted data after the task block on every route, never in the cache-stable prefix
    const picked = (Array.isArray(prior.intake?.assumptions) ? (prior.intake!.assumptions as unknown[]) : []).filter((a): a is string => typeof a === "string" && runPickedChoice(a)); // LOKI_E10_OPUS_CONSULT trigger open-choice: an either/or the run would settle by itself
    const choiceAdvice = picked.length && !thin && consultEnabled() && !ownId && !signal.aborted ? await runConsult({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "implement", trigger: "open-choice", task, evidence: picked.join("\n"), diff: null, code: bc.packText ?? bc.text }) : null;
    const kitLabel = scratch ? labelAsks(ctx.provider, prior.intake, prior.plan, ctx.repoDir) : null, kitAsks = kitLabel?.asks ?? [];
    const guidePaths = knownFiles(ctx.runDir, bc.files, impacted, prior.plan?.relevant_files as unknown[] | undefined); if (guidePaths.length) process.env[GUIDANCE_PATHS_ENV] = JSON.stringify(guidePaths); // RELEASE A: the build session reads CLAUDE.md and AGENTS.md on the path to these files (runner/providers.ts projectGuidanceRead), and the brief record below reads the same list
    const rulesText = [issue ? repoRulesBlock(ctx.repoDir, ctx.baseSha, guidePaths) : "", migrationAsk(ctx.repoDir)].filter(Boolean).join("\n\n"); // RELEASE A: the repository's REVIEW.md rules, per-task untrusted data, every Claude route
    if (scratch) writeProofKit(scratch.dir, kitAsks); // the check functions and the numbered acceptance lines the proof script must use
    const cardEnv: Record<string, string> = scratch && !thin && ctx.provider === "claude" && compactCardOn() ? { [TASK_CARD_ENV]: taskCardText({ title: task.split("\n").map((l) => l.trim()).find(Boolean) ?? "", asks: kitAsks, sites: namedSites(task, ctx.repoDir), briefPath: join(ctx.runDir, "implement-brief.txt"), finishRule: issue && prior.intake?.source !== "text" ? ISSUE_FINISH_LINE : FINISH_LINE }), [CARD_BASE_ENV]: ctx.baseSha, [CARD_RUN_DIR_ENV]: ctx.runDir } : {}; // COMPACT CARD (runner/compact_card.ts): re-sent with Loki's progress at every compaction, SDK route
    const setupCheck = issue && !ownId && !signal.aborted ? await settleSetupCheck(ctx.repoDir, ctx.runDir, (s) => runSetupScript(ctx.repoDir, s, signal, process.env, ctx.runDir)) : null; // SETUP CHECK: Loki's own run of the stored setup on this checkout (started beside plan), and the one-file edit that gets it through when it stops
    if (setupCheck) ctx.emit("repo.card", "implement", { when: "checked", result: setupCheck.result, seconds: setupCheck.seconds, trials: setupCheck.trials, ...(setupCheck.file ? { file: setupCheck.file } : {}) });
    const known = issue ? repoCardBrief(ctx.repoDir, scratch?.dir ?? null, process.env, setupCheck) : null; // REPO CARD: what earlier runs here verified (e10ext/repomemory.ts), in the brief and as $LOKI_SCRATCH/loki-setup.sh; LOKI_REPO_CARD=0 opts out
    if (known) { try { writeFileSync(join(ctx.runDir, "repo-card.json"), JSON.stringify(known.record) + "\n"); } catch { /* the record is evidence only */ } ctx.emit("repo.card", "implement", { when: "read", ...known.record }); }
    const outcomesText = issue && prior.intake?.source === "issue" && !ownId && !signal.aborted ? await outcomesBrief({ runDir: ctx.runDir, repoDir: ctx.repoDir, runId: ctx.runId }, task) : null; // #772: what happened to earlier Loki pull requests here, read by the judge; advice only, per-task part (LOKI_OUTCOMES=off opts out)
    const card = issue ? envCard(ctx) : null; // the small environment card (util/stack_tools.ts envCard): server binaries off PATH that the repository needs
    const contractAsks = !issue || kitLabel?.source === "title" ? [] : kitAsks.length ? kitAsks.map((a) => (kitLabel?.source === "issue" || a === FRESH_INSTALL_ASK ? a : `${a} (added by Loki)`)) : issueAcceptanceOf(prior.intake), contract = contractBlock(contractAsks, process.env); // E10 FROZEN CONTRACT (LOKI_E10_CONTRACT=0 opts out): the same lines acceptance.txt numbers
    if (contract) ctx.emit("contract.frozen", "implement", { lines: Math.min(contractAsks.filter((a) => a.trim()).length, CONTRACT_MAX_LINES), total: contractAsks.filter((a) => a.trim()).length, thin, chars: contract.length });
    const seen = readUnderstand(ctx.runDir), left = alreadyBlock(alreadyThere(seen?.answer), seen?.reader); // little is missing: the session builds that and no more
    const advisory = [...preflightBriefBlock(prior.intake), ...orderContextBlock(ctx.runDir, prior.intake), ...briefBlock(seen?.answer?.brief), ...estateBrief(ctx.runDir)];
    const fullBrief = withMergeTask(
      thin ? thinImplementBrief([...taskBlock(task), ...advisory, ...assumptionsBlock(prior.intake?.assumptions), rulesText].filter(Boolean).join("\n\n") + (stdBrief ? `\n\n${stdBrief}` : "") + (known?.text ? `\n\n${known.text}` : ""), card?.line ?? null, contract, process.env, prior.intake?.source === "text" ? TEXT_FINISH_LINE : ISSUE_FINISH_LINE) : buildImplementBrief(task, plan, impacted, known ? `${repoMap}${repoMap ? "\n\n" : ""}${known.text}` : repoMap, [...advisory, ...adviceBlock(choiceAdvice), stdBrief, rulesText, proveByRunningBlock(ctx.provider, prior.intake?.source, process.env, card?.line ?? null)].filter(Boolean).join("\n\n") || null, prior.intake?.assumptions, undefined, issue && prior.intake?.source === "text" ? "text" : issue, contract), baseMergeBriefBlock(prior.intake)) + (outcomesText ? `\n\n${outcomesText}` : "") + (left ? `\n\n${left}` : ""); // BASE-SYNC (#762): the conflict task is the first task, after the fixed rules // the advice joins the per-task part of the brief, never the cache-stable prefix
    try { mkdirSync(ctx.runDir, { recursive: true }); writeFileSync(join(ctx.runDir, ATTEMPT_BRIEF_FILE), maskForModel(fullBrief), "utf8"); } catch { /* best effort: without it the machine starts no extra attempt */ } // EXP-0010: the extra attempts after a red verify start from this exact brief
    const first: SessionRunOptions = {
      stage: "implement",
      brief: ownId ? INTERRUPTED_BRIEF : fullBrief,
      tier: "development",
      iterationId: `${ctx.runId}-impl`,
      ...(card?.pathAppend.length ? { pathAppend: card.pathAppend } : {}),
      ...(scratch ? { sessionEnv: { ...scratchSessionEnv(scratch), ...cardEnv } } : {}), // RUN-SCRATCH: resumes inherit it (resumeWith spreads first) // appended to this session's PATH and every resume's (resumeWith spreads first)
      limitS: implementStage.limitS,
      signal,
      cwd: ctx.repoDir,
      ...(firstAttemptModel ? { model: firstAttemptModel, ...(devPin ? { pinSource: "specific" as const } : {}) } : buildPin(ctx)),
      ...suiteCmdsOpt(ctx.repoDir, prior.intake?.testmap), ...(resumeId ? { resumeSessionId: resumeId } : {}), ...planStopChecks(ctx.repoDir, prior, new Set(impacted), implementStage.limitS, ctx.baseSha), // in-session fix rounds, default on (LOKI_E10_STOP_CHECKS=0 off)
    };
    const unchained = (): SessionRunOptions => { const { resumeSessionId: _chained, ...rest } = first; return ownId ? { ...rest, brief: fullBrief } : rest; }; // read at call time: redoOnNext may rewrite its model; retries and conflict reruns never inherit the chain link
    let session: SessionResult = await ctx.sessions.run(first);
    const ids = [first.iterationId];
    { const blockMs = Number(process.env["LOKI_E10_TEST_BLOCK_AFTER_SESSION_MS"] ?? 0); if (blockMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs); } // tests only (tests/min/engine10-e2e-stub.sh BACKSTOP-SEAL): a worker whose event loop is blocked, as dev4 gitoxide's was
    if (resumeId && !session.killed && session.exit !== 0 && session.exit !== MAX_TURNS_EXIT && !loopEnded(session)) { // a failed resume reruns fresh with the same full brief
      planChainMode = "fallback (resume failed)";
      if (ownId) { sessionResume = "fallback (resume failed)"; process.stderr.write(`implement: recorded session ${ownId} was not resumable, starting a fresh session\n`); }
      const retry = `${first.iterationId}f`; ids.push(retry);
      session = await ctx.sessions.run({ ...unchained(), iterationId: retry });
    }
    let redone: string | null = null; // why the first session was done again on a stronger model
    if (!signal.aborted) ({ session, trigger: redone } = await redoOnNext(ctx, first, session, ids, () => treeIsEmpty(ctx)));
    let pinConflict: string | undefined; // Z1 (LOKI_E10_PINNED_TEST_UPDATE): the cited test that pins the reported behavior, when the correction named it
    const h1 = issueRunBrief(ctx.provider, prior.intake?.source) && conflictNeedsTestOn(), h1n = (x: SessionResult): SessionResult => (h1 ? asUnfinishedConflict(x) : x); // H1: decided before the conflict correction, so a no-test conflict never gets the -r turn and is resumed once, by S1b
    session = h1n(session);
    if (session.markers.specConflict && !session.killed) { const r = await resumeAfterConflict(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session); session = r.session; pinConflict = r.pinnedTest; if (r.iterationId !== ids[ids.length - 1]) ids.push(r.iterationId); } // FC-19: one correction, then the conflict is believed
    session = h1n(session); // H1: a -r reply that answers with a no-test conflict is unfinished, not a believed conflict
    if (session.markers.specConflict && !session.killed && !signal.aborted) { const w = await adjudicateWallConflict(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, readOnly); if (w) { session = w.session; ids.push(...w.ids); } } // FC-WALL-DEFECT-REPORTED-AS-SPEC-CONFLICT: a Wall-anchored conflict goes to the referee (record: outputs.wall.arbitrated)
    let neverStop: NeverStopRecord | undefined; // LOKI_E10_OPUS_CONSULT never-stop: a headless run does not end BLOCKED on a conflict it can settle; one consult, then one resume that implements the most likely intent
    if (session.markers.specConflict && !session.killed && !signal.aborted && neverStopActive()) {
      const reason = session.markers.specConflict;
      const advice = await runConsult({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "implement", trigger: "stop", task, evidence: `The agent stopped with LOKI_SPEC_CONFLICT: ${reason}\n\nIts last message:\n${(session.summary ?? "").slice(-1500)}`, diff: currentDiff(ctx.repoDir, ctx.baseSha, 6000, true), code: bc.packText ?? bc.text });
      const r = await resumeNeverStop(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, reason, advice); session = r.session; if (r.iterationId !== ids[ids.length - 1]) ids.push(r.iterationId);
      if (!session.markers.specConflict) neverStop = { stage: "implement", conflict: reason, assumption: assumptionOf(session.summary), consulted: advice !== null };
    }
    // HONEST-ALREADY-DONE: an already-done claim gets one challenge before it is believed, including a claim made in reply to the empty-done correction; after a challenge no empty-done correction follows (one extra session at most).
    // A no-diff claim the router already redid on the next model (redoOnNext, trigger already_done_claim) was challenged in that redo's brief; an empty-done correction after it carries the challenge too.
    // A claim that cites real code is read against the whole request, as the plan stage reads it; when that and the tests agree, nobody is asked again.
    let there: { stop: AlreadyStop; checks: VerifyCheck[] } | null = null, missing: string[] = [];
    const open = async (): Promise<string[] | null> => { if (scratch && existsSync(join(scratch.dir, PROOF_SCRIPT))) keepProofScript(scratch.dir, ctx.runDir); if (!existsSync(withheldFile(ctx.runDir, PROOF_SCRIPT))) return null; /* at the end the scratch is gone and the kept copy is what is left */ const asks = labelAsks(ctx.provider, prior.intake, prior.plan, ctx.repoDir).asks.filter((a) => a !== FRESH_INSTALL_ASK) /* asked only when the session changed nothing, which breaks no install */, mine = await rerunProof(ctx.repoDir, ctx.runDir, signal); await gaugeProof(ctx.repoDir, ctx.runDir, ctx.baseSha, mine, asks, signal); return (await import("./seal.ts")).claimOpen(asks, mine, runNames(prior.intake)); };
    const settle = async (last: boolean): Promise<void> => { if (there || signal.aborted || session.killed || !session.markers.alreadyDone || session.markers.specConflict || !treeIsEmpty(ctx)) return; const im = prior.intake; const r = await settleClaim(ctx, { claim: session.markers.alreadyDone, map: (im?.testmap as TestMap | undefined) ?? null, files: loadRepoMap(im?.repomap_ref as string | undefined)?.files ?? [], preflight: im?.issue_preflight, last, read: async (found) => (await import("./plan.ts")).readClaim(ctx, task, im, found), open }, signal); if ("stop" in r) there = r; else missing = r.missing; };
    await settle(false);
    let challenged = there !== null; const routerRedid = redone === "already_done_claim";
    const challenge = async (): Promise<void> => { if (signal.aborted || session.killed || !session.markers.alreadyDone || session.markers.specConflict || challenged || routerRedid || process.env.LOKI_E10_ALREADY_DONE_CHALLENGE === "0") return; challenged = true; const r = await resumeAfterAlreadyDone(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, missing); session = r.session; ids.push(r.iterationId); };
    await challenge();
    if (!challenged && !signal.aborted && !session.killed && session.exit === 0 && !session.markers.specConflict && !session.markers.alreadyDone && treeIsEmpty(ctx)) { const r = await resumeAfterEmptyDone(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, routerRedid); session = r.session; ids.push(r.iterationId); await challenge(); } // FC-43: one correction for a done exit with no change

    let finish: Omit<ContinueRecord, "compactions"> | undefined; // S1b FINISH-LINE: a claude session whose final text has no finish line, and any provider's that ends LOKI_UNFINISHED, is resumed before every follow-up gate
    // KILL-CONTINUE: a session the watchdog stopped (silence or looping) is continued the same way; its resumes count only measured progress or a new plan-scope
    // file (conflict_resume.ts resumeToFinish), and without either the stage keeps its "killed" exit. Every other kill and every non-zero exit is as before.
    if ((watchdogKilled(session) || (!session.killed && session.exit === 0)) && !signal.aborted && (lacksFinishLine(ctx.provider, session) || saysUnfinished(session))) {
      // G5: where Loki's own proof script exists, a continue's progress is its measured failing count, not the reply's words (resumeToFinish o.measure).
      const proofMeasure = async (): Promise<number | null> => { if (thin || !scratch || !proofRerunOn() || !existsSync(join(scratch.dir, PROOF_SCRIPT)) || !keepProofScript(scratch.dir, ctx.runDir)) return null; const pr = await rerunProof(ctx.repoDir, ctx.runDir, signal); return pr ? (pr.exit === 0 ? pr.failed : Math.max(1, pr.failed)) : null; };
      const r = await resumeToFinish(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, { fingerprint: () => treeFingerprint(ctx.repoDir, ctx.baseSha), spentUsd: () => ctx.cost.read(ctx.repoDir, ctx.sessionIds?.() ?? ids).usd, compactions: (xs) => compactionsOf(ctx, xs), signal, normalize: h1n, measure: proofMeasure });
      session = r.session; for (const id of r.iterationIds) if (!ids.includes(id)) ids.push(id); finish = r.record;
    }
    const incomplete = finish !== undefined && finish.ended !== "finish line";
    if (incomplete) session = { ...session, markers: { ...session.markers, done: false } }; // S1b: an unfinished session is never built on or replaced by a follow-up resume (coverage, precedence, named sites, -rv all require markers.done)
    let coverage: string | undefined; // L4: lean path only; an attempts run owns its own sessions
    let claimAbsent: string[] | undefined; // site-ledger claimed_change_absent: SITE lines naming a line the coverage turn did not change, re-asked once
    if (!thin) /* THIN-WRAP: no coverage turn and no claim re-ask on the thin route */ if (coverageResumeEnabled() && !plan) { if (!signal.aborted && !session.killed && session.exit === 0 && session.markers.done && !session.markers.specConflict && !session.markers.alreadyDone && !treeIsEmpty(ctx)) { const r = await resumeForCoverage(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session); session = r.session; for (const id of r.iterationIds) if (!ids.includes(id)) ids.push(id); claimAbsent = r.claimAbsent; coverage = "resumed"; } else coverage = "skipped"; }
    else if (coverageMode() === "fold" && !plan) { // the brief carried COVERAGE_FOLD (buildImplementBrief), so no separate turn; with LOKI_E10_CLAIM_CHECK on, the session's own SITE lines get the claim check
      coverage = "folded";
      if (!signal.aborted && !session.killed && session.exit === 0 && session.markers.done && !session.markers.specConflict && !session.markers.alreadyDone && !treeIsEmpty(ctx)) { const r = await reaskFoldedClaims(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session); session = r.session; for (const id of r.iterationIds) if (!ids.includes(id)) ids.push(id); claimAbsent = r.claimAbsent; }
    }

    let precedenceRec: { sites: number; resumed: boolean } | undefined; // F3 LOKI_E10_PRECEDENCE_CHECK: one "-pr" follow-up when the diff widened a check whose function holds other checks
    if (!thin && !signal.aborted && !session.killed && session.exit === 0 && session.markers.done && !session.markers.specConflict && !session.markers.alreadyDone && !treeIsEmpty(ctx)) { const r = await resumeForPrecedence(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session); if (r.sites > 0) { session = r.session; for (const id of r.iterationIds) if (!ids.includes(id)) ids.push(id); precedenceRec = { sites: r.sites, resumed: r.iterationIds.length > 0 }; } }
    let namedRec: NamedSitesRecord | null = null; // R2: every named site changed or explained; one "-ns" resume for any that is neither, seal judges the final diff
    if (!thin && !signal.aborted && !session.killed && session.exit === 0 && session.markers.done && !session.markers.specConflict && !session.markers.alreadyDone && !treeIsEmpty(ctx)) {
      const r = await resumeForNamedSites(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, task);
      session = r.session;
      for (const id of r.iterationIds) if (!ids.includes(id)) ids.push(id);
      namedRec = r.record;
    }
    if (!thin && scratch && proofRerunOn() && !existsSync(join(scratch.dir, PROOF_SCRIPT)) && !signal.aborted && !session.killed && session.exit === 0 && !session.markers.specConflict && !session.markers.alreadyDone && !treeIsEmpty(ctx)) { // PROOF SCRIPT: the session ran the product by hand but left nothing Loki can re-run; one resume asks for the script, the session's own verdict and reply stay
      const r = await resumeForProofScript(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, `Loki found no proof script at $LOKI_SCRATCH/loki-proof.sh, so nothing you ran can count toward the label. Write it now from the commands you already ran in this session. ${PROOF_SCRIPT_LINE} Do not change the product code in this turn unless the script shows a real failure. When it passes, leave it in place and end with the same finish line as before.`);
      if (r.iterationId !== ids[ids.length - 1]) ids.push(r.iterationId);
      if (r.session.summary) session = { ...session, summary: `${session.summary ?? ""}\n\n[proof script turn]\n${r.session.summary}` };
    }
    const lineRounds: { met: number; unmet: number; usd: number | null; reader?: "review" | "follow" }[] = [];
    const costPhases = new Map<string, { phase: string; items: number }>(); // IMPLEMENT-COST: iteration id to why the session ran, where its suffix does not say
    const loopDefects: Defect[] = readLedger(ctx.runDir); // the reviewer findings of every model read of this loop, whole, each with the tree it was read on (review_state.defects); only an edit of its place closes one
    const takeDefects = (xr: CrossReview | null): void => { if (!modelReviewRan(xr)) return; loopDefects.splice(0, loopDefects.length, ...mergeDefects(loopDefects, xr!.defects ?? [], true)); saveLedger(ctx.runDir, loopDefects); };
    let reviewedTree = "", lastFound: string[] = [], followUps = 0, lastReviewRan = false, handBacks = 0, pendingFollow = false, lastReadFound: string[] = [], lastRead: { level: string; findings: number; follow: boolean; still_open: string[] | null; tree: string; read: ReviewRead } | null = null; /* handBacks: hand-backs that carried review findings; pendingFollow: the last such hand-back is not read yet; lastRead: the last model read, for review_state */ const reviewFollow: { round: number; level: string; findings: number }[] = [], followCosts: string[] = [], disclosed: string[] = []; // loki-mode#692: the tree the last review read, what it found, and the follow-ups that read what each fix turn changed
    // REVIEW-CONVERGE: the builder's written reasons from its last hand-back turn (DECLINED lines, by finding number), the questions the run puts to the person,
    // and the open holds of the draft this run continues (a finding that repeats one of them is a disagreement the moment it stays open after a builder turn)
    let lastAnswers = new Map<number, string>(); const questions: ReviewQuestion[] = [];
    const contHolds: string[] = await import("../../commands/issues_run.ts").then((m) => m.readContinue(ctx.runDir)?.holds ?? []).catch(() => []), convAsks = labelAsks(ctx.provider, prior.intake, prior.plan, ctx.repoDir).asks;
    const proofRounds: { exit: number | null; failed: number; seconds: number; base_seconds?: number }[] = []; // PROOF LOOP: Loki runs the proof itself and hands a failure back with its real output, so a session that is wrong is corrected by evidence, not asked to try harder
    let reviewedEarly = false; const earlyReviewCosts: string[] = [], discardedCosts: string[] = []; let proofFails = 0, lineTurns = 0; const LINE_TURNS_MAX = 2;
    // NO-DEFAULT-BUDGET: with no time limit the proof and acceptance turn counts are not the bound. A round makes progress when Loki's own proof run fails fewer
    // checks, or fewer acceptance lines are unmet, than the best round so far; noProgressRounds() rounds in a row without either end the loop.
    const noBudget = !defaultBudgetsOn(); let proofBest = { failed: Infinity, unmet: Infinity, open: Infinity }, proofStill = 0;
    const proofStep = (failed: number, unmet: number, open = Infinity): void => { if (failed < proofBest.failed || unmet < proofBest.unmet || open < proofBest.open) { proofBest = { failed: Math.min(failed, proofBest.failed), unmet: Math.min(unmet, proofBest.unmet), open: Math.min(open, proofBest.open) }; proofStill = 0; } else proofStill++; }; // the acceptance check has its own two turns: a session that used every proof turn to get the script passing (Haiku did) used to get no acceptance feedback at all
    // One independent review during the run (a read-only call): returns the findings to hand back, [] when it found none, was off or already ran.
    // REVIEW-BESIDE-PROOF: the record of the first review, split from its model call so the thin route can start the call beside the prover (thinProof)
    const reviewRecord = (xr: CrossReview | null, tree: string, beside = false): string[] => {
      reviewedEarly = true; earlyReviewCosts.push(...readCosts(xr));
      const found = handBackReasons(xr), raw = rawFindings(xr); // flags too: a reviewer filed "the default search page fails with a 400 on first load" as a flag, and the session can fix or rebut a flag in one turn; the reviewer's whole findings come first, then its UNMET items, bounded by handBackReasons and not by the receipt's cap of 5
      ctx.emit("review.early", "implement", { level: xr?.level ?? "not_run", findings: raw, handed: found.length, soft: raw - found.length, ...reviewUsd(ctx.repoDir, xr), ...(beside ? { beside: true } : {}) });
      lastReviewRan = modelReviewRan(xr); lastFound = found; takeDefects(xr); if (lastReviewRan) { addDisclosed(disclosed, xr); reviewedTree = tree; lastReadFound = found; lastRead = { level: xr!.level, findings: raw, follow: false, still_open: [], tree, read: readOf(xr!) }; }
      return found;
    };
    // A run that goes on with a pull request reads only what moved since the commit a model passed (review_since.ts). A second such read keeps its own cost file: a follow-up's file is named by n, not by costTag.
    const readFirst = async (tree: string, costTag = ""): Promise<CrossReview | null> => {
      const { firstRead } = await import("../review_since.ts");
      return firstRead(ctx, tree, (f) => crossReview(ctx, "VERIFIED", tree, signal, true, f && costTag ? { ...f, n: f.n + 1 } : f, costTag), (x) => discardRead(ctx, x, discardedCosts));
    };
    const reviewFound = async (tree: string, costTag = ""): Promise<string[]> => {
      // REVIEW-THEN-FIX: the review is read first, with the first passing proof run, so the session hears the reviewer and the acceptance check in one turn.
      if (reviewedEarly) return [];
      reviewedEarly = true;
      return reviewRecord(await readFirst(tree, costTag), tree);
    };
    const earlyDeps: EarlyReviewDeps | undefined = reviewBesideProofOn() ? { read: (tree) => readFirst(tree), use: (xr, tree) => reviewRecord(xr, tree, true), discard: (xr) => discardRead(ctx, xr, discardedCosts) } : undefined;
    // A follow-up review of what the last fix turn changed (reviewedTree..tree); the earlier findings are named so the reviewer says which are still open. It ends when it finds nothing (lastFound is then empty).
    const fullOf = new Map<string, string>(), keepFull = (xs: readonly string[]): void => { for (const x of xs) fullOf.set(x.slice(0, 300), x); }; // DELIVER-ENG: review_state.still_open keeps 300 characters (what seal reads); the whole finding is kept beside it
    const rounds = reviewRounds(ctx.runDir, ctx.repoDir, ctx.baseSha); startRounds(ctx.runDir); // ROUNDS: each turn after a review waits here for the next read of it, the closing one included
    const noteFollow = (xr: CrossReview, earlier: string[], found: string[], tree: string): ReviewQuestion[] => { keepFull(earlier); // the follow-up read's record for review_state: which earlier findings it listed as open (null: it gave no STILL OPEN line; [] when there was nothing earlier to list)
      reviewedTree = tree; pendingFollow = false;
      // REVIEW-CONVERGE: an earlier finding the read keeps open that the builder declined with a reason (or that the continued draft already held) is a question for the person, never handed back again
      const sp0 = splitDisagreements(earlier, xr.still_open, lastAnswers, (f) => carriedFinding(f, contHolds, convAsks), xr.questions, convAsks); lastAnswers = new Map();
      // A reviewer finding on the ledger is closed only by an edit of its place after the read: a read that leaves it off the STILL OPEN line with no edit closes nothing, and it stays open
      takeDefects(xr); readOn(loopDefects, xr, { repoDir: ctx.repoDir, tree }); const noEdit = new Set<number>();
      earlier.forEach((e, i) => { const d = loopDefects.find((x) => sameFinding(x.text, e)); if (!d) return; d.handed = true; if (!d.closed && xr.dropped_ids?.includes(d.id)) noEdit.add(i + 1); });
      saveLedger(ctx.runDir, loopDefects);
      const sp = noEdit.size ? { ...sp0, open: [...new Set([...sp0.open, ...noEdit])].sort((a, b) => a - b) } : sp0;
      // The next read numbers this read's findings and the earlier ones it kept open by number only (as followOpen does): a STILL OPEN line is not a finding, so without them a later read could not keep them open
      lastReadFound = [...found, ...sp.open.map((k) => earlier[k - 1]!).filter((x) => !found.some((f) => f.slice(0, 300) === x.slice(0, 300)))];
      for (const q of sp.questions) if (!questions.some((x) => x.finding === q.finding)) questions.push(q);
      rounds.read(xr.still_open == null ? null : [...xr.still_open.flatMap((k) => earlier[k - 1] ?? []), ...found]); // a finding the builder declined and the read still names is not closed
      addDisclosed(disclosed, xr); lastRead = { level: xr.level, findings: rawFindings(xr), follow: true, still_open: earlier.length === 0 ? [] : xr.still_open == null ? null : sp.open.map((k) => earlier[k - 1]!.slice(0, 300)), tree, read: readOf(xr) };
      return sp.questions;
    };
    const followFound = async (tree: string, round: number): Promise<string[]> => {
      const n = ++followUps, earlier = lastReadFound;
      const answers = lastAnswers, xr = await crossReview(ctx, "VERIFIED", tree, signal, true, { from: reviewedTree, earlier, n, answers, defects: loopDefects }); followCosts.push(...readCosts(xr));
      const found = handBackReasons(xr), raw = rawFindings(xr);
      lastReviewRan = modelReviewRan(xr); lastFound = found; const asked = lastReviewRan ? noteFollow(xr!, earlier, found, tree) : [];
      ctx.emit("review.early", "implement", { level: xr?.level ?? "not_run", findings: raw, handed: found.length, soft: raw - found.length, ...reviewUsd(ctx.repoDir, xr), follow: n, ...(answers.size ? { answers: answers.size } : {}), ...(asked.length ? { questions: asked.length, question_lines: [...new Set(asked.flatMap((q) => q.lines))] } : {}) });
      if (lastReviewRan) reviewFollow.push({ round, level: xr!.level, findings: rawFindings(xr) });
      return found;
    };
    // REVIEW-ROUNDS (thin route): a follow-up read of the last fix, and what to hand back from it: its own findings, then the earlier findings it lists as still
    // open (each once). Nothing when no model review has read a tree yet. lastReadFound becomes that list, so the next read numbers the same findings.
    const followOpen = async (tree: string): Promise<string[]> => {
      if (!lastRead || !reviewedTree) return [];
      const q0 = questions.length, found0 = await followFound(tree, proofRounds.length), r = lastRead as { follow: boolean; still_open: string[] | null } | null;
      const asked = questions.slice(q0).map((q) => q.finding), before = questions.slice(0, q0).map((q) => q.finding), found = found0.filter((f) => !(asked.length && carriedFinding(f, asked, convAsks)) && !(before.length && carriedFinding(f, before, []))); // REVIEW-CONVERGE: a restatement of a finding this read made a question is not handed back again
      const open = r?.follow && Array.isArray(r.still_open) ? r.still_open.map((x) => fullOf.get(x) ?? x) : [], all = [...found, ...open.filter((x) => !found.some((f) => f.slice(0, 300) === x.slice(0, 300)))];
      if (lastReviewRan) { lastReadFound = all; lastFound = all; }
      return all;
    };
    // The closing read: one follow-up read of reviewedTree..tree for a change no review has read (a proof-failure turn, a count-only hand-back, a self review turn). It hands nothing back.
    const closingRead = async (tree: string): Promise<void> => {
      const n = ++followUps, earlier = lastReadFound;
      const answers = lastAnswers, xr = await crossReview(ctx, "VERIFIED", tree, signal, true, { from: reviewedTree, earlier, n, answers, defects: loopDefects }); followCosts.push(...readCosts(xr));
      if (xr === null) { reviewedTree = tree; return; } // an empty diff and no written reason: nothing changed that a reader could read
      const found = handBackReasons(xr), asked = modelReviewRan(xr) ? noteFollow(xr, earlier, found, tree) : [];
      ctx.emit("review.early", "implement", { level: xr.level, findings: rawFindings(xr), handed: found.length, soft: rawFindings(xr) - found.length, ...reviewUsd(ctx.repoDir, xr), follow: n, closing: true, ...(answers.size ? { answers: answers.size } : {}), ...(asked.length ? { questions: asked.length, question_lines: [...new Set(asked.flatMap((q) => q.lines))] } : {}) });
      if (modelReviewRan(xr)) reviewFollow.push({ round: proofRounds.length + 1, level: xr.level, findings: rawFindings(xr) });
    };
    // The one hand-back resume: the review's findings and any unmet acceptance lines together; true when the session was resumed and the proof must run again.
    const handBackTurn = async (found: string[], unmetText: string, round: number, given?: string): Promise<boolean> => { // given: the thin route's own text (thinHandBack)
      const text = given ?? combinedHandBack(found, unmetText); if (!text) return false; keepFull(found);
      rounds.read(null); const pre = !(thin && given !== undefined) && found.length ? (noteBuilt(ctx.runDir, ctx.repoDir, ctx.baseSha), snapshotDiff(ctx.repoDir, ctx.baseSha)) : null;
      const r3 = await resumeForProofScript(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, text);
      if (r3.iterationId !== ids[ids.length - 1]) ids.push(r3.iterationId); else return false;
      costPhases.set(r3.iterationId, { phase: given ? "judged_fix" : found.length && unmetText ? "review_and_unmet_lines" : found.length ? "review_findings" : unmetText ? "unmet_lines" : "proof_missing", items: found.length }); // IMPLEMENT-COST: every hand-back is "-pf"; the reason is kept here
      if (found.length) { handBacks++; pendingFollow = true; lastAnswers = declinedLines(r3.session.summary ?? ""); } // REVIEW-CONVERGE: this turn's own reply only, numbered as the hand-back numbered the findings
      if (pre) rounds.turn({ raised: found, declined: lastAnswers.size, paths: turnChangedPaths(pre, snapshotDiff(ctx.repoDir, ctx.baseSha)), kept: true });
      const tag = found.length && unmetText ? `after the independent review and Loki's acceptance check, round ${round + 1}` : unmetText ? `after Loki's acceptance check, round ${round + 1}` : "after the independent review";
      if (r3.session.summary) session = { ...session, summary: `${session.summary ?? ""}\n\n[${tag}]\n${r3.session.summary}` };
      return true;
    };
    const reviewRound = async (tree: string): Promise<boolean> => { const f = await reviewFound(tree); return handBackTurn(mayHandBack({ handBacks, max: followMax() }) ? f : [], "", 0); }; // the later call sites (turns used up, no unmet line): nothing when the review already ran
    // JUDGE ADJUDICATOR: one verdict per open finding. "decision" at ADJUDICATE_MIN_CONFIDENCE or more becomes a question (the REVIEW-CONVERGE path),
    // "fixable" keeps the finding and returns its instruction (the hand-back text of a same-run turn, else carried to the next builder in still_open_full),
    // "note" keeps the finding and adds the judge's reason to the disclosure. null, a low confidence or an unknown number changes nothing (the rule stands).
    // A finding set is judged once per tree: the end of the stage asks again only when a turn changed the tree since.
    const judgeIns = new Map<string, string>(), judgedKeys = new Set<string>(); let judgedRec: FindingVerdict[] | null = null, extraFixTurns = 0;
    const adjudicate = async (openNow: string[], tree: string): Promise<{ finding: string; instruction: string }[]> => {
      const key = `${tree}\0${openNow.map((f) => f.slice(0, 300)).join("\0")}`;
      if (!openNow.length || !judgeMayRead(ctx) || judgedKeys.has(key) || signal.aborted || session.killed) return [];
      judgedKeys.add(key);
      const vs = await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "implement", emit: (t, st, d) => ctx.emit(t as "judge", st as "implement" | null, d) }, { key: "review-adjudicate", timeoutMs: 60_000, question: ADJUDICATE_QUESTION, schema: (v) => adjudicationOf(v, openNow.length, ctx.repoDir), evidence: [
        `Issue (untrusted):\n${task.slice(0, 6000)}`, `Open findings:\n${openNow.map((f, i) => `${i + 1}. ${f.slice(0, 800)}`).join("\n")}`,
        ...(questions.length ? [`Findings the builder declined with a reason, already put to the person (context only):\n${questions.slice(0, 10).map((q) => `- ${q.finding.slice(0, 300)}${q.answer ? ` DECLINED: ${q.answer.slice(0, 300)}` : ""}`).join("\n")}`] : []),
        `Diff hunks (bounded):\n${currentDiff(ctx.repoDir, ctx.baseSha, 12000, true) ?? "(no diff)"}`,
        ...(contHolds.length ? [`Findings an earlier attempt of this task left open:\n${contHolds.slice(0, 10).map((h) => `- ${h.slice(0, 300)}`).join("\n")}`] : [])] });
      if (vs) judgedRec = [...(judgedRec ?? []), ...vs];
      const fix: { finding: string; instruction: string }[] = [];
      for (const v of vs ?? []) {
        const f = openNow[v.n - 1]; if (f === undefined || v.confidence < ADJUDICATE_MIN_CONFIDENCE) continue;
        if (v.kind === "decision" && !questions.some((q) => q.finding === f)) questions.push({ finding: f, answer: null, question: `${v.question ?? questionSentence(f, null, null)}${v.choices?.length ? ` Choices: ${v.choices.join("; ")}.` : ""}`, lines: linesNamed(f, convAsks), ...(v.choices?.length ? { choices: v.choices } : {}), judged: true });
        else if (v.kind === "fixable" && v.instruction) { judgeIns.set(f.slice(0, 300), v.instruction); fix.push({ finding: f, instruction: v.instruction }); }
        else if (v.kind === "note") disclosed.push(`judge note on a finding that still holds: ${f.slice(0, 160)} (${v.reason})`);
      }
      return fix;
    };
    // JUDGE SAME-RUN FIX: review findings the hand-back limit would drop go to the adjudicator; its "fixable" ones get one more builder turn in this run while
    // reviewExtraRounds() allows (default 1, 0 with LOKI_E10_REVIEW_FOLLOW_MAX=0), with the judge's instruction as the hand-back text. Returns the findings
    // handed back ([] when none: today's behaviour). Non-thin route only: the thin route has its own measured extra rounds.
    const judgedFixTurn = async (found: string[], tree: string, round: number): Promise<boolean> => {
      if (thin || !found.length || extraFixTurns >= reviewExtraRounds()) return false;
      const fix = await adjudicate(found.map((x) => fullOf.get(x.slice(0, 300)) ?? x), tree); if (!fix.length) return false;
      extraFixTurns++;
      const text = [`An independent reviewer's findings below are still open. Loki's judge read them with the diff and says each can be fixed in the code. For each, make the change it names, run your proof script again, and end with the same finish line.`,
        ...fix.map((x, i) => `${i + 1}. ${x.finding.slice(0, 900)}\n   What to change: ${x.instruction}`)].join("\n\n");
      return handBackTurn(fix.map((x) => x.finding), "", round, text);
    };
    const handedGaps = new Set<number>(), disputes: { line: string; reason: string; round: number }[] = []; // a reviewer gap on a line with a passing check is handed back once per line
    let thinRec: ThinProofResult | null = null; // THIN-WRAP T1 to T7 in place of the proof loop; the loop below is unchanged for every other route
    if (thin) thinRec = scratch && !signal.aborted && !session.killed && session.exit === 0 && !session.markers.specConflict && !session.markers.alreadyDone && !treeIsEmpty(ctx)
      ? await thinProof(ctx, signal, { scratch, issue: task, cardLine: card?.line ?? null, knownText: known?.text ?? null, ...(card?.pathAppend.length ? { pathAppend: card.pathAppend } : {}), limitS: implementStage.limitS, proofRounds,
          review: reviewFound, ...(earlyDeps ? { early: earlyDeps } : {}), mayHand: () => mayHandBack({ handBacks, max: followMax() }), author: (found, failing, text) => handBackTurn(found, failing, 0, text), reply: () => session.summary ?? "", follow: followOpen, rounds, extraRounds: reviewExtraRounds() })
      : thinNotRun(session.killed ? "the implement session was stopped" : session.exit !== 0 ? "the implement session did not end cleanly" : session.markers.specConflict ? "the implement session ended with a spec conflict" : session.markers.alreadyDone ? "the implement session said the work was already done" : "the change is empty");
    else for (let round = 0; (!noBudget || proofStill < noProgressRounds()) && proofFails < proofLoopMax() && scratch && proofRerunOn() && existsSync(join(scratch.dir, PROOF_SCRIPT)) && !signal.aborted && !session.killed && session.exit === 0 && !session.markers.specConflict && !session.markers.alreadyDone; round++) {
      if (!keepProofScript(scratch.dir, ctx.runDir)) break;
      const pr = await rerunProof(ctx.repoDir, ctx.runDir, signal); if (!pr) break;
      await gaugeProof(ctx.repoDir, ctx.runDir, ownBase(ctx), pr, labelAsks(ctx.provider, prior.intake, prior.plan, ctx.repoDir).asks, signal); // the session hears the reason the seal will give
      const pb = pr.exit === 0 && pr.failed === 0 ? await proofOnBase(ctx.repoDir, ctx.runDir, ownBase(ctx), pr, signal) : null; // PROVES THE CHANGE: the same script against the base commit; a check that also passes there proves nothing about this change (proof_rerun.ts proofOnBase)
      if (pb) ctx.emit("proof.base", "implement", { round: round + 1, available: pb.available, ...(pb.why ? { why: pb.why } : {}), seconds: pb.seconds, ...(pb.cached ? { cached: true } : {}), base_checks: pb.base_checks, base_proved: pb.base_proved, passing: pb.head_proved, also_pass_on_base: pb.same_total });
      proofRounds.push({ exit: pr.exit, failed: pr.failed, seconds: pr.seconds, ...(pb && !pb.cached ? { base_seconds: pb.seconds } : {}) }); { const la0 = labelAsks(ctx.provider, prior.intake, prior.plan, ctx.repoDir); ctx.emit("proof.rerun", "implement", { round: round + 1, exit: pr.exit, proved: pr.proved, failed: pr.failed, seconds: pr.seconds, ...(pr.restored?.length ? { restored: pr.restored } : {}), source: la0.source, statuses: ruleStatus(la0.asks, pr, proofBaseCapOn() ? pb : null, undefined, prior.intake?.spec_sha256).map((s, i) => ({ line: s.line, status: s.status, checks: pr.lines[String(i + 1)]?.proved ?? 0, ...(s.reason ? { reason: s.reason } : {}) })) }); } // the live console turns each line green from this
      if (pr.exit === 0 && pr.failed === 0) { // the proof passes when Loki runs it: now check it against every acceptance line, and hand unmet lines back with the reason
        const la = labelAsks(ctx.provider, prior.intake, prior.plan, ctx.repoDir); if (!la.asks.length) break; if (noBudget ? proofStill >= noProgressRounds() : lineTurns >= LINE_TURNS_MAX) { const t = await worktreeTree(ctx.repoDir); if (t && await reviewRound(t)) continue; break; } // the acceptance turns are used up: the review still gets its one round (a run that spent both turns never reached it)
        const tree = await worktreeTree(ctx.repoDir); if (!tree) break;
        const lcRun = (): Promise<LineCheckRecord> => issueLineCheck(ctx, la.asks, tree, [], session.summary ?? "", [...(la.needs.length ? [`This repository needs: ${la.needs.join(", ")}.`] : []), "Loki's verify stage has not run yet at this point, so the check list is empty: a line about tests is met when the output of Loki's own run shows those tests passing.", ...proofFacts(ctx.runDir, pr, true), ...baseFacts(la.asks, pr, pb)]);
        // loki-mode#692: ONE reader per tree. A tree a review (or follow-up) read gets no line check in that round; one the review did not read (no reviewer, no room) still gets it, so no tree is left unread. With LOKI_E10_REVIEW_FOLLOW_MAX=0 the round is today's: review and line check in parallel.
        const reader = readerFor({ reviewOn: true, reviewed: reviewedEarly, changedSinceReview: pendingFollow && reviewedTree !== "" && tree !== reviewedTree && lastFound.length > 0, followUps, max: Infinity }); // a fix made in answer to review findings is always read; how many times findings are handed back is mayHandBack's bound
        let lc: LineCheckRecord | null = null, found: string[] = [];
        if (reader === "line-check") lc = lastRead ? null : await lcRun(); // after a model review has read a tree no later round runs the line check; the closing read reads what changed
        else if (followMax() === 0) [lc, found] = await Promise.all([lcRun(), reviewFound(tree)]);
        else { found = reader === "review" ? await reviewFound(tree) : await (noBudget ? followOpen(tree) : followFound(tree, round + 1)); if (needsLineCheck(reader, lastReviewRan) && !lastRead) lc = await lcRun(); }
        if (!mayHandBack({ handBacks, max: followMax() })) { const capped = found; found = []; if (capped.length && await judgedFixTurn(capped, tree, round)) { proofStill = 0; continue; } } // the review's findings are handed back only while handBacks < max; unmet lines below still are. JUDGE SAME-RUN FIX: past that limit the judge's fixable ones get one more turn, and the proof reruns on it
        const byRule = ruleStatus(la.asks, pr, null, runNames(prior.intake)), empty = new Set(provesNothing(la.asks, pr, pb)), unmetAll = la.asks.flatMap<{ line: string; reason: string; gap?: number; raw?: string }>((line, i) => { if (optionalAsk(line)) return []; if (byRule[i]!.status !== "met") return [{ line: `${i + 1}. ${line}`, reason: byRule[i]!.reason ?? "" }]; if (empty.has(i + 1)) return [{ line: `${i + 1}. ${line}`, reason: `${provesNothingReason(pb!, i + 1)}. ${PROVES_NOTHING_FIX}` }]; return lc?.marks && !lc.marks.met.includes(i + 1) ? [{ line: `${i + 1}. ${line}`, reason: `it has a passing check, but a reviewer found a gap: ${lc.reasons?.[String(i + 1)] ?? "not stated"}`, gap: i + 1, raw: lc.reasons?.[String(i + 1)] ?? "not stated" }] : []; }); // the count decides; the reviewer's gaps are handed back too, as advice the session should close
        const go = gapOnce(handedGaps, unmetAll.filter((u) => u.gap !== undefined).map((u) => ({ n: u.gap!, line: u.line, reason: u.raw! })), round + 1), again = new Set(go.handBack.map((g) => g.n)); disputes.push(...go.disputes); // the second time a reviewer names the same line it is recorded, not handed back
        const unmet: { line: string; reason: string }[] = unmetAll.filter((u) => u.gap === undefined || again.has(u.gap)).map((u) => ({ line: u.line, reason: u.reason }));
        const lineUnmet = unmet.length; // the acceptance count is about the lines actually handed back
        proofStep(pr.failed, lineUnmet, found.length); if (noBudget && proofStill >= noProgressRounds()) break;
        for (const f of await unusedNewFiles(ctx.repoDir, ctx.baseSha, tree)) unmet.push({ line: `(not an acceptance line) ${f}`, reason: "no other file in the repository imports or names this new file, so a user cannot reach what it does. Mount it where it belongs (a page, a route, a registry, a menu) and prove that path, or remove it" });
        lineRounds.push(lc ? { met: lc.marks?.met.length ?? 0, unmet: unmet.length, usd: lc.usd } : { met: la.asks.length - lineUnmet, unmet: unmet.length, usd: null, ...(reader === "line-check" ? {} : { reader }) }); // no line check ran: the count is the round's own
        ctx.emit("acceptance.round", "implement", { round: round + 1, met: la.asks.length - lineUnmet, unmet: lineUnmet, ...(empty.size ? { pass_on_base_too: empty.size } : {}), ...(unmet.length > lineUnmet ? { unused_new_files: unmet.length - lineUnmet } : {}), ...(go.disputes.length ? { disputed: go.disputes.length } : {}) });
        if (!unmet.length) { if (await handBackTurn(found, "", round)) continue; break; } // with budgets off, proofStep counts the open review findings, so a round that hands back no fewer is a still round // REVIEW-THEN-FIX, then the proof again on the fixed tree
        const stray = Object.keys(pr.lines).filter((k) => Number(k) > la.asks.length || Number(k) < 1); // checks filed under a number that is no acceptance item
        if (!await handBackTurn(found, unmetBrief(unmet, stray.length ? `Your proof script passes, but ${stray.length} of its check numbers (${stray.slice(0, 6).join(", ")}) are not acceptance item numbers, so those checks count for no item. The first argument of loki_http and loki_cmd is the item's number in $LOKI_SCRATCH/acceptance.txt (1 to ${la.asks.length}), never a line number of the script. Renumber them.` : ""), round)) break;
        lineTurns++; // only a hand-back that carried unmet lines counts toward the acceptance turns
        continue;
      }
      proofStep(Math.max(1, pr.failed), Infinity); if (noBudget && proofStill >= noProgressRounds()) break; // the proof keeps failing the same number of checks
      const r = await resumeForProofScript(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, `Loki ran your proof script ($LOKI_SCRATCH/loki-proof.sh) by itself, in a new empty directory, and it did not pass: exit ${pr.exit === null ? "none (it did not finish in time)" : pr.exit}, ${pr.proved} PROVED and ${pr.failed} FAILED line(s). ${(pr.checks ?? []).some((c) => !c.ok) ? `${thinFailingText(pr.checks ?? []).replace(/\n\nEnd with the same finish line as before\.$/, "")}\n\n` : ""}This is the real end of its output:\n\n${pr.tail.slice(-4000)}\n\nFind out why it fails when it starts from nothing.${!(pr.checks ?? []).some((c) => !c.ok) && pr.exit !== 0 ? " A script that passed for you and fails for Loki usually depends on something your earlier commands left behind (a database, a file, a running server, an environment variable)." : ""} Fix the product if the product is wrong, or the script if the script is wrong, run it yourself with a new empty directory as its argument until it exits 0, leave it in place, and end with the same finish line.`);
      if (r.iterationId !== ids[ids.length - 1]) ids.push(r.iterationId); else break; // no room left to resume
      proofFails++;
      if (r.session.summary) session = { ...session, summary: `${session.summary ?? ""}\n\n[after Loki's own run of the proof failed, round ${round + 1}]\n${r.session.summary}` };
    }
    const preReviewReply = session.summary ?? ""; // the implement session's own last reply, with its per-item proof list; the review turn below replaces session.summary with its checklist answers
    let selfReview: Record<string, unknown> | null = null; // SR LOKI_E10_SELF_REVIEW: deterministic pre-delivery checks, then at most one bounded "-rv" review resume
    { const mode = selfReviewMode(); if (mode !== "off" && !thin && ctx.baseSha && !signal.aborted && !session.killed && session.exit === 0 && session.markers.done && !session.markers.specConflict && !session.markers.alreadyDone && !treeIsEmpty(ctx)) {
      const before = selfReviewChecks(ctx.repoDir, ctx.baseSha, treeStaged(ctx.repoDir, ctx.baseSha), task, ctx.outputs(), process.env, ctx.runDir);
      let after: ReviewItem[] | null = null, reply: string | null = null, turn: string | null = null;
      let guard: TurnGuardRecord | null = null, finish: FinishRecord | null = null;
      if (selfReviewWanted(before, mode)) { const fin = verifiedFinishOn() ? verifiedFinishBrief(ctx.repoDir, ctx.baseSha, before, task) : null, preTurn = fin || reviewTurnGuardOn() ? snapshotDiff(ctx.repoDir, ctx.baseSha) : null; const r = fin ? await runVerifiedFinish(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, fin.brief, verifiedFinishMaxTurns()) : await resumeForSelfReview(ctx, { ...unchained(), iterationId: ids[ids.length - 1]! }, session, selfReviewBrief(ctx.repoDir, before), selfReviewMaxTurns()); if (fin) finish = { fired: true, iteration: r?.iterationId ?? null, ...fin.record }; /* VF: a fresh finish session on the cut context, always guarded */ if (r) { turn = r.iterationId; if (!ids.includes(r.iterationId)) ids.push(r.iterationId); if (r.session !== session) { reply = r.session.summary ?? ""; guard = preTurn && !signal.aborted ? await reviewTurnGuard(ctx, preTurn, readOnly.map((f) => relative(ctx.repoDir, f.path)), signal) : null; if (!guard?.reverted && !r.session.killed && r.session.exit === 0 && r.session.markers.done && !r.session.markers.specConflict && !r.session.markers.alreadyDone) session = r.session; else session = { ...session, durationS: r.session.durationS }; } after = selfReviewChecks(ctx.repoDir, ctx.baseSha, treeStaged(ctx.repoDir, ctx.baseSha), task, ctx.outputs(), process.env, ctx.runDir); } } // only a clean LOKI_DONE review reply replaces the implement result: a review turn never turns a done run into a conflict; TG: a reverted turn keeps the pre-turn result
      selfReview = { mode, turn, items: settleItems(before, after, guard?.reverted ? null : reply), ...(guard ? { turn_guard: guard } : {}), ...(finish ? { finish } : {}) };
    } }
    // OUTSIDE CHECK: on every other road the only script so far is the author's own, which never counts for the label. One session that did not write the change now
    // writes a proof of the finished tree, and a line it finds not shown goes to the author once, as on the thin route. The review has had its turn and does not run again here.
    // With a Wall still being written beside this stage the machine asks once it is in (machine.ts outsideNow).
    const ended = !signal.aborted && !session.killed && session.exit === 0 && !incomplete && !session.markers.specConflict && !session.markers.alreadyDone && !treeIsEmpty(ctx);
    if (!thin && ended && !(wallEnabled() && prior.wall === undefined) && outsideDue(ctx))
      thinRec = await outsideProof(ctx, signal, { scratch, cardLine: card?.line ?? null, knownText: known?.text ?? null, ...(card?.pathAppend.length ? { pathAppend: card.pathAppend } : {}), proofRounds, author: (found, failing, text) => handBackTurn(found, failing, 0, text), reply: () => session.summary ?? "" });
    const refsRemoved = ctx.baseSha && !signal.aborted && !session.killed && session.exit === 0 && session.markers.done ? stripInventedReleaseRefs(ctx.repoDir, ctx.baseSha, treeStaged(ctx.repoDir, ctx.baseSha), task) : []; // CR: a reference the task never gives never ships, whatever the model wrote
    const pinnedUpdates = pinnedTestUpdateEnabled() && ctx.baseSha ? pinnedTestUpdates(ctx.repoDir, ctx.baseSha, session.summary ?? "", task) : []; // Z2: the UPDATED TEST lines of the final reply, each checked against base, head and the task
    if (process.env.LOKI_E10_REPRO === "1" && !plan && !thin && !signal.aborted && !session.killed && session.exit === 0) { let bad: { name: string; why: string }[] = []; try { bad = outOfRepoTests(ctx.repoDir, changedFiles(ctx.repoDir, ctx.baseSha, installOwned(ctx.repoDir, ctx.outputs().intake?.install_created))); } catch { /* unreadable tree: no re-ask */ } if (bad.length) { const redo = `${first.iterationId}-oor`; ids.push(redo); session = await ctx.sessions.run({ ...unchained(), brief: withStagePrefix(outOfRepoReask("Rewrite these new test files in place, keeping the same names and what they reproduce.", bad)), iterationId: redo }); } } // TEN-QUALITY-44: the repro test gets the Wall's out-of-repo check and one re-ask
    const testsReverted = restoreReadOnly(readOnly);
    // REVIEW-HOLDS (#698): the last point where the stage can have changed code (after the self review and the Wall restore). One closing read when a model review ran and the tree is not the tree it read; review_state records what the last read said.
    let reviewState: Record<string, unknown> | null = null;
    if (lastRead) {
      const endTree = (await worktreeTree(ctx.repoDir)) ?? "";
      if ((needsClosingRead({ reviewRan: true, tree: endTree, reviewedTree }) || (pendingFollow && lastAnswers.size > 0 && thinRec?.fix_turn?.undone !== true)) && endTree && !signal.aborted && !session.killed) await closingRead(endTree); // REVIEW-CONVERGE: a hand-back turn that changed nothing but wrote its reasons is read too, so its reasons are judged inside the run and nothing first appears at seal
      const final = lastRead as { level: string; findings: number; follow: boolean; still_open: string[] | null; tree: string; read: ReviewRead };
      // JUDGE ADJUDICATOR at the end of the stage: the findings a follow-up read still lists open, or, when no follow-up read ran, the first read's findings
      // the hand-back limit left (no turn here: the gates above already ran on this tree). A set already judged on this tree is not asked again.
      const openNow = final.follow && Array.isArray(final.still_open) ? final.still_open.map((x) => fullOf.get(x) ?? x) : !final.follow && !pendingFollow ? lastReadFound.map((x) => fullOf.get(x.slice(0, 300)) ?? x) : [];
      await adjudicate(openNow, endTree);
      reviewState = { level: final.level, findings: final.findings, follow: final.follow, still_open: final.still_open, changed_unread: !!endTree && endTree !== reviewedTree, tree: final.tree, read: final.read, disclosed, ...(loopDefects.length ? { defects: loopDefects } : {}) }; // SEAL-REUSE (#702, #691): the tree the last read saw and what it said, so seal can reuse a block read of the sealed tree
      if (thinRec?.still_open) reviewState = { ...reviewState, still_open: thinRec.still_open, changed_unread: false }; // THIN-WRAP T6: the fix turn was undone, so every finding handed back to it is still open (closure.ts reviewHolds)
      if (questions.length) { // REVIEW-CONVERGE: each disagreement is held as a question (closure.ts reviewHolds keeps it, hold_labels.ts shows it as one), with its record for the seal review and the Hub
        const so0 = reviewState["still_open"], qs = questions.map((q) => { const full = QUESTION_HOLD_LEAD + q.question, cut = full.slice(0, 300); fullOf.set(cut, full); return cut; });
        reviewState = { ...reviewState, questions, ...(Array.isArray(so0) ? { still_open: [...(so0 as string[]).filter((x) => !questions.some((q) => q.finding.slice(0, 300) === x)), ...qs] } : {}) }; // still_open null (no STILL OPEN line) keeps its own hold: fail-safe
      }
      if (judgedRec) reviewState = { ...reviewState, judged: judgedRec }; // JUDGE: the adjudicator's verdicts, as given
      const so = reviewState["still_open"]; if (Array.isArray(so) && so.length) reviewState = { ...reviewState, still_open_full: (so as string[]).map((x) => { const full = fullOf.get(x) ?? x, ins = judgeIns.get(x); return ins ? `${full} (Loki's judge: ${ins})` : full; }) }; // DELIVER-ENG: each open finding uncut, for the Hub and a rerun (seal reads still_open only)
    }
    const iterationId = ids[ids.length - 1]!;
    // E-68 classifies exit codes; a non-killed, marker-less non-zero exit is an error, never "done".
    if (scratch && ((!thin && !thinRec) || (session.markers.alreadyDone && existsSync(join(scratch.dir, PROOF_SCRIPT))))) keepProofScript(scratch.dir, ctx.runDir); // a session that changed nothing and drove the product may leave its checks: Loki runs them (seal.ts ALREADY-DONE-SHOWN) // THIN-WRAP, OUTSIDE CHECK: Loki already holds the prover's copy, and a script the author left in its fix turn never replaces it; the session's proof script leaves the scratch before it is removed; seal re-runs it
    const scratchRec = scratch ? bothCleanups(cleanupSessionScratch(scratch), thinRec?.scratch ?? null) : thinRec?.scratch ?? null; // RUN-SCRATCH: implement and its resumes have ended; stop what is left and remove the directory
    if (scratchRec && (scratchRec.stopped.length || scratchRec.left.length || !scratchRec.removed)) ctx.emit("scratch.cleanup", "implement", { when: "after the implement session", stopped: scratchRec.stopped, left: scratchRec.left, removed: scratchRec.removed, ...(scratchRec.kept ? { kept: scratchRec.kept } : {}) }); // Q1 SCRATCH-FINAL: the event on a normal run too; the receipt entry below
    let exit: ImplementExit | "error";
    if (session.killed || session.exit === MAX_TURNS_EXIT) { // a turn-cap stop is harness-owned and ends like a limit stop: NOT PROVEN, never BLOCKED
      exit = "killed";
    } else if (incomplete && session.exit === 0) { // S1b: the final text still has no finish line after the resumes: kept and sealed NOT PROVEN (seal unfinishedNotes), unless every acceptance line is met on a proof an independent prover session wrote, when seal only discloses it (#841)
      exit = "incomplete";
    } else if (session.markers.specConflict) {
      exit = "spec_conflict";
    } else if (session.markers.alreadyDone && treeIsEmpty(ctx)) { // an already-done claim over edits is a change, never "already satisfied": the edits are verified and kept, not discarded by commit
      exit = "already_done";
    } else if (session.markers.alreadyDone) {
      exit = "done";
    } else if (session.exit !== 0) {
      exit = "error";
    } else {
      exit = "done";
    }

    let conflictReason = session.markers.specConflict, decided: (NeverStopRecord & { decided: true; out_of_scope: string[]; removed: string[] }) | undefined;
    if (decide && (exit === "done" || exit === "already_done" || exit === "incomplete")) { // #746: what the decide attempt chose, and what it changed measured from git
      const assumption = assumptionOf(session.summary);
      if (assumption && DECIDE_REFUSED.test(assumption)) { exit = "spec_conflict"; conflictReason = `Loki will not pick this by itself: ${assumption}`; }
      else decided = { stage: "implement", conflict: decide.summary, assumption, consulted: false, decided: true, ...(decideSnap ? decideChanges(ctx.repoDir, ctx.runDir, ctx.baseSha, decideSnap) : { out_of_scope: [], removed: [] }) };
    }
    if (exit === "already_done") await settle(true); else there = null;
    const qcard = exit === "spec_conflict" && conflictReason ? await questionCard(ctx, task, conflictReason, session.summary ?? "", signal) : null; // #746: the plain card, made where the question is raised
    rounds.read(null);
    const lastSaid = productRunSaid(session.summary ?? ""), productRun = lastSaid === "none" ? productRunSaid(preReviewReply) : lastSaid; // RUNS-APP: a later turn's reply may not repeat the line
    ctx.emit("product.run", "implement", { said: productRun }); // the word only, never the line: nothing to mask
    const data: Record<string, unknown> = {
      exit, product_run: productRun,
      already_done_evidence: session.markers.alreadyDone, ...(there ? { already_satisfied: true, stop: (there as { stop: AlreadyStop }).stop, checks: (there as { checks: VerifyCheck[] }).checks } : {}),
      spec_conflict_reason: conflictReason, ...(qcard ? { spec_conflict_question: qcard } : {}),
      tests_reverted: testsReverted,
      impacted_tests: impacted, ...(known ? { repo_card: known.record } : {}), ...(plan && planHintsOn() ? { plan_hints: true } : {}), brief_files: bc.files, ...((): Record<string, unknown> => { try { const g = projectGuidanceRead(ctx.repoDir).record; return g.files.length ? { instructions: g } : {}; } catch { return {}; } })(), /* READ PATH: the instruction files sessions get, where from (base or tree) and the characters cut per file by the size budget */ ...(bc.pack ? { context_pack: bc.pack } : {}), // L022: the exact files the brief named; L021: pack paths and line ranges
      iteration_ids: earlyReviewCosts.length || discardedCosts.length || followCosts.length || thinRec?.proof_author.iteration_ids.length ? [...ids, ...(thinRec?.proof_author.iteration_ids ?? []), ...discardedCosts, ...earlyReviewCosts, ...followCosts] : ids, /* THIN-WRAP: the prover sessions are in the receipt's cost, never in ids (the author's resume chain) */ model: redone ? buildModelNow(ctx) : implModel, session_id: readSessionId(ctx.repoDir, iterationId), // MW-2
      duration_s: session.durationS, ...(session.exit === MAX_TURNS_EXIT && !session.killed ? { stop_cause: "max_turns", owner: "harness", limit_s: implementStage.limitS, elapsed_s: session.durationS, ...(capStopOf(session.summary) ? { session_cap: capStopOf(session.summary) } : {}) } : {}),
      ...(planChainMode ? { plan_chain: planChainMode } : {}),
      ...(sessionResume ? { session_resume: sessionResume } : {}),
      ...(finish ? { finish: { ...finish, compactions: compactionsOf(ctx, ids) } } : {}),
      ...(proofRounds.length ? { proof_rounds: proofRounds } : {}), ...(lineRounds.length ? { acceptance_rounds: lineRounds } : {}), ...(reviewFollow.length ? { review_follow: reviewFollow } : {}), ...(reviewState ? { review_state: reviewState } : {}), ...(disputes.length ? { acceptance_disputes: disputes } : {}), ...(scratchRec && (scratchRec.stopped.length || scratchRec.left.length || !scratchRec.removed) ? { scratch_cleanup: scratchRec } : {}), // RUN-SCRATCH: recorded only when the harness had to stop something or could not remove the directory // S1b: only when it fired, so an unchanged run's receipt keys stay as they were; compactions are seen on the SDK route only (null on the CLI route)
      ...(coverage ? { coverage_resume: coverage } : {}), ...(precedenceRec ? { precedence_check: precedenceRec } : {}), ...(namedRec ? { named_sites: namedRec } : {}), ...(pinConflict ? { pin_conflict: pinConflict } : {}), ...(pinnedUpdates.length ? { pinned_test_updates: pinnedUpdates } : {}), ...(claimAbsent ? { claim_absent: claimAbsent } : {}),
      ...(thin || thinRec ? { ...(thin ? { thin: true } : {}), proof_author: thinRec?.proof_author ?? thinNotRun("not reached").proof_author, ...(thinRec?.fix_turn ? { fix_turn: thinRec.fix_turn } : {}), ...(thinRec?.review_discarded ? { review_discarded: thinRec.review_discarded } : {}), ...(thinRec?.review_rounds?.length ? { review_rounds: thinRec.review_rounds } : {}) } : {}), // THIN-WRAP (#712): seal reads proof_author (proof_rerun.ts noOwnProofNotes)
      ...(neverStop || decided ? { never_stop: [...(neverStop ? [neverStop] : []), ...(decided ? [decided] : [])] } : {}),
      ...(contract ? { contract: true } : {}), ...(issueAcceptanceCapOn() && (issueAcceptanceOf(prior.intake).length || issue) && session.summary ? { final_reply: (preReviewReply && preReviewReply !== session.summary ? `${preReviewReply.slice(-12000)}\n\n[then, after the review turn]\n${session.summary.slice(-4000)}` : session.summary.slice(-16000)) } : {}), // Q1 ISSUE-ACCEPTANCE: the final reply the seal's line check reads
      ...(selfReview ? { self_review: selfReview } : {}), ...(refsRemoved.length ? { changelog_refs_removed: refsRemoved } : {}),
      ...(fragmentWriterOn() && session.summary ? { summary_tail: session.summary.slice(-1500) } : {}), // the release-note writer reads the final message
    };

    try { data["cost_split"] = implementSplitOf(ctx, data, costPhases, thinRec?.proof_author.iteration_ids ?? [], [...discardedCosts, ...earlyReviewCosts, ...followCosts], lineRounds); } catch { /* the split is a record only */ }
    if (exit !== "error") return { status: "completed", data };

    const stderrTail = session.stderrTail ?? ""; mkdirSync(ctx.runDir, { recursive: true }); const stderrPath = join(ctx.runDir, `${iterationId}.stderr.log`); writeFileSync(stderrPath, stderrTail, "utf8");
    data.stderr_path = stderrPath;

    return { status: "failed", reason: classifyExitCause(session.exit, false, undefined, stderrTail, ctx.provider), data };
  },
};
/** BASE-SYNC (#762): the merge's first task goes right before the quoted task (after the cache-stable rules), or first when no task block is found. */
export function withMergeTask(brief: string, block: string | null): string {
  if (!block) return brief;
  const at = brief.indexOf(TASK_LEAD);
  return at < 0 ? `${block}\n\n${brief}` : `${brief.slice(0, at)}${block}\n\n${brief.slice(at)}`;
}
const TASK_LEAD = taskBlock("")[0]!;
{ // BASE-SYNC (#762): after the session, whatever path the stage returned by, the merge intake left in progress is finished or undone before verify
  const runSession = implementStage.run.bind(implementStage);
  implementStage.run = async (ctx: RunContext, signal: AbortSignal): Promise<StageResult> => {
    const r = await runSession(ctx, signal), intake = ctx.outputs?.().intake as Record<string, unknown> | undefined;
    let fin: ReturnType<typeof finishBaseMerge> = null; try { fin = finishBaseMerge(ctx.repoDir, ctx.runId, intake); } catch (e) { process.stderr.write(`loki: base merge not finished: ${e instanceof Error ? e.message : String(e)}\n`); }
    if (!fin) return r;
    if (fin.state === "aborted" && fin.base_sha) ctx.baseSha = fin.base_sha; // the branch is back on the draft head: the change is measured from the draft's own base again
    if (fin.note) process.stderr.write(`loki: ${fin.note}\n`);
    return { ...r, data: { ...(r.data ?? {}), base_merge: { state: fin.state, files: fin.files, left: fin.left, ...(fin.base_sha && fin.state === "aborted" ? { base_sha: fin.base_sha } : {}), ...(fin.saved ? { saved: fin.saved } : {}) } } };
  };
}
export const stage = implementStage;

/** IMPLEMENT-COST: the stage's iteration ids, each with why it ran: a tag set where the session started (a hand-back's reason), else its suffix (the first build,
 *  the fresh retry "f", a missing proof script "-pf", the finish line "-fin", a conflict correction "-r", the Wall referee "-w"),
 *  the reviewer's and the thin prover's own sessions; anything else is "other_resume". Plus the tool-less calls the stage made: the line check (its
 *  recorded dollars) and the review adjudicator (the child ledger's judge-review-adjudicate lines of this run). util/cost_breakdown.ts implementCostSplit sums them. */
export function phaseOfIteration(id: string, runId: string, tags: ReadonlyMap<string, { phase: string }>, reviewer: ReadonlySet<string>, prover: ReadonlySet<string>): string {
  const t = tags.get(id); if (t) return t.phase;
  if (reviewer.has(id)) return "reviewer"; if (prover.has(id)) return "thin_prover";
  if (id === `${runId}-impl`) return "first_build"; if (id === `${runId}-implf`) return "retry";
  return /-pf$/.test(id) ? "proof_missing" : /-fin$/.test(id) ? "finish" : /-r$/.test(id) ? "conflict" : /-w[ab]?$/.test(id) ? "wall_referee" : id.startsWith(`${runId}-impl`) ? "other_resume" : "unattributed";
}
function implementSplitOf(ctx: RunContext, data: Record<string, unknown>, tags: ReadonlyMap<string, { phase: string; items: number }>, prover: readonly string[], reviewer: readonly string[], lineRounds: readonly { usd: number | null }[]): ReturnType<typeof implementCostSplit> {
  const ids = Array.isArray(data["iteration_ids"]) ? (data["iteration_ids"] as unknown[]).map(String) : [], rv = new Set(reviewer), pv = new Set(prover), lokiRoot = join(ctx.repoDir, ".loki");
  const sessions = [...new Set(ids)].map((id) => ({ id, phase: phaseOfIteration(id, ctx.runId, tags, rv, pv), items: tags.get(id)?.items ?? 0 }));
  let judgeUsd: number | null = 0, judgeSeen = false;
  try { for (const l of readFileSync(join(lokiRoot, "metrics", "child-sessions.jsonl"), "utf8").split("\n")) { if (!l.includes("judge-review-adjudicate")) continue; let r: Record<string, unknown>; try { r = JSON.parse(l) as Record<string, unknown>; } catch { continue; } if (r["run_id"] !== ctx.runId || r["phase"] !== "judge-review-adjudicate") continue; judgeSeen = true; judgeUsd = judgeUsd !== null && typeof r["usd"] === "number" ? judgeUsd + r["usd"] : null; } } catch { /* no ledger: no judge calls */ }
  const calls = [...(lineRounds.length ? [{ phase: "line_check", usd: lineRounds.reduce<number | null>((a, x) => (a === null || x.usd === null ? null : a + x.usd), 0) }] : []), ...(judgeSeen ? [{ phase: "review_adjudicate", usd: judgeUsd }] : [])];
  return implementCostSplit(lokiRoot, sessions, calls);
}
