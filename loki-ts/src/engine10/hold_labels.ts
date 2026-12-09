// #746: one plain sentence per hold kind, for the dashboard and `loki status`. New file: no existing module owns user-facing wording for hold
// kinds (closure.ts owns their classification and is a calibration-list label file; a display table there would force a calibration run for a
// change that cannot move a label). Display only: nothing here reads or changes a verdict. The raw receipt line is always kept beside it.
import { openItems } from "./closure.ts";
import { firstSentence } from "../util/term_width.ts";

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
  { kinds: ["no runner or no test command", "runner config"], plain: "Loki found no way to run this project's tests." },
  { kinds: ["harness-owned failure"], plain: "A failure came from Loki itself, not from the change." },
  { kinds: ["system interpreter"], plain: "The tests ran on the machine's own Python, not the project's." },
  { kinds: ["Wall test not executed or discarded", "Wall copy or clause", "Wall test fails at its committed path"], plain: "One of Loki's own tests for this task did not run or was thrown out." },
  { kinds: ["review did not run"], plain: "The reviewer did not run." },
  { kinds: ["secret match"], plain: "The branch was not pushed because something that looks like a secret is in it." },
  { kinds: ["check not run"], plain: "A check did not run." },
  { kinds: ["a check fails", "check fails"], plain: "A check failed." },
  { kinds: ["implement stopped at its limit"], plain: "The coding session was stopped at its limit before it finished." },
  { kinds: ["spec conflict"], plain: "Loki needs a decision from you before it can go on." },
  { kinds: ["verify not proven"], plain: "Checking left something unproven." },
  { kinds: ["config in commit"], plain: "The change edits test, build or lint settings the task did not ask for." },
  { kinds: ["review open"], plain: "Review findings from the coding stage are still open." },
  { kinds: ["review note"], plain: "The reviewer left a note. It does not hold the label." },
  { kinds: ["one reviewer", "reviewer"], plain: "No second reviewer looked at this change." },
  { kinds: ["full suite"], plain: "The full test suite was not run." },
  { kinds: ["full test command"], plain: "The project's full test command was not run." },
  { kinds: ["app boot"], plain: "Loki did not start the app to check it runs." },
  { kinds: ["security scan"], plain: "The security scan did not run." },
];
const BY_KIND = new Map<string, { kinds: readonly string[]; plain: string }>(HOLD_LABELS.flatMap((r) => r.kinds.map((k) => [k, r] as const)));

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
/** One raw receipt line to its plain sentence, per line (never merged). A line no rule knows keeps its own first sentence, never a generic label. */
export function plainHold(raw: string, r: { verdict: string | null; heldByKinds: readonly string[] }): PlainHold {
  const line = String(raw ?? "");
  const claim = claimLine(line, r.verdict === "VERIFIED" || r.verdict === "ALREADY_SATISFIED"); if (claim) return claim;
  const exact = BY_KIND.get(line.trim()), item = openItems({ not_proven: [line] })[0];
  const kind = exact ? exact.kinds[0]! : item ? (item.kind.startsWith("other: ") ? "other" : item.kind) : "disclosure";
  const row = exact ?? BY_KIND.get(kind);
  const plain = row ? row.plain : firstSentence(line, 200);
  const given = r.verdict === "VERIFIED" || r.verdict === "ALREADY_SATISFIED";
  const held = !!row && row.kinds.some((k) => r.heldByKinds.includes(k));
  const holds: PlainHold["holds"] = given || !item ? "no" : kind !== "other" || held ? "yes" : "unknown"; // a line openItems keeps is a hold; one no rule names is "unknown", never called a hold or information
  return { kind, plain, holds, raw: line };
}
