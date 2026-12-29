// RW-03: what held a run below VERIFIED, as structured items read from its receipt. A leaf (no engine imports): output.ts, seal.ts and the pull request
// body read it. Class a: closable by more checking with no model. Class b: closable by the session. Class c: not closable in the run (a person, the
// environment, or a fault of Loki's own). This file owns the classification only; it never changes a verdict.
import { defaultBudgetsOn, type Verdict } from "./types.ts";
import type { Candidate } from "../util/label_gate.ts";

/** The lead of every reason whose cause is Loki's own (a check it could not run, its own limit, an internal error), never the change failing a check. */
export const LOKI_OWN_LEAD = "Loki could not finish checking: ";
/** Stages that check or deliver the change. A failure of one of these is Loki's own; a failure of intake, plan, implement or fix keeps its own text
 *  (setup, the provider, or the session), which the next-step hint reads. */
const OWN_STAGES: ReadonlySet<string> = new Set(["wall", "prove", "verify", "commit", "seal", "pr"]);
/** The outcome-line reason for a stage that failed: led with LOKI_OWN_LEAD when the cause is Loki's own, unchanged otherwise. */
export function ownReason(stage: unknown, reason: unknown): string | undefined {
  if (typeof reason !== "string" || reason.trim() === "") return undefined;
  const s = typeof stage === "string" ? stage : "";
  if (reason === "limit") return `${LOKI_OWN_LEAD}the ${s || "running"} stage reached its time limit`;
  return OWN_STAGES.has(s) && !reason.startsWith(LOKI_OWN_LEAD) ? `${LOKI_OWN_LEAD}${reason}` : reason;
}
/** A reason with the lead removed, for readers that match on the cause itself. */
export const withoutOwnLead = (reason: string): string => (reason.startsWith(LOKI_OWN_LEAD) ? reason.slice(LOKI_OWN_LEAD.length) : reason);

/** RW-03 VERIFIED MODE (`--verified`, LOKI_VERIFIED=1): opt-in. The user accepts more time and spend so that Loki keeps working toward VERIFIED. */
export const verifiedOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_VERIFIED"] ?? "").trim());
/** The bounds of verified mode's closure phase: rounds and wall clock always, dollars when every session is priced, new tokens. Each has its own override. */
export interface VerifiedBounds { rounds: number; wall_s: number; usd: number; tokens: number }
// NO-DEFAULT-BUDGET: a bound is the user's value (never clamped by Loki), else its old default only with LOKI_E10_DEFAULT_BUDGETS=1, else none (Infinity; null in the receipt).
const boundOf = (raw: string | undefined, dflt: number, env: NodeJS.ProcessEnv): number => { const n = Number((raw ?? "").trim()); return (raw ?? "").trim() !== "" && Number.isFinite(n) && n > 0 ? n : defaultBudgetsOn(env) ? dflt : Infinity; };
export const verifiedBounds = (env: NodeJS.ProcessEnv = process.env): VerifiedBounds => ({ rounds: Math.floor(boundOf(env["LOKI_VERIFIED_ROUNDS"], 3, env)), wall_s: Math.floor(boundOf(env["LOKI_VERIFIED_MAX_S"], 7200, env)), usd: boundOf(env["LOKI_VERIFIED_MAX_USD"], 5, env), tokens: Math.floor(boundOf(env["LOKI_VERIFIED_MAX_TOKENS"], 3_000_000, env)) });
/** Whether this build runs closure rounds (machine.ts closeOpenItems). One line turns them off. */
export const CLOSURE_ROUNDS_BUILT = true;
/** The start-line text for a verified-mode run: the bounds that apply, said plainly. */
export function verifiedHeader(env: NodeJS.ProcessEnv = process.env): string {
  const b = verifiedBounds(env), lim = (v: number, f: (x: number) => string): string => (Number.isFinite(v) ? f(v) : "no limit"), hours = lim(b.wall_s, (w) => (w % 3600 === 0 ? `${w / 3600} h` : `${Math.round(w / 60)} min`));
  return CLOSURE_ROUNDS_BUILT ? `verified mode: up to ${lim(b.rounds, String)} closure rounds, ${hours}, ${lim(b.usd, (u) => `$${u.toFixed(2)}`)} when every session is priced, ${lim(b.tokens, (t) => `${(t / 1e6).toFixed(1)}M`)} new tokens` : "verified mode: on (recorded in the receipt; closure rounds are not in this build, so the run itself is unchanged)";
}
/** The receipt block of a verified-mode run. */
export const verifiedReceiptBlock = (env: NodeJS.ProcessEnv = process.env): { verified_mode?: { bounds: VerifiedBounds; closure_rounds_built: boolean; rounds: unknown[] } } => (verifiedOn(env) ? { verified_mode: { bounds: verifiedBounds(env), closure_rounds_built: CLOSURE_ROUNDS_BUILT, rounds: closureRounds() } } : {});

/** One closure round as the receipt records it. `kept` false: the round closed nothing (or made the label worse) and its commit was reverted. */
export interface ClosureRound { round: number; open_before: string[]; session: boolean; open_after: string[]; verdict_after: string; kept: boolean; seconds: number; stop?: string }
const closureLog: ClosureRound[] = []; // one worker process is one run, so the rounds of this run live here until seal writes them
export const recordClosureRound = (r: ClosureRound): void => { closureLog.push(r); };
export const closureRounds = (): ClosureRound[] => closureLog.map((r) => ({ ...r }));
/** What a round has to stop at: the user's bound that is reached, in words, or null. Dollars count only when every session was priced (usd not null). */
export function closureStop(b: VerifiedBounds, s: { rounds: number; elapsedS: number; usd: number | null; tokens: number }): string | null {
  if (s.rounds >= b.rounds) return `round limit (${b.rounds})`;
  if (s.elapsedS >= b.wall_s) return `time limit (${b.wall_s} s)`;
  if (s.usd !== null && s.usd >= b.usd) return `dollar limit ($${b.usd.toFixed(2)})`;
  if (s.tokens >= b.tokens) return `token limit (${b.tokens})`;
  return null;
}
/** A round moved the run when the next reading is VERIFIED, or still NOT PROVEN with fewer closable items than before. Anything else is undone. */
export const closureMoved = (before: number, after: number, verdictAfter: string): boolean => verdictAfter === "VERIFIED" || (verdictAfter === "NOT_PROVEN" && after < before);
/** The independent reviewer's findings on a receipt's NOT PROVEN list (flags and blocks), in receipt order. A first-time DEFECT, or a flag line with no kind, is a reviewer finding on the ledger of util/label_gate.ts (openDefects): it holds the label until it is fixed or disproved by a check Loki ran, and seal.ts reports it as kind "review defect"; LIMIT, INFO and QUESTION lines never hold. The review state of the implement loop is read too (reviewHolds). */
export const reviewerFlags = (notProven: readonly unknown[]): string[] => notProven.filter((n): n is string => typeof n === "string" && /^cross-review (flag|block) \(/.test(n));
/** The follow-up review never said which earlier findings are closed. open_unsaid: it did not, and a question for the person was added to the list since (machine.ts holdQuestion). */
const openUnsaid = (o: Record<string, unknown>): boolean => o["follow"] === true && Number(o["findings"] ?? 0) > 0 && (o["still_open"] === null || o["open_unsaid"] === true);
/** The review state of the implement loop (implement output `review_state`) read as holds on the label: a change no review read, a last review that blocked, a follow-up that did not say which findings are closed, and each earlier finding the follow-up still lists. Anything that is not that shape gives []. Pure. */
export function reviewHolds(s: unknown): string[] {
  if (!s || typeof s !== "object") return [];
  const o = s as Record<string, unknown>, level = typeof o["level"] === "string" ? o["level"] : "", open = o["still_open"];
  if (o["changed_unread"] === true) return [`changed after the last review: the code changed after the ${level || "last"} review and no review read that change`];
  const out: string[] = [];
  if (level === "block") out.push("review block open: the last review of this change in the run was a block");
  if (openUnsaid(o)) out.push("the follow-up review did not say which earlier findings are closed");
  if (Array.isArray(open)) for (const t of open) if (typeof t === "string") out.push(`reviewer finding still open after the fix: ${t}`);
  return out;
}
/** REVIEW-REREAD (#842): the review state's open findings whose code changed after the last review read it, for one follow-up read from that read's tree
 *  (`from`, review_state.tree) to the sealed tree. Null when nothing is open, the tree is the same, no tree was recorded, the follow-up never said which
 *  earlier findings are closed, or there is no finding to re-judge (a block or an unread change whose read left no note, or only questions open): that hold stays. `findings`: each still-open finding that is not a question for the person (implement.ts
 *  QUESTION_HOLD_LEAD: what the issue means is not settled by code), and for a block or a change the last read never saw, that read's own notes (null when
 *  that read had more findings than its capped notes show). Pure. */
export function reviewReread(s: unknown, tree: string): { from: string; findings: string[] } | null {
  if (!s || typeof s !== "object" || reviewHolds(s).length === 0) return null;
  const o = s as Record<string, unknown>, from = o["tree"], open = o["still_open"];
  if (typeof from !== "string" || !/^[0-9a-f]{40,64}$/.test(from) || from === tree || openUnsaid(o)) return null;
  const rd = (o["read"] ?? {}) as { notes?: unknown; reasons?: unknown }, notes = Array.isArray(rd.notes) ? rd.notes : [], needOwn = o["level"] === "block" || o["changed_unread"] === true;
  if (needOwn && notesCapped(notes.length, Array.isArray(rd.reasons) ? rd.reasons.length : 0)) return null; // the read's notes are a capped view: a finding past the cap could never be named still open
  const own = needOwn ? notes.filter((n): n is string => typeof n === "string").map(reviewNoteBody) : [], rejudge = [...new Set([...(Array.isArray(open) ? open : []).filter((t): t is string => typeof t === "string" && !QUESTION_HOLD.test(t)), ...own])];
  return rejudge.length > 0 ? { from, findings: rejudge } : null; // nothing to re-judge (a block or an unread change with no notes, only questions open): a clean read could only lift a hold it never judged, so it stays
}
/** How many notes a review shows (xreview.ts parseReview cuts its notes here and re-exports it). */
export const MAX_NOTES = 5;
/** A review's notes are cut at MAX_NOTES while its reasons are grouped whole findings, so a review that shows that many notes, or more reasons
 *  than notes, may hold findings no note names: nothing can be re-judged by number then. Pure. */
export const notesCapped = (notes: number, reasons: number): boolean => notes >= MAX_NOTES || reasons > notes;
/** The text of a review note without its `cross-review <level> (<provider>): ` lead. Pure. */
export const reviewNoteBody = (n: string): string => n.replace(/^cross-review \w+ \([^)]*\):\s*/, "");
/** The lead of that reason. It is Loki's own next step (machine.ts fullPass runs it after the rounds), so it is never an open item a round works on or is measured by. */
export const FULL_PASS_LEAD = "the full pass did not run on the final commit: ";
/** Why no full pass stands behind a reading, or null when one does: the last verify was a round (verify_scope is not "complete"), or it measured another tree than the one sealed. A complete verify that recorded no tree is a hold; an old build with no scope and no tree never reaches here (seal.ts evaluateSeal). Pure. */
export function fullPassGap(verify: Record<string, unknown> | undefined, tree: string): string | null {
  const scope = verify?.["verify_scope"], at = verify?.["tree"];
  if (scope !== "complete") return `${FULL_PASS_LEAD}the last verify was ${typeof scope === "string" ? `a ${scope} pass` : "not recorded as a complete pass"}`;
  if (typeof at !== "string" || at === "") return `${FULL_PASS_LEAD}the last verify did not record the tree it measured`;
  return at !== tree ? `${FULL_PASS_LEAD}the last verify measured another tree` : null;
}
const QUESTION_HOLD = /^QUESTION: /; // implement.ts QUESTION_HOLD_LEAD
/** REVIEW-REREAD (#842): the review state's holds after the follow-up read `fr` of reviewReread's `rr`. Without a usable read (none, not a model read, or no
 *  STILL OPEN line while there was something to judge) the holds are reviewHolds' as before. Otherwise: each question stays; each finding the read lists as still
 *  open keeps its hold line (the block line too, when the state was a block); the change the last read never saw has now been read; and each new finding of the
 *  read in the changed code that holds (a block, or a DEFECT, UNMET or unkinded flag, as xreview.ts splitFlags reads them) is one more hold, worded with the
 *  lead hold_labels.ts already reads as a review item. Pure. */
export function reviewHoldsAfter(s: unknown, rr: { findings: readonly string[] } | null, fr: { level: string; notes: readonly string[]; kinds?: readonly (string | null)[]; still_open?: number[] | null; reviewed_by?: string } | null): string[] {
  const blind = reviewHolds(s);
  if (!rr || !fr || fr.level === "not_run" || fr.reviewed_by === "deterministic" || fr.reviewed_by === "none" || (rr.findings.length > 0 && !Array.isArray(fr.still_open))) return blind;
  const o = s as Record<string, unknown>, still = new Set((fr.still_open ?? []).filter((i) => i >= 1 && i <= rr.findings.length).map((i) => rr.findings[i - 1]!)), out: string[] = [];
  if (o["level"] === "block" && still.size > 0) out.push("review block open: the last review of this change in the run was a block");
  for (const t of Array.isArray(o["still_open"]) ? o["still_open"] : []) if (typeof t === "string" && QUESTION_HOLD.test(t)) out.push(`reviewer finding still open after the fix: ${t}`);
  for (const t of rr.findings) if (still.has(t)) out.push(`reviewer finding still open after the fix: ${t}`);
  fr.notes.forEach((n, i) => { const k = fr.kinds?.[i] ?? null; if (fr.level === "block" || k === null || k === "DEFECT" || k === "UNMET") out.push(`changed after the last review: a review of that change found: ${reviewNoteBody(n)}`); });
  return [...new Set(out)];
}
/** UNRUNNABLE-CHECK: the lead of the receipt line for a check that could not run on the base commit or on the change and so did not hold the label. */
export const COULD_NOT_RUN_LEAD = "could not run here, on the original code either: ";
/** The same list with the reviewer's findings first, so they are read before the disclosures. Order within each part is kept. */
export const flagsFirst = <T,>(notProven: readonly T[]): T[] => { const f = new Set<unknown>(reviewerFlags(notProven)); return f.size ? [...notProven.filter((n) => f.has(n)), ...notProven.filter((n) => !f.has(n))] : [...notProven]; };

/** One structured reason seal's evaluation held the label below VERIFIED: the kind, and the check name or receipt line it came from. */
export interface CapReason { kind: string; detail: string; cause: import("./hold_labels.ts").Cause }
/** The mode of an opt-in rule (the improve loop, structured test reports; no label rule has one). off: the rule does nothing; observe: it records what
 *  it would do; enforce: it acts. 0/off/false/no is off, observe is observe, 1/on/true/yes/enforce is enforce,
 *  empty or anything else is the rule's default. */
export type RuleMode = "off" | "observe" | "enforce";
export function ruleMode(name: string, dflt: RuleMode, env: NodeJS.ProcessEnv = process.env): RuleMode {
  const v = (env[name] ?? "").trim().toLowerCase();
  return /^(0|off|false|no)$/.test(v) ? "off" : v === "observe" ? "observe" : /^(1|on|true|yes|enforce)$/.test(v) ? "enforce" : dflt;
}
/** VERIFY-PLAN V7 stamp: what Loki ran before the label and the one thing that proved the change, or "none". */
export interface VerificationStamp { ran: string[]; proved_by: string }
export interface StampInput {
  verdict: Verdict;
  unchanged: boolean;
  checks: readonly { name: string; result: string; n?: number }[];
  wallFiles: number;
  proofRun: { exit: number | null; proved: number; failed: number } | null;
  ownProof: { ok: boolean; steps: number } | null;
  ftp: { ok: boolean; files: string[] } | null;
  alreadyOk: boolean;
  there: boolean; // a passing check from outside this run, useful only for work already present
  by: Candidate | null; // the check that stands for the last rule (util/label_gate.ts): none, no proved_by
  review?: string; // the review that ran and who ran it, or that none did
}
export function verificationStamp(i: StampInput): VerificationStamp {
  const ran: string[] = [], done = (c: { result: string }): boolean => c.result === "pass" || c.result === "fail";
  const targeted = i.checks.filter((c) => done(c) && c.name.includes(":") && !c.name.startsWith("full suite") && !c.name.startsWith("lint:") && !c.name.startsWith("holdout")).length;
  if (targeted) ran.push(`${targeted} targeted test file(s)`);
  for (const c of i.checks) if (done(c) && c.name.startsWith("full suite")) ran.push(c.name);
  const stat = i.checks.filter((c) => done(c) && (c.name.startsWith("lint:") || c.name === "security scan" || c.name === "select-tests")).length;
  if (stat) ran.push(`${stat} static check(s)`);
  if (i.wallFiles > 0) ran.push(`Wall: ${i.wallFiles} file(s)`);
  if (i.checks.some((c) => c.name === "holdout" && done(c))) ran.push("held-out Wall tests");
  if (i.proofRun) ran.push(`proof script re-run (exit ${i.proofRun.exit === null ? "none" : i.proofRun.exit}, ${i.proofRun.proved} proved, ${i.proofRun.failed} failed)`);
  if (i.ownProof) ran.push(`proof script without the change (${i.ownProof.steps} step(s) counted)`);
  if (i.ftp) ran.push("the change's own tests on the base commit");
  if (i.review) ran.push(i.review);
  // Running an independent test and proving a change are different claims.
  // A hold can follow even a successful comparison (for example, an open defect).
  const proved_by = i.verdict === "ALREADY_SATISFIED" && i.unchanged
    ? (i.alreadyOk ? "Loki's re-run of the kept proof script on the unchanged tree" : i.there ? "an agent-independent passing test" : "none")
    : i.verdict !== "VERIFIED" || !i.by ? "none"
    : i.by.reading === "wall" ? "a Wall test written from the issue before the code"
    : i.by.reading === "own-test" && i.ftp?.ok ? `a test that fails on the base commit and passes on the change: ${i.ftp.files.join(", ")}`
    : i.by.reading === "own-step" || i.by.reading === "separate-step" ? "a proof script step that fails without the change and passes with it"
    : i.by.reading === "own-test" ? `a test that fails on the base commit and passes on the change: ${i.by.id}`
    : i.by.reading === "old-test" ? `a test the change did not touch, which fails on the base commit and passes on the change: ${i.by.id}`
    : i.by.reading === "scan" ? `a dependency scan: ${i.by.id}`
    : i.by.reading === "app-script" ? `an application check: ${i.by.id}`
    : i.by.reading === "task-check" ? `a task check: ${i.by.id}` : "none";
  return { ran: ran.length ? ran : ["none"], proved_by };
}
type V2Outputs = Partial<Record<string, Record<string, unknown>>>;
const v2strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);
const v2raw = (o: V2Outputs): Record<string, unknown>[] => (Array.isArray(o.verify?.checks) ? (o.verify!.checks as Record<string, unknown>[]) : []);
/** The file a per-file check runs: the part of its name after the first ":". */
export const fileOfCheck = (name: string): string => name.slice(name.indexOf(":") + 1);
/** The Wall checks of the last verify: a check whose file is one of the Wall files the Wall stage kept (each was red on base when it was written). */
export const wallCheckNames = (o: V2Outputs): Set<string> => {
  const files = (Array.isArray(o.wall?.files) ? (o.wall!.files as Record<string, unknown>[]) : []).map((f) => String(f.path ?? "")).filter(Boolean);
  return new Set(v2raw(o).map((c) => String(c.name)).filter((n) => n.includes(":") && files.some((f) => f === fileOfCheck(n) || f.endsWith("/" + fileOfCheck(n)))));
};
/** FAILURE CLASSES: each failing check verify did not excuse, sorted by what one differential measurement shows. introduced: the change's own check (a Wall, holdout, task-named
 *  or changed test file, a lint, typecheck, scan or selector check), a check verify attributed to the change (introduced_checks), or one whose
 *  base run was compared and showed a failing id not red on base (fresh >= 1) or whose failure names a changed file. pre_existing: compared,
 *  every failing id also red on base (fresh 0), the same error as on base (known_red_same_error), and nothing names a changed file.
 *  unknown: any other failing check, with why (the error differs from base, the base run was cut, not started, not comparable or
 *  unattributable, or no base comparison was recorded). */
export const V2_ERROR_DIFFERS = "every failing id is red on base, but its error differs from the base run";
export const V2_SUITE_NOT_EXCUSED = "a full suite red on base with the same error that verify did not excuse (see its not_excused line)";
export const V2_NO_RECORD = "no base comparison was recorded for this check";
export interface FailureClasses { introduced: string[]; pre_existing: string[]; unknown: { name: string; why: string }[] }
export function failureClasses(o: V2Outputs): FailureClasses {
  const v = o.verify, raw = v2raw(o), pre = new Set(v2strs(v?.pre_red_checks)), changed = new Set(v2strs(v?.changed_files)), own = new Set(v2strs(v?.own_checks));
  const noIdCmp = new Set(v2strs(v?.no_id_compared)), intro = new Set(v2strs(v?.introduced_checks)), ownLint = new Set(v2strs(v?.own_lint)), same = new Set(v2strs(v?.known_red_same_error));
  const wall = wallCheckNames(o), attr = (v?.exogenous_attribution ?? {}) as Record<string, { state?: string; fresh?: number; names_changed?: boolean; evidence?: string } | undefined>;
  const out: FailureClasses = { introduced: [], pre_existing: [], unknown: [] };
  for (const c of raw) {
    const name = String(c.name ?? "");
    if (c.result !== "fail" || c.owner === "harness" || pre.has(name)) continue;
    const ownCheck = name === "holdout" || name.startsWith("holdout:") || wall.has(name) || own.has(name) || ownLint.has(name) || /^(lint|typecheck)(:|$)/.test(name) || name === "security scan" || name === "select-tests" || name === "app boot" || name === "checklist" || (name.includes(":") && !name.startsWith("full suite") && changed.has(fileOfCheck(name)));
    if (ownCheck || intro.has(name) || noIdCmp.has(name)) { out.introduced.push(name); continue; }
    const ids = v2strs(c.ids);
    if (ids.some((i) => [...changed].some((f) => i.includes(f)))) { out.introduced.push(name); continue; } // an id naming a changed file is the change's own failure
    const a = attr[name];
    if (a?.names_changed) out.introduced.push(name);
    else if (a?.state === "compared" && Number(a.fresh) >= 1) out.introduced.push(name);
    else if (a?.state === "compared" && a.fresh === 0 && !same.has(name)) out.unknown.push({ name, why: V2_ERROR_DIFFERS });
    else if (a?.state === "compared" && a.fresh === 0 && name.startsWith("full suite")) out.unknown.push({ name, why: V2_SUITE_NOT_EXCUSED });
    else if (a?.state === "compared" && a.fresh === 0) out.pre_existing.push(name);
    else if (a) out.unknown.push({ name, why: String(a.evidence ?? a.state ?? "not comparable") });
    else out.unknown.push({ name, why: V2_NO_RECORD });
  }
  return out;
}
export type ItemClass = "a" | "b" | "c";
export interface OpenItem {
  kind: string;
  class: ItemClass;
  /** What Loki did about it during the run, from the receipt's own records; null when the receipt records nothing. */
  tried: string | null;
  /** Why it is still open: the receipt's own line (or the failing check names). */
  why: string;
}
/** The receipt fields the classifier reads; every one is optional so an older or partial receipt still classifies. */
export interface ReceiptView {
  checks?: { name?: unknown; result?: unknown; pre_red?: unknown }[];
  not_proven?: unknown[];
  implement_limit?: unknown;
  spec_conflict_reason?: unknown;
  proof_rerun?: { exit?: unknown } | null;
  issue_acceptance_check?: { calls?: unknown } | null;
  cost?: { fix_rounds?: unknown } | null;
}
/** Lines that are on the receipt for disclosure and never hold the label. */
const NO_CAP = /^could not run here|does not cap|disclosed, not blocking|informational|^n\/a|^pre red:|^flaky test:|^cost |^Wall failure output kept|kill blocking not enforced|^release note|^edited test kept uncapped|^value change|^repo identity unknown|receipt signing unavailable|^skipped by the repo|^lint red only in files|^linter not installed|^excused as red on base|^already failing on base|^not excused:|judge shares builder vendor|^cross-review skipped: low risk|^one reviewer|^new file nothing uses|^proof not compared with the base|ran no test in verify, runs in the proof script|^visual evidence skipped|^baseline: |^outside stated scope|^route\.|^full test command$|^full suite$|^security scan$|^test update reported/i;
/** Lines Loki wrote around words of the task, the code or a reader: the lead says what they are, and no word after it changes that. */
const LEAD_RULES: readonly (readonly [string, ItemClass, RegExp])[] = [["acceptance line not addressed", "b", /^not addressed: /], ["unrelated edit", "b", /^unrelated edit: /], ["harness-owned failure", "c", /^the packages of the lockfile could not be installed, /]]; // install.ts depsBlockLine: it quotes what the install printed
const RULES: readonly (readonly [string, ItemClass, RegExp])[] = [
  ...LEAD_RULES,
  ["Loki could not finish checking", "c", /^Loki could not finish checking: /],
  ["no stronger model allowed", "c", /^no stronger model is allowed: /],
  ["verify stopped at its time limit", "a", /^verify stopped at its time limit/],
  ["verify stopped at the run cap", "a", /^verify stopped at the run time cap/],
  ["suite or check timed out", "a", /timed out after \d+s/],
  ["suite aborted", "a", /^not run: .*\(aborted\)/],
  ["quick re-verify only", "a", /^quick re-verify only/],
  ["reverse-dependent tests dropped", "a", /^reverse-dependent tests dropped|^reverse-dependent scan hit/],
  ["base not measured", "a", /not measured on base/],
  ["holdout not executed", "a", /^holdout not executed/],
  ["acceptance check did not answer", "a", /^acceptance not reviewed/],
  ["no fail-then-pass test", "b", /^no test shown to fail on the base commit/],
  ["only agent-authored tests", "b", /^only agent-authored tests executed/],
  ["no tests executed", "b", /^no tests executed/],
  ["Wall green on base", "b", /^Wall green on base/],
  ["no check references a changed symbol", "b", /^no passing check references a changed symbol/],
  ["added public function not exercised", "b", /^no agent-independent passing test calls/],
  ["named spec site uncovered", "b", /^named site without a binding case/],
  ["proof re-run did not pass", "b", /^Loki's own re-run of the session's proof script did not pass/],
  ["named site unchanged without a reason", "b", /named site.*unchanged|left unchanged/],
  ["review defect", "b", /^a reviewer's finding is open/],
  ["review block or UNMET", "b", /^cross-review (block|flag) /],
  ["shared test stand-in changed", "c", /^runner setup file changed: .*\(jest\/vitest manual mock\)/],
  ["shared test setup changed", "c", /^runner setup file changed: /],
  ["test runner settings not read", "c", /^runner config unparseable/],
  ["test runner settings changed", "c", /^runner config changed: /],
  ["test settings changed", "b", /^test configuration changed/],
  ["protected file changed", "c", /^protected file changed: /],
  ["intended change to a test", "c", /^intended change: /],
  ["old red test that shows no value", "b", /was failing before and reaches this change; its failure shows no value/],
  ["target merged in", "c", /^the target merged in, and nothing in it is this run's/],
  ["merge not read", "c", /^the run's own part of a merge could not be read: /],
  ["conflict resolution leaves something out", "b", /^conflict resolution: /],
  ["merge result fails", "b", /^merge result: .* fails? on the merge/],
  ["merge result not checked", "c", /^merge result: /],
  ["link added", "c", /^(?:symlink|submodule pointer) added by the change/],
  ["named file elsewhere", "c", /^task names .+ but it exists only at /],
  ["sentence without a test", "c", /^spec clause not covered: /],
  ["weakened or changed tests", "b", /^weakened test|^skipped or fewer tests|^assertion value changed|^reverted test edit/],
  ["ignore rules changed", "b", /^ignore rules changed/],
  ["hidden or ignored files changed during the run", "b", /^an ignored file that can change|^ignored file created during the run/],
  ["unfinished session", "b", /LOKI_UNFINISHED|unfinished|without a finish line|^changed, untested after limit/],
  ["fix round skipped, suite failures unproven", "b", /^fix round skipped/],
  ["time ran out", "c", /^time ran out|backstop/],
  ["open choice the issue does not decide", "c", /^open choice|^behavior change the issue does not decide|^NOT PROVEN:/],
  ["test command does not run", "c", /test command does not run in this checkout/],
  ["fails the same way on base (environment)", "c", /fails the same way on base|pre-exist on base/],
  ["no runner or no test command", "c", /no runner of this repo|no test runner detected|defines no test command/],
  ["harness-owned failure", "c", /harness-owned/],
  ["system interpreter", "c", /system interpreter|system ruff/],
  ["Wall test fails at its committed path", "c", /^Wall test fails/],
  ["Wall test not executed or discarded", "c", /^Wall test not executed|^wall test discarded|^wall base run not_run|^Wall assertion arbitrated/],
  ["review did not run", "c", /^(?:cross-review not run|review did not run: )/],
  ["secret match", "c", /^not pushed: /],
  ["check not run", "c", /^not run: /],
];
/** Every item that held this receipt below VERIFIED, in receipt order, one per kind (the first line of a kind is its `why`). A line no rule knows is
 *  kept as kind "other" in class c, so nothing is dropped silently. Disclosure lines are left out. */
export function openItems(r: ReceiptView): OpenItem[] {
  const out: OpenItem[] = [], seen = new Set<string>();
  const add = (kind: string, cls: ItemClass, tried: string | null, why: string): void => { if (!seen.has(kind)) { seen.add(kind); out.push({ kind, class: cls, tried, why }); } };
  const rounds = Array.isArray(r.cost?.fix_rounds) ? r.cost!.fix_rounds.length : 0;
  const failing = (r.checks ?? []).filter((c) => c?.result === "fail" && c.pre_red !== true).map((c) => String(c.name ?? ""));
  if (failing.length) add("a check fails", "b", rounds ? `${rounds} fix round(s)` : null, failing.slice(0, 5).join(", ") + (failing.length > 5 ? ` and ${failing.length - 5} more` : ""));
  if (r.implement_limit) add("implement stopped at its limit", "b", null, "the session was stopped before it finished");
  if (typeof r.spec_conflict_reason === "string" && r.spec_conflict_reason) add("spec conflict", "c", null, r.spec_conflict_reason);
  for (const raw of r.not_proven ?? []) {
    if (typeof raw !== "string" || raw === "" || (NO_CAP.test(raw) && !LEAD_RULES.some(([, , rx]) => rx.test(raw)))) continue;
    const rule = RULES.find(([, , rx]) => rx.test(raw));
    const kind = rule ? rule[0] : "other", cls: ItemClass = rule ? rule[1] : "c";
    const tried = kind === "proof re-run did not pass" && r.proof_rerun ? `Loki ran the proof script itself (exit ${r.proof_rerun.exit === null || r.proof_rerun.exit === undefined ? "none" : String(r.proof_rerun.exit)})`
      : kind === "acceptance line not addressed" && typeof r.issue_acceptance_check?.calls === "number" ? `the acceptance check ran (${r.issue_acceptance_check.calls} call(s))` : null;
    add(kind === "other" ? `other: ${raw.slice(0, 60)}` : kind, cls, tried, raw);
  }
  return out;
}

/** The rule that knows a receipt line, by name; null when none does. */
export const ruleOf = (line: string): string | null => RULES.find(([, , rx]) => rx.test(line))?.[0] ?? null;
/** What a closure round may do about one of evaluateSeal's hold reasons: "build" (one more session, still gated by builderCanClose) or "check" (more
 *  checking, no session). null: no round orders it, because a person or this machine is missing, or its rule is class c. A timed out or cut check is
 *  run again whatever its cause, except a person's. A reviewer note and the full pass still owed are no hold. Pure. */
export function orderOf(r: CapReason): "build" | "check" | null {
  if (r.kind === "review note" || r.detail.startsWith(FULL_PASS_LEAD) || r.cause === "person") return null;
  const cls = RULES.find(([, , rx]) => rx.test(r.detail))?.[1];
  if (cls === "a") return "check";
  if (cls === "c" || r.cause === "environment") return null;
  return r.cause === "change" ? "build" : "check";
}
/** Every hold of a reading, one per kind and detail: `items` have an order; `waiting` names each one no round can close, which stays NOT PROVEN and stops no other. */
export function ordersOf(reasons: readonly CapReason[]): { items: { kind: string; order: "build" | "check"; why: string }[]; waiting: string[] } {
  const items: { kind: string; order: "build" | "check"; why: string }[] = [], waiting = new Set<string>(), seen = new Set<string>();
  for (const r of reasons) {
    if (r.kind === "review note" || r.detail.startsWith(FULL_PASS_LEAD)) continue;
    const order = orderOf(r), kind = ruleOf(r.detail) ?? r.kind, id = `${kind}\n${r.detail}`;
    if (order === null) waiting.add(`${r.cause === "person" ? "needs a person" : r.cause === "environment" ? "missing on this machine" : "no round can close"}: ${r.detail}`);
    else if (!seen.has(id)) { seen.add(id); items.push({ kind, order, why: r.detail }); }
  }
  return { items, waiting: [...waiting] };
}

/** The rules a change to the code can close: a failing check, a reviewer's finding, and what a rule on the diff itself raised. */
const BUILDER_RULES: ReadonlySet<string> = new Set(["a check fails", "check fails", "commit hook refused", "review defect", "review block", "review block or UNMET", "merge result fails",
  "conflict resolution leaves something out", "weakened test", "weakened or changed tests", "unrelated edit", "ignore rules changed", "hidden or ignored files changed during the run", "unfinished session",
  "test settings changed", "named site unchanged without a reason", "old red test that shows no value"]);
const REVIEW_HOLD = /^(?:reviewer finding still open|review block open|changed after the last review: a review of that change found)/;
/** Whether a builder can close this open item, decided by the rule that raised it and never by a model. A line of the request that is not met counts only when
 *  a check of it ran and failed (`lineRan`), the proof script's own hold only when some check of it did (`proofRan`); a line with no check or no measurement, and
 *  everything not named above, waits for a check or a person. Pure. */
export function builderCanClose(item: { kind: string; detail: string }, lineRan: (line: string) => boolean, proofRan: () => boolean): boolean {
  const rule = ruleOf(item.detail) ?? item.kind;
  if (rule === "acceptance line not addressed") return lineRan(item.detail.replace(/^not addressed: /, ""));
  if (rule === "proof re-run did not pass") return proofRan();
  return REVIEW_HOLD.test(item.detail) || BUILDER_RULES.has(rule) || item.kind === "check fails";
}
/** A line's check ran and failed in Loki's own run of the proof (`ranAndFailed`: a step that could not run on this machine is not among them). With no such run,
 *  the line was read from the diff, which is a finding like a reviewer's. Pure. */
export function lineCheckFailed(line: string, asks: readonly string[], run: { ranAndFailed: readonly { item: string }[]; gauges?: readonly { n: number; verdict: string }[] } | null): boolean {
  const n = asks.indexOf(line) + 1;
  if (!run || n === 0) return true;
  return run.ranAndFailed.some((c) => c.item === String(n)) || (run.gauges ?? []).some((g) => g.n === n && (g.verdict === "not_met" || g.verdict === "within_spread"));
}
