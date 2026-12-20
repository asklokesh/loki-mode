// #746: one plain sentence per hold kind, for the dashboard and `loki status`. New file: no existing module owns user-facing wording for hold
// kinds (closure.ts owns their classification and is a calibration-list label file; a display table there would force a calibration run for a
// change that cannot move a label). Display only: nothing here reads or changes a verdict. The raw receipt line is always kept beside it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { openItems } from "./closure.ts";
import type { BlameLayer } from "../metrics/blame.ts";
import { atomicWriteJson } from "../util/atomic.ts";
import { collapseNotProven, firstSentence } from "../util/term_width.ts";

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
  { kinds: ["review question"], plain: "The reviewer and the builder disagree on what the issue asks. Loki needs your answer." },
  { kinds: ["review note"], plain: "The reviewer left a note. It does not hold the label." },
  { kinds: ["one reviewer", "reviewer"], plain: "No second reviewer looked at this change." },
  { kinds: ["full suite"], plain: "The full test suite was not run." },
  { kinds: ["full test command"], plain: "The project's full test command was not run." },
  { kinds: ["app boot"], plain: "Loki did not start the app to check it runs." },
  { kinds: ["security scan"], plain: "The security scan did not run." },
];
const BY_KIND = new Map<string, { kinds: readonly string[]; plain: string }>(HOLD_LABELS.flatMap((r) => r.kinds.map((k) => [k, r] as const)));

/** The layer of each hold kind HOLD_LABELS names (the closure.ts RULES names and their seal.ts held_by aliases). A convention that starts from the
 *  classes closure.ts assigns, not a measurement: every step read from this table says `mapped`. The kinds that never hold a label are NO_STEP_KINDS. */
export const LAYER_BY_KIND: Readonly<Record<string, BlameLayer>> = {
  // harness (13)
  "Loki could not finish checking": "harness", "verify stopped at its time limit": "harness", "quick re-verify only": "harness", "reverse-dependent tests dropped": "harness",
  "base not measured": "harness", "holdout not executed": "harness", "acceptance check did not answer": "harness", "harness-owned failure": "harness",
  "Wall test not executed or discarded": "harness", "Wall copy or clause": "harness", "Wall test fails at its committed path": "harness", "review did not run": "harness",
  "implement stopped at its limit": "harness",
  // tool (3)
  "suite or check timed out": "tool", "suite aborted": "tool", "check not run": "tool",
  // model (25)
  "no fail-then-pass test": "model", "only agent-authored tests": "model", "no agent-independent proof": "model", "no tests executed": "model", "Wall green on base": "model",
  "no check references a changed symbol": "model", "changed symbol not referenced": "model", "added public function not exercised": "model", "public function not exercised": "model",
  "named spec site uncovered": "model", "spec site uncovered": "model", "acceptance line not addressed": "model", "proof re-run did not pass": "model",
  "named site unchanged without a reason": "model", "review block or UNMET": "model", "review block": "model", "weakened or changed tests": "model", "weakened test": "model",
  "hidden or ignored files changed during the run": "model", "unfinished session": "model", "fix round skipped, suite failures unproven": "model", "a check fails": "model",
  "check fails": "model", "config in commit": "model", "review open": "model",
  // environment (6)
  "fails the same way on base (environment)": "environment", "no runner or no test command": "environment", "runner config": "environment", "system interpreter": "environment",
  "verify stopped at the run cap": "environment", "time ran out": "environment",
  // task (3): REVIEW-CONVERGE "review question" is a reviewer and builder disagreement on what the issue means
  "open choice the issue does not decide": "task", "spec conflict": "task", "review question": "task",
  // unknown (3): each is a mixed bag in seal.ts; the detail is resolved first, and what is left names no owner
  "open note": "unknown", "verify not proven": "unknown", "secret match": "unknown",
};
/** Why an item is open, or why a run ended early. change: the change itself. environment: this machine, a tool or service a check needed, or the provider
 *  account. loki: Loki's own limit or fault. person: only a person can settle it, or a person chose it (a stop, an open choice). */
export type Cause = "change" | "environment" | "loki" | "person";
const CAUSE_OF_LAYER: Readonly<Record<BlameLayer, Cause | null>> = { model: "change", harness: "loki", tool: "environment", environment: "environment", routing: "environment", task: "person", unknown: null };
/** The cause of a hold kind. null: the records do not say, which a surface prints as it is and never as the change's fault. */
export const causeOfKind = (kind: string): Cause | null => CAUSE_OF_LAYER[LAYER_BY_KIND[kind] ?? "unknown"];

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

// #760 F2: the display label a person reads (terminal, pull request, dashboard), derived from the signed receipt and the run's own records and never
// stored in them. VERIFIED, FAILED and every other verdict show as they are; a receipt verdict of PARTIAL shows READY FOR REVIEW only when every
// acceptance line is met, Loki's own proof passed or did not run, no check fails on the change, the branch is not known to conflict with its target,
// and every item that holds the label is a check that did not run or a call for the person (at most five). Nothing that gates reads this.
export type HoldClass = "work" | "proof" | "decision" | "disclosure";
/** The class of each hold kind (closure.ts RULES names, openItems kinds, seal.ts held_by kinds, the deep items). A kind not listed is "work" (cautious). */
export const HOLD_CLASS: Readonly<Record<string, HoldClass>> = {
  "Loki could not finish checking": "proof", "verify stopped at its time limit": "proof", "verify stopped at the run cap": "proof", "suite or check timed out": "proof",
  "suite aborted": "proof", "quick re-verify only": "proof", "reverse-dependent tests dropped": "proof", "base not measured": "proof", "holdout not executed": "proof",
  "acceptance check did not answer": "proof", "fails the same way on base (environment)": "proof", "no runner or no test command": "proof", "runner config": "proof",
  "harness-owned failure": "proof", "system interpreter": "proof", "Wall test not executed or discarded": "proof", "review did not run": "proof", "check not run": "proof",
  "app boot": "proof",
  "weakened or changed tests": "decision", "weakened test": "decision", "open choice the issue does not decide": "decision", "open note": "decision", "branch does not merge": "work", "config in commit": "decision",
  "review note": "disclosure", "one reviewer": "disclosure", "reviewer": "disclosure", "full suite": "disclosure", "full test command": "disclosure", "security scan": "disclosure",
  "conflict claimed, not measured": "disclosure", "disclosure": "disclosure", "review question": "decision",
};
export const holdClassOf = (kind: string): HoldClass => HOLD_CLASS[kind] ?? "work";
export const DISPLAY_READY = "READY FOR REVIEW", MAX_READY_ITEMS = 5;
/** One item that holds the label, for a person: what it is, the file or check it names (null when it names none), and the one thing to do. */
export interface DisplayItem { advice?: ItemAdvice /* JUDGE: the end-of-run advice for this item, display only */; kind: string; class: HoldClass; what: string; file: string | null; todo: string; raw: string; n?: number /* DELIVER-ENG C: how many held_by entries read as this same line (printed "x2"); absent is 1 */; name?: string /* the file before a recorded reason was added to it */ }
export interface DisplayLabel { label: string; reason: string | null; items: DisplayItem[]; reviewerNotes: number; disclosures: number; rest: string[]; /** set only when the issue preflight stopped the run: the one Next step, which replaces every "run loki start again" (another run only stops again) */ next?: string }
/** What the receipt and the run already hold. heldBy is receipt.json held_by (null when the receipt could not be read or predates it: then notProven
 *  is classified line by line). baselineLine is verify's baseline_line, which seal lists whole and never holds. prScopeOk false: the pull request
 *  stage found the branch would merge something the run did not measure (a hold the receipt cannot name). branchMerges: lane F1's fact, null unknown. */
export interface DisplayFacts {
  verdict: string | null; outcome?: string | null; receiptRead?: boolean;
  notProven: readonly string[]; heldBy?: readonly { kind?: unknown; detail?: unknown }[] | null; baselineLine?: string | null;
  acceptance?: readonly { status?: unknown; line?: unknown; reason?: unknown }[] | null; proofExit?: number | null; failingChecks?: readonly string[];
  prExists?: boolean; branchMerges?: boolean | null; target?: string | null; prScopeOk?: boolean; prScopeReason?: string | null;
  /** DELIVER-ENG C: the recorded reason of each check that did not run (receipt checks[].reason), by check name, so its line says why. */
  checkReasons?: Readonly<Record<string, string>>;
  /** JUDGE: the end-of-run advice by item key (adviceKey), from the run's "judge" event (key end-advice) or <runDir>/advice.json. Display only: it never moves the label. */
  advice?: Readonly<Record<string, ItemAdvice>> | null;
  /** The issue intake preflight's stop (features/issue_preflight.ts PreflightStop, receipt issue_preflight.stop): the run made no change because prior art
   *  already covers the issue. null when the run was not stopped. */
  preflightStop?: { kind?: unknown; pr?: unknown; reason?: unknown } | null;
}
/** TRIAGE: the reason and the Next step of a run the issue preflight stopped. Running again only stops again, so neither names work or a rerun. The only
 *  stop kind today is merged_pr; another kind says its own reason. Display only: the sealed verdict and the exit code are decided elsewhere. Pure. */
export const PREFLIGHT_MERGED_NEXT = "Nothing to do: the merged pull request already covers this issue. Reopen the issue with what is still missing if that is wrong.";
export function preflightStopText(stop: NonNullable<DisplayFacts["preflightStop"]>): { reason: string; next: string } {
  if (stop.kind === "merged_pr" && Number.isInteger(stop.pr)) return { reason: `already covered by merged pull request #${stop.pr as number}`, next: PREFLIGHT_MERGED_NEXT };
  const own = typeof stop.reason === "string" && stop.reason.trim() ? stop.reason.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200) : "the issue preflight stopped the run before any change";
  return { reason: own, next: `Nothing to do: ${own.replace(/\.$/, "")}. Reopen the issue with what is still missing if that is wrong.` };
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
  "weakened or changed tests": ["an existing test was changed", "Check the edit in the pull request; if it is right, this is ready"],
  "config in commit": ["test, build or lint settings were changed", "Check the settings change in the pull request; if it is right, this is ready"],
  "open choice the issue does not decide": ["the issue left a choice open and Loki picked one", "Confirm the choice in the pull request; if it is the one you want, this is ready"],
};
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
export const QUESTION_TODO = "Answer it: accept the change as it is (decide it fair on the Hub, or mark the pull request ready), or write what you want into the issue, then run loki start on it again";
/** MEASURED-WORDING (e10-20261210T173128Z-1a40): an "acceptance line not addressed" item says what Loki measured for its line (the receipt's
 *  issue_acceptance row): a failed step names the failure and stays work; a line with no step reads "no check was written for this requirement" (class
 *  proof: never sent to the end judge, never "run again so it makes it do this"); a line whose steps passed but a rule held names the rule's reason. A line
 *  with no row keeps the old wording. Display only: the label is decided before this and never reads it. Pure. */
const NO_STEP_REASON = /^(Loki's own run has no passing check for this line|there is no proof script for Loki to run)/;
export function measuredAcceptance(row: { status?: unknown; reason?: unknown } | undefined): Pick<DisplayItem, "class" | "what" | "todo"> | null {
  const reason = typeof row?.reason === "string" ? row.reason.trim() : "";
  if (!row || row.status === "met" || !reason) return null;
  if (row.status === "not_checked" || NO_STEP_REASON.test(reason)) return { class: "proof", what: "not checked: no check was written for this requirement", todo: "Check this requirement yourself in the pull request before you merge; Loki has no measured result for it" };
  if (/^a check failed in Loki's own run/.test(reason)) return { class: "work", what: `a check for this requirement failed in Loki's own run (${firstSentence(reason.replace(/^a check failed in Loki's own run: ?/, ""), 160)})`, todo: "Fix what the failing check shows, or run loki start on this task again" };
  return { class: "work", what: `this requirement's checks did not count: ${firstSentence(reason, 200)}`, todo: "Read the reason in the pull request; if it does not apply to this change, decide the item fair" };
}
function itemOf(kind0: string, detail: string, reasons?: Readonly<Record<string, string>>, acceptance?: DisplayFacts["acceptance"]): DisplayItem {
  if (detail.startsWith(QUESTION_OPEN)) return { kind: "review question", class: "decision", what: "the reviewer and the builder disagree on what the issue asks, so Loki asks you", file: detail.slice(QUESTION_OPEN.length).trim().slice(0, 400), todo: QUESTION_TODO, raw: detail };
  if (REVIEW_HOLD.test(detail)) return detail.startsWith(FINDING_OPEN)
    ? { kind: "review open", class: "work", what: "a reviewer finding is still open", file: detail.slice(FINDING_OPEN.length).trim().slice(0, 160), todo: "Fix it in the pull request before you merge, or run loki start on this task again", raw: detail }
    : { kind: "review open", class: "work", what: lower1(BY_KIND.get("review open")!.plain), file: null, todo: "Run loki start on this task again to finish it", raw: detail };
  if (detail.startsWith(NO_MERGE_NOTE)) return { kind: "branch does not merge", class: "work", what: detail.slice(0, detail.indexOf(":") > 0 ? detail.indexOf(":") : undefined).trim(), file: detail.includes(": ") ? detail.slice(detail.indexOf(": ") + 2).trim().slice(0, 160) : null, todo: "Bring the target in and resolve the conflicts, or run loki start on this task again", raw: detail };
  if (PR_SCOPE_NOTE.test(detail)) return { kind: "pull request scope", class: "work", what: "the pull request would merge something this run did not check", file: null, todo: "Run loki start on this task again so it checks what will merge", raw: detail };
  const rule = openItems({ not_proven: [detail] })[0], ruled = rule && !rule.kind.startsWith("other: ") ? rule.kind : null;
  const exact = BY_KIND.get(detail.trim())?.kinds[0], kind = ruled ?? exact ?? (kind0 === "verify not proven" ? "other" : BY_KIND.get(kind0)?.kinds[0] ?? kind0), cls = holdClassOf(kind);
  const name = ruled && /: /.test(detail) ? detail.slice(detail.indexOf(": ") + 2).trim().slice(0, 160) : !ruled && NAME_DETAIL.has(kind0) ? detail.trim().slice(0, 160) : null;
  const why = kind === "check not run" && name && !name.endsWith(")") ? reasons?.[name] : undefined, file = why ? `${name} (${firstSentence(why, 160)})` : name; // DELIVER-ENG C: say why it did not run when the run knows
  const unruledNote = !ruled && !exact && kind0 === "open note"; // DELIVER-ENG C: an open note no rule names keeps its own words, never the open-choice sentence
  const d = unruledNote ? undefined : DO_DECIDE[kind], row = unruledNote ? undefined : BY_KIND.get(kind);
  const what = d ? d[0] : row ? lower1(row.plain) : lower1(firstSentence(detail, 160));
  const todo = d ? d[1] : cls === "proof" ? "Run this check yourself before you merge" : cls === "decision" ? "Check it in the pull request" : "Run loki start on this task again to finish it";
  const m = kind === "acceptance line not addressed" && name && acceptance ? measuredAcceptance(acceptance.find((r) => typeof r?.line === "string" && (r.line === name || r.line.slice(0, 160) === name || r.line.trim().slice(0, 160) === name))) : null;
  return { kind, class: m?.class ?? cls, what: m?.what ?? what, file, todo: m?.todo ?? todo, raw: detail, ...(name && file !== name ? { name } : {}) };
}
const REVIEWER_NOTE = /^reviewer note|^cross-review (flag|note)|^reviewer finding/i;
/** One item per kind and file; a check that did not run is one item by its name, with or without its reason in parentheses (held_by names the check, a
 *  verify line carries "name (reason)"). */
const keyOf = (it: DisplayItem): string => `${it.kind}\n${it.kind === "check not run" && it.file ? it.file.replace(/ \(.*\)$/, "") : it.file ?? it.raw}`;
/** The display label and its one-clause reason. Pure: the same facts always give the same label. */
export function displayLabel(f: DisplayFacts): DisplayLabel {
  const base = String(f.verdict ?? ""), seg = new Set((f.baselineLine ?? "").split("; ").map((x) => x.trim()).filter(Boolean));
  const lines = collapseNotProven(f.notProven.filter((l) => typeof l === "string" && l.trim() !== ""));
  const items: DisplayItem[] = [], seen = new Set<string>(), rs = f.checkReasons, labelKeys = new Set<string>(); // labelKeys: the item keys as 11.212.0 counted them, so merging lines never moves the label (the "more than 5" bar)
  const add = (it: DisplayItem): void => { // DELIVER-ENG C: one item per kind and file, and one per printed line (a repeat is counted on it, never printed twice)
    if (it.class !== "disclosure") labelKeys.add(`${it.kind}\n${it.name ?? it.file ?? it.raw}`);
    const k = keyOf(it); if (it.class === "disclosure" || seen.has(k)) return; seen.add(k);
    const same = items.find((x) => lineOf(x) === lineOf(it)); if (same) same.n = (same.n ?? 1) + 1; else items.push(it);
  };
  const isBaseline = (l: string): boolean => (f.baselineLine ?? "") !== "" && (l === f.baselineLine || seg.has(l));
  if (Array.isArray(f.heldBy)) { for (const h of f.heldBy) { const k = String(h?.kind ?? ""), d = String(h?.detail ?? ""); if (k && k !== "review note" && !isBaseline(d)) add(itemOf(k, d, rs, f.acceptance)); } }
  else for (const l of lines) if (!isBaseline(l) && openItems({ not_proven: [l] }).length) add(itemOf("verify not proven", l, rs, f.acceptance));
  if (f.prScopeOk === false) add({ kind: "pull request scope", class: "work", what: "the pull request would merge something this run did not check", file: null, todo: "Run loki start on this task again so it checks what will merge", raw: f.prScopeReason ?? "pull request scope differs" });
  const held = new Set(items.map((i) => i.raw)), key = (l: string): string => keyOf(itemOf("verify not proven", l, rs));
  const rest = lines.filter((l) => !held.has(l) && !seen.has(key(l))); // a line naming the same kind and file as a holding item is that item, not a disclosure
  const reviewerNotes = rest.filter((l) => REVIEWER_NOTE.test(l)).length, disclosures = rest.length - reviewerNotes;
  if (base !== "PARTIAL") return applyAdvice({ label: base, reason: null, items, reviewerNotes, disclosures, rest }, f.advice);
  if (f.preflightStop && typeof f.preflightStop === "object") { const t = preflightStopText(f.preflightStop); return { label: "PARTIAL", reason: t.reason, items: [], reviewerNotes, disclosures, rest, next: t.next }; } // TRIAGE: no change was made, so nothing is work and no line says run again
  const acc = f.acceptance ?? [], met = acc.filter((a) => a?.status === "met").length, failing = f.failingChecks ?? [];
  const work = items.filter((i) => i.class === "work").length;
  const why = (f.outcome ?? "PARTIAL") !== "PARTIAL" || f.receiptRead === false ? "the run did not finish normally"
    : acc.length === 0 ? "no acceptance line was checked"
    : met < acc.length ? `${acc.length - met} of ${acc.length} acceptance lines not met`
    : failing.length ? `${failing.length} check${failing.length === 1 ? " fails" : "s fail"} on the change`
    : f.prExists && f.branchMerges === false ? `does not merge into ${(f.target || "its target").replace(/^origin\//, "")}`
    : typeof f.proofExit === "number" && f.proofExit !== 0 ? "Loki's own proof did not pass"
    : work ? `${work} left to finish${items.length > work ? `, ${items.length - work} to check` : ""}` // DELIVER-ENG C: both classes named, so the counts total the item lines printed under it (the work count still decides the label)
    : labelKeys.size > MAX_READY_ITEMS ? `${labelKeys.size} items to check, more than ${MAX_READY_ITEMS}`
    : items.length === 0 ? "the receipt does not say what held the label"
    : null;
  return applyAdvice(why ? { label: "PARTIAL", reason: why, items, reviewerNotes, disclosures, rest } : { label: DISPLAY_READY, reason: `${items.length} item${items.length === 1 ? "" : "s"} to check`, items, reviewerNotes, disclosures, rest }, f.advice); // JUDGE: advice changes todo text only, after the label is decided
}
/** One line per holding item: "<what>: <file>. <todo>" (or "<what>. <todo>" when it names no file). */
const lineOf = (i: DisplayItem): string => `${i.what}${i.file ? `: ${i.file}` : ""}. ${i.todo}`;
export const itemLine = (i: DisplayItem): string => (i.n ?? 1) > 1 ? `${i.what}${i.file ? `: ${i.file}` : ""} (x${i.n}). ${i.todo}` : lineOf(i);
/** Lane F1's fact: does the run's branch merge cleanly into its target. null (unknown) until F1 records it; unknown never demotes a label. */
/** Lane F1's fact branch_merges = { state: true | false | "unknown", target, target_sha, conflicts, behind }. Read order: the run directory file
 *  merge-state.json (latest; written at start, at seal and before the pull request is opened or updated), else the receipt at pr_base.branch_merges,
 *  else unknown. Only state false demotes; absent or "unknown" never does. */
export function branchMergesOf(mergeState: unknown, receipt: Record<string, unknown> | null): { state: boolean | null; target: string | null } {
  const pick = (x: unknown): { state?: unknown; target?: unknown } | null => (x && typeof x === "object" ? (x as { state?: unknown; target?: unknown }) : null);
  const bm = pick(pick(mergeState) ? (mergeState as Record<string, unknown>)["branch_merges"] : null) ?? pick((receipt?.["pr_base"] as Record<string, unknown> | undefined)?.["branch_merges"]);
  return { state: bm?.state === true ? true : bm?.state === false ? false : null, target: typeof bm?.target === "string" ? bm.target : null };
}
/** merge-state.json of a run directory, or null when absent or unreadable. */
export function readMergeState(runDir: string): unknown { return readReceiptJson(`${runDir}/merge-state.json`); }
/** F1's open note when the branch conflicts with its target ("does not merge into main: conflicts in a.ts, b.ts"): work incomplete, matched before the open-note rule. */
export const NO_MERGE_NOTE = "does not merge into ";
/** The pull-request-scope reasons seal holds as open notes (util/base_guard.ts prScope): the same item displayLabel adds from the pr_scope fact, matched before the open-note rule. */
export const PR_SCOPE_NOTE = /^the (pull request would merge \d+ files? the label did not measure|pull request into \S+ would not hold what the label measured|pull request target \S+ could not be read|run recorded no base commit, so what the pull request would merge)/;
type Ev = { type: string; stage?: string | null; ts?: string; data: Record<string, unknown> };
/** The display facts of a run from its events and, when it could be read, its receipt.json (held_by, checks, acceptance, proof). One reader for
 *  the terminal, the pull request and the dashboard, so they cannot disagree. The receipt's verdict wins over the events' when both exist. */
export function displayFactsOf(events: readonly Ev[], receipt: Record<string, unknown> | null, outcome: string | null, mergeState: unknown = null): DisplayFacts {
  const done = (s: string): Record<string, unknown> | undefined => events.findLast((e) => e.type === "stage.completed" && e.stage === s)?.data;
  const v = done("verify"), seal = done("seal"), pr = done("pr"), sealed = events.findLast((e) => e.type === "receipt.sealed")?.data;
  const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
  const preRed = new Set(arr(v?.["pre_red_checks"]).map(String));
  const checks = (receipt ? arr(receipt["checks"]) : arr(v?.["checks"])) as { name?: unknown; result?: unknown; pre_red?: unknown }[];
  const failing = checks.filter((c) => c?.result === "fail" && c.pre_red !== true && !preRed.has(String(c.name ?? ""))).map((c) => String(c.name ?? ""));
  const checkReasons: Record<string, string> = {}; for (const c of checks as { name?: unknown; result?: unknown; reason?: unknown }[]) if (c?.result === "not_run" && typeof c.name === "string" && typeof c.reason === "string" && c.reason.trim()) checkReasons[c.name] = c.reason.trim();
  const acc = receipt && Array.isArray(receipt["issue_acceptance"]) ? receipt["issue_acceptance"] : Array.isArray(seal?.["issue_acceptance"]) ? seal!["issue_acceptance"] : null;
  const pExit = receipt ? (receipt["proof_rerun"] as { exit?: unknown } | null | undefined)?.exit : events.findLast((e) => e.type === "proof.rerun")?.data["exit"];
  const scope = pr?.["pr_scope"] as { ok?: unknown; reason?: unknown } | undefined;
  const verdict = typeof receipt?.["verdict"] === "string" ? (receipt["verdict"] as string) : typeof sealed?.["verdict"] === "string" ? (sealed["verdict"] as string) : null;
  const np = receipt && Array.isArray(receipt["not_proven"]) ? receipt["not_proven"] : Array.isArray(seal?.["not_proven"]) ? seal!["not_proven"] : arr(sealed?.["not_proven"]);
  const prUrl = typeof pr?.["pr_url"] === "string" ? pr["pr_url"] : events.findLast((e) => e.type === "pr.opened")?.data["url"];
  const bm = branchMergesOf(mergeState, receipt), target = bm.target ?? (receipt?.["pr_base"] as { target?: unknown } | undefined)?.target;
  return {
    verdict, outcome, receiptRead: receipt !== null || verdict !== null, notProven: (np as unknown[]).filter((x): x is string => typeof x === "string"),
    heldBy: receipt && Array.isArray(receipt["held_by"]) ? (receipt["held_by"] as { kind?: unknown; detail?: unknown }[]) : null,
    baselineLine: typeof v?.["baseline_line"] === "string" ? (v["baseline_line"] as string) : null,
    acceptance: acc as { status?: unknown; line?: unknown; reason?: unknown }[] | null, proofExit: typeof pExit === "number" ? pExit : null, failingChecks: failing,
    prExists: typeof prUrl === "string" && prUrl !== "", branchMerges: bm.state, target: typeof target === "string" ? target : null,
    prScopeOk: scope ? scope.ok !== false : true, prScopeReason: typeof scope?.reason === "string" ? scope.reason : null, checkReasons, advice: adviceFromEvents(events),
    preflightStop: preflightStopOf(receipt, done("intake")),
  };
}
/** The preflight stop a run recorded: the receipt's issue_preflight.stop, else intake's (the Hub reads events only). null when there is none. */
function preflightStopOf(receipt: Record<string, unknown> | null, intake: Record<string, unknown> | undefined): DisplayFacts["preflightStop"] {
  const stopOf = (x: unknown): DisplayFacts["preflightStop"] => { const s = (x as { stop?: unknown } | null | undefined)?.stop; return s && typeof s === "object" && !Array.isArray(s) ? (s as NonNullable<DisplayFacts["preflightStop"]>) : null; };
  return stopOf(receipt?.["issue_preflight"]) ?? stopOf(intake?.["issue_preflight"]);
}
/** receipt.json at a sealed path, or null when there is none or it does not parse (the label then falls back to the events, never to READY on less). */
export function readReceiptJson(path: unknown): Record<string, unknown> | null {
  if (typeof path !== "string" || path === "") return null;
  try { const r = JSON.parse(readFileSync(path, "utf8")) as unknown; return r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : null; } catch { return null; }
}
/** The flaky test names verify recorded (stage data `flaky`), strings only; [] when none. */
export const flakyOf = (events: readonly Ev[]): string[] => { const f = events.findLast((e) => e.type === "stage.completed" && e.stage === "verify")?.data["flaky"]; return Array.isArray(f) ? f.filter((n): n is string => typeof n === "string") : []; };
/** #765: the lines that hold nothing, one list for the surfaces that count them (the terminal's count line and HANDOFF.md read it; the Control Plane
 *  can read it from events alone, as displayFor in its runs.ts already calls displayLabel): the display label's rest (collapseNotProven already folded a
 *  flood such as 88 "pre red:" tests into one line) plus one line per flaky test. The dashboard's tile counts the raw not_proven lines instead, which gave
 *  93 where the terminal said 6 for the same run. */
export const holdsNothingLines = (dl: Pick<DisplayLabel, "rest">, flaky: readonly string[]): string[] => [...dl.rest, ...flaky.map((f) => `flaky test: ${f}`)];
/** "8 reviewer notes and 3 disclosures" (either part left out at zero; "" when both are zero): the one wording of what holds nothing. */
export function holdsNothingText(lines: readonly string[]): string {
  const n = lines.filter((l) => REVIEWER_NOTE.test(l)).length, m = lines.length - n;
  return [n ? `${n} reviewer note${n === 1 ? "" : "s"}` : "", m ? `${m} disclosure${m === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
}

// ---------- the result of a run ----------
/** How a run ended. stopped: the person stopped it. not_started: it failed before any model session. unfinished: no end is recorded (it crashed, or it runs). */
export type RunEnded = "finished" | "stopped" | "not_started" | "unfinished";
export function runEndedOf(events: readonly Ev[]): RunEnded {
  const end = events.findLastIndex((e) => e.type === "run.completed"), d = events[end]?.data;
  if (!d || events.slice(end).some((e) => e.type === "run.resumed")) return "unfinished";
  if (d["cancelled"] === true || d["outcome"] === "CANCELLED") return "stopped";
  return d["verdict"] === "FAILED" && !events.some((e) => e.type === "session.started") ? "not_started" : "finished";
}
/** One thing the run left open. id: holdItemId, the key the Hub and `loki answer --accept` decide it by. raw: the receipt's own line. */
export interface LeftItem { id: string; kind: string; what: string; cause: Cause | null; raw: string }
/** How the run ended, for every surface. It never decides the label: label is what displayLabel gives, and verdict is the signed receipt's. `ended` says a
 *  stop is a stop even where the label still reads FAILED. who: whose turn it is. done: null when the run recorded no acceptance line. */
export interface RunResult {
  v: 1; run_id: string; at: string; label: string; verdict: string | null; ended: RunEnded; cause: Cause | null;
  done: string | null; left: LeftItem[]; who: "you" | "loki" | "nobody"; next: { say: string; command: string | null };
  pr_url: string | null; tree: string | null; cost_usd: number | null;
}
/** The result from what the run stored: today's display label and items, with the cause of each. Pure. */
export function runResultOf(o: { runId: string; events: readonly Ev[]; receipt: Record<string, unknown> | null; mergeState?: unknown }): RunResult {
  const s = (x: unknown): string | null => (typeof x === "string" && x !== "" ? x : null);
  const last = o.events.findLast((e) => e.type === "run.completed"), end = last?.data ?? {}, started = o.events.find((e) => e.type === "run.started")?.data ?? {};
  const ended = runEndedOf(o.events), facts = displayFactsOf(o.events, o.receipt, s(end["outcome"]) ?? s(end["verdict"]), o.mergeState ?? null), dl = displayLabel(facts);
  const given = facts.verdict === "VERIFIED" || facts.verdict === "ALREADY_SATISFIED", items = given ? [] : dl.items; // a line on a run that got its label holds nothing (plainHold)
  const left = items.map((i): LeftItem => ({ id: holdItemId(i.raw), kind: i.kind, what: `${i.what}${i.file ? `: ${i.file}` : ""}`, cause: causeOfKind(i.kind), raw: i.raw }));
  const acc = facts.acceptance ?? [], met = acc.filter((a) => a?.status === "met").length, pr = s(end["pr_url"]) ?? s(o.events.findLast((e) => e.type === "pr.opened")?.data["url"]);
  const again = ended === "unfinished" || ended === "stopped" || ended === "not_started" || items.some((i) => i.class === "work"), ref = s(started["issue_ref"]);
  return {
    v: 1, run_id: o.runId, at: last && "ts" in last ? String(last.ts) : "", label: dl.label || (facts.outcome ?? (ended === "unfinished" ? "UNFINISHED" : "FAILED")), verdict: facts.verdict, ended,
    cause: ended === "stopped" ? "person" : left.find((i) => i.cause !== null)?.cause ?? null,
    done: acc.length ? `${met} of ${acc.length} things asked for are proven` : null, left,
    who: again ? "loki" : pr || left.length ? "you" : "nobody",
    next: { say: dl.next ?? items[0]?.todo ?? (again ? "Start it again to go on" : pr ? "Review and merge the pull request" : "Nothing to do"), command: again && ref ? `loki start ${ref}` : null },
    pr_url: pr, tree: s(o.receipt?.["tree"]), cost_usd: typeof end["cost_usd"] === "number" ? end["cost_usd"] : null,
  };
}
/** Beside receipt.json, unsigned: written once, after the last step that can change how the run ended (the deep verify). No gate reads it. */
export const RESULT_FILE = "result.json";
export const writeRunResult = (runDir: string, r: RunResult): void => atomicWriteJson(`${runDir}/${RESULT_FILE}`, r);
/** The stored result, or null when there is none, it does not parse, or it is another run's. */
export function readRunResult(runDir: string, runId: string): RunResult | null {
  const r = readReceiptJson(`${runDir}/${RESULT_FILE}`) as unknown as RunResult | null;
  return r && r.v === 1 && r.run_id === runId && typeof r.label === "string" && Array.isArray(r.left) && typeof r.next?.say === "string" ? r : null;
}
