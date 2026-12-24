// FC-19: a LOKI_SPEC_CONFLICT from implement gets exactly one resume with a correction before it is believed. No wording of the model's reason is
// inspected (L0): the model itself says whether its conflict was only about Loki's own rules or about the task.
import { defaultBudgetsOn, noProgressRounds } from "../engine10/types.ts";
import { resolveClaudeModel, roleModel, specificPin } from "./claude_model.ts";
import { isOff } from "../council/role_agents.ts";
import { consultCallFor, neverStopBrief } from "../features/opus_consult.ts";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { withheldFile } from "./withheld.ts";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { readSessionId } from "../runner/session_resume.ts"; import { resultCostPath } from "../engine10/cost.ts"; import { readPlanScope } from "./run_cap.ts";
import { capToRunTier, wallPinModel } from "../engine10/sizing.ts";
import { keptUnderLean, leanCallsEnabled } from "./cost_profile.ts";
/** The referee and the legacy re-author never run above the run's own model (a haiku run keeps them on haiku), like every other auxiliary Wall pin. */
const refereeModel = (ctx: RunContext): string => capToRunTier(wallPinModel(), ctx.model, ["LOKI_E10_WALL_TIER", "LOKI_MODEL_OVERRIDE"]); // ROLE-MODELS: the session runner puts a set review role in its place (unless LOKI_E10_WALL_TIER is set)
import { assertionCount, changedAssertion, changedRegion, editScopeViolation, quoteInSpec, testSpans, wallAnchor, type WallDefect } from "./wall_owned.ts";
import { safeGitSpawn, tokenFreeEnv } from "./safe_git.ts";
import { sealedWallCopy, sealedWallDir, WALL_FAILURE_TAIL_FILE } from "./check_result.ts";
import { killedTailIndexes } from "./seal_drift.ts";
import { vacuousCheck } from "../project_model/conventions.ts";
import { RealBaseTestRunner } from "../engine10/stages/wall.ts"; import { PROOF_RUN_ENV } from "./mutation_proof.ts";
import { editShapeBrief, editShapeSites, precedenceBrief, precedenceCheckEnabled } from "./edit_shape.ts";
import { isTestFile } from "./test_file_text.ts";
import { extractSpecAtoms, resolveSites } from "../features/exec_spec.ts";
import { FINISH_LINE, ISSUE_FINISH_LINE, TEXT_FINISH_LINE, issueRunBrief, taskBlock, type EventEnvelope, type RunContext, type RunnerName, type SessionResult, type SessionRunOptions, type TestRef } from "../engine10/types.ts";
import type { ReadOnlyFile } from "../engine10/stages/implement.ts";

// In-place answer to a BLOCKED run (`loki answer <run-id> "<text>"`): the supervisor appends run.resumed with answered:true and the answer, and the
// worker re-enters at the stage that raised the conflict. The log is append-only, so the blocked attempt's stage events stay in it; these helpers
// hide them from the resume computation and fold every recorded answer into the restored task.
const AFTER_PLAN = ["implement", "fix", "verify", "commit", "seal", "pr"], FROM_PLAN = ["plan", ...AFTER_PLAN];

/** Index of the answered run.resumed that opens the current attempt: the last one, or `events.length` when the answer is about to be appended (assumeNext). -1 when no answer is pending, i.e. a run.completed follows the last answer. */
export function answerMark(events: readonly EventEnvelope[], assumeNext = false): number {
  if (assumeNext) return events.length;
  const i = events.findLastIndex((e) => e.type === "run.resumed" && e.data["answered"] === true);
  return i >= 0 && !events.slice(i + 1).some((e) => e.type === "run.completed") ? i : -1;
}

/** The last run.completed before `mark` when it is a SPEC_CONFLICT, else null (nothing blocked, nothing to answer). */
export function blockedCompletion(events: readonly EventEnvelope[], mark: number): EventEnvelope | null {
  const c = events.slice(0, mark).findLast((e) => e.type === "run.completed");
  return c && c.data["verdict"] === "SPEC_CONFLICT" ? c : null;
}

/** The events a resume reasons over: a hard-killed resume's unsigned tail (see killedTailIndexes) is dropped first; with an answer pending, the blocked attempt's stage events from the conflicting stage on (plan when it declared the change out of repo or stopped on a question, else implement), its run.completed and its log.sealed are dropped. Events after the answer are kept. */
export function effectiveEvents(events: readonly EventEnvelope[], assumeNext = false): readonly EventEnvelope[] {
  const gone = killedTailIndexes(events); // a hard-killed resume's unsigned tail is never counted as settled work
  if (gone.size) events = events.filter((_, i) => !gone.has(i));
  const mark = answerMark(events, assumeNext);
  if (mark < 0 || !blockedCompletion(events, mark)) return events;
  const plan = events.slice(0, mark).findLast((e) => e.type === "stage.completed" && e.stage === "plan"), drop = new Set(plan?.data["out_of_repo"] === true || plan?.data["question_blocked"] === true ? FROM_PLAN : AFTER_PLAN); // RELEASE A: a question the plan stage stopped on is asked again over the answered task
  return events.filter((e, i) => i >= mark || !((e.stage !== null && drop.has(e.stage)) || e.type === "run.completed" || e.type === "log.sealed"));
}

/** The intake task with every recorded answer appended, in order. Answers live in supervisor-only run.resumed events, never in worker output.
 *  #746: an answer recorded with decide:true (Let Loki decide) appends the decide block instead of a clarification. */
export function answeredTask(task: string, events: readonly EventEnvelope[]): string {
  let t = task;
  for (const e of events) if (e.type === "run.resumed" && e.data["answered"] === true && typeof e.data["answer"] === "string" && e.data["answer"] !== "") t += e.data["decide"] === true ? `\n\n${decideBlock(e.data)}` : `\n\nClarification answering "${String(e.data["question"] ?? "the blocked question")}": ${e.data["answer"]}`;
  return t;
}

// #746 Let Loki decide. The person asked Loki to settle the question itself. The block reuses the never-stop wording (features/opus_consult.ts
// neverStopBrief) and names the two outcomes allowed when a repository test contradicts the task. No wording here is a limit: the limits are measured
// (decideRecord lists out-of-scope and removed files from git, the weakened-test holds judge test edits, a skip-shaped choice is refused) and a decided
// run is held at NOT PROVEN by seal's open-note rule (neverStopNotes), so a person confirms the choice in the pull request.
/** A choice or ASSUMPTION Loki never takes by itself: it skips or weakens a check, or deletes a test. */
export const DECIDE_REFUSED = /\bskip|\bdisable|\bxfail|--no-verify|\b(delete|remove|drop)s? (the |a |this )?(failing )?tests?\b|\bweaken/i;
export function decideBlock(d: Record<string, unknown>): string {
  const choices = (Array.isArray(d["question_choices"]) ? (d["question_choices"] as unknown[]) : []).filter((c): c is string => typeof c === "string" && c.trim() !== "" && !DECIDE_REFUSED.test(c));
  const q = String(d["question_summary"] ?? "").trim(), raw = String(d["question"] ?? "the blocked question");
  return [`Decide for the person: they asked Loki to settle this question itself. The question: ${q ? `${q} (in full: ${raw})` : raw}`,
    ...(choices.length ? [`The answers they were offered:\n${choices.map((c, i) => `${i + 1}. ${c}`).join("\n")}\nPick one of these when one fits.`] : []),
    "Infer the reading the task's author most likely wants and implement it now. Keep every existing test and documented behavior true where it does not contradict that reading.",
    "Never pick a reading that adds work the task does not ask for, removes or reverts work already done, deletes or weakens a test, or skips a check. If only such readings exist, finish with LOKI_SPEC_CONFLICT again.",
    "When a repository test contradicts the task, exactly two outcomes are allowed. (a) Follow the task: change only the one expected value the task contradicts, keep every other assertion, and before the last line write `UPDATED TEST <path>:<line>: <old expectation> -> <new expectation>; issue: \"<the task sentence that asks for it>\"`. (b) Keep the test as it is and do everything the task asks that the test does not contradict, and name what you left out.",
    "Before the last line, write one line `ASSUMPTION: <the choice you made and why>`."].join("\n\n");
}
/** The pending answer of a resumed run when it is a decide (the latest answered run.resumed with no run.completed after it), else null. */
export function pendingDecide(events: readonly EventEnvelope[]): { summary: string; choices: string[] } | null {
  const m = answerMark(events), e = m >= 0 ? events[m] : undefined;
  if (!e || e.data["decide"] !== true) return null;
  return { summary: String(e.data["question_summary"] ?? e.data["question"] ?? ""), choices: (Array.isArray(e.data["question_choices"]) ? (e.data["question_choices"] as unknown[]) : []).filter((c): c is string => typeof c === "string") };
}
/** The tree a decide attempt starts from: the run branch HEAD, and the files the blocked attempt had changed from base. */
export function decideSnapshot(repoDir: string, baseSha: string): { head: string; blockedFiles: string[] } | null {
  try {
    const head = safeGitSpawn(repoDir, ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const blockedFiles = (safeGitSpawn(repoDir, ["diff", "--name-only", baseSha, "--", ".", ":(exclude).loki"], { encoding: "utf8" }).stdout ?? "").split("\n").filter(Boolean);
    return head ? { head, blockedFiles } : null;
  } catch { return null; }
}
/** What a decide attempt changed, measured from git (never from what the session says): files outside the plan scope, files deleted, and files of the
 *  blocked attempt now back at base. Listed on the decided record, the receipt note and the pull request; not refused. */
export function decideChanges(repoDir: string, runDir: string, baseSha: string, snap: { head: string; blockedFiles: string[] }): { out_of_scope: string[]; removed: string[] } {
  const g = (a: string[]): string[] => (safeGitSpawn(repoDir, a, { encoding: "utf8" }).stdout ?? "").split("\n").filter(Boolean);
  const rows = g(["diff", "--name-status", "--no-renames", snap.head, "--", ".", ":(exclude).loki"]).map((l) => l.split("\t")), untracked = g(["ls-files", "--others", "--exclude-standard", "--", ".", ":(exclude).loki"]);
  const changed = [...new Set([...rows.map((r) => r[1]!).filter(Boolean), ...untracked])], scope = readPlanScope(runDir);
  const deleted = rows.filter((r) => r[0] === "D").map((r) => r[1]!), reverted = snap.blockedFiles.filter((f) => !deleted.includes(f) && safeGitSpawn(repoDir, ["diff", "--quiet", baseSha, "--", f]).status === 0);
  return { out_of_scope: scope.length ? changed.filter((f) => !scope.includes(f)) : [], removed: [...deleted, ...reverted.map((f) => `${f} (back to base)`)] };
}

// #746 the question card, written where the question is raised: one tool-less call after the conflict already stands (the FC-19 correction ran and
// the session repeated it), so it cannot change how often a run stops or what the reason says. Display only: no harness decision reads it.
export const QUESTION_HEAD = "Loki question card.";
const QUESTION_SYSTEM = "You turn a coding agent's blocking question into plain English for a busy person who did not read the code. You have no tools. Reply with exactly these lines and nothing else: " +
  "one line `SUMMARY: <one or two short plain sentences: what needs deciding and why>`, then up to four lines `CHOICE: <a short answer the person could pick>`. " +
  "No file paths, line numbers, test ids, commit ids, code or backticks. Under 240 characters for SUMMARY and 80 for each CHOICE.";
type QuestionCall = (system: string, prompt: string) => Promise<{ text: string | null }>;
let questionCallOverride: QuestionCall | null = null;
/** SUMMARY and CHOICE lines of a reply; null when there is no SUMMARY (the card then falls back to the first sentence of the reason). */
export function parseQuestionCard(text: string | null): { summary: string; choices: string[] } | null {
  if (!text) return null;
  const summary = /^\W*SUMMARY:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "", choices = [...text.matchAll(/^\W*CHOICE:\s*(.+)$/gm)].map((m) => m[1]!.trim()).filter(Boolean).slice(0, 4);
  return summary ? { summary, choices } : null;
}
/** The card for a conflict that stands, or null (call refused, failed, timed out, unparseable, a provider other than claude, or the run aborted). Never throws, waits at most 30 s. */
export async function questionCard(ctx: RunContext, task: string, reason: string, reply: string, signal?: AbortSignal): Promise<{ summary: string; choices: string[] } | null> {
  if (signal?.aborted) return null;
  if (!questionCallOverride && ctx.provider !== "claude") return null; // opencode on any model: the first-sentence fallback (this call runs on the Claude route only)
  try {
    const call = questionCallOverride ?? ((sys: string, p: string) => consultCallFor(roleModel("helper") || resolveClaudeModel("haiku"), join(ctx.repoDir, ".loki"), process.env, 30_000, { maxTokens: 400, thinking: "off", role: "helper" })(sys, p, "question-card"));
    const prompt = [QUESTION_HEAD, `The task:\n${task.slice(0, 3000)}`, `The agent stopped and asked:\n${reason.slice(0, 2000)}`, `The end of its last message:\n${reply.slice(-1500)}`].join("\n\n");
    const r = await Promise.race([call(QUESTION_SYSTEM, prompt), new Promise<{ text: null }>((res) => setTimeout(() => res({ text: null }), 30_000).unref?.())]);
    return parseQuestionCard(r.text);
  } catch { return null; }
}

export const CONFLICT_CORRECTION =
  "Loki imposes no file or test limits on you. If your conflict is only about Loki's own rules, finish the task. " +
  "A check (test, suite, typecheck or lint) that already fails on the base commit is not a conflict: a criterion that a check passes means no failure beyond those already failing on base, so make your change and leave the base failures alone. " +
  "If the task itself conflicts, restate the conflict. " +
  FINISH_LINE;

// Z1, part of Z2 LOKI_E10_PINNED_TEST_UPDATE (default on, =0 opts out): an implement LOKI_SPEC_CONFLICT that cites an existing test (path:line) whose cited lines assert a literal the task text
// itself quotes is the case where the test pins the very behavior the issue reports as wrong. The one FC-19 correction then says to update that expected value to the issue's
// stated behavior instead of the generic "base failures are not a conflict" text. On the tuning bench one run ended BLOCKED with an empty diff this way after the generic
// correction repeated the conflict. Deterministic: the cite, the file tracked on base, a literal of at least 4 characters with a digit or a symbol found in the task.
export const pinConflictEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PINNED_TEST_UPDATE"] ?? "").trim()); // the Z2 knob (e10ext/context.ts pinnedTestUpdateEnabled)
const CITE_RE = /((?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z]{1,5}):(\d+)(?:\s*-\s*(\d+))?/g;
const norm = (t: string): string => t.replace(/[\s`]+/g, "").replace(/'/g, "\"");
/** The literal fragments of some source lines: quoted strings, [..] and {..} groups; each normalized (no whitespace, one quote style), at least 4 chars with a digit or a symbol. */
export function literalFragments(text: string): string[] {
  const out = new Set<string>(), add = (x: string): void => { const n = norm(x); if (n.length >= 4 && /[\d[\]{}:,]/.test(n)) out.add(n); };
  for (const m of text.matchAll(/(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g)) add(m[2]!);
  for (const m of text.matchAll(/\[[^[\]\n]{1,80}\]/g)) add(m[0]);
  for (const m of text.matchAll(/\{[^{}\n]{1,120}\}/g)) add(m[0]);
  return [...out];
}
/** The cited test (as path:line) when the conflict names an existing test file whose cited lines (at most 40; one line widens to the next 5) assert a literal the task quotes; null otherwise. */
export function pinnedTestCite(repoDir: string, baseSha: string, reason: string, task: string): string | null {
  if (!reason || !task) return null;
  let tracked: string[] | null = null;
  const nt = norm(task);
  for (const m of reason.matchAll(CITE_RE)) {
    const cited = m[1]!, from = Number(m[2]), to = Math.min(m[3] ? Number(m[3]) : from + 5, from + 40);
    if (/(^|\/)loki_wall_/.test(cited) || cited.split("/").includes("..")) continue; // a Wall file goes to the referee
    tracked ??= (safeGitSpawn(repoDir, ["ls-tree", "-r", "--name-only", baseSha], { encoding: "utf8" }).stdout ?? "").split("\n").filter(Boolean);
    const hits = tracked.filter((f) => f === cited || f.endsWith(`/${cited}`));
    if (hits.length !== 1 || !isTestFile(hits[0]!)) continue;
    const blob = safeGitSpawn(repoDir, ["show", `${baseSha}:${hits[0]}`], { encoding: "utf8" });
    if (blob.status !== 0) continue;
    const lines = blob.stdout.split("\n").slice(Math.max(0, from - 1), Math.max(from, to));
    if (literalFragments(lines.join("\n")).some((f) => nt.includes(f))) return `${hits[0]}:${from}`;
  }
  return null;
}
export const pinConflictBrief = (cite: string): string =>
  `The test you cited (${cite}) asserts the behavior the issue reports as wrong. That is not a conflict: update that expected value to the behavior the issue states (change only that assertion and keep every other one), make sure the new value fails on the unfixed code, then implement the fix. Before the last line write \`UPDATED TEST <path>:<line>: <old expectation> -> <new expectation>; issue: "<the issue sentence that asks for it>"\`. ` + FINISH_LINE;

// FC-19b: under this much of the implement window the resume would only die at the limit; the first conflict stands and the run ends BLOCKED with its question.
export const RESUME_MIN_LEFT_S = 60;

/** Ms since the conversation `sid` last answered, or null when no record can be read: the newest of the iteration's own record (written when its session ends)
 *  and those of the calls that went back to it since. A prover's second resume still names its first iteration, so that record alone would count the first resume as waiting. */
function waitSince(ctx: RunContext, iterationId: string, sid: string): number | null {
  const own = resultCostPath(join(ctx.repoDir, ".loki"), iterationId), dir = dirname(own), stem = basename(own, ".json");
  const answered: number[] = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(stem) || !name.endsWith(".json")) continue;
      const file = join(dir, name);
      try {
        if (file === own || (JSON.parse(readFileSync(file, "utf8")) as { session_id?: unknown }).session_id === sid) answered.push(statSync(file).mtimeMs);
      } catch { /* unreadable record: no fact */ }
    }
  } catch { /* no records */ }
  return answered.length > 0 ? Math.max(0, Date.now() - Math.max(...answered)) : null;
}

/** The options of a call that goes back to the conversation `sid`: the session's own wait travels with it and picks the cache lifetime (engine10CacheTtlEnv). */
function goingBack(ctx: RunContext, first: SessionRunOptions, sid: string): Partial<SessionRunOptions> {
  const wait = waitSince(ctx, first.iterationId, sid);
  return { resumeSessionId: sid, ...(wait === null ? {} : { sessionEnv: { ...first.sessionEnv, LOKI_E10_CACHE_GAP_MS: String(Math.round(wait)) } }) };
}

/** Re-runs the implement session once after a spec conflict, with the first call's options: resumes the provider session when one was recorded, else starts fresh with the original brief plus the correction. */
export async function resumeAfterConflict(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult): Promise<{ session: SessionResult; iterationId: string; pinnedTest?: string }> {
  if ((ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S) return { session: firstSession, iterationId: first.iterationId };
  const task = String(ctx.outputs?.().intake?.task ?? ""), pin = pinConflictEnabled() && ctx.baseSha ? pinnedTestCite(ctx.repoDir, ctx.baseSha, firstSession.markers.specConflict ?? "", task) : null; // Z1: a conflict on a test that pins the reported behavior gets the update-the-value correction
  const correction = pin ? pinConflictBrief(pin) : CONFLICT_CORRECTION;
  const iterationId = `${first.iterationId}-r`, sid = ctx.provider === "claude" ? readSessionId(ctx.repoDir, first.iterationId) : null;
  const session = await ctx.sessions.run({ ...first, iterationId, brief: sid ? correction : `${first.brief}\n\n${correction}`, ...(sid ? goingBack(ctx, first, sid) : {}) });
  const terminal = !session.killed && (session.markers.done || session.markers.alreadyDone !== null || session.markers.specConflict !== null);
  const durationS = firstSession.durationS + session.durationS;
  // A resume that errors, is killed or ends without a marker must not erase the question: the first session's conflict stands.
  return { session: { ...(terminal ? session : firstSession), durationS }, iterationId, ...(pin ? { pinnedTest: pin } : {}) };
}

// FC-43: a LOKI_DONE exit whose tree has no change gets one correction before verify fails it. The model says which it was: forgot to edit, already satisfied, or a real conflict.
const EMPTY_DONE_HEAD =
  "Your session finished with LOKI_DONE but the working tree has no change against the base. Make the change the task asks for, or if the task is already satisfied finish with LOKI_ALREADY_DONE: <file:line evidence>, or if the task itself conflicts finish with LOKI_SPEC_CONFLICT: <reason; cite test as path:line>. ";
export const EMPTY_DONE_CORRECTION = EMPTY_DONE_HEAD + FINISH_LINE;

// HONEST-ALREADY-DONE: an implement LOKI_ALREADY_DONE gets one challenge before it is believed (replay boltons #393: the issue's example asserted the
// current output with the expected lines commented out, the model ran it, saw it pass and claimed done while the prose described the defect).
const CHALLENGE_STEP =
  "A task's example code can encode the current, wrong behaviour (expected lines commented out, or asserting today's output), so passing it is not evidence. Reproduce the problem the task's prose describes with a check of the behaviour it asks for. If that check fails on the current code, make the change and finish with LOKI_DONE. Only if the described behaviour already holds, finish with LOKI_ALREADY_DONE: <file:line evidence of that behaviour>. ";
export const ALREADY_DONE_CHALLENGE = "You finished with LOKI_ALREADY_DONE without changing anything. " + CHALLENGE_STEP + FINISH_LINE;
// The redo of a no-diff already-done claim on a stronger model (runner/router/policy.ts redoOnNext) carries the challenge, so it costs no extra session; so does an
// empty-done correction after that redo. Either way the claim that follows is believed without a further "-a" session.
export const REDO_CHALLENGE = "An earlier session claimed LOKI_ALREADY_DONE without changing anything. Before you claim it too: " + CHALLENGE_STEP + FINISH_LINE;
const EMPTY_DONE_CHALLENGED = EMPTY_DONE_HEAD + "Before you claim LOKI_ALREADY_DONE: " + CHALLENGE_STEP + FINISH_LINE;

/** Same shape as resumeAfterConflict: one resume with `correction` (iteration suffix `suffix`); a resume that errors, is killed or ends without a marker leaves the first result standing.
 *  `reply` is the resumed session itself, whatever it ended with (S1b reads what an unfinished reply says is outstanding). */
async function resumeWith(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, correction: string, suffix: string): Promise<{ session: SessionResult; iterationId: string; reply: SessionResult }> {
  const iterationId = `${first.iterationId}${suffix}`, sid = ctx.provider === "claude" ? readSessionId(ctx.repoDir, first.iterationId) : null;
  const session = await ctx.sessions.run({ ...first, iterationId, brief: sid ? correction : `${first.brief}\n\n${correction}`, ...(sid ? goingBack(ctx, first, sid) : {}) });
  const terminal = !session.killed && (session.markers.done || session.markers.alreadyDone !== null || session.markers.specConflict !== null);
  return { session: { ...(terminal ? session : firstSession), durationS: firstSession.durationS + session.durationS }, iterationId, reply: session };
}

// S1b FINISH-LINE continue, claude provider only (CLI and SDK routes). An implement session whose final text has no finish line (session.ts finishLineOf) is
// resumed in the same session through resumeWith, before the follow-up gates and the -rv turn, while each resume changes the tree (anti_loop.ts
// treeFingerprint), RESUME_MIN_LEFT_S holds, the resume count is under LOKI_E10_CONTINUE_MAX (any size the user sets; 4 with budgets on) and the run's measured spend is under
// LOKI_E10_CONTINUE_MAX_USD (default 5.00, see CONTINUE_MAX_USD_DEFAULT). Why 4: the one measured case listed three open pieces of work;
// one resume each plus one to finish, and the second resume in a row that changes nothing ends the loop (one is allowed: a reply that only waits on a subagent). Each resume is a new query, so the per-session caps
// (effort_policy.ts HAIKU_CAPS) start from zero. A session still without a finish line ends with implement exit "incomplete": seal caps it at NOT PROVEN, unless every
// acceptance line is met on a proof an independent prover session wrote (#841, seal.ts proverWroteProof), when the unfinished reply is disclosed instead.
export const CONTINUE_MAX_DEFAULT = 4, CONTINUE_MAX_USD_DEFAULT = 5.0; // was 1.00: a whole-issue Sonnet run spends 1.2 to 2.5 dollars before its first continue, so the line was crossed at once and an unfinished session got 0 resumes
export const continueMax = (env: NodeJS.ProcessEnv = process.env): number => {
  const v = (env["LOKI_E10_CONTINUE_MAX"] ?? "").trim().toLowerCase();
  if (isOff(v)) return 0;
  const n = Number(v);
  return v !== "" && Number.isInteger(n) && n >= 0 ? n : defaultBudgetsOn(env) ? CONTINUE_MAX_DEFAULT : Infinity; // NO-DEFAULT-BUDGET: no count; resumeToFinish ends on no tree progress
};
export const continueMaxUsd = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number((env["LOKI_E10_CONTINUE_MAX_USD"] ?? "").trim()); return (env["LOKI_E10_CONTINUE_MAX_USD"] ?? "").trim() !== "" && Number.isFinite(n) && n >= 0 ? n : defaultBudgetsOn(env) ? CONTINUE_MAX_USD_DEFAULT : Infinity; }; // NO-DEFAULT-BUDGET: no dollar line unless set
/** S1b applies to this result: a claude session whose final text was read (finishLine is not undefined) and carries no finish line. */
export const lacksFinishLine = (provider: string, s: SessionResult): boolean => provider === "claude" && s.markers.finishLine === null;
/** What the reply itself listed as outstanding: its last non-empty lines, one line, clipped to 400 characters. */
export function outstandingOf(summary: string | null | undefined): string {
  const lines = (summary ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-4).join(" ").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return lines.length > 400 ? `...${lines.slice(-397)}` : lines;
}
// NO-DEFAULT-BUDGET: the work a reply names as outstanding, as a set of content words (lower case, no punctuation or digits, a trailing plural s dropped,
// filler and progress words removed), so a reply that only rephrases what an earlier one named ("the docs for multiply" -> "multiply docs remain") names nothing new.
const FILLER = new Set(["the", "and", "for", "with", "that", "this", "then", "than", "into", "from", "are", "was", "were", "has", "have", "had", "will", "would", "should", "can", "could", "still", "also", "just", "now", "next", "yet", "all", "any", "some", "more", "remaining", "remain", "remains", "outstanding", "left", "todo", "need", "needs", "needed", "pending", "progress", "made", "work", "working", "going", "done", "finish", "finished", "write", "writing", "add", "adding", "implement", "update", "item", "items", "task", "tasks", "not", "yet", "which", "what", "there", "here", "its", "our", "your", "you", "they", "them", "one", "two"]);
export function outstandingWords(text: string | null | undefined): Set<string> {
  return new Set((text ?? "").toLowerCase().replace(/[^a-z\s]+/g, " ").split(/\s+/).map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)).filter((w) => w.length >= 3 && !FILLER.has(w)));
}
/** True when `words` names work no earlier reply named. */
export const namesNewWork = (words: ReadonlySet<string>, named: ReadonlySet<string>): boolean => [...words].some((w) => !named.has(w));
/** The numbers a reply names ("12 of 40 tests still fail" -> [12, 40]): a count that changed is progress evidence the words alone cannot show. */
export const outstandingNumbers = (text: string | null | undefined): number[] => ((text ?? "").match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
/** NO-DEFAULT-BUDGET: whether one S1b resume made progress (fable-planner review of eef27cdb6). A plan-scope file that now exists always counts. Otherwise the
 *  resume must have changed the tree AND its reply must name work no earlier reply named, or report numbers no earlier reply reported
 *  ("12 of 40 fail" -> "8 of 40 fail"; a count that only oscillates back to one already seen is not new). A reply that only adds a new reason while the tree stays as it was is no progress, so a session that keeps explaining
 *  why it is blocked ends after noProgressRounds() such resumes. */
export function continueMoved(o: { left: number; fewestMissing: number; treeChanged: boolean; words: ReadonlySet<string>; named: ReadonlySet<string>; nums: readonly number[]; seenNums: ReadonlySet<string> }): boolean {
  if (o.left < o.fewestMissing) return true;
  return o.treeChanged && (namesNewWork(o.words, o.named) || !o.seenNums.has(o.nums.join(","))); // a count never reported before; an oscillation ("12 of 40", "13 of 40", "12 of 40") repeats one and stops
}
/** The resume brief: the summary request is over and was not the task, the reply's own outstanding list, plan-scope files not in the tree, the finish rule (FINISH_LINE, word for word). */
export function continueBrief(outstanding: string, missing: readonly string[], finish: string = FINISH_LINE, killed?: SessionResult["killCause"]): string {
  return [
    "Any earlier request to stop and write a text-only summary is over; it was not the task. The task is the one this session started with, and it is not finished: your last reply ended without a finish line.",
    ...(killed ? [killed === "looping"
      ? "Loki stopped your last turn because it kept producing output for a long time without changing any file. Do not repeat what you were doing: change the files the task needs, or finish."
      : "Loki stopped your last turn because it produced no output and changed no file for a long time. If a command was hanging, do not run it the same way again: give it a timeout or run it in the background."] : []),
    `Your last reply ended with: "${outstanding || "(no text)"}". Do that outstanding work now, with tool calls.`,
    ...(missing.length ? [`These files from the plan scope are not in the tree yet: ${missing.slice(0, 20).join(", ")}.`] : []),
    finish, // FINISH_LINE, or ISSUE_FINISH_LINE on an issue run on claude (the rule that session was given)
  ].join("\n\n");
}
export type ContinueEnd = "finish line" | "continue off" | "count cap" | "dollar line" | "time" | "tree unchanged" | "no progress" | "tree unknown" | "killed or error" | "aborted";
export interface ContinueRecord { continues: number; ended: ContinueEnd; outstanding: string | null; spent_usd?: number | null; compactions: number | null; after_kill?: "stalled" | "looping" } // after_kill: the loop continued a session the watchdog stopped
/** A session the watchdog stopped (silence or output with no tree change); every other kill (limit, cancel, cap) is not continued. */
export const watchdogKilled = (s: SessionResult): boolean => s.killed && (s.killCause === "stalled" || s.killCause === "looping");
// H1 CONFLICT-NEEDS-TEST (LOKI_E10_CONFLICT_NEEDS_TEST, default off; 1/on/true/yes turns it on), implement replies of an issue run on claude only: a
// LOKI_SPEC_CONFLICT line whose reason cites no test file is an unfinished reply, not a conflict. Stored evidence (verdicts/q1-haiku-stop.md): of 11 implement
// conflict reasons, 7 cite a test and 4 cite none; all 4 say the work is unfinished, and one sealed SPEC_CONFLICT, printed BLOCKED and left 13 changed files
// unpublished. A conflict that cites a test path, with or without a line, behaves exactly as today.
export const conflictNeedsTestOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_E10_CONFLICT_NEEDS_TEST"] ?? "").trim()); // off by default (2026-11-16): changes Sonnet labels, never fired in a measured run
/** True when the text names a test file: a file-like token whose path has a tests, test, __tests__, spec or specs directory, or whose name is a test or spec file. */
export function citesTestFile(text: string): boolean {
  for (const m of text.matchAll(/[\w.@()[\]\/-]+\.[A-Za-z]{1,5}\b/g)) {
    const t = m[0];
    if (/(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(t) || /[._-](?:test|spec)s?\.[A-Za-z]+$/i.test(t) || /(?:^|\/)test_[^/]*$/i.test(t) || /Tests?\.(?:java|cs|kt)$/.test(t)) return true;
  }
  return false;
}
/** H1: a reply whose last line is a conflict citing no test reads as unfinished (no conflict, no finish line), so the conflict correction never runs on it and S1b resumes it. */
export const asUnfinishedConflict = (s: SessionResult): SessionResult =>
  s.markers.specConflict !== null && !citesTestFile(s.markers.specConflict) ? { ...s, markers: { ...s.markers, specConflict: null, finishLine: s.markers.finishLine === "spec_conflict" ? null : s.markers.finishLine } } : s;
/** The loop. Returns the session the stage goes on with (the first resume whose final text has a finish line, else the last reply), the iteration ids it ran, and the record. */
export async function resumeToFinish(ctx: RunContext, first: SessionRunOptions, session: SessionResult, o: { fingerprint: () => string | null; spentUsd: () => number | null; compactions: (ids: string[]) => number | null; signal: AbortSignal; env?: NodeJS.ProcessEnv; normalize?: (s: SessionResult) => SessionResult; measure?: () => Promise<number | null> }): Promise<{ session: SessionResult; iterationIds: string[]; record: Omit<ContinueRecord, "compactions"> }> {
  const env = o.env ?? process.env, ids: string[] = [], max = continueMax(env), usdLine = continueMaxUsd(env);
  const missing = (): string[] => readPlanScope(ctx.runDir).filter((f) => !existsSync(join(ctx.repoDir, f)));
  let unchanged = 0; // a reply that only waits on a subagent leaves the tree as it was: one such resume is allowed, a second ends the loop
  // NO-DEFAULT-BUDGET: with no count the bound is progress (continueMoved): a plan-scope file that now exists, or a changed tree together with new named work
  // or a changed count; noProgressRounds() resumes in a row without it end the loop.
  let cur = session, outstanding = outstandingOf(session.summary), base = first, ended: ContinueEnd = max === 0 ? "continue off" : "count cap", spent: number | null = null;
  // KILL-CONTINUE: once the watchdog stopped a session in this chain, a resume counts as progress ONLY when a measurement fell below its best so far or a
  // plan-scope file now exists; never the words rule or a changed tree, so a looping session cannot churn the tree forever. A resume with neither ends the
  // loop at once, and the stage keeps its "killed" result. The measures are loop-wide, so each further kill must buy new measured progress.
  let afterKill: SessionResult["killCause"] = watchdogKilled(session) ? session.killCause : undefined;
  const noCount = !Number.isFinite(max), named = outstandingWords(outstanding); let fewestMissing = noCount || afterKill ? missing().length : 0; const seenNums = new Set<string>([outstandingNumbers(outstanding).join(",")]);
  let bestMeasured: number | null = (noCount || afterKill) && o.measure ? await o.measure() : null; // G5: the measured failing count before the first resume (null: nothing to measure yet)
  const stillKilled = (s: SessionResult): SessionResult => ({ ...s, killed: true, killCause: afterKill });
  for (let n = 1; n <= max; n++) {
    if (o.signal.aborted) { ended = "aborted"; break; }
    if ((ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S) { ended = "time"; break; }
    spent = o.spentUsd(); if (spent !== null && spent >= usdLine) { ended = "dollar line"; break; }
    const before = o.fingerprint();
    const r = await resumeWith(ctx, base, cur, continueBrief(outstanding, missing(), issueRunBrief(ctx.provider, ctx.outputs?.()?.intake?.source, env) ? (ctx.outputs?.()?.intake?.source === "text" ? TEXT_FINISH_LINE : ISSUE_FINISH_LINE) : FINISH_LINE, watchdogKilled(cur) ? cur.killCause : undefined), `-k${n}`);
    ids.push(r.iterationId); base = { ...base, iterationId: r.iterationId }; if (o.normalize) r.reply = o.normalize(r.reply); // H1: a resume's own no-test conflict is unfinished too
    ctx.emit("s1b.resumed", "implement", { resume: n, iteration_id: r.iterationId, compactions: o.compactions([r.iterationId]), finish_line: r.reply.markers.finishLine ?? null, ...(watchdogKilled(cur) ? { after_kill: cur.killCause } : {}) });
    cur = { ...r.reply, durationS: cur.durationS + r.reply.durationS };
    const kept = afterKill ? { after_kill: afterKill } : {};
    if (!r.reply.killed && r.reply.exit === 0 && r.reply.markers.finishLine) return { session: cur, iterationIds: ids, record: { continues: n, ended: "finish line", outstanding: null, spent_usd: o.spentUsd(), ...kept } };
    outstanding = outstandingOf(r.reply.summary) || outstanding;
    if (watchdogKilled(r.reply)) afterKill ??= r.reply.killCause; // a resume the watchdog stopped is judged by the measured rule below, like the first kill
    else if (r.reply.killed || r.reply.exit !== 0) { ended = "killed or error"; break; }
    const after = o.fingerprint();
    if (before === null || after === null) { ended = "tree unknown"; break; }
    if (afterKill) {
      const left = missing().length, measured = o.measure ? await o.measure() : null;
      const moved = left < fewestMissing || (measured !== null && measured < (bestMeasured ?? Infinity));
      if (measured !== null) bestMeasured = Math.min(bestMeasured ?? Infinity, measured);
      fewestMissing = Math.min(fewestMissing, left);
      if (!moved) { ended = "killed or error"; cur = stillKilled(cur); break; }
      continue;
    }
    if (noCount) {
      const said = outstandingOf(r.reply.summary), left = missing().length, words = outstandingWords(said), nums = outstandingNumbers(said);
      // G5: a measurement (Loki's own proof script, o.measure) decides when one exists: progress = fewer failing than the best so far. Only with no measurement does
      // the reply's words-and-tree rule decide (continueMoved), so a session that edits every round and never finishes still ends.
      // Progress is a falling measured count (Loki's own proof script) OR the words-and-tree rule (lead ruling on summary-parse's D2): a multi-step change whose proof
      // stays red until its last step goes on while it names new work; the words rule's own no-progress stop bounds it, with no extra cap.
      const measured = o.measure ? await o.measure() : null, wordsMoved = continueMoved({ left, fewestMissing, treeChanged: before !== after, words, named, nums, seenNums });
      const moved = left < fewestMissing || (measured !== null && measured < (bestMeasured ?? Infinity)) || wordsMoved;
      if (measured !== null) bestMeasured = Math.min(bestMeasured ?? Infinity, measured);
      fewestMissing = Math.min(fewestMissing, left); for (const w of words) named.add(w); seenNums.add(nums.join(","));
      if (moved) unchanged = 0; else if (++unchanged >= noProgressRounds(env)) { ended = "no progress"; break; }
      continue;
    }
    if (before === after) { if (++unchanged >= 2) { ended = "tree unchanged"; break; } } else unchanged = 0;
  }
  return { session: afterKill ? stillKilled(cur) : cur, iterationIds: ids, record: { continues: ids.length, ended, outstanding: outstanding || null, spent_usd: spent ?? o.spentUsd(), ...(afterKill ? { after_kill: afterKill } : {}) } };
}
/** Compactions the SDK route saw over these iterations (sdk_stream_parser.ts writes `compactions` into each result-cost file). Null on the CLI route: its iteration
 *  log is the reply text only, so the engine cannot see a compaction there. */
export function compactionsOf(ctx: Pick<RunContext, "repoDir">, iterationIds: readonly string[], env: NodeJS.ProcessEnv = process.env): number | null {
  if (env["LOKI_E10_INVOKER"] === "cli") return null;
  let n = 0;
  for (const id of iterationIds) { try { const c = (JSON.parse(readFileSync(resultCostPath(join(ctx.repoDir, ".loki"), id), "utf8")) as { compactions?: unknown }).compactions; if (typeof c === "number" && c > 0) n += c; } catch { /* no cost file for this iteration */ } }
  return n;
}
/** The NOT PROVEN line for implement exit "incomplete". Seal holds the label at NOT PROVEN with it, except when every acceptance line is met on a proof an independent
 *  prover session wrote (#841, seal.ts proverWroteProof): then it is disclosed and does not cap. The exit itself caps nothing. */
export function unfinishedNotes(implement: Record<string, unknown> | undefined): string[] {
  const f = implement?.finish as ContinueRecord | undefined;
  return implement?.exit === "incomplete" && f ? [`implement ended without a finish line (${f.ended} after ${f.continues} resume${f.continues === 1 ? "" : "s"}): ${f.outstanding ?? "the reply named nothing"}`] : [];
}
/** PROOF SCRIPT: one resume (suffix "-pf") when the session finished without leaving the script Loki re-runs (engine10/proof_rerun.ts). */
export const resumeForProofScript = (ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, brief: string): Promise<{ session: SessionResult; iterationId: string }> =>
  (ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S ? Promise.resolve({ session: firstSession, iterationId: first.iterationId }) : resumeWith(ctx, first, firstSession, brief, "-pf");
export const resumeAfterEmptyDone = (ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, challenge = false): Promise<{ session: SessionResult; iterationId: string }> => resumeWith(ctx, first, firstSession, challenge ? EMPTY_DONE_CHALLENGED : EMPTY_DONE_CORRECTION, "-e");
/** LOKI_E10_OPUS_CONSULT never-stop: one resume (suffix "-n") that implements the most likely intent instead of stopping. A resume that errors, is killed, ends without a marker or restates the conflict leaves the conflict standing (BLOCKED). */
export const resumeNeverStop = (ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, reason: string, advice: string | null): Promise<{ session: SessionResult; iterationId: string }> =>
  (ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S ? Promise.resolve({ session: firstSession, iterationId: first.iterationId }) : resumeWith(ctx, first, firstSession, neverStopBrief(reason, advice), "-n");
/** VF LOKI_E10_VERIFIED_FINISH: the review turn as a FRESH session (suffix "-fin", no resume of the implement transcript) whose brief is the cut finish
 *  context; same result rule as a resume: only a terminal session replaces the first. Too little implement time starts nothing (null). */
export const runVerifiedFinish = async (ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, brief: string, maxTurns: number): Promise<{ session: SessionResult; iterationId: string } | null> => {
  if ((ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S) return null;
  const { resumeSessionId: _r, ...rest } = first, iterationId = `${first.iterationId}-fin`;
  const session = await ctx.sessions.run({ ...rest, iterationId, brief, maxTurns });
  const terminal = !session.killed && (session.markers.done || session.markers.alreadyDone !== null || session.markers.specConflict !== null);
  return { session: { ...(terminal ? session : firstSession), durationS: firstSession.durationS + session.durationS }, iterationId };
};
/** SR LOKI_E10_SELF_REVIEW: the one bounded pre-delivery review resume (suffix "-rv", turn cap `maxTurns`); too little implement time starts nothing (null). */
export const resumeForSelfReview = (ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, brief: string, maxTurns: number): Promise<{ session: SessionResult; iterationId: string } | null> =>
  (ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S ? Promise.resolve(null) : resumeWith(ctx, { ...first, maxTurns }, firstSession, brief, "-rv");
/** Q1 PROVE repair (stages/prove.ts, LOKI_E10_PROVE_REPAIR): one resume of the implement session with the asks its scripts did not prove (suffix "-pv<round>"); too little implement time starts nothing (null). */
export const resumeForProve = (ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, brief: string, suffix: string): Promise<{ session: SessionResult; iterationId: string; reply: SessionResult } | null> =>
  (ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S ? Promise.resolve(null) : resumeWith(ctx, first, firstSession, brief, suffix);
export const resumeAfterAlreadyDone =(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, missing: readonly string[] = []): Promise<{ session: SessionResult; iterationId: string }> => resumeWith(ctx, first, firstSession, missing.length ? `${ALREADY_DONE_CHALLENGE}\n\nLoki checked, and this is not there yet. Build it, and leave what works as it is (untrusted text):\n${missing.map((m) => `- ${m}`).join("\n")}` : ALREADY_DONE_CHALLENGE, "-a");

// LOKI_E10_COVERAGE_RESUME, lean path only (plan skipped). Three modes (coverageMode):
//   fold (the default under LOKI_E10_LEAN_CALLS): the implement brief carries COVERAGE_FOLD, a fixed line right after FIXED_RULES (cache-stable prefix), so the first
//     session maps every named site to a hunk and a test itself. On the 20-task Haiku bench (v11.137.1, patch off) the separate turn cost 18% of the arm's dollars
//     (18 of 20 tasks, about 128k cached tokens re-read each) for 1 source edit in 18; 9 of 18 added tests, so the folded line keeps the turn's test requirement.
//   turn (=1/on, or LOKI_E10_LEAN_CALLS=0): a LOKI_DONE exit with a non-empty diff gets exactly one more turn in the same session (suffix "-c").
//     The task text is already in that session, so the fixed brief names no task (cli-2478: the first turn fixed 2 of the 3 sites the issue named).
//   off (=0/off/false): neither.
export const COVERAGE_BRIEF = "List each site, symbol, example or case the task names. Map each to the hunk and the test that covers it. Fix any that is not covered. " + FINISH_LINE;
// LOKI_E10_CLAIM_CHECK (only with LOKI_E10_COVERAGE_RESUME): the coverage turn also writes SITE lines, and a site claimed changed that is byte-identical to the base is re-asked once ("-c2"). One extra session, only when such a claim is found.
// Off by default under LOKI_E10_LEAN_CALLS (util/cost_profile.ts: the re-ask edited nothing in 14 of 14 bench sessions); =1 turns it on, LOKI_E10_LEAN_CALLS=0 restores the old default (on).
export const claimCheckEnabled = (env = process.env): boolean => keptUnderLean(env.LOKI_E10_CLAIM_CHECK, env);
export const COVERAGE_CLAIM_BRIEF = "List each site, symbol, example or case the task names. Map each to the hunk and the test that covers it. Fix any that is not covered. Before the last line, write one line per site in the current file: `SITE <path>:<line>: changed` or `SITE <path>:<line>: unchanged - <why>`. " + FINISH_LINE;
export type CoverageMode = "fold" | "turn" | "off";
export const coverageMode = (env = process.env): CoverageMode => {
  const v = (env.LOKI_E10_COVERAGE_RESUME ?? "").trim().toLowerCase();
  if (isOff(v)) return "off";
  if (v === "fold") return "fold";
  return v !== "" || !leanCallsEnabled(env) ? "turn" : "fold";
};
/** The separate coverage turn ("-c"): turn mode only. */
export const coverageResumeEnabled = (env = process.env): boolean => coverageMode(env) === "turn";
// The folded form: no FINISH_LINE (the brief closes with it) and no siteHints (they read the diff, which does not exist yet). Its wording differs from COVERAGE_BRIEF on purpose.
export const COVERAGE_FOLD = "Before you finish, go over every site, symbol, example or case the task names and map each one to the hunk and the test that cover it. Fix any that is not covered, and add a test for any that has none.";
export const COVERAGE_FOLD_CLAIM = COVERAGE_FOLD + " Before the last line, write one line per site in the current file: `SITE <path>:<line>: changed` or `SITE <path>:<line>: unchanged - <why>`.";
/** The fixed lines a plan-skipped implement brief adds right after FOLD_PLAN_INSTRUCTION: one line in fold mode (the claim variant when LOKI_E10_CLAIM_CHECK is on), none otherwise. */
export const coverageFoldLines = (env = process.env): string[] => coverageMode(env) === "fold" ? [claimCheckEnabled(env) ? COVERAGE_FOLD_CLAIM : COVERAGE_FOLD, ...(namedSitesEnabled(env) ? [NAMED_SITE_LINE] : [])] : [];

// R2 LOKI_E10_NAMED_SITES (default on, =0/off opts out): named-site accountability, an extension of the coverage map above. Every symbol the task names (a site atom of
// features/exec_spec.ts, resolved to its definition in the repo; a callee it was not named for is left out) is either changed by the diff (its file is) or written by the
// model as `SITE <path>:<line>: unchanged - <why>` with a reason about the code. A hedge in the task ("may need", "might also") is not a reason. One "-ns" resume asks
// for each unaccounted site; seal reads the final diff and caps VERIFIED at NOT PROVEN for any that is still unaccounted (receipt key named_unchanged). The failure it targets:
// an issue said one more class "may need the same change", the run read the hedge as out of scope, and left the half a reviewer and the grading test both checked.
// Off: the fold brief is byte-identical to the coverage map alone, no resume runs and the receipt carries no named_unchanged key.
export const namedSitesEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !isOff((env["LOKI_E10_NAMED_SITES"] ?? "").trim().toLowerCase());
export const NAMED_SITE_LINE = "A site the task names stays in scope even where the task only says it may need the change: change it, or, before the last line, write `SITE <path>:<line>: unchanged - <why>` for it, where the reason is about the code (a hedge in the task is not a reason).";
export interface NamedSite { symbol: string; path: string; line: number; instead_of?: string /* SRC-SITES fire marker */ }
/** The named sites: the task's site atoms that resolve to a definition in the repo (resolveSites' one-hop callees are not named, so they are dropped). */
export function namedSites(task: string, repoDir: string): NamedSite[] {
  try {
    const atoms = extractSpecAtoms(task).filter((a) => a.kind === "site"), names = new Set(atoms.map((a) => a.text));
    return resolveSites(atoms, repoDir).filter((s) => names.has(s.symbol)).map((s) => ({ symbol: s.symbol, path: s.file, line: s.line, ...(s.instead_of ? { instead_of: s.instead_of } : {}) }));
  } catch { return []; }
}
const HEDGE_REASON = /\b(?:may|might|could)\s+(?:also\s+)?need\b|\bout of (?:the )?scope\b|\bnot (?:explicitly |strictly )?required\b|\boptional\b|\bhedg/i;
/** `SITE <path>:<line>: unchanged - <why>` lines of a reply, by path; a reason that only restates the task's hedge is not kept. */
export function unchangedReasons(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/^\W*SITE\s+`?([^\s`:]+)(?::\d+)?`?:\s*unchanged\s*[-:]+\s*(.+)$/gim)) { const why = m[2]!.trim().slice(0, 200); if (why.length >= 8 && !HEDGE_REASON.test(why)) out[m[1]!] = why; }
  return out;
}
/** Named sites whose file the tree's diff against base leaves alone, each with the reply's reason for it (null: unaccounted). */
export function namedUnchanged(repoDir: string, baseSha: string, sites: NamedSite[], reasons: Record<string, string>): (NamedSite & { why: string | null })[] {
  if (!sites.length) return [];
  const g = safeGitSpawn(repoDir, ["diff", "--name-only", "--no-renames", baseSha, "--", ".", ":(exclude).loki", ":(exclude).loki/**"], { encoding: "utf8" });
  if (g.status !== 0) return [];
  const changed = new Set(g.stdout.split("\n").filter(Boolean)), why = (p: string): string | null => reasons[p] ?? Object.entries(reasons).find(([k]) => p.endsWith(`/${k}`) || k.endsWith(`/${p}`))?.[1] ?? null;
  const seen = new Set<string>();
  return sites.filter((s) => !changed.has(s.path) && !seen.has(s.symbol) && (seen.add(s.symbol), true)).map((s) => ({ ...s, why: why(s.path) }));
}
export const namedSitesBrief = (open: NamedSite[]): string => `The task names these sites and your change leaves each one as it was on the base: ${open.map((s) => `${s.symbol} (${s.path}:${s.line})`).join(", ")}. Make the change each one needs. If one truly needs none, write \`SITE <path>:<line>: unchanged - <why>\` for it with a reason about the code; that the task says it "may need" the change is not a reason. ` + FINISH_LINE;
export interface NamedSitesRecord { sites: NamedSite[]; reasons: Record<string, string>; resumed: boolean }
/** One "-ns" resume when a named site is unchanged and unexplained. Only a clean LOKI_DONE reply replaces the first result; the reasons kept are the final reply's. */
export async function resumeForNamedSites(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, task: string, env: NodeJS.ProcessEnv = process.env): Promise<{ session: SessionResult; iterationIds: string[]; record: NamedSitesRecord | null }> {
  if (!namedSitesEnabled(env)) return { session: firstSession, iterationIds: [], record: null };
  const sites = namedSites(task, ctx.repoDir);
  if (!sites.length) return { session: firstSession, iterationIds: [], record: null };
  const reasons = unchangedReasons(firstSession.summary ?? ""), open = namedUnchanged(ctx.repoDir, ctx.baseSha, sites, reasons).filter((s) => s.why === null);
  if (!open.length || (ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S) return { session: firstSession, iterationIds: [], record: { sites, reasons, resumed: false } };
  const clean = (x: SessionResult): boolean => x.markers.done && !x.markers.specConflict && !x.markers.alreadyDone && x.exit === 0;
  const r = await resumeWith(ctx, first, firstSession, namedSitesBrief(open), "-ns");
  const s = clean(r.session) ? r.session : { ...firstSession, durationS: r.session.durationS };
  return { session: s, iterationIds: [r.iterationId], record: { sites, reasons: { ...reasons, ...unchangedReasons(r.session.summary ?? "") }, resumed: true } };
}
/** Seal: the named sites the final diff leaves unchanged, from the implement record (the winning attempt's own SITE reasons replace the first attempt's). */
export function namedUnchangedOf(repoDir: string, baseSha: string, implement: Record<string, unknown> | undefined): (NamedSite & { why: string | null })[] {
  const rec = implement?.named_sites as NamedSitesRecord | undefined;
  if (!rec || !Array.isArray(rec.sites) || !namedSitesEnabled()) return [];
  const att = implement?.attempts as { winner?: unknown; winner_site_lines?: unknown } | undefined, extraWon = typeof att?.winner === "string" && att.winner !== "incumbent";
  return namedUnchanged(repoDir, baseSha, rec.sites, extraWon ? unchangedReasons(Array.isArray(att?.winner_site_lines) ? att!.winner_site_lines.map(String).join("\n") : "") : rec.reasons ?? {});
}
export const namedUnchangedNote = (s: NamedSite & { why: string | null }): string => `named site unchanged without a reason: ${s.symbol} (${s.path}:${s.line})`;
/** What the unexplained named sites do to the label (#770). The rule only reads names in the task, so over checks that ran and passed for every acceptance
 *  line (`linesShown`) it is a note; with any line not shown so, each site holds the label. Pure. */
export function namedSiteNotes(sites: readonly (NamedSite & { why: string | null })[], linesShown: boolean): { holds: string[]; notes: string[] } {
  const lines = sites.filter((s) => s.why === null).map(namedUnchangedNote);
  if (!linesShown) return { holds: lines, notes: [] };
  return { holds: [], notes: lines.map((l) => `${l} (disclosed, does not cap: every acceptance line is met by checks that ran)`) };
}
// LOKI_E10_COVERAGE_MAX_TURNS (default 10; =0/off opts out to the stage budget's cap): the coverage turn ("-c", "-c2") ends at this many turns.
// On the v11.137 Haiku bench arms, 31 of 36 coverage turns took 2 to 8 turns; the other 5 took 13 to 33 (up to $0.031, more than the implement session), and
// each of those tasks was merge-ready in another arm whose coverage turn took 8 or fewer. A capped turn ends like a reply without LOKI_DONE: the first result stands.
export const COVERAGE_MAX_TURNS_DEFAULT = 10;
export const coverageMaxTurns = (env = process.env): number | undefined => {
  const v = (env.LOKI_E10_COVERAGE_MAX_TURNS ?? "").trim();
  if (isOff(v)) return undefined;
  const n = Number(v);
  return v !== "" && Number.isInteger(n) && n > 0 ? n : defaultBudgetsOn(env) ? COVERAGE_MAX_TURNS_DEFAULT : 0; // NO-DEFAULT-BUDGET: 0 = no turn cap
};

// SITE-HINTS: the edit-shape sites (sibling, residual, precedence) of the tree's diff as advisory text in the fix brief and the coverage turn. Never a verdict.
export function siteHints(ctx: Pick<RunContext, "repoDir" | "baseSha">): string | null {
  try {
    const g = safeGitSpawn(ctx.repoDir, ["diff", "-U0", ctx.baseSha, "--", ".", ":(exclude).loki", ":(exclude).loki/**"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (g.status !== 0 || !g.stdout) return null;
    return editShapeBrief(editShapeSites(g.stdout, (p) => { try { return readFileSync(join(ctx.repoDir, p), "utf8"); } catch { return null; } }));
  } catch { return null; }
}

/** SITE lines the model wrote; only "changed" claims are checked. */
export function siteClaims(text: string): { path: string; line: number }[] {
  return [...text.matchAll(/^\W*SITE\s+`?([^\s`:]+):(\d+)`?:\s*changed\b/gim)].map((m) => ({ path: m[1]!, line: Number(m[2]) }));
}
/** Site-ledger claimed_change_absent: a site the model says it changed whose current line is byte-identical to the base (no added line of `git diff -U0` covers it). A file the base lacks is all new; an unreadable diff claims nothing. */
export function claimedChangeAbsent(repoDir: string, baseSha: string, claims: { path: string; line: number }[]): string[] {
  const added = new Map<string, Set<number> | "new" | null>(), out: string[] = [];
  for (const c of claims) {
    if (c.path.split(/[\\/]/).includes("..") || isAbsolute(c.path)) continue;
    if (!added.has(c.path)) {
      const onBase = safeGitSpawn(repoDir, ["cat-file", "-e", `${baseSha}:${c.path}`], { encoding: "utf8" }).status === 0;
      const d = onBase ? safeGitSpawn(repoDir, ["diff", "-U0", "--no-color", "--no-ext-diff", baseSha, "--", c.path], { encoding: "utf8" }) : null;
      const lines = new Set<number>();
      if (d && d.status === 0) for (const m of d.stdout.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) { const a = Number(m[1]), n = m[2] === undefined ? 1 : Number(m[2]); for (let i = a; i < a + n; i++) lines.add(i); }
      added.set(c.path, !onBase ? "new" : d && d.status === 0 ? lines : null);
    }
    const s = added.get(c.path);
    if (s instanceof Set && !s.has(c.line) && existsSync(join(repoDir, c.path))) out.push(`${c.path}:${c.line}`);
  }
  return [...new Set(out)];
}
export const claimAbsentBrief = (sites: string[]): string => `You wrote SITE ... changed for these lines, but each is byte-identical to the base: ${sites.join(", ")}. Make the change at each one, or write it as unchanged with the reason. ` + FINISH_LINE;

/** One coverage turn (suffix "-c"), through resumeWith. Only a clean LOKI_DONE reply replaces the first result: a conflict or already-done claim made here never overrides a session that finished.
 *  A coverage reply whose SITE claims name a line it did not change is re-asked once (suffix "-c2"), under the same rule. */
export async function resumeForCoverage(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult): Promise<{ session: SessionResult; iterationId: string; iterationIds: string[]; claimAbsent?: string[] }> {
  if ((ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S) return { session: firstSession, iterationId: first.iterationId, iterationIds: [] };
  const clean = (x: SessionResult): boolean => x.markers.done && !x.markers.specConflict && !x.markers.alreadyDone && x.exit === 0;
  const claims = claimCheckEnabled();
  const cap = coverageMaxTurns(), capped: SessionRunOptions = { ...first, ...(cap ? { maxTurns: cap } : {}) };
  const hints = siteHints(ctx), base = claims ? COVERAGE_CLAIM_BRIEF : COVERAGE_BRIEF, r = await resumeWith(ctx, capped, firstSession, hints ? `${base}\n\n${hints}` : base, "-c");
  if (!clean(r.session)) return { session: { ...firstSession, durationS: r.session.durationS }, iterationId: r.iterationId, iterationIds: [r.iterationId] };
  if (!claims) return { ...r, iterationIds: [r.iterationId] }; // knob off: exactly main's coverage turn
  const c = await reaskAbsentClaims(ctx, { ...capped, iterationId: r.iterationId }, r.session, "2");
  return { ...c, iterationIds: [r.iterationId, ...c.iterationIds] };
}

/** The claim re-ask shared by the coverage turn and the folded form: SITE claims in `s`'s reply that name a line byte-identical to the base get one resume
 *  (suffix `suffix` on `from.iterationId`); only a clean LOKI_DONE reply replaces `s`. No absent claim, or too little implement time, starts nothing. */
async function reaskAbsentClaims(ctx: RunContext, from: SessionRunOptions, s: SessionResult, suffix: string): Promise<{ session: SessionResult; iterationId: string; iterationIds: string[]; claimAbsent?: string[] }> {
  const absent = claimedChangeAbsent(ctx.repoDir, ctx.baseSha, siteClaims(s.summary ?? ""));
  if (!absent.length || (ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S) return { session: s, iterationId: from.iterationId, iterationIds: [], ...(absent.length ? { claimAbsent: absent } : {}) };
  const clean = (x: SessionResult): boolean => x.markers.done && !x.markers.specConflict && !x.markers.alreadyDone && x.exit === 0;
  const r2 = await resumeWith(ctx, from, s, claimAbsentBrief(absent), suffix);
  return { ...(clean(r2.session) ? r2 : { session: { ...s, durationS: r2.session.durationS }, iterationId: r2.iterationId }), iterationIds: [r2.iterationId], claimAbsent: absent };
}

/** Fold mode (coverageMode "fold") with LOKI_E10_CLAIM_CHECK on: the implement session wrote the SITE lines itself (COVERAGE_FOLD_CLAIM), so the claim check reads that
 *  reply and re-asks once (suffix "-c2", the same id the coverage turn's re-ask uses). The caller passes only a clean LOKI_DONE session with a non-empty diff. */
export async function reaskFoldedClaims(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult): Promise<{ session: SessionResult; iterationId: string; iterationIds: string[]; claimAbsent?: string[] }> {
  if (!claimCheckEnabled()) return { session: firstSession, iterationId: first.iterationId, iterationIds: [] };
  const cap = coverageMaxTurns();
  return reaskAbsentClaims(ctx, { ...first, ...(cap ? { maxTurns: cap } : {}) }, firstSession, "-c2");
}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);

// The Wall referee. An implementer SPEC_CONFLICT that cites a Wall file is only a trigger: the claim text never reaches a referee, the check is chosen by the referee from the file and the task, and a replacement is applied only when
// every mechanical validator passes AND two independent referee sessions agree with a verbatim task quote. Anything short of that restores the original byte-identical and the conflict stands exactly as before. Nothing is ever dropped.
export const REFEREE_PER_CHECK = 1, REFEREE_PER_RUN = 2; // rounds per Wall file (check id) and per run

export interface RefereeDeps {
  /** Result of running one Wall file on a tree; defaults to RealBaseTestRunner (the C1f rule lives in its classify: a whole-file import failure of a module the task creates is red). */
  runCheck?: (dir: string, ref: TestRef) => "pass" | "fail" | "not_run";
  /** A copy of the base tree to run the replacement against; null when none can be made (the replacement is then not red-on-base-proven and is refused). */
  baseTree?: (ctx: RunContext) => string | null;
  /** Takes the independent tests out of the tree and returns what puts them back: set when the builder goes on without ever seeing them (stages/fix.ts). */
  hide?: () => () => void;
}
export interface Arbitration { check: string; test: string; old_assertion: string; new_assertion: string; spec_quote: string; spec_quote_2: string; sha256: string; kind?: "legacy"; }

/** Resume: folds every recorded `wall.arbitrated` event into the restored wall output, so the receipt lists the arbitrated Wall hash and still discloses the replaced assertion. A malformed event is ignored. */
export function applyArbitrations(wall: Record<string, unknown>, events: readonly { type: string; data: Record<string, unknown> }[]): void {
  const files = wall.files as { path: string; sha256: string }[] | undefined, ro = wall.readOnlyFiles as { path: string; content: string }[] | undefined, got = [...((wall.arbitrated as Arbitration[] | undefined) ?? [])];
  for (const e of events) {
    if (e.type !== "wall.arbitrated") continue;
    const a = e.data["arbitration"] as Arbitration | undefined, path = e.data["path"], said = e.data["content"]; // the content is in the log of an older Loki only; else it is the sealed copy (wallFilesBack)
    if (!a || typeof a.sha256 !== "string" || typeof path !== "string") continue;
    const sf = files?.find((x) => x.path === path), r = ro?.find((x) => x.path === path), content = typeof said === "string" ? said : r?.content;
    if (!sf || typeof content !== "string") continue;
    const same = createHash("sha256").update(content).digest("hex") === a.sha256;
    if (!same && typeof said === "string") continue;
    if (same) {
      sf.sha256 = a.sha256;
      if (r) r.content = content;
    }
    if (!got.some((g) => g.check === a.check && g.sha256 === a.sha256)) got.push(a);
  }
  if (got.length) wall.arbitrated = got;
}

/** The Wall of a run that goes on, with the text of its tests again: the event log names them and does not hold them (engine10/fix_in_run.ts eventForLog). A test
 *  whose sealed copy is gone is left out, and the hash the seal compares then says so. */
export function wallFilesBack(runDir: string, wall: Record<string, unknown>): Record<string, unknown> {
  const ro = wall["readOnlyFiles"];
  if (!Array.isArray(ro)) return wall;
  const readOnlyFiles = (ro as { path: string; content?: string }[]).flatMap((f) => {
    if (typeof f.content === "string") return [{ ...f }];
    try { return [{ ...f, content: readFileSync(sealedWallCopy(runDir, f.path), "utf8") }]; } catch { return []; }
  });
  return { ...wall, readOnlyFiles };
}
export const defaultRunCheck = (dir: string, ref: TestRef): "pass" | "fail" | "not_run" => { const r = new RealBaseTestRunner(undefined, undefined, PROOF_RUN_ENV).run(dir, [ref]); return r.fail > 0 ? "fail" : r.pass > 0 && (r.not_run ?? 0) === 0 ? "pass" : "not_run"; };
export function defaultBaseTree(ctx: RunContext): string | null {
  const dir = mkdtempSync(join(tmpdir(), "loki-e15-base-"));
  try { const g = safeGitSpawn(ctx.repoDir, ["archive", ctx.baseSha], { maxBuffer: 512 * 1024 * 1024 }); if (g.status !== 0) throw new Error("git archive failed"); execFileSync("tar", ["-x", "-C", dir], { input: g.stdout, stdio: ["pipe", "ignore", "ignore"], env: tokenFreeEnv() });
    for (const v of [".venv", "venv"]) { const src = join(ctx.repoDir, v); if (existsSync(src) && !existsSync(join(dir, v))) symlinkSync(src, join(dir, v), "dir"); } // an untracked project interpreter is linked, not copied, so a Python Wall file can run on base (a linked env that cannot run the check still ends as not_run, and the arbitration declines)
    return dir; }
  catch { rmSync(dir, { recursive: true, force: true }); return null; }
}
const readJson = (p: string): Record<string, unknown> | null => { try { const v = JSON.parse(readFileSync(p, "utf8")); return v && typeof v === "object" ? v as Record<string, unknown> : null; } catch { return null; } };

/** One referee session in a fresh temp directory holding only task.md and the files given; the brief carries no implementer text. Returns the directory's verdict.json (and removes the directory). */
async function refereeSession(ctx: RunContext, first: SessionRunOptions, id: string, task: string, files: Record<string, string>, ask: string, keep: string[] = []): Promise<{ verdict: Record<string, unknown> | null; out: Record<string, string>; ids: string[]; durationS: number }> {
  const cwd = mkdtempSync(join(tmpdir(), "loki-e15-ref-"));
  try {
    writeFileSync(join(cwd, "task.md"), task, "utf8");
    for (const [n, c] of Object.entries(files)) writeFileSync(join(cwd, n), c, "utf8");
    const s = await ctx.sessions.run({ stage: "wall", tier: "development", model: refereeModel(ctx), role: "review", ...specificPin("review", "LOKI_E10_WALL_TIER"), iterationId: id, limitS: 120, signal: first.signal, cwd, brief: [...taskBlock(task), ask, FINISH_LINE].join("\n\n") });
    const ok = !s.killed && s.exit === 0, out: Record<string, string> = {};
    if (ok) for (const n of keep) { try { out[n] = readFileSync(join(cwd, n), "utf8"); } catch { /* absent */ } }
    return { verdict: ok ? readJson(join(cwd, "verdict.json")) : null, out, ids: [id], durationS: s.durationS };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

const REF_A = (name: string): string => [
  `${name} is a test file written before any code existed. Decide, from task.md alone, whether ONE test in it asserts something task.md contradicts.`,
  "Write verdict.json: {\"verdict\":\"keep\"} when every assertion follows from task.md; otherwise {\"verdict\":\"fix\",\"test\":\"<the exact name of the one test>\",\"spec_quote\":\"<one sentence copied verbatim from task.md that the assertion contradicts>\"}.",
  `On \"fix\", also rewrite ${name} in place: change only the body of that one test so its assertion follows from task.md. Keep the definition line, every other test, and the number of assertions at least what it was. Never delete an assertion, loosen it to a tautology, or add a test.`,
].join("\n");
const REF_B = (name: string): string => [
  `${name}.orig is a test file and ${name}.new is a proposed replacement of it. Decide, from task.md alone, whether the change is a correction that task.md requires: the old assertion contradicts task.md and the new one follows from it.`,
  "Write verdict.json: {\"agree\":true,\"spec_quote\":\"<one sentence copied verbatim from task.md that the old assertion contradicts>\"} or {\"agree\":false}. Say agree only when the old assertion is wrong per task.md and the new one is right per task.md.",
].join("\n");

/** FC-WALL-DEFECT-REPORTED-AS-SPEC-CONFLICT: an implementer conflict anchored on a Wall file goes to the referee. Returns null (conflict stands, original untouched) unless a replacement passes every validator and both referees; on apply, resumes the implementer once against the updated file.
 *  `wall` entries are updated in place; the sealed copy (check_result.ts sealedWallDir) and the sealed sha are rewritten together and re-checked. */
export async function adjudicateWallConflict(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, wall: ReadOnlyFile[], deps: RefereeDeps = {}): Promise<{ session: SessionResult; ids: string[]; defect: WallDefect } | null> {
  const reason = firstSession.markers.specConflict, rels = wall.map((f) => relative(ctx.repoDir, f.path)), a = reason ? wallAnchor(reason, rels) : null;
  if (!reason || !a) return null;
  const f = wall[rels.indexOf(a.file)]!, o = ctx.outputs(), task = (o.intake?.task as string | undefined) ?? "", name = basename(f.path), original = f.content;
  const done = ((o.wall as Record<string, unknown> | undefined)?.arbitration_rounds as string[] | undefined) ?? [];
  if (done.filter((x) => x === a.file).length >= REFEREE_PER_CHECK || done.length >= REFEREE_PER_RUN) return null;
  if (o.wall) (o.wall as Record<string, unknown>).arbitration_rounds = [...done, a.file]; // spent before any session runs: a failed referee does not buy a second try
  const sf = (o.wall?.files as { path: string; sha256: string; runner?: RunnerName }[] | undefined)?.find((x) => x.path === f.path), ids: string[] = [], runCheck = deps.runCheck ?? defaultRunCheck;
  if (!sf?.runner) return null;
  const ref: TestRef = { runner: sf.runner, path: a.file }, restore = (): void => { f.content = original; writeFileSync(f.path, original, "utf8"); };
  let base: string | null = null;
  const declined = (why: string): void => { ctx.emit("wall.arbitrated", "wall", { path: f.path, declined: why }); }; // the only non-applied outcome recorded: why a proposed correction was refused
  try {
    const A = await refereeSession(ctx, first, `${first.iterationId}-wa`, task, { [name]: original }, REF_A(name), [name]); ids.push(...A.ids);
    const next = A.out[name] ?? "", v = A.verdict, test = typeof v?.test === "string" ? v.test : "";
    if (v?.verdict !== "fix" || !next || next === original || !quoteInSpec(v.spec_quote, task)) return null;
    // validators: scope, count, vacuity
    const spans = testSpans(original);
    if (!spans.some((s) => s.name === test) || editScopeViolation(original, next, test) !== null) return null;
    const reg = changedRegion(original, next);
    if (assertionCount(next) < assertionCount(original) || assertionCount(reg.added) < assertionCount(reg.removed) || (assertionCount(reg.added) > 0 && vacuousCheck(name, reg.added) !== null) || vacuousCheck(name, next) !== null) return null; // a count that does not fall, no tautology standing in for an assertion
    // second, independent referee: sees the old and new file and the task only, never A's reasoning or quote
    const B = await refereeSession(ctx, first, `${first.iterationId}-wb`, task, { [`${name}.orig`]: original, [`${name}.new`]: next }, REF_B(name)); ids.push(...B.ids);
    if (B.verdict?.agree !== true || !quoteInSpec(B.verdict.spec_quote, task)) return null;
    // execution: the original is red on the tree, the replacement is green on the tree and red on base
    if (runCheck(ctx.repoDir, ref) !== "fail") return null; // a conflict on a check that is not failing is no conflict
    writeFileSync(f.path, next, "utf8");
    if (runCheck(ctx.repoDir, ref) !== "pass") { restore(); return null; }
    base = (deps.baseTree ?? defaultBaseTree)(ctx);
    if (!base) { restore(); declined("no copy of the base tree could be made, so red-on-base was not run"); return null; }
    mkdirSync(dirname(join(base, a.file)), { recursive: true }); writeFileSync(join(base, a.file), next, "utf8");
    const onBase = runCheck(base, ref);
    if (onBase !== "fail") { restore(); declined(onBase === "not_run" ? "the replacement could not be run on the base tree (not_run), so red-on-base is unproven" : "the replacement passes on the base tree, so it does not discriminate"); return null; }
    // apply: tree file, in-memory read-only copy, sealed sha and sealed copy together, then re-check against what the seal holds
    f.content = next; const sealedCopy = join(sealedWallDir(ctx.runDir), name);
    if (existsSync(dirname(sealedCopy))) writeFileSync(sealedCopy, next, "utf8");
    sf.sha256 = createHash("sha256").update(next).digest("hex");
    const sealedNow = existsSync(sealedCopy) ? readFileSync(sealedCopy, "utf8") : null;
    if (sealedNow !== next) { restore(); if (sealedNow !== null) writeFileSync(sealedCopy, original, "utf8"); sf.sha256 = createHash("sha256").update(original).digest("hex"); return null; }
    writeFileSync(f.path, sealedNow, "utf8");
    if (runCheck(ctx.repoDir, ref) !== "pass") { restore(); writeFileSync(sealedCopy, original, "utf8"); sf.sha256 = createHash("sha256").update(original).digest("hex"); return null; }
    const ch = changedAssertion(original, next), arb: Arbitration = { check: a.file, test, old_assertion: ch.old, new_assertion: ch.new, spec_quote: String(v.spec_quote), spec_quote_2: String(B.verdict.spec_quote), sha256: sf.sha256 };
    if (o.wall) (o.wall as Record<string, unknown>).arbitrated = [...(((o.wall as Record<string, unknown>).arbitrated as Arbitration[] | undefined) ?? []), arb];
    ctx.emit("wall.arbitrated", "wall", { path: f.path, content: next, arbitration: arb }); // durable: a resume rebuilds the Wall hash and the NOT PROVEN disclosure from this event (applyArbitrations)
    const unseen = deps.hide?.(); // the builder was never shown these tests: it goes on without them, and is not told what they say
    const rid = `${first.iterationId}-w`, brief = `${unseen ? "An independent test that contradicted the task text was corrected. Continue the task as it is written." : `The Wall test ${a.file} was corrected against the task text (test ${test}). Its tests are read-only; continue the task against the updated file.`}\n\n${FINISH_LINE}`, sid = ctx.provider === "claude" ? readSessionId(ctx.repoDir, first.iterationId) : null;
    ids.push(rid);
    let s2: SessionResult;
    try {
      s2 = await ctx.sessions.run({ ...first, iterationId: rid, brief: sid ? brief : `${first.brief}\n\n${brief}`, ...(sid ? goingBack(ctx, first, sid) : {}) });
    } finally {
      unseen?.();
    }
    const durationS = firstSession.durationS + A.durationS + B.durationS + s2.durationS;
    return { session: { ...(!s2.killed && (s2.markers.done || s2.markers.alreadyDone !== null || s2.markers.specConflict !== null) ? s2 : firstSession), durationS }, ids, defect: { file: a.file, line: a.line, reason: oneLine(reason), action: "arbitrated" } };
  } catch { try { restore(); } catch { /* best effort: the sealed sha is the guard */ } return null; }
  finally { if (base) rmSync(base, { recursive: true, force: true }); }
}

// Delivery over a Wall conflict. The Wall author never sees the code, so a conflict the implementer (or a fix round that left the tree unchanged) raises
// while only Wall files fail on a non-empty diff is a Wall defect: it never discards correct code. The failing Wall files leave the tree and the Wall,
// verify runs once more without them, and only when that verify is clean AND one of the repo's own checks (a targeted test or the full suite) ran and
// passed is the work delivered, with the files named NOT PROVEN and the verdict capped at NOT PROVEN (a verify not_proven note). A full-suite failure before
// the re-verify does not stand in the way: a Wall file that breaks its directory's build (a Go package clause, a Rust call the crate cannot compile) fails
// the whole suite, and the re-verify decides it. Anything short of that leaves the conflict standing as before (BLOCKED).
export const WALL_CONFLICT_DISCARD = "the implementer reported it conflicts with the task while the repo's own tests pass on the change: Wall defect, discarded";
export const WALL_ONLY_DISCARD = "only Loki's own acceptance test still failed after a fix round while the repo's own tests pass on the change: set aside, delivered as NOT PROVEN";
type Outs = Partial<Record<string, Record<string, unknown>>>;
/** A check that proves the repo's own tests ran green: a full-suite pass, or a test check that counted n > 0 tests. Lint, the security scan, test selection, held-out and Wall checks never count. */
export const ownTestPassed = (c: Record<string, unknown>, wall: ReadonlySet<string>): boolean => {
  const name = String(c.name ?? "");
  if (c.result !== "pass" || /^(lint:|security scan|select-tests|holdout)/.test(name) || wall.has(name.slice(name.indexOf(":") + 1))) return false;
  return name.startsWith("full suite:") || (typeof c.n === "number" && c.n > 0);
};
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
/** True when the implementer finished (LOKI_DONE), at least one fix round ran, and the only failures left are Loki's own Wall tests (no holdout
 *  failure; every other failing check, a full suite included, is harness-owned, pre-existing or known red on base) while one of the repo's own test
 *  checks passed. Loki's self-written tests never cost the user correct work: such a run is delivered as NOT PROVEN (deliverOverWallConflict).
 *  A round (verify_scope "round") stops at the failing Wall, so the repo's own tests did not run in it: there every check the last
 *  verify blocked on must have rerun (no carried group), and the own-test proof is left to the delivery re-verify, which demands it on that tree. */
export function wallOnlyAfterFix(o: Outs, repoDir: string): boolean {
  const v = o.verify;
  if (o.implement?.exit !== "done" || Number(o.fix?.round ?? 0) < 1 || !v || v.stopped_at || wallFailures(o, repoDir, true) === null) return false;
  if (typeof v.verify_scope === "string" && v.verify_scope !== "complete") return !((v.failures_grouped as { carried?: unknown }[] | undefined) ?? []).some((g) => g.carried === true);
  return ((Array.isArray(v.checks) ? v.checks : []) as Record<string, unknown>[]).some((c) => ownTestPassed(c, wallRelOf(o, repoDir)));
}
/** What the Wall says now: each failing Wall check with its sorted failing ids and first error. Equal signatures around a fix round mean the round
 *  made no progress on the Wall (machine.ts then stops fixing a Wall-only failure); a different one means the round moved it, so rounds continue. */
export function wallSignature(o: Outs, repoDir: string): string {
  const wall = wallRelOf(o, repoDir), checks = (Array.isArray(o.verify?.checks) ? o.verify.checks : []) as Record<string, unknown>[];
  return JSON.stringify(checks.filter((c) => c.result === "fail" && wall.has(String(c.name).slice(String(c.name).indexOf(":") + 1))).map((c) => [String(c.name), [...strList(c.ids)].sort(), String(c.first_error ?? "")]).sort());
}
const wallRelOf = (o: Outs, repoDir: string): Set<string> => new Set((((o.wall?.files as { path: string }[] | undefined) ?? [])).map((f) => (isAbsolute(f.path) ? relative(repoDir, f.path) : f.path)));
/** The failing Wall files when every other failing check of the last verify is harness-owned, pre-existing or known red failing the same way as on
 *  base (verify's known_red_same_error; a known-red check failing differently is fix-round input, never excused), else null. `strict` (a Wall-only
 *  failure, no conflict): a failing full suite counts too unless it is known red (its failing ids are all same-error base-red or Wall ids). The conflict path leaves the full suite out: a Wall file that breaks its directory's build fails the whole suite, and the re-verify decides it. */
function wallFailures(o: Outs, repoDir: string, strict = false): string[] | null {
  const v = o.verify, w = o.wall;
  if (!v || !w || o.plan?.out_of_repo === true || Number(v.holdout_failed ?? 0) > 0) return null;
  const wallRel = wallRelOf(o, repoDir), fileOf = (n: string): string => n.slice(n.indexOf(":") + 1), checks = (Array.isArray(v.checks) ? v.checks : []) as Record<string, unknown>[], excused = new Set([...strList(v.pre_red_checks), ...strList(v.known_red_same_error)]);
  const isWall = (c: Record<string, unknown>): boolean => wallRel.has(fileOf(String(c.name))), wallFail = checks.filter((c) => isWall(c) && c.result === "fail");
  const own = checks.filter((c) => !isWall(c) && !String(c.name).startsWith("holdout") && (strict || !String(c.name).startsWith("full suite")));
  if (!wallFail.length || own.some((c) => c.result === "fail" && c.owner !== "harness" && !excused.has(String(c.name)))) return null;
  if (!strList(v.changed_files).some((f) => !wallRel.has(f) && !f.startsWith(".loki/"))) return null; // nothing to deliver
  return [...new Set(wallFail.map((c) => fileOf(String(c.name))))];
}
/** The Wall files a conflict (or a Wall-only failure after a fix round, wallOnlyAfterFix) can be delivered over, or null when the run must stand as it is. */
export function wallConflictDefects(o: Outs, repoDir: string): string[] | null {
  const imp = o.implement, v = o.verify, fx = o.fix;
  if (imp?.exit !== "spec_conflict") return wallOnlyAfterFix(o, repoDir) ? wallFailures(o, repoDir, true) : null;
  if (!v || v.stopped_at) return null;
  if (fx?.exit === "spec_conflict" && !(typeof fx.tree_before === "string" && fx.tree_before === fx.tree_after)) return null; // the last verify must describe the tree being delivered
  return wallFailures(o, repoDir);
}
/** Sets the defective Wall files aside, re-runs verify once, and delivers (implement.exit "done", sealed NOT PROVEN) only when that verify has no failure
 *  left that the receipt would count (every failing check is pre-existing, harness-owned, or known red failing the same way as on base, promoted to
 *  pre-existing here) and one of the repo's own tests passed. A Wall-only delivery that does not succeed puts everything back (the Wall files with
 *  their mode, the Wall record, the verify the run had and its wall-failure tail) and records no discard or note; `restored` then gets the verify put
 *  back so the run's last verify event matches the receipt. A conflict that does not deliver stands as before (BLOCKED, the discarded files listed).
 *  Returns the files set aside, or null. */
export async function deliverOverWallConflict(o: Outs, repoDir: string, reverify: () => Promise<unknown>, emit: (file: string, reason: string) => void, opts: { runDir?: string; restored?: (verify: Record<string, unknown>) => void } = {}): Promise<string[] | null> {
  const files = wallConflictDefects(o, repoDir), w = o.wall, conflict = o.implement?.exit === "spec_conflict";
  if (!files || !w) return null;
  const reason = conflict ? WALL_CONFLICT_DISCARD : WALL_ONLY_DISCARD, gone = (p: string): boolean => files.includes(isAbsolute(p) ? relative(repoDir, p) : p);
  const read = (p: string): Buffer | null => { try { return readFileSync(p); } catch { return null; } }, modeOf = (p: string): number | null => { try { return statSync(p).mode & 0o7777; } catch { return null; } };
  const tailFile = opts.runDir ? withheldFile(opts.runDir, WALL_FAILURE_TAIL_FILE) : null;
  const saved = { files: w.files, readOnlyFiles: w.readOnlyFiles, verify: o.verify, bytes: files.map((f) => read(join(repoDir, f))), modes: files.map((f) => modeOf(join(repoDir, f))), tail: tailFile ? read(tailFile) : null };
  const record = (): void => { w.discarded = [...((w.discarded as unknown[] | undefined) ?? []), ...files.map((file) => ({ file, reason }))]; for (const f of files) emit(f, reason); };
  for (const f of files) rmSync(join(repoDir, f), { force: true });
  w.files = ((w.files as { path: string }[] | undefined) ?? []).filter((f) => !gone(f.path));
  w.readOnlyFiles = ((w.readOnlyFiles as { path: string }[] | undefined) ?? []).filter((f) => !gone(f.path));
  if (conflict) record();
  await reverify();
  const v = o.verify, wallLeft = wallRelOf(o, repoDir), checks = ((Array.isArray(v?.checks) ? v.checks : []) as Record<string, unknown>[]);
  // A check still failing that is red on base by every failing id AND with the same error (verify's known_red_same_error) is excused as pre-existing,
  // listed by id; any other failing check (a known-red check failing differently included) keeps the verdict down, so the delivery does not happen.
  const pre = strList(v?.pre_red_checks), same = new Set(strList(v?.known_red_same_error)), kr = strList(v?.known_red_checks).filter((n) => same.has(n) && !pre.includes(n)), excused = new Set([...pre, ...kr]);
  const delivered = !!v && !v.stopped_at && ((v.failures_grouped as unknown[] | undefined) ?? []).length === 0 && Number(v.holdout_failed ?? 0) === 0
    && checks.every((c) => c.result !== "fail" || c.owner === "harness" || excused.has(String(c.name)))
    && checks.some((c) => ownTestPassed(c, wallLeft)); // the repo's own tests (targeted or the full suite) executed and passed on the delivered tree
  if (!delivered || !v) {
    if (!conflict) {
      files.forEach((f, i) => { const b = saved.bytes[i], m = saved.modes[i]; if (b) { writeFileSync(join(repoDir, f), b); if (m !== null && m !== undefined) { try { chmodSync(join(repoDir, f), m); } catch { /* the bytes are back; a mode the FS refuses stays default */ } } } });
      if (tailFile) { try { if (saved.tail) writeFileSync(tailFile, saved.tail); else rmSync(tailFile, { force: true }); } catch { /* diagnostics only */ } }
      w.files = saved.files; w.readOnlyFiles = saved.readOnlyFiles; o.verify = saved.verify;
      if (saved.verify) opts.restored?.(saved.verify);
    }
    return null; // a conflict stands with the discarded files listed; a Wall-only failure stands with its Wall back in place
  }
  if (!conflict) record();
  v.not_proven = [...strList(v.not_proven), conflict ? `Delivered over an implementer conflict with the Wall: ${files.join(", ")} discarded as a Wall defect, so this change is proven only by the repo's own tests (${oneLine(String(o.implement?.spec_conflict_reason ?? ""))})` : `Loki's own acceptance tests still failed after a fix round: ${files.join(", ")} set aside, so this change is proven only by the repo's own tests`];
  if (kr.length) { v.pre_red_checks = [...pre, ...kr]; v.pre_red = [...strList(v.pre_red), ...checks.filter((c) => kr.includes(String(c.name))).flatMap((c) => strList(c.ids))]; }
  o.implement = { ...o.implement, exit: "done", conflict_delivered: files };
  return files;
}

// F1 LOKI_E10_RANKED_REMEDY (features/spec_ambiguity.ts rankedRemedy): one tool-less Haiku check (input capped near 4k tokens, at most 50 output tokens, thinking off) of the diff against
// the issue's first-ranked remedy, after a clean LOKI_DONE with a non-empty diff. Only a parsed MISSING starts one targeted resume ("-rr"); a failed or unparsed reply starts nothing,
// and only a clean LOKI_DONE reply replaces the first result. It fires only when intake recorded a ranked remedy.
export const REMEDY_CHECK_SYSTEM = "You check whether one code change implements one stated remedy. You have no tools. Reply with exactly one word: IMPLEMENTED or MISSING.";
const REMEDY_DIFF_CAP = 12_000;
/** T201: the CLI turns a reply longer than CLAUDE_CODE_MAX_OUTPUT_TOKENS into an error, and Haiku answers this one-word check with 6 to 700 tokens: at 50, 9 of 12 concurrent checks failed; at 256, 0 of 12. Output is billed by the tokens actually written. */
export const REMEDY_MAX_TOKENS = 256;
export const remedyCheckPrompt = (remedy: string, diff: string): string => `Loki remedy check.\nRemedy (the issue's first choice): ${remedy}\n\nDiff:\n${diff.length > REMEDY_DIFF_CAP ? `${diff.slice(0, REMEDY_DIFF_CAP)}\n[... truncated]` : diff}`;
/** The verdict of one reply. The first verdict word decides, after markdown and punctuation are stripped: MISSING, NOT IMPLEMENTED, NOT PRESENT, ABSENT or NO give
 *  "missing"; IMPLEMENTED, PRESENT or YES give "implemented". A reply with no verdict word, or with both verdicts on its first line (MISSING or IMPLEMENTED), is null and starts
 *  no resume. Shapes seen or expected from Haiku: "MISSING", "**MISSING**", "Missing.", "MISSING: the diff keeps the bare name", "Answer: IMPLEMENTED", "NOT IMPLEMENTED". */
export const parseRemedyCheck = (text: string | null): "missing" | "implemented" | null => {
  const first = (text ?? "").split("\n").map((l) => l.replace(/[*_`#>"'.,:;!()[\]]+/g, " ").trim().toUpperCase()).find((l) => l !== "") ?? "";
  const miss = /\b(?:MISSING|NOT\s+IMPLEMENTED|NOT\s+PRESENT|ABSENT)\b/.test(first) || /^(?:ANSWER\s+|VERDICT\s+)?NO\b/.test(first), impl = /\b(?:IMPLEMENTED|PRESENT)\b/.test(first.replace(/\bNOT\s+(?:IMPLEMENTED|PRESENT)\b/g, " ")) || /^(?:ANSWER\s+|VERDICT\s+)?YES\b/.test(first);
  return miss && !impl ? "missing" : impl && !miss ? "implemented" : null;
};
export const remedyResumeBrief = (remedy: string): string => `The issue's first-choice remedy is not in your change: "${remedy}". Implement that remedy now, keep any other fix only on top of it, run the targeted tests, then finish. ` + FINISH_LINE;
let remedyCallOverride: ((system: string, prompt: string) => Promise<{ text: string | null; usd: number | null; outcome: string }>) | null = null;
/** TEST SEAM: replace the remedy check call. Production code must never call this. */
export function __setRemedyCheckForTests(c: typeof remedyCallOverride): void { remedyCallOverride = c; }
/** check: "unparsed" when an answer arrived without a verdict, "failed" when no answer arrived (call: the call outcome, retries already done by the shared tool-less path). */
export interface RemedyRecord { check: "implemented" | "missing" | "unparsed" | "failed"; usd: number | null; resumed: boolean; call?: string }
export async function resumeForRemedy(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, remedy: string, diff: string, env: NodeJS.ProcessEnv = process.env): Promise<{ session: SessionResult; iterationIds: string[]; record: RemedyRecord }> {
  const call = remedyCallOverride ?? ((s: string, p: string) => consultCallFor(env.LOKI_E10_RANKED_REMEDY_MODEL || roleModel("helper", env) || resolveClaudeModel("haiku"), join(ctx.repoDir, ".loki"), env, 60_000, { maxTokens: REMEDY_MAX_TOKENS, thinking: "off", role: "helper" })(s, p, "ranked-remedy-check"));
  // T201: the shared tool-less path (runner/sdk_invoker.ts) retries only transient failures, with backoff; a reply over the output cap comes back truncated (no text).
  let r: { text: string | null; usd: number | null; outcome: string };
  try { r = await call(REMEDY_CHECK_SYSTEM, remedyCheckPrompt(remedy, diff)); } catch { r = { text: null, usd: null, outcome: "transport" }; }
  const verdict = parseRemedyCheck(r.text), record: RemedyRecord = { check: verdict ?? (r.text === null ? "failed" : "unparsed"), usd: r.usd, resumed: false, call: r.outcome };
  if (verdict !== "missing" || (ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S) return { session: firstSession, iterationIds: [], record };
  const clean = (x: SessionResult): boolean => x.markers.done && !x.markers.specConflict && !x.markers.alreadyDone && x.exit === 0;
  const s = await resumeWith(ctx, first, firstSession, remedyResumeBrief(remedy), "-rr");
  return { session: clean(s.session) ? s.session : { ...firstSession, durationS: s.session.durationS }, iterationIds: [s.iterationId], record: { ...record, resumed: true } };
}

/** F3 LOKI_E10_PRECEDENCE_CHECK (util/edit_shape.ts precedenceBrief): after a clean LOKI_DONE with a non-empty diff, a widened check whose function still holds other type or
 *  value checks gets one follow-up resume ("-pr") naming each of those inputs. Nothing fires (no session, $0) without such a site; only a clean LOKI_DONE replaces the first result. */
export async function resumeForPrecedence(ctx: RunContext, first: SessionRunOptions, firstSession: SessionResult, env: NodeJS.ProcessEnv = process.env): Promise<{ session: SessionResult; iterationIds: string[]; sites: number }> {
  const none = { session: firstSession, iterationIds: [] as string[], sites: 0 };
  if (!precedenceCheckEnabled(env) || (ctx.implementLeftS?.() ?? Infinity) < RESUME_MIN_LEFT_S) return none;
  let brief: string | null = null, n = 0;
  try {
    const g = safeGitSpawn(ctx.repoDir, ["diff", "-U0", ctx.baseSha, "--", ".", ":(exclude).loki", ":(exclude).loki/**"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (g.status !== 0 || !g.stdout) return none;
    const sameDir = (p: string): string[] => { try { const d = dirname(p); return readdirSync(join(ctx.repoDir, d)).slice(0, 60).map((f) => (d === "." ? f : `${d}/${f}`)); } catch { return []; } }; // class declarations beside the edited file (the ancestor check)
    const sites = editShapeSites(g.stdout, (p) => { try { return readFileSync(join(ctx.repoDir, p), "utf8"); } catch { return null; } }, { packageFiles: sameDir }).filter((x) => x.rule === "precedence" && x.others?.length);
    n = sites.length; brief = precedenceBrief(sites);
  } catch { return none; }
  if (!brief) return none;
  const clean = (x: SessionResult): boolean => x.markers.done && !x.markers.specConflict && !x.markers.alreadyDone && x.exit === 0;
  const r = await resumeWith(ctx, first, firstSession, `${brief}\n\n${FINISH_LINE}`, "-pr");
  return { session: clean(r.session) ? r.session : { ...firstSession, durationS: r.session.durationS }, iterationIds: [r.iterationId], sites: n };
}
