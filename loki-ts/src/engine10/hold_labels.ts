// #746: one plain sentence per hold kind, for the dashboard and `loki status`. New file: no existing module owns user-facing wording for hold
// kinds (closure.ts owns their classification and is a calibration-list label file; a display table there would force a calibration run for a
// change that cannot move a label). Display only: nothing here reads or changes a verdict. The raw receipt line is always kept beside it.
import { escapeRegex } from "../util/regex_escape.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { openItems, withoutOwnLead } from "./closure.ts";
import { READER_LINE_LEAD, READER_SAYS } from "./quoted.ts";
import { conflictReasonOf, onlyUnmetered, questionOf } from "./events.ts";
import { checkedWords, holdsForWords, budgetHold, currentAttempt, outcomeOf, noModelOf, noModelSay, notOpenedWhy, prFailureOf, pushByHand, reasonOf, usageLimitOfRun, type NoModel, type Outcome, type PrFailure } from "./output.ts";
import { currentLabel, type EventEnvelope, type Verdict } from "./types.ts";
import type { BlameLayer } from "../metrics/blame.ts";
import { atomicWriteJson } from "../util/atomic.ts";
import { UNSAFE_TERMINAL_CHARS_RE, maskOutbound } from "../util/redact.ts"; import { sessionWords } from "../util/withheld.ts";
import { clipWords, collapseNotProven, firstSentence } from "../util/term_width.ts";
import { defectsIn, DEFECT_OPEN_LEAD, openFindings, readVerdict, type Defect } from "../util/label_gate.ts"; import { faultDid, faultOf } from "./receipt_story.ts";

/** Each row: the kind names that mean it (the closure.ts RULES name, its seal.ts held_by name, a deep check item), and the plain sentence. */
export const HOLD_LABELS: readonly { kinds: readonly string[]; plain: string }[] = [
  { kinds: ["Loki could not finish checking"], plain: "Loki ran into a problem of its own and could not finish checking this." },
  { kinds: ["verify stopped at its time limit"], plain: "Checking ran out of time before it finished." },
  { kinds: ["verify stopped at the run cap"], plain: "The run hit its overall time limit while checking." },
  { kinds: ["suite or check timed out"], plain: "A test run took too long and was stopped." },
  { kinds: ["suite aborted"], plain: "A test run was cut off before it finished." },
  { kinds: ["quick re-verify only"], plain: "After the last fix, only a quick check was run, not the full one." },
  { kinds: ["reverse-dependent tests dropped"], plain: "Some tests for code that depends on this change were left out." },
  { kinds: ["base not measured"], plain: "Loki did not check how this behaved before the change, so it cannot compare." },
  { kinds: ["holdout not executed"], plain: "The tests Loki set aside as an independent check did not run." },
  { kinds: ["acceptance check did not answer"], plain: "The check that reads each requirement did not give an answer." },
  { kinds: ["no fail-then-pass test"], plain: "No test was shown to fail before the change and pass after it." },
  { kinds: ["only agent-authored tests", "no agent-independent proof"], plain: "The only tests that ran were written by the same session that wrote the change." },
  { kinds: ["no tests executed"], plain: "No tests ran." },
  { kinds: ["Wall green on base"], plain: "Loki's own tests for this task already passed before the change, so they prove nothing." },
  { kinds: ["no check references a changed symbol", "changed symbol not referenced"], plain: "None of the checks that passed touch the code this change edited." },
  { kinds: ["added public function not exercised", "public function not exercised"], plain: "A new function was added and no independent test calls it." },
  { kinds: ["named spec site uncovered", "spec site uncovered"], plain: "A place the task names has no test tied to it." },
  { kinds: ["acceptance line not addressed"], plain: "One of the requirements was not addressed." },
  { kinds: ["proof re-run did not pass"], plain: "Loki re-ran the proof itself and it did not pass." },
  { kinds: ["named site unchanged without a reason"], plain: "A place the task names was left unchanged and no reason was given." },
  { kinds: ["review block or UNMET", "review block"], plain: "The reviewer found a problem that has to be fixed." },
  { kinds: ["weakened or changed tests", "weakened test"], plain: "An existing test was changed in a way that makes it easier to pass." },
  { kinds: ["hidden or ignored files changed during the run"], plain: "A file that git ignores was created or changed during the run." },
  { kinds: ["unfinished session"], plain: "The coding session stopped before it said it was done." },
  { kinds: ["fix round skipped, suite failures unproven"], plain: "A fix round was skipped, so some test failures were not looked at." },
  { kinds: ["time ran out"], plain: "The run ran out of time." },
  { kinds: ["open choice the issue does not decide", "open note"], plain: "The issue left a choice open and Loki picked one. Check that it is the one you want." },
  { kinds: ["fails the same way on base (environment)"], plain: "This test fails the same way without the change, so the cause is the project or this machine." },
  { kinds: ["no runner or no test command"], plain: "Loki found no way to run this project's tests." },
  { kinds: ["test command does not run"], plain: "This project's test command does not run on this machine, with or without the change." },
  { kinds: ["shared test setup changed"], plain: "The change edits a file every test loads." },
  { kinds: ["shared test stand-in changed"], plain: "The change edits a stand-in (mock) that other tests use." },
  { kinds: ["test runner settings changed", "runner config", "test settings changed"], plain: "The change edits the settings the tests run with." },
  { kinds: ["unrelated edit"], plain: "The change also edits a file or a function that has nothing to do with the task, and no passing check asks for it." },
  { kinds: ["protected file changed"], plain: "The change edits a file that decides how the tests run. Read it and accept it if it is what you want." },
  { kinds: ["intended change to a test"], plain: "A test as it was before the change fails on the change. Accept it if that behavior is what you asked for." },
  { kinds: ["target merged in"], plain: "This only merges the target branch in. Every check that ran passes on the merge, and nothing in it is this run's work to prove." },
  { kinds: ["merge not read"], plain: "The run merged another branch in, and Loki could not tell its own edits from what the merge brought." },
  { kinds: ["conflict resolution leaves something out"], plain: "The way a merge conflict was resolved leaves out something one of the two sides did." },
  { kinds: ["merge result fails"], plain: "The change passes by itself and fails once it is merged with the branch it goes into." },
  { kinds: ["merge result not checked"], plain: "Loki did not check the change merged with the branch it goes into." },
  { kinds: ["test runner settings not read"], plain: "Loki could not read the settings the tests run with, so it cannot say what the tests load." },
  { kinds: ["link added"], plain: "The change adds a link where a file or folder was expected." },
  { kinds: ["named file elsewhere"], plain: "A file the task names was put in another place." },
  { kinds: ["container sandbox"], plain: "The container Loki checks in could not do what this needs: it has no network, its packages are read-only, or the image lacks a tool. Name an image that has it in LOKI_SANDBOX_IMAGE, or run with --isolation worktree,host." },
  { kinds: ["ignore rules changed"], plain: "The list of files that stay out of the repository changed during the run, so a new file may be missing from the change." },
  { kinds: ["harness-owned failure"], plain: "A failure came from Loki itself, not from the change." },
  { kinds: ["system interpreter"], plain: "The tests ran on the machine's own Python, not the project's." },
  { kinds: ["Wall test not executed or discarded"], plain: "One of Loki's own tests for this task did not run or was thrown out." },
  { kinds: ["Wall test fails at its committed path"], plain: "One of Loki's own tests for this task fails where it was committed." },
  { kinds: ["sentence without a test"], plain: "None of Loki's own tests covers one sentence of the task." },
  { kinds: ["Wall copy or clause"], plain: "Loki could not keep a copy of one of its own tests." },
  { kinds: ["review did not run"], plain: "The reviewer did not run." },
  { kinds: ["commit hook refused"], plain: "The repository's own commit hook refused this change." },
  { kinds: ["secret match"], plain: "The branch was not pushed because something that looks like a secret is in it." },
  { kinds: ["check not run"], plain: "A check did not run." },
  { kinds: ["a check fails", "check fails"], plain: "A check failed." },
  { kinds: ["implement stopped at its limit"], plain: "The coding session was stopped at its limit before it finished." },
  { kinds: ["spec conflict"], plain: "Loki needs a decision from you before it can go on." },
  { kinds: ["verify not proven"], plain: "Checking left something unproven." },
  { kinds: ["config in commit"], plain: "The change edits test, build or lint settings the task did not ask for." },
  { kinds: ["review open"], plain: "Review findings from the coding stage are still open." },
  { kinds: ["no stronger model allowed"], plain: "The model this run was allowed to use could not finish this. Loki needs your word to use a stronger one." },
  { kinds: ["review question"], plain: "The reviewer and the builder disagree on what the issue asks. Loki needs your answer." },
  { kinds: ["review defect"], plain: "A reviewer found a fault. It is still open." },
  { kinds: ["review note"], plain: "The reviewer left a note (a limit, a piece of information or a question). It does not hold the label." },
  { kinds: ["one reviewer", "reviewer"], plain: "No second reviewer looked at this change." },
  { kinds: ["full suite"], plain: "The full test suite was not run." },
  { kinds: ["full test command"], plain: "The project's full test command was not run." },
  { kinds: ["app boot"], plain: "Loki did not start the app to check it runs." },
  { kinds: ["security scan"], plain: "The security scan did not run." },
];
const BY_KIND = new Map<string, { kinds: readonly string[]; plain: string }>(HOLD_LABELS.flatMap((r) => r.kinds.map((k) => [k, r] as const)));

/** Shared with proof_rerun.ts. Match only the exact receipt notes so a quoted failure cannot become a missing script. */
export const NO_OWN_PROOF_NOTE = "no proof script: the session left nothing Loki could run itself, so no acceptance line is proved by Loki's own run";
export const NO_INDEPENDENT_PROOF_NOTE = "no proof script: the independent proof session left nothing Loki could run itself, so no acceptance line is proved by Loki's own run";
const MISSING_SCRIPT = "missing proof script";
const missingScript = (line: string): string | null => line === NO_INDEPENDENT_PROOF_NOTE ? "the independent verifier left no proof script for Loki to run"
  : line === NO_OWN_PROOF_NOTE ? "the session left no proof script for Loki to run" : null;
const SCRIPT_TODO = "Start the task again so Loki can generate and run a proof script";
/** The layer of each hold kind HOLD_LABELS names (the closure.ts RULES names and their seal.ts held_by aliases). A convention that starts from the
 *  classes closure.ts assigns, not a measurement: every step read from this table says `mapped`. The kinds that never hold a label are NO_STEP_KINDS. */
export const LAYER_BY_KIND: Readonly<Record<string, BlameLayer>> = {
  // harness
  [MISSING_SCRIPT]: "harness",
  "Loki could not finish checking": "harness", "verify stopped at its time limit": "harness", "quick re-verify only": "harness", "reverse-dependent tests dropped": "harness",
  "base not measured": "harness", "holdout not executed": "harness", "acceptance check did not answer": "harness", "harness-owned failure": "harness",
  "Wall test not executed or discarded": "harness", "Wall copy or clause": "harness", "sentence without a test": "harness", "test runner settings not read": "harness", "Wall test fails at its committed path": "harness", "review did not run": "harness", "Wall green on base": "harness",
  "implement stopped at its limit": "harness",
  // tool (3)
  "suite or check timed out": "tool", "suite aborted": "tool", "check not run": "tool",
  // model: a conflict with the target is solved in the change, by the next start's first task (util/base_guard.ts continueBaseSync)
  "branch does not merge": "model",
  "no fail-then-pass test": "model", "only agent-authored tests": "model", "no agent-independent proof": "model", "no tests executed": "model", "runner config": "model", "shared test setup changed": "model", "shared test stand-in changed": "model", "test runner settings changed": "model", "test settings changed": "model",
  "unrelated edit": "model", "protected file changed": "model", "intended change to a test": "model", "merge result fails": "model", "merge result not checked": "harness", "merge not read": "harness", "conflict resolution leaves something out": "model",
  "link added": "model", "named file elsewhere": "model", "ignore rules changed": "model", "commit hook refused": "model",
  "no check references a changed symbol": "model", "changed symbol not referenced": "model", "added public function not exercised": "model", "public function not exercised": "model",
  "named spec site uncovered": "model", "spec site uncovered": "model", "acceptance line not addressed": "model", "proof re-run did not pass": "model",
  "named site unchanged without a reason": "model", "review block or UNMET": "model", "review block": "model", "weakened or changed tests": "model", "weakened test": "model",
  "hidden or ignored files changed during the run": "model", "unfinished session": "model", "fix round skipped, suite failures unproven": "model", "a check fails": "model",
  "check fails": "model", "config in commit": "model", "review open": "model", "review defect": "model",
  // environment
  "container sandbox": "environment", "fails the same way on base (environment)": "environment", "no runner or no test command": "environment", "test command does not run": "environment", "system interpreter": "environment",
  "verify stopped at the run cap": "environment", "time ran out": "environment",
  // task (3): REVIEW-CONVERGE "review question" is a reviewer and builder disagreement on what the issue means
  "open choice the issue does not decide": "task", "spec conflict": "task", "target merged in": "task", "review question": "task", "no stronger model allowed": "task",
  // unknown (3): each is a mixed bag in seal.ts; the detail is resolved first, and what is left names no owner
  "open note": "unknown", "verify not proven": "unknown", "secret match": "unknown",
};
/** Why an item is open, or why a run ended early. change: the change itself. environment: this machine, a tool or service a check needed, or the provider
 *  account. loki: Loki's own limit or fault. person: only a person can settle it, or a person chose it (a stop, an open choice). */
export type Cause = "change" | "environment" | "loki" | "person";
const CAUSE_OF_LAYER: Readonly<Record<BlameLayer, Cause | null>> = { model: "change", harness: "loki", tool: "environment", environment: "environment", routing: "environment", task: "person", unknown: null };
/** The cause of a hold kind. null: the records do not say, which a surface prints as it is and never as the change's fault. */
export const causeOfKind = (kind: string): Cause | null => CAUSE_OF_LAYER[LAYER_BY_KIND[kind] ?? "unknown"];

/** The cause of one open line that has no recorded one (a receipt comment, a pull request body). */
export const causeOfLine = (line: string): Cause | null => causeOfKind(itemOf("verify not proven", line).kind);
/** An item a person was asked to decide, which stays open until they answer it (util/work_record.ts). What ended a run early is theirs too, but the next start settles it. */
const ENDED_BY: ReadonlySet<string> = new Set(["stopped", "cost limit", "time limit", "part limit", "missing price", "cost record", "spec conflict", "policy"]);
export const asksPerson = (i: Pick<LeftItem, "id" | "kind" | "cause">): boolean => i.cause === "person" && i.kind !== "unread" && !ENDED_BY.has(i.kind) && !i.id.startsWith("pr:");
/** holds: "yes" the line holds the label, "no" for your information (the run was labelled VERIFIED or ALREADY_SATISFIED, or the line is a
 *  disclosure), "unknown" a line no rule knows on a run below VERIFIED (shown with no tag). */
export interface PlainHold { kind: string; plain: string; holds: "yes" | "no" | "unknown"; raw: string }
/** The two lines seal.ts writes when a session claims a spec conflict (seal.ts CLAIM_REFUTED and CLAIM_NOT_MEASURED, each followed by ": "). Literal
 *  copies, so the dashboard server never loads seal.ts; tests/min/fixtures/control-ui.ts checks they still equal the seal.ts constants. */
export const CLAIM_REFUTED_LINE = "conflict claimed by the session; these failing checks label the run FAILED, as they would with no claim";
export const CLAIM_NOT_MEASURED_LINE = "conflict claimed by the session and not measured by Loki, so it labels nothing";
export const CLAIM_CHECKS_FAILED = "checks failed under a claimed conflict", CLAIM_NOT_MEASURED_KIND = "conflict claimed, not measured";
const SHOWN_CHECKS = 3;
/** "a, b, c and N more": at most `max` names of a comma list, then how many were left out. */
export const namesAndMore = (names: readonly string[], max: number): string => names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
/** The two conflict-claim lines: the refuted one names the failing checks that label the run FAILED (it holds), the unmeasured one changes nothing. */
function claimLine(line: string, given: boolean): PlainHold | null {
  if (line.startsWith(`${CLAIM_REFUTED_LINE}: `)) {
    const checks = line.slice(CLAIM_REFUTED_LINE.length + 2).split(", ").map((c) => c.trim()).filter(Boolean);
    return { kind: CLAIM_CHECKS_FAILED, plain: `These checks failed: ${namesAndMore(checks, SHOWN_CHECKS)}.`, holds: given ? "no" : "yes", raw: line };
  }
  if (line.startsWith(`${CLAIM_NOT_MEASURED_LINE}: `) || line === CLAIM_NOT_MEASURED_LINE) return { kind: CLAIM_NOT_MEASURED_KIND, plain: "The session said these failures were already there. Loki did not measure that claim, so it changed nothing.", holds: "no", raw: line };
  return null;
}
/** #929: a check the container itself could not run (runner/container_check.ts SANDBOX_HOLD). benchmarks/h2h/h2h.py SANDBOX_SIGNS counts these in a gate run,
 *  and the holds whose own words say the network, or packages that could be written, were missing. */
export const SANDBOX_KIND = "container sandbox";
/** Lines of the record that no rule names and that are not a sentence a person can read, each with the sentence that says what it means. Read when a line is shown, so an old
 *  record reads well too; the stored line, its kind and whether it holds the label are not touched. */
const PLAIN_LINES: readonly [RegExp, (m: RegExpExecArray) => string][] = [
  [/^run cancelled by (?:SIGINT|request)$/, () => "You stopped this run."],
  [/^run cancelled by \S+$/, () => "The run was stopped."],
  [/^run stopped by (.+)$/s, (m) => `The run was stopped by ${m[1]}.`],
  [/^scope not determined; all edits committed$/, () => "Loki could not tell which files belong to this task, so every edit it made is in the change. Look for files that do not belong."],
  [/^council$/, () => "No group of reviewers looked at this change."],
  [/^wall result not recorded by verify$/, () => "The record does not say how Loki's own tests for this task ended."],
  [/^repo not recorded by intake$/, () => "The record does not name the repository."],
  [/^visual evidence skipped: no changed page files\b/, () => "No pictures were made, because the change touches no page."],
  [/^visual evidence skipped: playwright not resolvable in the repo$/, () => "No pictures were made, because this project does not have Playwright."],
  [/^visual evidence skipped: (.+)$/s, (m) => `No pictures were made: ${m[1]}.`],
  [/^baseline: (\d+) pre-existing failing check\(s\) \(not blocking\), (\d+) introduced$/, (m) => `${m[1] === "1" ? "1 check was" : `${m[1]} checks were`} already failing before this change, and the change broke ${m[2] === "0" ? "none" : m[2]}.`],
  [/^baseline: \d+ pre-existing failing check\(s\).*?; baseline: /s, (m) => { const all = [...m.input.matchAll(/baseline: (\d+) pre-existing failing check\(s\) \(not blocking\), (\d+) introduced/g)], broke = all.map((x) => x[2]!).filter((x) => x !== "0"); return `Checks already failing before this change, one count for each test run: ${all.map((x) => x[1]).join(", ")}. The change broke ${broke.length ? broke.join(", ") : "none"}.`; }],
  [/^changed symbol named by no passing check(?: \([^)]*\))?: (.+)$/s, (m) => `No check that passed names this code: ${m[1]}`],
  [/^relevant test already failing on base with the same errors[^:]*(?:: (.+))?$/s, (m) => `A test of this code was already failing in the same way before this change${m[1] ? `: ${m[1]}` : "."}`],
  [/^skipped by the repo on base and head: (.+)$/s, (m) => `The project itself skips this test, with and without the change: ${m[1]}`],
  [/^not excused: (.+?)(?: \(`.*`\))?: every failing id is red on base but /s, (m) => `This check fails with and without the change, but not in the same way, so Loki does not excuse it: ${m[1]}`],
  [/^Loki ran the proof script without the change and it did not show the change: /, () => "The proof also passes in part without the change, so it does not show what the change did."],
  [/^Loki did not compare the proof script with the code before the change: (.+?)(?: \(disclosed.*)?$/s, (m) => `Loki did not run the proof on the code before the change: ${m[1]}.`],
  [/^already done claimed; /, () => "The session said the work was there already. Loki ran its own check and could not confirm it."],
  [/^the receipt comment carries no copy of the signed record\b/, () => "The comment on the pull request holds no copy of the signed record."],
  [/^receipt comment not signed\b/, () => "The comment on the pull request is not signed."],
  [/^check not counted: it read nothing of the product or the tree when it ran: (.+?) \| exit /s, (m) => `This check did not count, because it read nothing of the product: ${m[1]}.`],
  [/^ran no test in verify, runs in the proof script \([^)]*\): (.+)$/s, (m) => `This test ran only in Loki's proof, not in the first round of checks: ${m[1]}`],
  [/^fix in run: (\d+) rounds? run, (\d+) kept\b/, (m) => (m[1] === "0" ? "Loki did not try another round of fixes." : `Loki tried ${m[1]} more round${m[1] === "1" ? "" : "s"} of fixes and kept ${m[2] === "0" ? "none" : m[2]}.`)],
  [/^open item \d+ \([^)]*\): (.+)$/s, (m) => upper1(m[1]!)],
  [/^no model reviewed this change\b/, () => "No model reviewed this change."],
  [/^config fence restored changes to test, build, lint or type config or a lockfile the task did not ask for: (.+)$/is, (m) => `Loki took back edits to settings or lock files the task did not ask for: ${m[1]}`],
  [/^a session left the checkout on branch \S+; Loki put it back on (\S+)/, (m) => `The build switched to another branch, so Loki moved the work back to ${m[1]}.`],
  [/^dirty tracked tree: ([^;]+)/, (m) => `The folder had edits that were not committed: ${m[1]}`],
  [/^(?:reviewer note, not handed back|reader note|cross-review flag \([^)]*\))(?: and not a hold|, not a hold)?: (?:[A-Z]{4,}: )?(.+)$/s, (m) => `A reviewer noted: ${m[1]}`],
];
const upper1 = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
/** The plain sentence of a line no rule names; null when the line's own words are kept. */
export function plainRecordLine(line: string): string | null {
  const t = line.trim().replace(/ \(disclosed, [^()]*(?:\([^()]*\)[^()]*)*\)$/, "");
  for (const [re, say] of PLAIN_LINES) { const m = re.exec(t); if (m) return say(m); }
  return null;
}
/** label_gate can reject a passing check when a different implementation gives the same answers.
 * A held_by detail starts with the reason. Older receipts wrap it in the generic proof label. */
export function comparisonGap(detail: string): string | null {
  const m = /^(?:no test shown to fail on the base commit and pass on the change(?:, by a check that counts)?: )?No check tells this change from one that ([a-z][a-z ,]{1,200})\. Add a value where they differ\.(?: |$)/.exec(detail);
  return m ? "The checks cannot rule out a version that " + m[1] + "." : null;
}
const COMPARISON_TODO = "Add a test with an input where the two versions differ. State the expected result and run the checks again";
/** One raw receipt line to its plain sentence, per line (never merged). A line no rule and no row above knows keeps its own first sentence, never a generic label. */
export function plainHold(raw: string, r: { verdict: string | null; heldByKinds: readonly string[] }): PlainHold {
  const line = String(raw ?? "");
  const given = r.verdict === "VERIFIED" || r.verdict === "ALREADY_SATISFIED";
  const claim = claimLine(line, given); if (claim) return claim;
  const missing = missingScript(line);
  if (missing) return { kind: MISSING_SCRIPT, plain: missing, raw: line, holds: given ? "no" : "yes" };
  const exact = BY_KIND.get(line.trim()) ?? (line.includes("the container sandbox") ? BY_KIND.get(SANDBOX_KIND) : undefined), item = openItems({ not_proven: [line] })[0];
  const kind = exact ? exact.kinds[0]! : item ? (item.kind.startsWith("other: ") ? "other" : item.kind) : "disclosure";
  const row = exact ?? BY_KIND.get(kind);
  const known = row ? null : plainRecordLine(line), plain = row ? row.plain : known !== null ? clipWords(known, 240) : firstSentence(line, 200);
  const held = !!row && row.kinds.some((k) => r.heldByKinds.includes(k));
  const holds: PlainHold["holds"] = given || !item ? "no" : kind !== "other" || held ? "yes" : "unknown"; // a line openItems keeps is a hold; one no rule names is "unknown", never called a hold or information
  return { kind, plain: comparisonGap(line) ?? plain, holds, raw: line };
}

// #760 F2: the display label a person reads (terminal, pull request, dashboard), derived from the signed receipt and the run's own records and never
// stored in them. VERIFIED, FAILED and every other verdict show as they are; a receipt verdict of NOT PROVEN shows TESTED only when every
// acceptance line is met, Loki's own proof passed or did not run, no check fails on the change, the branch is not known to conflict with its target,
// and every item that holds the label is a check that did not run or a call for the person (at most five). Nothing that gates reads this.
export type HoldClass = "work" | "proof" | "decision" | "disclosure";
/** The class of each hold kind (closure.ts RULES names, openItems kinds, seal.ts held_by kinds, the deep items). A kind not listed is "work" (cautious). */
export const HOLD_CLASS: Readonly<Record<string, HoldClass>> = {
  "Loki could not finish checking": "proof", "verify stopped at its time limit": "proof", "verify stopped at the run cap": "proof", "suite or check timed out": "proof",
  "suite aborted": "proof", "quick re-verify only": "proof", "reverse-dependent tests dropped": "proof", "base not measured": "proof", "holdout not executed": "proof",
  "container sandbox": "proof", "acceptance check did not answer": "proof", "fails the same way on base (environment)": "proof", "no runner or no test command": "proof", "test command does not run": "proof", "test runner settings not read": "proof", "runner config": "decision",
  "harness-owned failure": "proof", "system interpreter": "proof", "Wall test not executed or discarded": "proof", "Wall test fails at its committed path": "proof", "sentence without a test": "proof", "review did not run": "proof", "check not run": "proof",
  "app boot": "proof",
  "shared test setup changed": "decision", "shared test stand-in changed": "decision", "test runner settings changed": "decision", "test settings changed": "decision", "link added": "decision", "named file elsewhere": "decision",
  "unrelated edit": "decision", "protected file changed": "decision", "intended change to a test": "decision", "merge result fails": "work", "merge result not checked": "proof", "target merged in": "proof", "merge not read": "work", "conflict resolution leaves something out": "work",
  "weakened or changed tests": "decision", "weakened test": "decision", "open choice the issue does not decide": "decision", "open note": "decision", "branch does not merge": "work", "config in commit": "decision",
  "review defect": "work", "review note": "disclosure", "one reviewer": "disclosure", "reviewer": "disclosure", "full suite": "disclosure", "full test command": "disclosure", "security scan": "disclosure",
  "conflict claimed, not measured": "disclosure", "disclosure": "disclosure", "review question": "decision", "no stronger model allowed": "decision",
};
export const holdClassOf = (kind: string): HoldClass => HOLD_CLASS[kind] ?? "work";
export const DISPLAY_READY = "TESTED", MAX_READY_ITEMS = 5;
/** One item that holds the label, for a person: what it is, the file or check it names (null when it names none), and the one thing to do. */
export interface DisplayItem { advice?: ItemAdvice /* JUDGE: the end-of-run advice for this item, display only */; kind: string; class: HoldClass; what: string; file: string | null; todo: string; raw: string; n?: number /* DELIVER-ENG C: how many held_by entries read as this same line (printed "x2"); absent is 1 */; name?: string /* the file before a recorded reason was added to it */; cause?: Cause | null /* the cause the receipt recorded for it (held_by[].cause); absent: causeOfKind */ }
export interface DisplayLabel { label: string; reason: string | null; items: DisplayItem[]; reviewerNotes: number; disclosures: number; rest: string[]; /** set only when the run built nothing because the work was there: its one next step */ next?: string }
/** What the receipt and the run already hold. heldBy is receipt.json held_by (null when the receipt could not be read or predates it: then notProven
 *  is classified line by line). baselineLine is verify's baseline_line, which seal lists whole and never holds. prScopeOk false: the pull request
 *  stage found the branch would merge something the run did not measure (a hold the receipt cannot name). branchMerges: lane F1's fact, null unknown. */
export interface DisplayFacts {
  verdict: string | null; outcome?: string | null; receiptRead?: boolean;
  notProven: readonly string[]; heldBy?: readonly { kind?: unknown; detail?: unknown; cause?: unknown }[] | null; baselineLine?: string | null;
  acceptance?: readonly { status?: unknown; line?: unknown; reason?: unknown; disputed?: unknown; optional?: unknown }[] | null; proofExit?: number | null; failingChecks?: readonly string[];
  prExists?: boolean; branchMerges?: boolean | null; conflicts?: string[]; target?: string | null; prScopeOk?: boolean; prScopeReason?: string | null;
  /** DELIVER-ENG C: the recorded reason of each check that did not run (receipt checks[].reason), by check name, so its line says why. */
  checkReasons?: Readonly<Record<string, string>>;
  /** JUDGE: the end-of-run advice by item key (adviceKey), from the run's "judge" event (key end-advice) or <runDir>/advice.json. Display only: it never moves the label. */
  advice?: Readonly<Record<string, ItemAdvice>> | null;
  /** The issue intake preflight's stop (features/issue_preflight.ts PreflightStop, receipt issue_preflight.stop): the run made no change because prior art
   *  already covers the issue. null when the run was not stopped. */
  preflightStop?: { kind?: unknown; pr?: unknown; reason?: unknown; evidence?: unknown; tested?: unknown; shown?: unknown; unrun?: unknown; merged_on?: unknown } | null;
  /** False when the run itself decided, after rounds that moved nothing, that no step left could help: the same start again would end the same way. */
  rerunHelps?: boolean;
  /** What was found after the receipt was sealed and holds the label whatever the receipt says: the pull request step's own scan, and the last check (lastCheckItems). */
  late?: readonly DisplayItem[];
  /** The change touches no code file (receipt text_only, or the receipt.sealed event for a reader with no receipt): three kinds of hold read as one item. */
  textOnly?: boolean;
  /** The reviewer findings the receipt records (util/label_gate.ts defectsIn): what Loki did with each is told beside it. */
  defects?: readonly Defect[];
  /** Set when the receipt says VERIFIED and today's rule reads it lower: the sentence that is its reason (loki_version of the run). */
  reread?: string;
}
const THERE_DONE = "Nothing to do";
/** The command a person types to run a check by its name ("vitest:web/tests/a.test.ts"), from the command Loki ran: that one names the file from its own package's
 *  folder, so the line goes there first. */
export function checkCommand(name: string, cmd: string): string {
  const path = name.slice(name.indexOf(":") + 1), file = cmd.split(" ").find((w) => path.endsWith(`/${w.replace(/^\.\//, "")}`)), dir = file ? path.slice(0, -file.replace(/^\.\//, "").length - 1) : "";
  return `${dir && file!.includes("/") ? `cd ${dir} && ` : ""}${cmd.replace(/\bnpx --no-install /, "npx ")}`;
}
/** The one line for checks an earlier pull request left unrun: named beside a result, never part of it. */
export const unrunSay = (xs: readonly { check: string; command: string | null }[]): string => xs.length ? `${xs.length === 1 ? "One earlier check" : `${xs.length} earlier checks`} could not run and ${xs.length === 1 ? "is" : "are"} not part of this: ${xs.slice(0, 3).map((x) => `${x.check}${x.command ? ` (to run it: ${x.command})` : ""}`).join("; ")}${xs.length > 3 ? ` and ${xs.length - 3} more` : ""}` : "";
/** The next step when Loki only read that the work is there: no test of it ran, so a person looks before they rely on it. */
export const THERE_LOOK = "Look at the code it named; if it does not do what you asked, start over";
/** The same step when a merged pull request says it is for this issue: then the work is most likely done and the issue is what is open. */
export const thereMerged = (pr: number): string => `Read #${pr}, which was merged for this. If it does what you asked, close the issue`;
export const THERE_UNTESTED = "No test ran to show it, so look at the code named here; if it does not do what you asked, start over";
/** A run that built nothing because the work was there already: what is there, the pull request that did it when it is known, and the evidence. Its label says
 *  the work was there (never that a change failed, never VERIFIED); what the signed record says is decided by what ran (stages/seal.ts). Pure. */
export function preflightStopText(stop: NonNullable<DisplayFacts["preflightStop"]>): { reason: string; next: string } {
  const one = (v: unknown, n: number): string => String(v ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
  const reason = one(stop.reason, 400) || (stop.kind === "merged_pr" && Number.isInteger(stop.pr) ? `merged pull request #${stop.pr as number} covers it already` : "the work is there already");
  const ev = (Array.isArray(stop.evidence) ? stop.evidence : []).map((e) => one(e, 160)).filter(Boolean).slice(0, 2);
  return { reason: `${reason}${ev.length ? `. Evidence: ${ev.join("; ")}` : ""}`, next: stop.tested === false ? THERE_UNTESTED : stop.kind === "already_there" && Number.isInteger(stop.pr) && typeof stop.merged_on === "string" ? `${THERE_DONE}. #${stop.pr as number} did this on ${stop.merged_on}, so you can close the issue` : `${THERE_DONE}. If you want it built anyway, start over` };
}
/** JUDGE END-OF-RUN ADVICE (features/opus_consult.ts endOfRunAdvice): per held item of class work or decision, whether another run can help, the one next
 *  step in plain words and why. It replaces the fixed todo sentence for that item only; the fixed sentences stay the fallback. Never signed: it lives on the
 *  display data (items[].advice), the judge event and <runDir>/advice.json, never in receipt.json. */
export interface ItemAdvice { can_another_run_help: boolean; next: string; why: string; already_done?: boolean; evidence?: string[] }
/** ALREADY-DONE (e10-20261210T173128Z-1a40): the next step of an item the judge showed is already done, with the evidence it named. */
export const alreadyDoneNext = (evidence: readonly string[]): string => `The change already does this: ${evidence.join("; ").replace(/\.$/, "")}. No further run is needed; confirm and mark it fair.`;
export const ADVICE_FILE = "advice.json", ADVICE_KEY = "end-advice";
/** The key an item's advice is filed under: its kind and the file or raw line it names. */
export const adviceKey = (it: Pick<DisplayItem, "kind" | "file" | "raw">): string => `${it.kind}\n${it.file ?? it.raw}`;
const RERUN_TEXT = /\bloki start\b|\bre-?run\b|\b(run|start|try)\b[^.]*\bagain\b|\brun loki\b/i;
/** The next step an item gets when the judge says another run cannot help and its sentence still asked for one. */
export const NO_RERUN_NEXT = "Fix or decide it in the pull request before you merge; another run with the same inputs will not change it";
/** Work started from words whose pull request is open: the same words go on with it on the machine whose record knows it (commands/issues_run.ts takeStep). The run's
 *  last line, the Hub's pages and its retry route all say this one sentence. */
export const WORDS_PR_NEXT = "Start it again with the same words on the machine it ran on; it goes on with the open pull request";
const cleanText = (v: unknown, n: number): string | null => (typeof v === "string" && v.trim() ? v.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, n) : null);
/** The advice schema check: {items: [{key, can_another_run_help, next, why}]} for the keys asked, or null. A next sentence that tells the person to run loki
 *  start again while can_another_run_help is false is dropped (that item keeps the fixed sentence). Pure. */
/** `passing` is by item key: the passing check names of THAT item's own acceptance line, given only for an "acceptance line not addressed" item whose line has
 *  no failing check (features/opus_consult.ts endOfRunAdvice). Any other item, or a quote of another line's check, never reads already done. */
export function adviceOf(v: unknown, keys: readonly string[], passing: Readonly<Record<string, readonly string[]>> = {}): Record<string, ItemAdvice> | null {
  const xs = (v as { items?: unknown } | null)?.items; if (!Array.isArray(xs)) return null;
  const out: Record<string, ItemAdvice> = {};
  for (const x of xs as Record<string, unknown>[]) {
    const k = Number.isInteger(x?.["n"]) ? keys[(x["n"] as number) - 1] : undefined, can = x?.["can_another_run_help"], next = cleanText(x?.["next"], 300), why = cleanText(x?.["why"], 300);
    if (k === undefined || typeof can !== "boolean" || !next || !why) continue;
    // ALREADY-DONE: accepted only when the judge's evidence quotes a passing check Loki itself gave it (`passing`); a claim with no such check is dropped
    const ev = Array.isArray(x?.["evidence"]) ? (x["evidence"] as unknown[]).map((e) => cleanText(e, 300)).filter((e): e is string => !!e).slice(0, 4) : [];
    const pass = (passing[k] ?? []).map((p) => p.toLowerCase().trim()).filter((p) => p.length >= 8);
    if (x?.["already_done"] === true && ev.length && ev.some((e) => pass.some((p) => e.toLowerCase().includes(p)))) { out[k] = { can_another_run_help: false, next: alreadyDoneNext(ev), why, already_done: true, evidence: ev }; continue; }
    out[k] = { can_another_run_help: can, next: !can && RERUN_TEXT.test(next) ? NO_RERUN_NEXT : next, why }; // never "run loki start again" when another run cannot help
  }
  return out;
}
/** The advice a run recorded: the last "judge" event with key end-advice, else <runDir>/advice.json. null when there is none. */
export function adviceFromEvents(events: readonly Ev[]): Record<string, ItemAdvice> | null {
  const a = events.findLast((e) => e.type === "judge" && e.data["key"] === ADVICE_KEY && e.data["advice"] && typeof e.data["advice"] === "object")?.data["advice"];
  return a ? (a as Record<string, ItemAdvice>) : null;
}
export function readAdvice(runDir: string): Record<string, ItemAdvice> | null { const j = readReceiptJson(`${runDir}/${ADVICE_FILE}`); return j ? (j as unknown as Record<string, ItemAdvice>) : null; }
/** The items of a run whose own work ran out: none of them tells the person to start another run with the same inputs. Pure. */
const withoutRerun = (dl: DisplayLabel): DisplayLabel => ({ ...dl, items: dl.items.map((it) => (it.kind !== "no stronger model allowed" && it.kind !== "review question" && RERUN_TEXT.test(it.todo) ? { ...it, todo: NO_RERUN_NEXT } : it)) });
/** The label with each work or decision item's todo replaced by its advice (display only: the label, reason and counts are unchanged). An item the judge
 *  showed already done (already_done with a passing check as evidence) becomes a decision for the person; its label is never changed here. An item whose advice
 *  says another run cannot help never keeps a fixed "run loki start again" sentence. Pure. */
export function applyAdvice(dl: DisplayLabel, advice: Readonly<Record<string, ItemAdvice>> | null | undefined): DisplayLabel {
  if (!advice) return dl;
  const items = dl.items.map((it) => {
    const a = it.class === "work" || it.class === "decision" ? advice[adviceKey(it)] : undefined; if (!a) return it;
    return { ...it, todo: a.next.replace(/\.$/, ""), advice: a, ...(a.already_done ? { class: "decision" as const } : {}) }; // ALREADY-DONE: a decision for the person, not work
  });
  return { ...dl, items };
}
const DO_DECIDE: Readonly<Record<string, [string, string]>> = {
  "target merged in": ["it only merges the target branch in", "It is what git writes for the two, with nothing added, so there is no work of this run to look at"],
  "weakened or changed tests": ["an existing test was changed", "Check the edit in the pull request; if it is right, this is ready"],
  "shared test setup changed": ["the change edits a file every test loads", "Check that edit in the pull request; if it is right, this is ready"],
  "shared test stand-in changed": ["the change edits a stand-in (mock) that other tests use", "Check that edit in the pull request; if it is right, this is ready"],
  "test runner settings changed": ["the change edits the settings the tests run with", "Check that edit in the pull request; if it is right, this is ready"],
  "test settings changed": ["the change edits the settings the tests run with", "Check that edit in the pull request; if it is right, this is ready"],
  "link added": ["the change adds a link where a file or folder was expected", "Check in the pull request that the link is wanted"],
  "named file elsewhere": ["a file the task names was put in another place", "Check in the pull request that the place is right"],
  "config in commit": ["test, build or lint settings were changed", "Check the settings change in the pull request; if it is right, this is ready"],
  "open choice the issue does not decide": ["the issue left a choice open and Loki picked one", "Confirm the choice in the pull request; if it is the one you want, this is ready"],
};
/** What a person can do when the work stalled and they allowed no stronger model (fix_in_run.ts noStrongerLine). */
const ALLOW_STRONGER = "Allow a stronger model (--escalate-model <model>, or a longer build list under model_policy in loki.yaml), then run loki start on this task again";
const lower1 = (t: string): string => t.replace(/\.$/, "").replace(/^(?!Loki\b)[A-Z](?![A-Z])/, (c) => c.toLowerCase());
/** Kinds whose held_by detail is the file or check name itself. */
const NAME_DETAIL = new Set(["check fails", "check not run", "weakened test", "Wall test fails at its committed path", "changed symbol not referenced", "public function not exercised", "spec site uncovered"]);
/** DELIVER-ENG C: the lines closure.ts reviewHolds writes. seal.ts lists each one twice in held_by (as an "open note" and as "review open"); both read
 *  as the one review item, never as "the issue left a choice open". A finding still open names the finding itself. */
const REVIEW_HOLD = /^(reviewer finding still open after the fix: |review block open: |the follow-up review did not say which earlier findings are closed|changed after the last review: )/;
const FINDING_OPEN = "reviewer finding still open after the fix: ";
/** REVIEW-CONVERGE: a finding the builder answered with a reason and the reviewer still disputes (implement.ts QUESTION_HOLD_LEAD on review_state.still_open).
 *  Another run cannot settle what the issue means, so it is a question for the person (class decision), never "run loki start again". */
/** The id of one item that holds a run's label: the Hub keys its fair / not fair decisions on it (control-plane runs.ts, routes/decisions.ts) and
 *  `loki answer --accept` writes the same key. */
export const holdItemId = (raw: string): string => createHash("sha256").update(raw).digest("hex").slice(0, 16);
export const QUESTION_OPEN = `${FINDING_OPEN}QUESTION: `;
/** The lead of a question Loki itself raised at the end of its work (machine.ts), in place of a finding. */
export const LOKI_ASKS = "Loki asks: ";
export const QUESTION_TODO = "Answer it: accept the change as it is (decide it fair on the Hub, or mark the pull request ready), or say what you want with loki answer, then run loki start on it again";
/** MEASURED-WORDING (e10-20261210T173128Z-1a40): an "acceptance line not addressed" item says what Loki measured for its line (the receipt's
 *  issue_acceptance row): a failed step names the failure and stays work; a line with no step reads "no check was written for this requirement" (class
 *  proof: never sent to the end judge, never "run again so it makes it do this"); a line whose steps passed but a rule held names the rule's reason. A line
 *  with no row keeps the old wording. Display only: the label is decided before this and never reads it. Pure. */
const LINE_CHECK_FAILED = "a check for this requirement failed in Loki's own run";
const NO_STEP_REASON = /^(Loki's own run has no passing check for this line|there is no proof script for Loki to run)/;
export function measuredAcceptance(row: { status?: unknown; reason?: unknown } | undefined): Pick<DisplayItem, "class" | "what" | "todo"> | null {
  const reason = typeof row?.reason === "string" ? row.reason.trim() : "";
  if (!row || row.status === "met" || !reason) return null;
  if (row.status === "not_checked" || NO_STEP_REASON.test(reason)) return { class: "proof", what: "not checked: no check was written for this requirement", todo: "Decide from the change itself whether this requirement is met; Loki has no measured result for it" };
  if (reason.startsWith(READER_LINE_LEAD)) return { class: "work", what: `a reader thinks this requirement is not done: ${firstSentence(reason.slice(READER_LINE_LEAD.length), 200)}`, todo: "Look at the change for it; if it is done, decide the item fair, or run loki start on this task again" };
  const printed = firstSentence(reason.replace(/^a check failed in Loki's own run(?:: ?| \(what it runs is withheld\))/, ""), 160); // empty in a run's result, which is in session words (displayFactsOf)
  if (/^a check failed in Loki's own run/.test(reason)) return { class: "work", what: printed ? `${LINE_CHECK_FAILED} (${printed})` : LINE_CHECK_FAILED, todo: "Fix what the failing check shows, or run loki start on this task again" };
  return { class: "work", what: `this requirement's checks did not count: ${firstSentence(reason, 200)}`, todo: "Read the reason in the pull request; if it does not apply to this change, decide the item fair" };
}
/** A receipt sealed VERIFIED that reads lower today because of what its proof record lacks (util/label_gate.ts readVerdict): the reason is the thing left. */
const noProofItem = (why: string): DisplayItem => ({ kind: "no fail-then-pass test", class: "proof", what: clipWords(why, 200), file: null, todo: "Run loki start on this task again", raw: why });
/** The reader's hold on a line the change takes away (quoted.ts askedNotes): the path, and the line with why it matters. */
const READER_EDIT = new RegExp(`^unrelated edit: (.+?): ${READER_SAYS}the change takes away ([\\s\\S]+)$`);
/** A reviewer finding of kind DEFECT that is still open (util/label_gate.ts DEFECT_OPEN_LEAD): the person reads "fault", never the reviewer's own kind word.
 *  detail is "<id>: <text>" as seal records it in held_by; the place is the finding's own, the sentence its first. */
export const DEFECT_TODO = "Fix it in the pull request before you merge, or run loki start on this task again";
const DEFECT_ID = /^(D-[0-9a-f]{12}): ([\s\S]*)$/;
function defectItem(detail: string): DisplayItem {
  const m = DEFECT_ID.exec(detail), f = faultOf(m ? m[2]! : detail);
  return { kind: "review defect", class: "work", what: "a reviewer found a fault and it is still open", file: `${f.place ? `${f.place}: ` : ""}${f.first}`.slice(0, 240), todo: DEFECT_TODO, raw: detail };
}
function itemOf(kind0: string, detail: string, reasons?: Readonly<Record<string, string>>, acceptance?: DisplayFacts["acceptance"]): DisplayItem {
  const missing = kind0 === "open note" || kind0 === "verify not proven" ? missingScript(detail) : null;
  if (missing) return { kind: MISSING_SCRIPT, class: "work", what: missing, file: null, todo: SCRIPT_TODO, raw: detail };
  if (kind0 === "review defect") return defectItem(detail);
  if (detail.startsWith(QUESTION_OPEN)) return { kind: "review question", class: "decision", what: detail.startsWith(`${QUESTION_OPEN}${LOKI_ASKS}`) ? "Loki needs your answer to finish this" : "the reviewer and the builder disagree on what the issue asks, so Loki asks you", file: detail.slice(QUESTION_OPEN.length + (detail.startsWith(`${QUESTION_OPEN}${LOKI_ASKS}`) ? LOKI_ASKS.length : 0)).trim().slice(0, 400), todo: QUESTION_TODO, raw: detail };
  if (REVIEW_HOLD.test(detail)) return detail.startsWith(FINDING_OPEN)
    ? { kind: "review open", class: "work", what: "a reviewer finding is still open", file: detail.slice(FINDING_OPEN.length).trim().slice(0, 160), todo: "Fix it in the pull request before you merge, or run loki start on this task again", raw: detail }
    : { kind: "review open", class: "work", what: lower1(BY_KIND.get("review open")!.plain), file: null, todo: "Run loki start on this task again to finish it", raw: detail };
  if (detail.startsWith(NO_MERGE_NOTE)) return { kind: "branch does not merge", class: "work", what: detail.slice(0, detail.indexOf(":") > 0 ? detail.indexOf(":") : undefined).trim(), file: detail.includes(": ") ? detail.slice(detail.indexOf(": ") + 2).trim().slice(0, 160) : null, todo: "Bring the target in and resolve the conflicts, or run loki start on this task again", raw: detail };
  if (PR_SCOPE_NOTE.test(detail)) return { kind: "pull request scope", class: "work", what: "the pull request would merge something this run did not check", file: null, todo: "Run loki start on this task again so it checks what will merge", raw: detail };
  if (detail.startsWith("no stronger model is allowed: ")) return { kind: "no stronger model allowed", class: "decision", what: "the work stalled and no stronger model is allowed", file: detail.slice("no stronger model is allowed: ".length, 400), todo: ALLOW_STRONGER, raw: detail };
  const refused = REFUSED_WORK.exec(detail); if (refused) return { kind: "commit hook refused", class: "work", what: lower1(BY_KIND.get("commit hook refused")!.plain), file: firstSentence(refused[1]!, 200), todo: `The work is in the run's folder, not committed: change what the hook names, then commit it. In a clean checkout, git cherry-pick -n ${refused[2]!} brings it back`, raw: detail };
  if (detail.startsWith("spec conflict the run settled itself")) kind0 = "open note"; // features/opus_consult.ts neverStopNotes: an open choice also where only the line is read, not the receipt's kind for it
  const gone = READER_EDIT.exec(detail); if (gone) return { kind: "unrelated edit", class: "work", what: "a reader thinks this change takes away something you did not ask to change", file: `${gone[1]!}: ${gone[2]!}`.slice(0, 160), todo: "Look at that line in the change; if it may go, decide the item fair, or run loki start on this task again", raw: detail };
  const rule = openItems({ not_proven: [detail] })[0], ruled = rule && !rule.kind.startsWith("other: ") ? rule.kind : null;
  const exact = BY_KIND.get(detail.trim())?.kinds[0], kind = ruled ?? exact ?? (kind0 === "verify not proven" ? "other" : BY_KIND.get(kind0)?.kinds[0] ?? kind0), cls = holdClassOf(kind);
  const moved = /^task names (.+) but it exists only at (.+)$/.exec(detail), name = moved ? `${moved[1]} is at ${moved[2]}` : ruled && /^runner setup file changed: |^runner config changed: /.test(detail) ? detail.slice(detail.indexOf(": ") + 2).replace(/ \([^()]*(?:\([^()]*\)[^()]*)*\)$/, "") : ruled && /: /.test(detail) ? detail.slice(detail.indexOf(": ") + 2).trim().slice(0, 160) : !ruled && NAME_DETAIL.has(kind0) ? detail.trim().slice(0, 160) : null;
  const gap = kind === "no fail-then-pass test" ? comparisonGap(detail) : null;
  if (gap) return { kind, class: cls, what: lower1(gap), file: null, todo: COMPARISON_TODO, raw: detail, ...(name ? { name } : {}) };
  const why = kind === "check not run" && name && !name.endsWith(")") ? reasons?.[name] : undefined, file = why ? `${name} (${firstSentence(why, 160)})` : name; // DELIVER-ENG C: say why it did not run when the run knows
  const unruledNote = !ruled && !exact && kind0 === "open note"; // DELIVER-ENG C: an open note no rule names keeps its own words, never the open-choice sentence
  const d = unruledNote ? undefined : DO_DECIDE[kind], row = unruledNote ? undefined : BY_KIND.get(kind);
  const what = d ? d[0] : row ? lower1(row.plain) : lower1(clipWords(plainRecordLine(detail) ?? firstSentence(detail, 160), 240));
  const todo = d ? d[1] : cls === "proof" ? "Decide whether the change can merge without this check" : cls === "decision" ? "Check it in the pull request" : "Run loki start on this task again to finish it";
  const m = kind === "acceptance line not addressed" && name && acceptance ? measuredAcceptance(acceptance.find((r) => typeof r?.line === "string" && (r.line === name || r.line.slice(0, 160) === name || r.line.trim().slice(0, 160) === name))) : null;
  return { kind, class: m?.class ?? cls, what: m?.what ?? what, file, todo: m?.todo ?? todo, raw: detail, ...(name && file !== name ? { name } : {}) };
}
/** A whole change the commit hook refused (stages/seal.ts refusedText): what the hook said, and that the work is there, not committed. */
const REFUSED_WORK = /^([\s\S]*?)\. The work is staged in the run's folder and kept as (refs\/loki\/refused\/[A-Za-z0-9-]+):/;
/** What stands behind a hold (#770): the check Loki ran that did not hold, or, when nothing it ran decides it, the question a person answers:
 *  a kind that is not listed here is a question. The one kind with neither is a pull request that was not opened: its reason and the next step say it all. docs/dev/label-rules.md lists every rule with a case where it is wrong. */
export type HoldBasis = { check?: string; question?: string };
/** The kinds a check decides, with the check in plain words. "" means the hold's own detail names it. */
export const HOLD_CHECK: Readonly<Record<string, string>> = {
  [MISSING_SCRIPT]: "whether a proof script was available for Loki to run",
  "a check fails": "", "check fails": "", "check not compared": "",
  "no fail-then-pass test": "the change's own tests, run on the code before the change",
  "no tests executed": "the test run, which ran 0 tests", "Wall green on base": "Loki's own tests, run on the code before the change", "Wall test fails at its committed path": "Loki's own test, run where it was committed",
  "proof re-run did not pass": "the proof script, run by Loki on the change", "fix round skipped, suite failures unproven": "the full test suite",
  "hidden or ignored files changed during the run": "the files before and after the run, compared", "ignore rules changed": "the ignore rules before and after the run, compared",
  "commit hook refused": "the repository's own commit hook", "secret match": "the security scan", "branch does not merge": "a trial merge into the target",
  "pull request scope": "the files the pull request would merge, compared with the files Loki checked"
};
/** The question of the kinds only a person can settle, where the class alone would ask it badly. */
const HOLD_QUESTION: Readonly<Record<string, string>> = {
  "target merged in": "Does this branch need anything beyond the merge",
  "acceptance line not addressed": "Is this done", "named site unchanged without a reason": "Should this place have changed", "no check references a changed symbol": "Does a test reach this code",
  "changed symbol not referenced": "Does a test reach this code", "added public function not exercised": "Does a test reach this function", "public function not exercised": "Does a test reach this function",
  "named spec site uncovered": "Does a test reach this place", "spec site uncovered": "Does a test reach this place", "review block or UNMET": "Is the reviewer right", "review block": "Is the reviewer right",
  "review open": "Is the reviewer right", "review defect": "Is the reviewer right", "weakened or changed tests": "Is this edit of the test right", "named file elsewhere": "Is this the right place", "time ran out": "Can the change merge as it stands",
  "only agent-authored tests": "Is a test written by the same session enough here", "no agent-independent proof": "Is a test written by the same session enough here", "unfinished session": "Is the work it left needed", "implement stopped at its limit": "Is the change complete without the rest", "review question": "Which of the two do you want", "no stronger model allowed": "May Loki use a stronger model",
};
const CLASS_QUESTION: Readonly<Record<HoldClass, string>> = { proof: "Can the change merge without this check", decision: "Is this right", work: "Does this keep the change from being done", disclosure: "Does this matter for the change" };
/** The rule that raised one hold as seal records it (kind and detail) and its basis. */
export function holdBasis(kind0: string, detail: string, acceptance?: DisplayFacts["acceptance"]): HoldBasis & { rule: string } {
  const it = itemOf(kind0, detail, undefined, acceptance);
  return { rule: it.kind, ...basisOfItem(it) };
}
function basisOfItem(it: Pick<DisplayItem, "kind" | "class" | "what" | "file" | "raw">): HoldBasis {
  const check = HOLD_CHECK[it.kind];
  if (check !== undefined) return { check: check || (it.file ?? it.raw).slice(0, 160) };
  if (it.kind === "acceptance line not addressed" && it.what.startsWith(LINE_CHECK_FAILED)) return { check: "the checks of this line, run by Loki on the change" };
  if (it.kind === "pull request not opened") return {}; // nothing to judge: the reason says it and the next step puts it right
  return { question: `${HOLD_QUESTION[it.kind] ?? CLASS_QUESTION[it.class]}?` };
}
const targetName = (t: string | null | undefined): string => (t || "its target").replace(/^origin\//, "");
const NO_MERGE = (target: string | null | undefined, conflicts: readonly string[] = []): DisplayItem => ({ kind: "branch does not merge", class: "work", what: `does not merge into ${targetName(target)}`, file: conflicts.length ? `conflicts in ${conflicts.slice(0, 5).join(", ")}${conflicts.length > 5 ? ` (+${conflicts.length - 5} more)` : ""}`.slice(0, 160) : null, todo: "Bring the target in and resolve the conflicts, or run loki start on this task again", raw: `${NO_MERGE_NOTE}${targetName(target)}` });
const REVIEWER_NOTE = /^reviewer note|^cross-review (flag|note)|^reviewer finding/i;
/** One item per kind and file; a check that did not run is one item by its name, with or without its reason in parentheses (held_by names the check, a
 *  verify line carries "name (reason)"). */
const keyOf = (it: DisplayItem): string => `${it.kind}\n${it.kind === "check not run" && it.file ? it.file.replace(/ \(.*\)$/, "") : it.file ?? it.raw}`;
/** What was asked for and is not there comes before everything else that is open. */
const askedFirst = <T extends { kind: string }>(xs: readonly T[]): T[] => { const asked = (x: T): boolean => x.kind === "acceptance line not addressed"; return [...xs.filter(asked), ...xs.filter((x) => !asked(x))]; };
/** The display label and its one-clause reason. Pure: the same facts always give the same label. */
export function displayLabel(f: DisplayFacts): DisplayLabel {
  const late = [...(f.prScopeOk === false ? [{ kind: "pull request scope", class: "work" as const, what: "the pull request would merge something this run did not check", file: null, todo: "Run loki start on this task again so it checks what will merge", raw: f.prScopeReason ?? "pull request scope differs" }] : []), ...(f.prExists && f.branchMerges === false ? [NO_MERGE(f.target, f.conflicts)] : []), ...(f.late ?? [])];
  const given = f.verdict === "VERIFIED" || f.verdict === "ALREADY_SATISFIED", base = given && late.length ? "NOT_PROVEN" : String(f.verdict ?? ""), seg = new Set((f.baselineLine ?? "").split("; ").map((x) => x.trim()).filter(Boolean));
  const lines = collapseNotProven(f.notProven.filter((l) => typeof l === "string" && l.trim() !== ""));
  const items: DisplayItem[] = [], seen = new Set<string>(), rs = f.checkReasons, labelKeys = new Set<string>(); // labelKeys: the item keys as 11.212.0 counted them, so merging lines never moves the label (the "more than 5" bar)
  const told = (it: DisplayItem): DisplayItem => { // a fault still open says what Loki did with it, and reads as one question for the person once it has been given to the builder
    if (it.kind !== "review defect") return it;
    const d = (f.defects ?? []).find((x) => it.raw.startsWith(`${x.id}:`)), did = d ? faultDid(d) : "";
    return { ...it, ...(did ? { file: `${it.file ?? ""}. ${did}`.replace(/^\. /, "") } : {}), ...(it.cause === "person" ? { class: "decision" as const } : {}) };
  };
  const add = (it0: DisplayItem): void => { const it = told(it0); // DELIVER-ENG C: one item per kind and file, and one per printed line (a repeat is counted on it, never printed twice)
    if (it.class !== "disclosure") labelKeys.add(`${it.kind}\n${it.name ?? it.file ?? it.raw}`);
    const k = keyOf(it); if (it.class === "disclosure" || seen.has(k)) return; seen.add(k);
    const same = items.find((x) => lineOf(x) === lineOf(it)); if (same) same.n = (same.n ?? 1) + 1; else items.push(it);
  };
  const isBaseline = (l: string): boolean => (f.baselineLine ?? "") !== "" && (l === f.baselineLine || seg.has(l));
  if (given && late.length) { /* what the receipt lists held nothing: only what was found after it was sealed does */ }
  else if (Array.isArray(f.heldBy)) { for (const h of f.heldBy) { const k = String(h?.kind ?? ""), d = String(h?.detail ?? ""); if (k && k !== "review note" && !isBaseline(d)) add({ ...itemOf(k, d, rs, f.acceptance), ...(isCause(h?.cause) ? { cause: h.cause } : {}) }); } }
  else for (const l of lines) if (!isBaseline(l) && openItems({ not_proven: [l] }).length) add(itemOf("verify not proven", l, rs, f.acceptance));
  for (const i of late) if (i.kind !== "branch does not merge" || !items.some((x) => x.kind === i.kind)) add(i); // a seal that already held the conflict named its files
  const held = new Set(items.map((i) => i.raw)), key = (l: string): string => keyOf(itemOf("verify not proven", l, rs));
  const rest = lines.filter((l) => !held.has(l) && !seen.has(key(l))); // a line naming the same kind and file as a holding item is that item, not a disclosure
  const reviewerNotes = rest.filter((l) => REVIEWER_NOTE.test(l)).length, disclosures = rest.length - reviewerNotes;
  if (f.preflightStop?.shown === false && base === "NOT_PROVEN") { const what = String(f.preflightStop.reason ?? "Loki read this as already in the code; no test shows it"), look = Number.isInteger(f.preflightStop.pr) ? thereMerged(f.preflightStop.pr as number) : THERE_LOOK; return { label: "NOT_PROVEN", reason: null, items: [{ kind: "already there, not shown", class: "decision", what, file: null, todo: look, raw: what, cause: "person" }], reviewerNotes, disclosures, rest, next: look }; } // nothing was built: the one open thing is whether that reading is right
  if (f.preflightStop && f.preflightStop.shown !== false && typeof f.preflightStop === "object" && (base === "NOT_PROVEN" || base === "ALREADY_SATISFIED")) { const t = preflightStopText(f.preflightStop); return { label: "ALREADY_SATISFIED", reason: t.reason, items: [], reviewerNotes, disclosures, rest, next: t.next }; } // no change was made, so nothing is work and nothing failed
  const ended = (dl0: DisplayLabel): DisplayLabel => { const dl = f.textOnly === true ? { ...dl0, items: textOnlyItems(dl0.items) } : dl0; return applyAdvice(f.rerunHelps === false ? withoutRerun(dl) : dl, f.advice); };
  if (base !== "NOT_PROVEN") return ended({ label: base, reason: null, items, reviewerNotes, disclosures, rest });
  const acc = f.acceptance ?? [], met = acc.filter((a) => a?.status === "met").length, failing = f.failingChecks ?? [];
  const work = items.filter((i) => i.class === "work").length;
  const why = f.reread ? f.reread : given ? (f.prScopeOk === false || !(f.prExists && f.branchMerges === false) ? (work ? `${work} left to finish${items.length > work ? `, ${items.length - work} to check` : ""}` : null) : `does not merge into ${targetName(f.target)}`)
    : (f.outcome ?? "NOT_PROVEN") !== "NOT_PROVEN" || f.receiptRead === false ? "the run did not finish normally"
    : acc.length === 0 && !(items.length > 0 && items.every((i) => i.kind === "target merged in")) ? "no acceptance line was checked" // a merge of the target alone asks for nothing but the checks on it; any other hold, "no tests executed" too, keeps NOT PROVEN
    : met < acc.length ? `${acc.length - met} of ${acc.length} acceptance lines not met`
    : failing.length ? `${failing.length} check${failing.length === 1 ? " fails" : "s fail"} on the ${acc.length ? "change" : "merge"}`
    : f.prExists && f.branchMerges === false ? `does not merge into ${targetName(f.target)}`
    : typeof f.proofExit === "number" && f.proofExit !== 0 ? "Loki's own proof did not pass"
    : work ? `${work} left to finish${items.length > work ? `, ${items.length - work} to check` : ""}` // DELIVER-ENG C: both classes named, so the counts total the item lines printed under it (the work count still decides the label)
    : labelKeys.size > MAX_READY_ITEMS ? `${labelKeys.size} items to check, more than ${MAX_READY_ITEMS}`
    : items.length === 0 ? "the receipt does not say what held the label"
    : null;
  return ended(why ? { label: "NOT_PROVEN", reason: why, items, reviewerNotes, disclosures, rest } : { label: DISPLAY_READY, reason: `${items.length} item${items.length === 1 ? "" : "s"} to check`, items, reviewerNotes, disclosures, rest }); // JUDGE: advice changes todo text only, after the label is decided
}
/** A change that touches no code file has no test to run for it. The three kinds that say so are shown as one item; the label, held_by, verdict and exit code are not changed. */
export const TEXT_ONLY_WHAT = "This change is text only, so there is no test to run for it.";
export const TEXT_ONLY_TODO = "Read the changed text before you merge.";
const TEXT_ONLY_KINDS: readonly string[] = ["no tests executed", "no agent-independent proof", "only agent-authored tests", "no fail-then-pass test"]; // the three kinds; the second is also filed under its row's first name
/** Display only, after the label is decided: the items of the three kinds become one. Pure. */
export function textOnlyItems(items: readonly DisplayItem[]): DisplayItem[] {
  const first = items.find((i) => TEXT_ONLY_KINDS.includes(i.kind));
  if (!first) return [...items];
  const one: DisplayItem = { kind: "text only", class: first.class, what: TEXT_ONLY_WHAT, file: null, todo: TEXT_ONLY_TODO, raw: first.raw };
  return [...items.filter((i) => !TEXT_ONLY_KINDS.includes(i.kind)), one];
}
/** The same sentence for a reader that shows the receipt's lines one by one (the Hub's run page). The first such line gets it, the others keep their own words. Only that sentence changes: every line stays with its kind, its raw text and whether it holds the label, so a person still decides each. */
export function textOnlyPlain(lines: readonly PlainHold[]): PlainHold[] {
  const first = lines.findIndex((p) => p.holds === "yes" && TEXT_ONLY_KINDS.includes(p.kind));
  return lines.map((p, i) => (i === first ? { ...p, plain: TEXT_ONLY_WHAT } : p));
}
/** One line per holding item: "<what>: <file>. <todo>" (or "<what>. <todo>" when it names no file). */
const lineOf = (i: DisplayItem): string => `${i.what.replace(/\.$/, "")}${i.file ? `: ${i.file}` : ""}. ${i.todo.replace(/\.$/, "")}`;
/** Lane F1's fact: does the run's branch merge cleanly into its target. null (unknown) until F1 records it; unknown never demotes a label. */
/** Lane F1's fact branch_merges = { state: true | false | "unknown", target, target_sha, conflicts, behind }. Read order: the run directory file
 *  merge-state.json (latest; written at start, at seal and before the pull request is opened or updated), else the receipt at pr_base.branch_merges,
 *  else unknown. Only state false demotes; absent or "unknown" never does. */
export function branchMergesOf(mergeState: unknown, receipt: Record<string, unknown> | null): { state: boolean | null; target: string | null; conflicts: string[] } {
  const pick = (x: unknown): { state?: unknown; target?: unknown; conflicts?: unknown } | null => (x && typeof x === "object" ? (x as { state?: unknown; target?: unknown; conflicts?: unknown }) : null);
  const bm = pick(pick(mergeState) ? (mergeState as Record<string, unknown>)["branch_merges"] : null) ?? pick((receipt?.["pr_base"] as Record<string, unknown> | undefined)?.["branch_merges"]);
  return { state: bm?.state === true ? true : bm?.state === false ? false : null, target: typeof bm?.target === "string" ? bm.target : null, conflicts: Array.isArray(bm?.conflicts) ? bm.conflicts.filter((x): x is string => typeof x === "string") : [] };
}
/** merge-state.json of a run directory, or null when absent or unreadable. */
export function readMergeState(runDir: string): unknown { return readReceiptJson(`${runDir}/merge-state.json`); }
/** F1's open note when the branch conflicts with its target ("does not merge into main: conflicts in a.ts, b.ts"): work incomplete, matched before the open-note rule. */
export const NO_MERGE_NOTE = "does not merge into ";
/** The pull-request-scope reasons seal holds as open notes (util/base_guard.ts prScope): the same item displayLabel adds from the pr_scope fact, matched before the open-note rule. */
export const PR_SCOPE_NOTE = /^the (pull request would merge \d+ files? the label did not measure|pull request into \S+ would not hold what the label measured|pull request target \S+ could not be read|pull request target \S+ moved from|run recorded no base commit, so what the pull request would merge)/;
/** The not_proven line an older seal wrote for a reviewer flag that starts with DEFECT (util/label_gate.ts reads the same shape). */
const OLD_DEFECT_NOTE = /^cross-review (?:flag|block) \([^)]*\):\s*\**DEFECT\b/;
type Ev = { type: string; stage?: string | null; ts?: string; data: Record<string, unknown> };
/** The display facts of a run from its events and, when it could be read, its receipt.json (held_by, checks, acceptance, proof). One reader for
 *  the terminal, the pull request and the dashboard, so they cannot disagree, and in session words, because the result is kept in the run's folder and in the handoff
 *  (util/withheld.ts sessionWords). The receipt's verdict wins over the events' when both exist. */
export function displayFactsOf(events: readonly Ev[], receipt: Record<string, unknown> | null, outcome: string | null, mergeState: unknown = null, last: LastCheck = null): DisplayFacts {
  const done = (s: string): Record<string, unknown> | undefined => events.findLast((e) => e.type === "stage.completed" && e.stage === s)?.data;
  const v = done("verify"), seal = done("seal"), pr = done("pr"), sealed = events.findLast((e) => e.type === "receipt.sealed")?.data;
  const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
  const preRed = new Set(arr(v?.["pre_red_checks"]).map(String));
  const np = receipt && Array.isArray(receipt["not_proven"]) ? receipt["not_proven"] : Array.isArray(seal?.["not_proven"]) ? seal!["not_proven"] : arr(sealed?.["not_proven"]);
  const mergeAlone = (np as unknown[]).some((l) => typeof l === "string" && itemOf("verify not proven", l).kind === "target merged in"); // then "every check passes" is all the label says, so an older failure counts too
  const checks = (receipt ? arr(receipt["checks"]) : arr(v?.["checks"])) as { name?: unknown; result?: unknown; pre_red?: unknown }[];
  const failing = checks.filter((c) => c?.result === "fail" && (mergeAlone || (c.pre_red !== true && !preRed.has(String(c.name ?? ""))))).map((c) => String(c.name ?? ""));
  const checkReasons: Record<string, string> = {}; for (const c of checks as { name?: unknown; result?: unknown; reason?: unknown }[]) if (c?.result === "not_run" && typeof c.name === "string" && typeof c.reason === "string" && c.reason.trim()) checkReasons[c.name] = c.reason.trim();
  const acc = receipt && Array.isArray(receipt["issue_acceptance"]) ? receipt["issue_acceptance"] : Array.isArray(seal?.["issue_acceptance"]) ? seal!["issue_acceptance"] : null;
  const pExit = receipt ? (receipt["proof_rerun"] as { exit?: unknown } | null | undefined)?.exit : events.findLast((e) => e.type === "proof.rerun")?.data["exit"];
  const scope = pr?.["pr_scope"] as { ok?: unknown; reason?: unknown } | undefined;
  const said = typeof receipt?.["verdict"] === "string" ? receipt["verdict"] : sealed?.["verdict"], stored = typeof said === "string" ? currentLabel(said) : null; // an older record keeps its word; it is read here
  // The one rule for a stored word (util/label_gate.ts readVerdict): a VERIFIED with a reviewer finding open reads NOT PROVEN, and an older run says so.
  const reread = receipt && stored === "VERIFIED" ? readVerdict(receipt) : null, lowered = reread !== null && reread.verdict !== "VERIFIED", byDefect = lowered && reread!.why !== null && reread!.why.startsWith(DEFECT_OPEN_LEAD);
  const verdict = lowered ? currentLabel(reread!.verdict) : stored, defects = receipt ? defectsIn(receipt) : [];
  const sealedBy = typeof receipt?.["loki_version"] === "string" && receipt["loki_version"] ? ` by Loki ${receipt["loki_version"]}` : "";
  // The pull request step's own holds reach the run's last event, not a stage record, on a live run: they are read from there, so no later reading gives the label back.
  const openedUnder = [events.findLast((e) => e.type === "pr.recheck")?.data["held"], ...arr(events.findLast((e) => e.type === "run.completed")?.data["not_proven"])].find((l): l is string => typeof l === "string" && PR_SCOPE_NOTE.test(l));
  const prUrl = typeof pr?.["pr_url"] === "string" ? pr["pr_url"] : events.findLast((e) => e.type === "pr.opened")?.data["url"];
  const bm = branchMergesOf(mergeState, receipt), target = bm.target ?? (receipt?.["pr_base"] as { target?: unknown } | undefined)?.target;
  return {
    verdict, outcome, receiptRead: receipt !== null || verdict !== null, notProven: sessionWords((np as unknown[]).filter((x): x is string => typeof x === "string" && !(byDefect && OLD_DEFECT_NOTE.test(x) && !x.includes("(disclosed, does not cap")))), // an old receipt's first-time DEFECT line is the "review defect" item below, never a second item
    heldBy: receipt && Array.isArray(receipt["held_by"]) ? sessionWords(receipt["held_by"] as { kind?: unknown; detail?: unknown }[]) : null,
    baselineLine: typeof v?.["baseline_line"] === "string" ? (v["baseline_line"] as string) : null,
    acceptance: sessionWords(acc as { status?: unknown; line?: unknown; reason?: unknown }[] | null), proofExit: typeof pExit === "number" ? pExit : null, failingChecks: failing,
    prExists: typeof prUrl === "string" && prUrl !== "", branchMerges: bm.state, conflicts: bm.conflicts, target: typeof target === "string" ? target : null,
    prScopeOk: scope ? scope.ok !== false : openedUnder === undefined, prScopeReason: typeof scope?.reason === "string" ? scope.reason : openedUnder ?? null, checkReasons, advice: adviceFromEvents(events), rerunHelps: !workRanOut(events),
    ...((receipt?.["text_only"] ?? sealed?.["text_only"]) === true ? { textOnly: true } : {}),
    ...(defects.length ? { defects } : {}), ...(lowered ? { reread: `sealed VERIFIED${sealedBy}; reads NOT PROVEN under today's rule${byDefect ? "" : `: ${clipWords(String(reread!.why ?? ""), 200)}`}` } : {}),
    preflightStop: preflightStopOf(receipt, done("intake"), done("plan"), done("implement")), late: [...(byDefect ? openFindings(receipt).map((d) => defectItem(`${d.id}: ${d.text}`)) : lowered ? [noProofItem(String(reread!.why ?? ""))] : []), ...pushScanItems(arr(events.findLast((e) => e.type === "run.completed")?.data["not_proven"])), ...lastCheckItems(last)],
  };
}
/** True when this attempt ended because no step was left that could move the work: a stop after rounds that moved nothing, a model that read the evidence and
 *  said nothing in this run can fix it, or a stronger model that nobody allowed (fix_in_run.ts, the next.decided event). */
export function workRanOut(events: readonly Ev[]): boolean {
  const from = events.findLastIndex((e) => e.type === "run.started" || e.type === "run.resumed");
  const last = events.slice(Math.max(0, from)).findLast((e) => e.type === "next.decided")?.data;
  if (last?.["next"] === "change_model") return last["next_model"] === null;
  return last?.["next"] === "hold" && (last["by"] === "model" || (Number(last["round"] ?? 0) > 0 && typeof last["signal"] === "string"));
}
/** The stop a run recorded because the work was there: the receipt's issue_preflight.stop, else the plan's or intake's (the Hub reads events only). null when there is none. */
function preflightStopOf(receipt: Record<string, unknown> | null, intake: Record<string, unknown> | undefined, plan: Record<string, unknown> | undefined, implement?: Record<string, unknown>): DisplayFacts["preflightStop"] {
  const stopOf = (x: unknown): DisplayFacts["preflightStop"] => { const s = (x as { stop?: unknown } | null | undefined)?.stop; return s && typeof s === "object" && !Array.isArray(s) ? (s as NonNullable<DisplayFacts["preflightStop"]>) : null; };
  return stopOf(receipt?.["issue_preflight"]) ?? stopOf(implement) ?? stopOf(plan) ?? stopOf(intake?.["issue_preflight"]);
}
/** receipt.json at a sealed path, or null when there is none or it does not parse (the label then falls back to the events, never to READY on less). */
export function readReceiptJson(path: unknown): Record<string, unknown> | null {
  if (typeof path !== "string" || path === "") return null;
  try { const r = JSON.parse(readFileSync(path, "utf8")) as unknown; return r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : null; } catch { return null; }
}

// ---------- the result of a run ----------
/** The last check of a run (stages/deep.ts: the whole test suite, the app start, a secret scan, after the pull request is open): its addendum,
 *  "running" until it ends, null when none runs. */
export type LastCheck = "running" | Record<string, unknown> | null;
type LastRow = { name: string; result: string; reason?: string; cmd?: string; base_red?: boolean; base_compare?: string; attributed?: boolean; secret_matches?: string[]; base_matches?: string[] };
const lastRows = (last: LastCheck): LastRow[] => (last && typeof last === "object" && Array.isArray(last["checks"]) ? (last["checks"] as LastRow[]).filter((c) => typeof c?.name === "string") : []);
const alreadyRed = (c: LastRow): boolean => c.result === "fail" && (c.base_red === true || (c.attributed !== true && c.base_compare === "differs"));
const APP_WORDS: Readonly<Record<string, string>> = { "app boot": "the app does not start", "http probe": "the app does not answer its health check" };
/** What the last check found that holds the label. A failure is the change's only when Loki measured it so (attributed); one it could not try without the change is said as that. */
export function lastCheckItems(last: LastCheck): DisplayItem[] {
  return lastRows(last).filter((c) => c.result === "fail" && !alreadyRed(c)).map((c): DisplayItem => {
    const app = APP_WORDS[c.name], raw = `last check: ${c.name}`;
    if (c.name === "security scan" && c.attributed === true) return { kind: "secret match", class: "work", what: "a line this change adds seems to hold a secret at this line", file: namesAndMore(c.secret_matches ?? [], 5) || (c.reason ?? null), todo: "Take the secret out of the change, or say in the pull request that it is not one", raw, cause: "change" };
    if (c.attributed === true) return { kind: "check fails", class: "work", what: app ? `${app} with this change, and does without it` : "a check fails with this change and passes without it", file: app ? null : c.name, todo: "Run loki start on this task again to finish it", raw, cause: "change" };
    return { kind: "check not compared", class: "proof", what: `${app ?? "a check fails"} here, and Loki could not try it without this change`, file: app ? null : c.name, todo: "Decide whether this failure comes from the change", raw, cause: "loki" };
  });
}
/** What the last check found that holds nothing, one line each, for the details. */
export function lastCheckNotes(last: LastCheck): string[] {
  if (last === null || last === "running") return [];
  const rows = lastRows(last), of = (f: (c: LastRow) => boolean): string[] => rows.filter(f).map((c) => c.name), pass = of((c) => c.result === "pass"), red = of(alreadyRed);
  return [...(rows.length ? [] : ["Loki's last check (the whole test suite and the app start) did not finish"]), ...(pass.length ? [`passed after the pull request was opened: ${namesAndMore(pass, 5)}`] : []),
    ...(red.length ? [`already failing without this change: ${namesAndMore(red, 5)}`] : []), ...rows.filter((c) => c.base_matches?.length).map((c) => `lines that look like a secret were there before this change: ${namesAndMore(c.base_matches!, 5)}`),
    ...rows.filter((c) => c.result === "not_run").map((c) => `did not run: ${c.name}${c.reason ? ` (${firstSentence(c.reason, 160)})` : ""}`)];
}
const SECRET_NAME = /^security scan: no secret was found, but the name of (.+) looks like a secret file$/;
/** What the scan before the push left for a person (stages/pr.ts scanBeforePush): it could not finish, or a file only has the name of a secret one. Known only
 *  after the receipt was sealed, so it rides on the run's own last event. */
const pushScanItems = (notes: readonly unknown[]): DisplayItem[] => notes.filter((n): n is string => typeof n === "string" && (n.startsWith("not run: security scan (") || SECRET_NAME.test(n))).slice(0, 1).map((raw) => {
  const named = SECRET_NAME.exec(raw)?.[1];
  return named ? { kind: "secret file name", class: "decision", what: "a file of this change has the name of a secret file", file: named, todo: "Check that it holds no secret, then mark the pull request ready and merge it", raw, cause: "change" }
    : { kind: "security scan", class: "proof", what: "Loki could not finish looking for secrets in this change", file: null, todo: "Read the change for secrets before you merge", raw, cause: "loki" };
});
const CAUSES: readonly unknown[] = ["change", "environment", "loki", "person"];
const isCause = (x: unknown): x is Cause => CAUSES.includes(x);

/** How a run ended. stopped: the person stopped it. not_started: it failed before any model session. unfinished: no end is recorded (it crashed, or it runs). */
export type RunEnded = "finished" | "stopped" | "not_started" | "unfinished";
export function runEndedOf(events: readonly Ev[]): RunEnded {
  const end = events.findLastIndex((e) => e.type === "run.completed"), d = events[end]?.data;
  if (!d || events.slice(end).some((e) => e.type === "run.resumed")) return "unfinished";
  if (d["cancelled"] === true || d["outcome"] === "CANCELLED") return "stopped";
  return d["verdict"] === "FAILED" && !events.some((e) => e.type === "session.started") ? "not_started" : "finished";
}
/** One thing the run left open. id: holdItemId, the key the Hub and `loki answer --accept` decide it by. raw: the receipt's own line. */
export interface LeftItem { id: string; kind: string; what: string; cause: Cause | null; raw: string; check?: string /* the check Loki ran that did not hold */; question?: string /* or what a person has to answer (HoldBasis) */ }
/** How the run ended, for every surface. label: what displayLabel gives, or the run's outcome (docs/exit-codes.md) when it has none; verdict is the signed
 *  receipt's. `ended` says a stop is a stop even where the label still reads FAILED. who: whose turn it is. done: null when the run recorded no acceptance line. */
export interface RunResult {
  v: 1; run_id: string; at: string; label: string; verdict: string | null; ended: RunEnded; cause: Cause | null;
  done: string | null; left: LeftItem[]; who: "you" | "loki" | "nobody"; next: { say: string; command: string | null };
  pr_url: string | null; tree: string | null; cost_usd: number | null;
  unrun?: { check: string; command: string | null }[]; // the work was there already: checks an earlier pull request left unrun, beside the result
  pages_seen?: string[]; // what a changed page shows and did not before: named, never a hold
  asks_host?: { name: string; host: string }; // the run stopped because this model or agent needs a person's yes for its host
  not_opened?: string; // why there is no pull request, when nothing was wrong: the run changed nothing
  checked?: string; // whether a review ran and what proved the change (output.ts checkedWords)
  holds_for?: string; // the head and target a VERIFIED label holds for
}
/** Whether the record says a person stopped the run: a name, a stop that was asked for, or Ctrl-C. Another signal alone can be the machine's. */
function personStopped(events: readonly EventEnvelope[]): boolean {
  const d = events.findLast((e) => e.type === "run.completed")?.data ?? {}, notes = Array.isArray(d["not_proven"]) ? d["not_proven"] : [];
  if (currentAttempt(events).findLast((e) => e.type === "cancel_effective")?.data?.["reason"] !== undefined) return false; // a pause nobody came back to
  return typeof d["stopped_by"] === "string" || d["signal"] === "SIGINT" || d["signal"] === "request" || notes.some((n) => typeof n === "string" && /^run (?:cancelled by (?:SIGINT|request)$|stopped by )/.test(n));
}
/** Why a run ended early, as the one thing that is left; null when it ran to its end. */
function endItem(o: { events: readonly EventEnvelope[]; ended: RunEnded; started: Record<string, unknown>; outcome: Outcome; tampered: boolean; sealed: boolean; cutOff: string | null }): (DisplayItem & { cause: Cause | null }) | null {
  const item = (kind: string, what: string, cause: Cause | null, file: string | null = null): DisplayItem & { cause: Cause | null } => ({ kind, class: "work", what, file, todo: "", raw: `${kind}: ${what}`, cause });
  if (o.tampered) return item("log changed", "something other than Loki changed this run's log, so nothing in it can be trusted", "environment");
  if (o.ended === "unfinished") return item("no end recorded", "the run ended without saying why", "loki");
  const none = o.outcome === "VERIFIED" ? null : noModelItem(o.events);
  if (o.ended === "stopped") { const u = usageLimitOfRun(o.events), person = personStopped(o.events); return u && none?.kind === NEEDS_YES ? none : u ? item("usage limit", `your AI provider's usage limit stopped it${u.resets ? `; it resets ${u.resets}` : ""}`, "environment") : item("stopped", `${person ? "you stopped it" : "the run was stopped"} before it finished`, person ? "person" : null); }
  if (o.outcome === "BLOCKED") return item("spec conflict", "one question for you", "person", firstSentence(questionOf(o.events)?.summary ?? conflictReasonOf(o.events) ?? "see the pull request", 400));
  const cap = o.events.findLast((e) => e.type === "cap.hit")?.data;
  if (cap && o.outcome !== "VERIFIED") {
    const reason = cap["reason"], hold = budgetHold(reason);
    if (hold) return item(hold.kind, hold.what, reason === "share" ? "person" : "environment");
    // Retain the elapsed-time estimate for older runs without a measured reason.
    const usd = Number(o.started["max_cost_usd"]), time = Number(o.started["cap_s"]);
    const money = usd > 0 && reason !== "time" && (reason === "cost" || !(time > 0 && Number(cap["elapsed_s"]) >= time * 0.8));
    return item(money ? "cost limit" : "time limit", `it reached the ${money ? `cost limit you set ($${usd.toFixed(2)})` : "time limit set for it"}`, "person");
  }
  if (o.cutOff !== null) return /\bbackstop\b/.test(o.cutOff) ? item("time limit", "it reached the time limit set for it", "person") : item("cut off", /\bhang window\b/.test(o.cutOff) ? "Loki stopped making progress after the checks, so the run was ended" : "Loki stopped with an error after the checks, before it handed the change over", "loki");
  if (none && !o.sealed) return none;
  const why = o.ended === "not_started" || !o.sealed ? withoutOwnLead(reasonOf([...o.events], false, stopOf(o.events), o.outcome) ?? "") : "";
  if (why.startsWith("provider ")) return item("provider", why.startsWith("provider credit") ? "your AI provider account has no credit left" : "your AI provider refused the sign-in", "environment");
  return why ? item(o.ended === "not_started" ? "not started" : "stopped early", o.ended === "not_started" ? "it stopped before any work began" : "it stopped before it finished", "environment", lower1(plainRecordLine(why) ?? firstSentence(why, 200))) : null;
}
/** The kinds of a run that ended because every model it could use stopped answering, and of one where the next only lacks a person's yes. */
export const NO_MODEL = "no model left", NEEDS_YES = "a host needs a yes";
function noModelItem(events: readonly EventEnvelope[]): (DisplayItem & { cause: Cause | null }) | null {
  const m = noModelOf(events), kind = m?.asks ? NEEDS_YES : NO_MODEL;
  return m ? { kind, class: m.asks ? "decision" : "work", what: noModelSay(m), file: null, todo: "", raw: `${kind}: ${noModelSay(m)}`, cause: m.asks ? "person" : "environment" } : null;
}
/** The last build session ended with an error, or hung and was ended by Loki: that is named as what is left, so the change is not blamed for a model that did not answer. */
function deadSessionItem(events: readonly EventEnvelope[]): (DisplayItem & { cause: Cause | null }) | null {
  const d = currentAttempt(events).findLast((e) => e.type === "session.ended" && (e.stage === "implement" || e.stage === "fix"))?.data;
  const hung = d?.["reason"] === "stalled"; // session.ts writes it for both watchdog stops; the session.looping event tells the busy one apart
  if (!d || (!hung && d["exit"] !== "error")) return null;
  const none = noModelItem(events);
  if (none) return none;
  const busy = hung && events.some((e) => e.type === "session.looping" && e.data["session_id"] === d["session_id"]);
  const said = d["error_line"] ?? d["provider_error"], what = hung ? `the model session ${busy ? "went on without changing any file" : "stopped responding"}, and Loki ended it` : typeof said === "string" && said ? `the model session ended with an error: ${said}` : `the model session ended with an error (${String(d["cause"] ?? "no exit code")}) and gave no readable answer`;
  return { kind: "model session failed", class: "work", what, file: null, todo: "", raw: `model session failed: ${what}`, cause: "environment" };
}
const stopOf = (events: readonly EventEnvelope[]): string | null => { const x = currentAttempt(events).findLast((e) => e.type === "escalated")?.data["stop"]; return typeof x === "string" ? x : null; };
const SIGN_IN_SAY = "Sign in or add credit";
/** True for a run whose step is signInNext's, whichever agent it used: some agents have no one command, so the words are read too. */
export const isSignInStep = (o: { command?: unknown; next?: unknown } | null | undefined): boolean => o?.command === "claude auth login" || o?.command === "opencode auth login" || (typeof o?.next === "string" && o.next.startsWith(SIGN_IN_SAY));
/** The step after a refused sign-in or an empty account, in the words of the agent the run used. */
export function signInNext(provider: string): { say: string; command: string | null } {
  if (provider === "claude") return { say: `${SIGN_IN_SAY}, then start it again`, command: "claude auth login" };
  const fix = provider === "opencode" ? "opencode auth login, or export OPENROUTER_API_KEY" : provider === "codex" ? "check OPENAI_API_KEY" : provider === "gemini" ? "check GEMINI_API_KEY" : "loki doctor says how";
  return { say: `${SIGN_IN_SAY} for ${provider} (${fix}), then start it again`, command: provider === "opencode" ? "opencode auth login" : null };
}
/** Whose turn it is and the one step they take. Exactly one command, or none when the step is a person's reading. */
function nextOfRun(o: { runId: string; label: string; ended: RunEnded; stop: string | null; dirty: boolean /* the start refused a folder with uncommitted edits */; items: readonly DisplayItem[]; pr: boolean; draft: boolean; unopened: PrFailure | null; branch: string | null; ref: string | null; waiting: boolean; prBranch: string | null /* the branch of the pull request this run goes on with */; signIn: boolean /* the repository is on GitHub and nobody was signed in, so no pull request could be opened */; hostOff: boolean /* it is on another code host that gave no way to open one */; ranOut: boolean /* the run tried every step it could and none moved the work */; noModel: NoModel | null; provider: string /* the run's own, from run.started */; say?: string }): Pick<RunResult, "who" | "next"> {
  const you = (say: string, command: string | null = null): Pick<RunResult, "who" | "next"> => ({ who: "you", next: { say, command } }), loki = (say: string, command: string | null = null): Pick<RunResult, "who" | "next"> => ({ who: "loki", next: { say, command } });
  const start = o.ref ? `loki start ${o.ref}` : null, onPr = o.pr && !start, same = start ? "" : ` with the same words${onPr ? " on the machine it ran on" : ""}`, goesOn = onPr ? "; it goes on with the open pull request" : "";
  if (o.say) return { who: o.say === THERE_UNTESTED || o.say === THERE_LOOK || o.say.startsWith("Read #") ? "you" : "nobody", next: { say: o.say, command: !o.ref ? null : /start over$/.test(o.say) ? `loki start ${o.ref} --fresh` : /close the issue$/.test(o.say) ? `loki issues close "${o.ref}"` /* quoted: with nothing between the word and the number GitHub would read it as an order to close the issue */ : null } };
  if (o.waiting) return loki("Wait: Loki is running the whole test suite and starting the app, and updates this result when it is done");
  if (o.stop === "spec conflict") return you("Answer the question, and the run goes on", `loki answer ${o.runId}`);
  if (o.stop === "log changed") return you(`Do not use this result; start it again${same}`, start);
  if (o.stop === "usage limit") return loki("Start it again after the reset; it goes on from where it stopped", start ?? `loki start --resume ${o.runId}`);
  for (const reason of ["unpriced", "ledger", "share"]) {
    const hold = budgetHold(reason);
    if (hold && hold.kind === o.stop) return you(hold.next);
  }
  if (o.stop === "cost limit" || o.stop === "time limit") return you(`Start it again${same} and a higher limit${goesOn}`, start ? `${start} ${o.stop === "cost limit" ? "--max-cost" : "--max-time"} <higher>` : null);
  if (o.stop === "provider") { const n = signInNext(o.provider); return you(n.say, n.command); }
  if (o.stop === "stopped") return you("Start it again; it goes on from where it stopped", start ?? `loki start --resume ${o.runId}`);
  if (o.stop === "no end recorded") return loki("Start it again; it goes on from where it stopped", start ?? `loki start --resume ${o.runId}`);
  if (o.stop === "cut off") return loki(onPr ? WORDS_PR_NEXT : `Start it again${same}`, start);
  if (o.stop === NEEDS_YES && o.noModel?.asks) return you(`What was done so far is kept. Say yes if your code may go to ${o.noModel.asks.host === o.noModel.asks.name ? `the service ${o.noModel.asks.name} uses` : o.noModel.asks.host}, then start it again${same}${goesOn}`, /^[\w./:@+-]+$/.test(o.noModel.asks.name) ? `loki doctor --model ${o.noModel.asks.name} --yes-stand-in` : null);
  if (o.stop === NO_MODEL) return you(`What was done so far is kept. Start it again${same} ${o.noModel?.back ? `after ${o.noModel.back.slice(0, 16).replace("T", " ")} UTC` : "when the model answers (loki doctor)"}${goesOn}`, start);
  if (o.stop === "model session failed") return you(`Check that the model answers (loki doctor), then start it again${same}${goesOn}`, start);
  if (o.stop && o.dirty) return you(`Commit your edits, or run git stash push -m wip yourself (Loki never stashes or commits your edits), then start it again${same}`, start);
  if (o.stop) return you(`Put that right, then start it again${same}`, start);
  if (o.label === "ALREADY_SATISFIED") return { who: "nobody", next: { say: "Nothing to do: the repository already does this", command: null } };
  if (o.unopened?.kind === "policy") return you(`Ask whoever looks after this repository's Loki policy to allow it; the work is safe on ${o.unopened.branch}`);
  if (o.unopened?.kind === "policy check") return you(`Put that right, then start it again${same}; the work is safe on ${o.unopened.branch}`, start);
  if (o.unopened?.kind === "secret") return you(`Take the secret out of the change on ${o.unopened.branch} before you push it; nothing has left this machine`);
  if (o.unopened) return o.unopened.publish ? you(`The work is safe on ${o.unopened.branch}; open its pull request`, o.unopened.publish) : you(`The work is safe on ${o.unopened.branch}; put it together with what is on the pull request now`, o.prBranch ? `git fetch origin ${o.prBranch} && git checkout ${o.unopened.branch} && git merge FETCH_HEAD && ${pushByHand(o.unopened.branch, o.prBranch)}` : pushByHand(o.unopened.branch, null));
  if (o.signIn && !o.pr && o.branch && (o.label === "VERIFIED" || o.label === DISPLAY_READY)) return you("Sign in to GitHub, push the work and open its pull request", `gh auth login && git push -u origin ${o.branch} && gh pr create --fill`);
  if (o.hostOff && !o.pr && o.branch && (o.label === "VERIFIED" || o.label === DISPLAY_READY)) return you("Look at the change, push it and open its pull request on your code host", `git push -u origin ${o.branch}`);
  if (o.label === "VERIFIED") return o.pr || !o.branch ? you(o.pr ? (o.draft ? "Review the pull request, mark it ready and merge it: it is a draft" : "Review and merge the pull request") : "Review the change") : you("Look at the change, then merge it", `git merge ${o.branch}`);
  const refused = o.items.map((i) => REFUSED_WORK.exec(i.raw)?.[2]).find(Boolean); if (refused) return you("The work is in the run's folder, not committed: change what the hook names, then commit it. In a clean checkout this brings it back", `git cherry-pick -n ${refused}`);
  // TESTED is the person's to read. Else Loki goes on with whatever is open that is not a person's to decide and not for want of something on this machine.
  if (o.label !== DISPLAY_READY && o.items.some((i) => { const c = i.cause ?? causeOfKind(i.kind); return c !== "person" && c !== "environment"; })) {
    if (!o.ranOut && o.items.length === 1 && (o.items[0]?.todo === COMPARISON_TODO || o.items[0]?.todo === SCRIPT_TODO)) return loki(o.items[0].todo, start);
    if (!o.ranOut) return loki(onPr ? WORDS_PR_NEXT : `Start it again${same}; it works on what is left`, start);
    // The run's own steps ran out: the same start would end the same way, so it is never the advice. One thing blocks it, and it is named.
    const asks = o.items.find((i) => i.kind === "review question");
    if (asks) return you(asks.todo);
    if (o.items.some((i) => i.kind === "no stronger model allowed")) return you("Allow a stronger model and start it again, or finish the rest in the change yourself", start ? `${start} --escalate-model <model>` : null);
    return you(NO_RERUN_NEXT);
  }
  const one = o.items.length === 1 ? o.items[0]! : null, then = o.pr ? ", then merge the pull request" : "";
  return you(one?.todo ? one.todo : o.items.length ? `Decide the ${o.items.length} things left${then}` : o.pr ? "Read the pull request and decide whether it is good enough" : "Read the change and decide whether it is good enough");
}
/** Why there is no pull request, as the open item it is: a refusal says who refused, and only a push that failed is this machine's. */
const UNOPENED: Readonly<Record<PrFailure["kind"], Pick<DisplayItem, "kind" | "class" | "what"> & { cause: Cause | null }>> = {
  policy: { kind: "policy", class: "decision", what: "this repository's policy does not allow the pull request", cause: "person" },
  "policy check": { kind: "policy", class: "decision", what: "the policy check could not run, so no pull request was opened", cause: "environment" },
  secret: { kind: "secret match", class: "work", what: "nothing was pushed, because the change seems to hold a secret at this line", cause: "change" /* never "... secret: <place>": the mask at the exit would take the place for the secret itself */ },
  moved: { kind: "pull request not opened", class: "decision", what: "the pull request could not be updated", cause: null },
  failed: { kind: "pull request not opened", class: "decision", what: "the pull request could not be opened", cause: "environment" },
};
/** The place or the rule a refusal names, without the command that goes round it. */
const unopenedAt = (u: PrFailure): string | null => (u.kind === "secret" ? /matched a secret at ([^(].*?); review it/.exec(u.why)?.[1] : u.kind.startsWith("policy") ? u.why.replace(/^policy denied:? *\(?/, "").replace(/ \(fail-closed\)/, "").replace(/\)$/, "") : firstSentence(u.why.replace(/^continue: /, ""), 200)) || null;
/** The end of a Done sentence whose label is not VERIFIED or TESTED: "proven" is a word of the label, never of the count alone. */
export const NOT_PROVEN_YET = /, (?:but|so) Loki cannot call it proven yet$/;
/** What was asked for, counted, in one phrase. proven: the label stands for it; without it the count says only that the checks passed. */
function doneWords(ok: number, n: number, notes: readonly string[], proven: boolean): string {
  const all = ok === n, its = (k: number): string => (k === 1 ? "its" : "their");
  if (proven) return `${[`${all ? (n === 1 ? "the one thing asked for passed its checks" : `all ${n} things asked for passed their checks`) : `${ok} of ${n} things asked for passed ${its(ok)} checks`}`, ...notes].join("; ")}`;
  const reached = all ? (n === 1 ? "the one thing asked for passed its checks" : `all ${n} things asked for passed their checks`)
    : ok === 0 ? (n === 1 ? "the one thing asked for did not pass its checks" : `none of the ${n} things asked for passed its checks`) : `${ok} of ${n} things asked for passed ${its(ok)} checks`;
  return `${reached}${notes.length ? ` (${notes.join("; ")})` : ""}, ${all ? "but" : "so"} Loki cannot call it proven yet`;
}
/** What was asked for and was reached, counted: a line the reviewer disputes is not counted, and an optional line left undone is named, not counted. */
function doneOf(rows: NonNullable<DisplayFacts["acceptance"]>, proven: boolean): string | null {
  const skipped = rows.filter((a) => a?.optional === true && a.status !== "met").length, n = rows.length - skipped, met = rows.filter((a) => a?.status === "met"), disputed = met.filter((a) => a.disputed === true).length;
  return n === 0 ? null : doneWords(met.length - disputed, n, [...(disputed ? [`the reviewer disputes ${disputed}`] : []), ...(skipped ? [`${skipped} optional, not done`] : [])], proven);
}
/** A run that ended before its record was sealed: the lines as Loki's last own proof run found them. Empty when it measured none. */
function lastProofRows(events: readonly Ev[]): NonNullable<DisplayFacts["acceptance"]> {
  const rows = events.findLast((e) => e.type === "proof.rerun")?.data["statuses"], list = Array.isArray(rows) ? (rows as { status?: unknown }[]) : [];
  return list.some((r) => r?.status === "met" || r?.status === "unmet") ? list : [];
}
const PROVEN_LABELS: readonly string[] = ["VERIFIED", DISPLAY_READY, "ALREADY_SATISFIED"];
/** A stored Done sentence as today's rule says it: a result kept by an older version says "proven" whatever its label. */
function doneToday(done: string | null, label: string): string | null {
  const m = done === null || PROVEN_LABELS.includes(label) ? null : /^(?:(the one) thing|all (\d+) things|(\d+) of (\d+) things) asked for (?:(?:is|are) proven|passed (?:its|their) checks)((?:; [^;]+)*)$/.exec(done);
  if (!m) return done;
  const n = m[1] ? 1 : Number(m[2] ?? m[4]);
  return doneWords(m[3] ? Number(m[3]) : n, n, m[5]!.split("; ").filter(Boolean), false);
}
/** The result from what the run stored, with the cause of each item. `last`: the last check, or "running". `facts`: what the pull request step knows before
 *  the run's own last event says it. `repoDir`: the checkout, which no text of the result names. Pure. */
export function runResultOf(o: { runId: string; events: readonly Ev[]; receipt: Record<string, unknown> | null; mergeState?: unknown; last?: LastCheck; facts?: Partial<DisplayFacts>; repoDir?: string }): RunResult {
  const s = (x: unknown): string | null => (typeof x === "string" && x !== "" ? x : null), ev = o.events as readonly EventEnvelope[], last = o.last ?? null;
  const done = o.events.findLast((e) => e.type === "run.completed"), end = done?.data ?? {}, started = o.events.find((e) => e.type === "run.started")?.data ?? {};
  const ended = runEndedOf(o.events), tampered = o.events.some((e) => e.type === "tamper.detected");
  const facts = { ...displayFactsOf(o.events, o.receipt, o.events.some((e) => e.type === "cap.hit") ? "BUDGET_STOP" : s(end["outcome"]) ?? s(end["verdict"]), o.mergeState ?? null, last), ...o.facts }, dl = displayLabel(facts);
  const np = Array.isArray(end["not_proven"]) ? (end["not_proven"] as unknown[]).filter((n): n is string => typeof n === "string") : [];
  // A run that was stopped or failed after its receipt was sealed ends as its own last event says, as its exit code does: the receipt's label no longer stands for it.
  const cutOff = ended !== "unfinished" && end["verdict"] === "FAILED" && facts.verdict !== null && facts.verdict !== "FAILED", short = ended === "stopped" || cutOff;
  const outcome: Outcome = ended === "stopped" ? "CANCELLED" : outcomeOf((cutOff ? "FAILED" : facts.verdict ?? s(end["verdict"]) ?? "FAILED") as Verdict, o.events.some((e) => e.type === "cap.hit"), stopOf(ev), tampered, !cutOff && (o.receipt !== null || facts.verdict !== null));
  const given = dl.label === "VERIFIED" || dl.label === "ALREADY_SATISFIED", good = given && !tampered && !short, say = short ? undefined : dl.next;
  const why = good || say ? null : endItem({ events: ev, ended, started, outcome, tampered, sealed: o.receipt !== null || o.events.some((e) => e.type === "receipt.sealed"), cutOff: cutOff ? np.find((n) => /^worker (killed|stopped) by /.test(n)) ?? "" : null });
  const failing = facts.verdict === "FAILED" && !dl.items.some((i) => i.kind === "a check fails") ? (facts.failingChecks ?? []).map((n): DisplayItem => ({ kind: "a check fails", class: "work", what: "a check failed", file: n, todo: "", raw: n })) : [];
  const pr = s(end["pr_url"]) ?? s(o.events.findLast((e) => e.type === "pr.opened")?.data["url"]), clean = (t: string): string => noLocalPaths(t, o.repoDir).replace(UNSAFE_TERMINAL_CHARS_RE, " ").replace(/\uFFFD+/g, "?"); // a provider can end its session with any bytes: only printable characters reach a person
  const unopened = pr || facts.prExists ? null : prFailureOf(np, o.runId), notOpen: DisplayItem[] = unopened ? [{ ...UNOPENED[unopened.kind], ...(unopened.kind === "failed" && unopened.class ? { what: `${UNOPENED.failed.what} (${unopened.class})`, cause: unopened.class === "policy" ? "person" as const : unopened.class === "no-diff" ? "change" as const : "environment" as const } : {}), file: unopenedAt(unopened), todo: "", raw: unopened.why }] : [];
  const items = [...notOpen, ...(given || tampered ? [] : askedFirst([...failing, ...dl.items]).filter((i) => unopened?.kind !== "secret" || (i.kind !== "secret match" && i.file !== "security scan")))], dead = good || say || ended === "stopped" || why?.kind === "provider" || why?.kind === NO_MODEL || why?.kind === NEEDS_YES ? null : deadSessionItem(ev), all = [...(dead ? [dead] : []), ...(why ? [why] : []), ...items]; // the failed scan and the seal's hold are the same match: one item
  const left = all.map((i): LeftItem => {
    const cause = i.cause !== undefined ? i.cause : causeOfKind(i.kind), basis: HoldBasis = i === why || i === dead ? {} : cleanBasis(basisOfItem(i), clean); // `why` is how the run ended, not a hold
    if (cause === "loki") delete basis.question; // Loki's own limit is a note: there is nothing for a person to answer
    return { id: holdItemId(i.raw), kind: i.kind, what: clean(plainWords(`${i.what}${i.file ? `: ${i.file}` : ""}`)), cause, raw: clean(i.raw), ...basis };
  });
  const label = !tampered && !short && (dl.label === DISPLAY_READY || dl.label === "NOT_PROVEN" || good) && outcome !== "BUDGET_STOP" ? dl.label : outcome;
  const step = nextOfRun({ runId: o.runId, label, ended, stop: why && why.kind !== "stopped early" && why.kind !== "not started" ? why.kind : dead ? dead.kind : why ? "other" : null, dirty: currentAttempt(ev).some((e) => e.type === "stage.failed" && e.data["blocker"] === "dirty_tracked_tree"), items: all, pr: !!pr || facts.prExists === true, draft: o.events.findLast((e) => e.type === "pr.opened")?.data["draft"] === true, unopened, branch: s(started["branch"]), ref: s(started["issue_ref"]), prBranch: s((o.events.findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data["continued_from"] as { branch?: unknown } | undefined)?.branch), signIn: started["no_pr"] === "gh_unauthenticated", hostOff: started["no_pr"] === "host_not_ready", waiting: last === "running" && (label === "VERIFIED" || label === DISPLAY_READY), ranOut: workRanOut(o.events), noModel: noModelOf(ev), provider: s(started["provider"]) ?? "claude", ...(say ? { say } : {}) });
  const beside = label === "ALREADY_SATISFIED" && Array.isArray(facts.preflightStop?.unrun) ? (facts.preflightStop!.unrun as { check?: unknown; command?: unknown }[]).flatMap((x) => (typeof x?.check === "string" ? [{ check: clean(x.check), command: typeof x.command === "string" ? clean(x.command) : null }] : [])) : [], unmade = pr ? null : notOpenedWhy(np);
  const checked = checkedWords(o.receipt, label), holdsFor = holdsForWords(o.receipt, label);
  return {
    v: 1, run_id: o.runId, at: done && "ts" in done ? String(done.ts) : "", label, verdict: facts.verdict, ended, cause: ended === "stopped" && why?.kind === "stopped" ? why.cause : left.find((i) => i.cause !== null)?.cause ?? null,
    done: say ? clean(dl.reason ?? "") || null : tampered ? null : left.some((i) => i.kind === MISSING_SCRIPT) ? "Loki could not verify the requirements independently" : doneOf(facts.acceptance ?? lastProofRows(o.events), PROVEN_LABELS.includes(label)), left, who: step.who, next: { command: step.next.command === null ? null : clean(step.next.command), say: clean(step.next.say) },
    pr_url: pr, tree: s(o.receipt?.["tree"]), cost_usd: typeof end["cost_usd"] === "number" && !(end["cost_usd"] === 0 && onlyUnmetered(ev)) ? end["cost_usd"] : null,
    ...(Array.isArray(o.receipt?.["pages_seen"]) ? { pages_seen: (o.receipt["pages_seen"] as unknown[]).map((x) => clean(String(x))) } : {}), ...(beside.length ? { unrun: beside } : {}), ...(noModelOf(ev)?.asks && all.some((i) => i.kind === NEEDS_YES) ? { asks_host: noModelOf(ev)!.asks! } : {}), ...(unmade ? { not_opened: unmade } : {}), ...(checked ? { checked: clean(checked) } : {}), ...(holdsFor ? { holds_for: clean(holdsFor) } : {}),
  };
}
const cleanBasis = (b: HoldBasis, clean: (t: string) => string): HoldBasis => b.check !== undefined ? { check: clean(plainWords(b.check)) } : b;
/** Words of the record that mean nothing to a person, taken out of an item. */
const plainWords = (t: string): string => t.replace(/,? ?\bharness-owned\b/g, "").replace(/: (?:DEFECT|LIMIT|BLOCK|FLAG|UNMET|NOTE): /g, ": ").replace(/\s+/g, " ").trim();
const CAUSE_NOTE: Readonly<Record<Cause, string>> = { change: "", person: "", environment: " (this machine, not the change)", loki: " (Loki's own limit, not the change)" };
/** One open item as a person reads it, with whose fault it is not. */
export const leftLine = (i: LeftItem, max = 220): string => `${clipWords(i.what, max).replace(/(?<!\.)\.$/, "")}${i.cause && !/not from the change/.test(i.what) ? CAUSE_NOTE[i.cause] : ""}`;
/** A sentence that counts its files, where one sentence stands for several items. A kind with no row says its own sentence once. */
const SAY_MANY: Readonly<Record<string, (n: number) => string>> = {
  "protected file changed": (n) => `the change edits ${n} files that decide how the tests run. Read them and accept them if they are what you want`,
};
const TAIL = /: [^:]* [^:]*$/; // the words that follow a file's name
const CHECK_KINDS: ReadonlySet<string> = new Set(["check not run", "check fails", "a check fails"]);
/** The open items as printed lines. For printing only: `left`, its ids and its count keep every item. Items that differ only in the file they name are one
 *  line, and Loki's own limit about a check another item names is a note on that item's line. A finding or a sentence is not a file: each stays its own line. */
export function leftLines(left: readonly LeftItem[], max = 220): { id: string; what: string; question: string | null; raw: string; n: number }[] {
  const split = (i: LeftItem): [head: string, name: string] => { const at = i.what.indexOf(": "); return at < 0 ? [i.what, ""] : [i.what.slice(0, at).replace(/\.$/, ""), i.what.slice(at + 2)]; };
  const checkOf = (i: LeftItem): string => CHECK_KINDS.has(i.kind) ? split(i)[1].replace(/ \(.*\)$/, "") : "";
  const notes = new Map<LeftItem, string[]>(), folded = new Set<LeftItem>();
  for (const i of left) {
    if (i.cause !== "loki") continue;
    const host = left.find((j) => j !== i && !folded.has(j) && checkOf(j) !== "" && (j.cause !== "loki" || !CHECK_KINDS.has(i.kind)) && `${i.what}\n${i.raw}`.includes(checkOf(j)));
    if (!host) continue;
    folded.add(i);
    const why = i.raw.split(`(${checkOf(host)}`)[0]!.replace(/,? ?;? ?\bharness-owned\b/g, "").trim();
    notes.set(host, [...(notes.get(host) ?? []), ...(why && !host.what.includes(why) ? [why] : [])]);
  }
  const groups = new Map<string, LeftItem[]>();
  for (const i of left) {
    if (folded.has(i)) continue;
    const [head, name] = split(i), tail = TAIL.exec(name)?.[0] ?? "", file = name.slice(0, name.length - tail.length).replace(/ \(.*\)$/, "");
    const key = name && !notes.has(i) && (CHECK_KINDS.has(i.kind) || !/\s/.test(file)) ? JSON.stringify([i.kind, i.question ?? "", i.cause, head, ...(CHECK_KINDS.has(i.kind) ? [] : [tail])]) : i.id;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  return [...groups.values()].map((g) => {
    const first = g[0]!, question = first.question ?? null, why = notes.get(first);
    if (g.length === 1) {
      const line = leftLine(first, max), added = why ? `${why.map((w) => ` (${clipWords(w, 160)})`).join("")}${line.includes(CAUSE_NOTE.loki) ? "" : CAUSE_NOTE.loki}` : "";
      return { id: first.id, what: `${line}${added}`, question, raw: first.raw, n: 1 };
    }
    const names = g.map((i) => split(i)[1]), tail = TAIL.exec(names[0]!)?.[0] ?? ""; // words after the name that every item repeats are not part of a name
    const shared = tail && names.every((x) => x.endsWith(tail)) ? names.map((x) => x.slice(0, -tail.length)) : names;
    const head = SAY_MANY[first.kind]?.(g.length) ?? split(first)[0];
    return { id: first.id, what: `${head}: ${namesAndMore(shared, 5)}${first.cause ? CAUSE_NOTE[first.cause] : ""}`, question, raw: first.raw, n: g.length };
  });
}
/** An open item in a list, where the Next line does not speak of it alone: with the question it asks, when no check decides it. */
export const lineAsk = (l: { what: string; question: string | null }): string => `${l.what}${l.question ? `. ${l.question}` : ""}`;
const WHO: Readonly<Record<RunResult["who"], string>> = { you: "you", loki: "Loki", nobody: "nobody" };
const BROKE: readonly (readonly [RegExp, string])[] = [[/^the page did not load/, "the page does not load"], [/^a request of the page failed/, "a request that fails"], [/^a file of the page is not there/, "a file that is not there"], [/^the browser console/, "a new console error"], [/^the page is empty/, "an empty page"], [/^the page is wider/, "wider than the window"], [/^text is cut off/, "text cut off"]];
/** What the changed pages show and did not before (receipt pages_seen, "/cart: the browser console shows an error: ..."), short: each page and what broke on it, the worst first. "" for none. It holds nothing. */
export function pagesBroke(seen: readonly string[]): string {
  const by = new Map<string, Set<string>>();
  for (const x of seen) { const m = /^(\S+): (.*)$/s.exec(x); if (m) by.set(m[1]!, (by.get(m[1]!) ?? new Set<string>()).add(BROKE.find(([re]) => re.test(m[2]!))?.[1] ?? clipWords(m[2]!, 80))); }
  const rank = (what: ReadonlySet<string>): number => Math.min(...[...what].map((w) => (BROKE.findIndex(([, t]) => t === w) + BROKE.length + 1) % (BROKE.length + 1)));
  const all = [...by].sort((a, b) => rank(a[1]) - rank(b[1])).map(([page, what]) => `${page}: ${[...what].join(", ")}`);
  return all.length ? `${all.slice(0, 3).join("; ")}${all.length > 3 ? `; and ${all.length - 3} more pages` : ""} (seen, not proven)` : "";
}
/** THE four lines. Every surface prints these and words none of them again: what is done, what is left, whose turn it is, and the one next step. */
export function fourLines(r: RunResult): [name: "Done" | "Left" | "Who" | "Next", text: string][] {
  const lines = leftLines(r.left), n = lines.length, only = n === 1 ? lines[0]! : null, broke = pagesBroke(r.pages_seen ?? []);
  return [["Done", r.done ?? (r.label === "ALREADY_SATISFIED" ? "the repository already did this before the run" : r.label === "VERIFIED" ? "the change is made, and the checks that cover it pass" : r.label === DISPLAY_READY && r.left.some((i) => i.kind === "target merged in") ? "the target is merged in, and every check that ran passes on the merge" : r.ended === "finished" ? "the request was not checked line by line" : "nothing was proven before it ended")],
    ["Left", n === 0 && broke && !r.unrun?.length ? broke : `${n === 0 ? `nothing${r.unrun?.length ? `. ${unrunSay(r.unrun)}` : ""}` : only ? (only.n > 1 ? lineAsk(only) : only.what) : `${n} things`}${broke ? `. Also seen: ${broke}` : ""}`], ["Who", WHO[r.who]], ["Next", `${r.next.say.replace(/\.$/, "")}${r.next.command ? `: ${r.next.command}` : ""}`]];
}
/** How a label reads for a person, and which GitHub label and status it gets. The one table. The four labels of definition version 1 are VERIFIED, TESTED,
 *  NOT PROVEN and FAILED (docs/PROOF-PASSPORT.md); the other rows say how a run ended before it had one. */
export const LABELS: Readonly<Record<string, { words: string; github: "safe" | "ready" | "needs"; state: "success" | "pending" | "failure" }>> = {
  VERIFIED: { words: "VERIFIED", github: "safe", state: "success" }, ALREADY_SATISFIED: { words: "ALREADY DONE", github: "safe", state: "success" }, [DISPLAY_READY]: { words: DISPLAY_READY, github: "ready", state: "pending" },
  NOT_PROVEN: { words: "NOT PROVEN", github: "needs", state: "failure" }, FAILED: { words: "FAILED", github: "needs", state: "failure" }, STALLED: { words: "FAILED", github: "needs", state: "failure" },
  BLOCKED: { words: "NEEDS ANSWER", github: "needs", state: "failure" }, BUDGET_STOP: { words: "STOPPED", github: "needs", state: "failure" }, CANCELLED: { words: "STOPPED", github: "needs", state: "failure" },
};
/** The result block of a pull request and of the issue comment: the label and the four lines, between two marks, so the last check's result takes the place
 *  of the first one and whatever a person wrote around it stays. The opening mark names the run: a later run on the same pull request owns its own block. */
const resultBegin = (runId: string): string => `<!-- loki-result ${runId} -->`;
export const RESULT_BEGIN = /<!-- loki-result (\S+) -->/, RESULT_END = "<!-- /loki-result -->";
export function resultBlock(r: RunResult, notes: readonly string[] = []): string {
  const lines = leftLines(r.left);
  return [resultBegin(r.run_id), `## Loki: ${labelOf(r.label).words}`, ...fourLines(r).flatMap(([name, text]) => [`- **${name}:** ${quoteSafe(text)}`, ...(name === "Left" && lines.length > 1 ? [...lines.slice(0, 10).map((l) => `  - ${quoteSafe(lineAsk(l))}`), ...(lines.length > 10 ? [`  - and ${lines.length - 10} more`] : [])] : [])]), ...(notes.length ? ["", "<details><summary>The last check</summary>", "", ...notes.map((n) => `- ${quoteSafe(n)}`), "", "</details>"] : []), RESULT_END].join("\n");
}
/** A text with this run's result block in place of the one it holds; null when it holds none of this run. */
export function withResultBlock(text: string, r: RunResult, notes: readonly string[] = []): string | null {
  const a = text.indexOf(resultBegin(r.run_id)), b = text.indexOf(RESULT_END, a);
  return a < 0 || b < 0 ? null : `${text.slice(0, a)}${resultBlock(r, notes)}${text.slice(b + RESULT_END.length)}`;
}
/** Text from the repository, a check or a model put on GitHub: one line, no path of this machine, no closing keyword, no mention, no markup. */
export const quoteSafe = (t: string): string => noLocalPaths(t).replace(/[\r\n]+/g, " ").trim().replace(/<(?=[!/a-zA-Z])/g, "<\u200b").replace(/@(?=[A-Za-z0-9])/g, "@\u200b").replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:?\s+)(?=[\w./-]*#\d|https?:)/gi, "$1 -$2");
/** One folder where a path starts and that folder's name ends: "/app" is in "see /app/a.ts", never in "acme/app#12", "@/app/x" or "/app-two". */
const folderIn = (dir: string, start: string): RegExp => new RegExp(`(?:${start}|(?<=file://|(?:^|\\s)-[A-Za-z]))(?:/private)?${escapeRegex(dir)}(?![\\w@%-]|\\.\\w)`, "g");
const HOMES: readonly RegExp[] = [...new Set([homedir(), ((): string => { try { return userInfo().homedir; } catch { return ""; } })()])].filter((h) => h.length > 1).map((h) => folderIn(h, "(?<![\\w./~-])"));
/** THE EXIT of every text Loki prints or publishes about a run: the terminal, --json, result.json, the pull request, the status, the issue, Slack and the webhook all
 *  get a result whose texts went through here (runResultOf), and the body as a whole does too. No secret leaves (util/redact.ts maskOutbound), and no path of the
 *  machine: the checkout becomes ".", the person's home "~" and the system's temp folder "$TMPDIR". */
export function noLocalPaths(t: string, repoDir?: string): string {
  const own = repoDir && repoDir.length > 1 ? t.replace(folderIn(repoDir, "(?<=^|[\\s'\"`(\\[=:,;|&]|(?<![\\w/])\\*\\*)"), ".") : t;
  return maskOutbound(HOMES.reduce((x, h) => x.replace(h, "~"), own.replace(/(?:\/private)?\/var\/folders\/[^\s/'"`]+\/[^\s/'"`]+\/[A-Z]\b/g, "$$TMPDIR")));
}
export const labelOf = (label: string): (typeof LABELS)[string] => LABELS[label] ?? { words: label, github: "needs", state: "failure" };
/** Beside receipt.json, unsigned: written once, after the last step that can change how the run ended (the deep verify). No gate reads it. */
export const RESULT_FILE = "result.json", LAST_CHECK_FILE = "receipt-addendum-1.json";
export const writeRunResult = (runDir: string, r: RunResult): void => atomicWriteJson(`${runDir}/${RESULT_FILE}`, r);
/** The stored result, or null when there is none, it does not parse, or it is another run's. */
export function readRunResult(runDir: string, runId: string): RunResult | null {
  const r = readReceiptJson(`${runDir}/${RESULT_FILE}`) as unknown as RunResult | null;
  return r && r.v === 1 && r.run_id === runId && typeof r.label === "string" && Array.isArray(r.left) && typeof r.next?.say === "string" ? { ...r, label: currentLabel(r.label), done: doneToday(r.done ?? null, currentLabel(r.label)), verdict: r.verdict === null ? null : currentLabel(r.verdict) } : null;
}
