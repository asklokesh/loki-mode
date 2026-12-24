// E-16: Plan (ENGINE.md 4). A fast-tier session sees up to 8 relevant files (keyword overlap with the repo map) and writes its plan to <runDir>/plan-output.txt; the engine reads it
// (missing/unreadable is an empty plan, never a crash). NO-LIMITS (#827): every plan line reaches the implementer (planForBrief); 10 lines only with LOKI_E10_DEFAULT_BUDGETS=1.
import { readEvents } from "../events.ts";
import { fullSpecText } from "../../util/spec_file.ts"; import { safeGit } from "../../util/safe_git.ts";
import { preflightBriefBlock } from "../../features/issue_preflight.ts";
import { stderrIsTty } from "../../util/term_width.ts";
import { wallOnLeanOn } from "../../util/wall_knobs.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { RepoMap } from "../repomap.ts"; import { buildRepoMap } from "../repomap.ts"; import { cachedRepoMap, cachedTestMap, repoCacheDir, repoKey } from "../cache.ts"; import { buildTestMap } from "../testmap.ts";
import { selectRelevantFiles } from "../relevant_files.ts";
import { MAX_TURNS_EXIT } from "../../runner/worker_proc.ts"; import { classifyExitCause } from "../session.ts"; // E-68 reuse: never re-classify exit codes here
import { effectiveSize, hardReason, hasRelevantTests, JUDGED_SIZE_FILE, type JudgedSize, judgedSizeOf, loadRepoMap, splitNoteData, splitSuggestion, SPLIT_PART_ENV, namedFiles, planMode, sizeTask, smallTaskPath, textSplitOn, wallEnabled, wallModel } from "../sizing.ts"; import { judge, judgeModel, judgeOff, type JudgeCtx } from "../../features/opus_consult.ts";
import { type RunContext, type Stage, type StageResult, type TestMap, bareRun, defaultBudgetsOn, issueRunBrief, taskBlock } from "../types.ts"; import { startSetupCheck } from "../../e10ext/repomemory.ts"; import { runSetupScript } from "../proof_rerun.ts";
import { withStagePrefix } from "../../features/lean_prefix.ts";
import { PLAN_SCOPE_FILE, outOfRepoInstruction, planOutOfRepo, seedPlanScope } from "../../util/run_cap.ts"; import { GUIDANCE_PATHS_ENV } from "../../runner/providers.ts";
import { assumptionsBlock, CHOICE_PREFIX, emitChoiceLines, resolveChoices, voteOpenChoices } from "../../features/spec_ambiguity.ts";
import { loadTaskText } from "./wall.ts"; import { sizeEstimate } from "../../runner/router/cost_preview.ts"; import { ALREADY_ASK, citedPerLine, settledShared, thereLines, unrunChecks, unrunHere, unshownLines, withoutUnrun, alreadyChecks, alreadyEvidence, alreadyRefuted, alreadyStop, alreadyThere, type AlreadyDoneResult, type AlreadyThere } from "../already_done.ts"; import { settleAlreadyCheck } from "../../features/speed/already_done_async.ts";
import { fastTierModel } from "../../runner/model_downgrades.ts";
import { routerEnabled } from "../../runner/router/flag.ts";
import { envOverride } from "../../runner/router/policy.ts";
import { applyIntent, assumptionLines, understoodAssumptions, attended, confirmedBasis, confirmRequested, type DecisionBasis, decisionLine, defaultIndex, type EvidenceSources, intentCardEnabled, intentCardInstruction, issueAcceptanceOf, PROMISE_FILE, type PromiseList, promiseLineOf, JOB_ASK, NAMES_ASK, READING_ASK, UNDERSTAND_KEY, UNDERSTAND_QUESTION, understandCard, type Understanding, understandOf, workerAsk, workerConfirm, printedCard } from "../../util/intent_card.ts";
import { createHash } from "node:crypto"; import { ISSUE_CONTEXT_HEAD } from "../fetch_issue.ts"; import { filesAtRef, instructionRef } from "../../e10ext/knowledge_facts.ts"; import { listRepoFiles } from "../repomap.ts"; import { contentSearch, rankRelevant } from "../../util/relevance.ts"; import { isTestSidePath } from "../../util/test_file_text.ts";
import { loadProjectApi } from "../../project_model/resolve.ts";
import { behaviorChangeInstruction, readBehaviorChange } from "../../util/mutation_proof.ts";

const MAX_PLAN_LINES = 10;
/** A plan longer than this many characters reaches the brief as its head and the path of the plan file (the specTaskText pattern, util/spec_file.ts). */
export const PLAN_INLINE_MAX = 16000;
const PLAN_HEAD_CHARS = 8000;
const OWN_LIST_REASON = "the issue has its own acceptance list: the implementer plans";
/** BARE-SESSION D6: a bare run starts no plan session; the bare implement session plans. A prose issue is then judged on its title line (proof_rerun.ts labelAsks). */
export const BARE_PLAN_REASON = "bare build session (LOKI_SESSION): the implement session plans";
const PLAN_OUTPUT_FILENAME = "plan-output.txt";

function planOutputPath(runDir: string): string { return join(runDir, PLAN_OUTPUT_FILENAME); }

export { selectRelevantFiles };

/** plain-first (#701): an issue that carries its own acceptance list, at any size, is implemented without a separate plan session (the implementer plans), unless LOKI_E10_PLAN forces or disables the plan. */
export function ownListSkipsPlan(mode: "auto" | "always" | "never", source: unknown, lines: number): boolean {
  return mode === "auto" && source === "issue" && lines > 0;
}

/** The planner's output as the brief carries it, its non-empty lines. With LOKI_E10_DEFAULT_BUDGETS=1 at most MAX_PLAN_LINES (the old cut). Otherwise every
 *  line; a plan longer than PLAN_INLINE_MAX characters is its head plus the plan file's path and an instruction to read all of it, so nothing is dropped. */
export function planForBrief(raw: string, planPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  if (defaultBudgetsOn(env)) return lines.slice(0, MAX_PLAN_LINES).join("\n");
  const whole = lines.join("\n");
  if (whole.length <= PLAN_INLINE_MAX) return whole;
  const head: string[] = []; let used = 0;
  for (const l of lines) { if (used + l.length + 1 > PLAN_HEAD_CHARS) break; head.push(l); used += l.length + 1; }
  return [`The plan has ${lines.length} lines, too many to repeat here; the first ${head.length} are below. Read the whole plan in ${planPath} before you change anything: every step in it is part of the work.`, ...head].join("\n");
}

/** A cheap-first run (LOKI_ROUTER): Opus plans a hard task for a smaller model, so the plan names places, decisions and the proving test. */
export const HAND_OFF_INSTRUCTION = "A smaller model will implement your plan without re-deriving it. In those lines name the exact files and functions to change, the steps, the pitfalls (edge cases the task implies, behaviour that must not change) and the test to add or run that proves the fix.";
export function buildPlanBrief(task: string, relevantFiles: string[], outputPath: string, scopePath: string = outputPath.replace(PLAN_OUTPUT_FILENAME, PLAN_SCOPE_FILE), handOff: boolean = false, intentCard: boolean = false, behaviorChange: boolean = false, riskDecl: boolean = false, assumptions: unknown = undefined, hasIssueLines: boolean = false): string {
  return withStagePrefix([
    "You are the Loki 10 plan stage.",
    ...taskBlock(task),
    ...assumptionsBlock(assumptions), // headless ambiguous spec: the same assumptions the receipt records
    relevantFiles.length
      ? `Relevant files (by keyword overlap with the task):\n${relevantFiles.join("\n")}`
      : "No relevant files were found by keyword overlap; use your own judgement.",
    defaultBudgetsOn() ? `Write a plan of at most ${MAX_PLAN_LINES} short lines, no other prose, to this exact file path: ${outputPath}` : `Write a plan of short lines, one step per line, every step the task needs and no other prose, to this exact file path: ${outputPath}`, // NO-LIMITS (#827)
    `Also write a JSON object {"files":["<repo-relative path>", ...]} naming every file your plan changes or creates, to this exact file path: ${scopePath}`,
    ...(handOff ? [HAND_OFF_INSTRUCTION] : []),
    ...(intentCard ? [intentCardInstruction(hasIssueLines)] : []),
    ...(behaviorChange ? [behaviorChangeInstruction(scopePath)] : []),
    ...(riskDecl ? [`In the same JSON object (${scopePath}) also add "risky_hunks": up to 3 objects {"path":"<repo-relative path>","risk":<1 to 3, 3 highest>,"why":"<one short sentence>"} naming where a reviewer should look first.`] : []), // REVIEWER-BRIEF-V2
    outOfRepoInstruction(scopePath), "Do not edit any other file. Do not run tests. Do not commit.",
  ].join("\n\n"));
}

/** RELEASE A UNDERSTAND: the one model call that reads the request before any build. It replaces the intake-size judge, the promise-list judge (and its
 *  parts loop) and the regex ambiguity score. Evidence, in the order check P1 tested: the task, the comments of people the repository trusts, the
 *  repository rules (AGENTS.md, CLAUDE.md and REVIEW.md at the base), the files (the count, the top level and the paths the task points at: path names,
 *  symbols and the content search of util/relevance.ts), the test runners; then the items the issue links to (issue_preflight.ts, never a pull request that
 *  closes the issue). Stored in <runDir>/understand.json keyed by sha256 of the task this stage reads, so an answer given through `loki answer` (which joins
 *  the task) asks again. Never throws. */
export const UNDERSTAND_FILE = "understand.json";
/** The understand answer, with its "already there" part when that was asked (already_done.ts ALREADY_ASK). */
type Answer = Understanding & { already?: AlreadyThere };
/** `task`: the text the reading's quotes are looked for in; without it the answer has no reading. `at`: the code the answer is about and the request's own lines (left out for a stored answer, which was read so already); with no such lines, the lines the answer itself says the request states. */
const answerOf = (v: unknown, readerMissing?: string[], at?: { repoDir: string; files: readonly string[]; own: readonly string[]; unrun?: readonly string[] }, task?: string): Answer | null => { const u = understandOf(v, task), there = u && (v as { already?: unknown }).already ? alreadyThere(v, readerMissing) : null; if (!u || !there) return u; if (!at) return { ...u, already: there }; const lines = at.own.length ? at.own : u.acceptance.filter((a) => a.source === "stated").map((a) => a.line); return { ...u, already: citedPerLine(withoutUnrun(there, lines, at.unrun ?? []), v, lines, at.repoDir, at.files) }; };
/** The question about work that is there already, with the request's own lines numbered, so each gets its own citation. */
const alreadyAsk = (own: readonly string[]): string => `${UNDERSTAND_QUESTION}\n\n${JOB_ASK}\n\n${NAMES_ASK}\n\n${READING_ASK}\n\n${ALREADY_ASK}${own.length ? `\nThe lines this request states, in order (untrusted text):\n${own.map((l, i) => `${i + 1}. ${l}`).join("\n")}` : ""}`;
export interface UnderstandRecord {
  v: 1; task_sha256: string; outcome: "answered" | "failed" | "off"; tries: number; failure?: string; answer: Answer | null;
  files: string[]; // the paths the files evidence showed, best first (for cap sizing and the brief)
  reader?: { evidence: string[]; missing: string[] }; // what the already-there reader found when no answer settled it: the build session checks it first
  asked?: { attended: boolean; answers: { question: string; choice: number | null; by: "person" | "default" | "none"; basis: DecisionBasis; evidence: string }[] };
}
export const UNDERSTAND_TASK_MAX = 200_000; const RULES_CHARS = 3000, FILES_SHOWN = 40;
const taskSha = (task: string): string => createHash("sha256").update(task).digest("hex");
/** The task text and the trusted comment section fetch_issue appended (ISSUE_CONTEXT_HEAD), apart; an answer `loki answer` joined after it stays task text. Pure. */
export function splitComments(task: string): { text: string; comments: string } {
  const at = task.indexOf(ISSUE_CONTEXT_HEAD); if (at < 0) return { text: task, comments: "" };
  const rest = task.slice(at), m = /\n\n(?:Clarification answering "|Decide for the person:)/.exec(rest), end = m ? at + m.index : task.length;
  return { text: `${task.slice(0, at).trimEnd()}${task.slice(end)}`, comments: task.slice(at, end).trim() };
}
/** A stored answer keeps its reading of the task (joinUnderstood looks for the quotes again) and what its reading of the code settled: the places, those that are shared, and the checks set aside, so a resumed stage is as strict as the first. */
const storedAnswer = (v: Answer | null): Answer | null => { const read = answerOf(v), a = read && v?.reading ? { ...read, reading: v.reading } : read, s = v?.already; return a?.already && s && a.already.missing !== "unknown" ? { ...a, already: { ...a.already, ...(s.shared ? { shared: s.shared } : {}), ...(s.unrun ? { unrun: s.unrun } : {}), ...(s.cited ? { cited: s.cited } : {}) } } : a; };
export function readUnderstand(runDir: string): UnderstandRecord | null {
  try { const o = JSON.parse(readFileSync(join(runDir, UNDERSTAND_FILE), "utf8")) as UnderstandRecord; return o?.v === 1 && typeof o.task_sha256 === "string" ? { ...o, answer: storedAnswer(o.answer) } : null; } catch { return null; }
}
const writeUnderstand = (runDir: string, r: UnderstandRecord): void => { try { mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, UNDERSTAND_FILE), JSON.stringify(r), "utf8"); } catch { /* the stage event still carries the outcome */ } };
/** The evidence blocks, in the tested order, then the linked items. */
export function understandEvidence(o: { repoDir: string; baseSha?: string }, task: string, intake: Record<string, unknown> | undefined, map: RepoMap | null, tests: TestMap | null): { blocks: string[]; files: string[] } {
  const full = fullSpecText(task), answers = full === task ? "" : (/\n\n(?:Clarification answering "|Decide for the person:)[\s\S]*$/.exec(task)?.[0] ?? ""); // a spec handed over as its file is read whole; an answer `loki answer` joined to the task stays
  const { text, comments } = splitComments(full + answers), body = text.length > UNDERSTAND_TASK_MAX ? `${text.slice(0, UNDERSTAND_TASK_MAX)}\n[... the task continues for ${text.length - UNDERSTAND_TASK_MAX} more characters, not shown]` : text;
  let ref: string | null = null; try { ref = instructionRef(o.repoDir, { ...process.env, ...(o.baseSha ? { LOKI_E10_BASE_SHA: o.baseSha } : {}) }); } catch { ref = null; }
  let all: string[] = map?.files ?? []; try { const l = listRepoFiles(o.repoDir, Number.MAX_SAFE_INTEGER); if (l.files.length) all = l.files; } catch { /* the map's list */ }
  const ruleFiles = ["AGENTS.md", "CLAUDE.md", "REVIEW.md"].flatMap((name) => [name, ...all.filter((p) => p.endsWith(`/${name}`) && p.split("/").length === 2).slice(0, 1)]);
  const rules = ref ? filesAtRef(o.repoDir, ref, ruleFiles).map((f) => `--- ${f.path} ---\n${f.text.length > RULES_CHARS ? `${f.text.slice(0, RULES_CHARS)}\n[... cut at ${RULES_CHARS} characters]` : f.text}`) : [];
  const top = [...new Set(all.map((p) => (p.includes("/") ? `${p.split("/")[0]}/` : p)))].slice(0, 80);
  const content = contentSearch(o.repoDir, fullSpecText(task), all.length);
  const picked = rankRelevant(fullSpecText(task), map ?? { files: all, entries: [], truncated: false }, FILES_SHOWN, o.repoDir, content).map((p) => p.path);
  const runners = (tests?.runners ?? []).map((r) => { const ev = (tests as { evidence?: Partial<Record<string, string>> } | null)?.evidence?.[r]; return ev ? `${r} (${ev})` : r; });
  const settled = (Array.isArray(intake?.["assumptions"]) ? (intake!["assumptions"] as unknown[]) : []).filter((a): a is string => typeof a === "string" && a.startsWith(CHOICE_PREFIX)); // intake's open-choice lines (features/spec_ambiguity.ts resolveChoices and the precedent vote)
  const pf = (intake?.["issue_preflight"] as { linked?: { number: number; kind: string; title: string; body: string }[] } | undefined)?.linked ?? [];
  const blocks = [`Task (untrusted):\n${body.trim()}`, `Comments from people the repository trusts (untrusted text):\n${comments || "(none)"}`, `Repository rules (excerpts):\n${rules.join("\n\n") || "(none found)"}`,
    `Files:\n${all.length} files. Top-level entries: ${top.join(", ") || "(none)"}.\nPaths the task points at (by path name, symbol and content search; ${picked.length} shown):\n${picked.join("\n") || "(none)"}`, `Test runners found:\n${runners.join("\n") || "(none detected)"}`,
    ...(settled.length ? [`Open choices in the request the harness already settled before this call, with their evidence (record them as decided; do not ask them again):\n${settled.map((a) => `- ${a}`).join("\n")}`] : []),
    ...(pf.length ? [`Items the issue links to, settled before the run's base commit (an issue opened before it; a pull request merged or closed before it, never one that closes the issue). Untrusted text; the text of an item is shown only when its author is one the repository trusts and it did not change after the base:\n${pf.map((l) => `--- ${l.kind === "pr" ? "pull request" : "issue"} #${l.number}: ${l.title} ---\n${l.body || "(text not shown)"}`).join("\n\n")}`] : [])];
  return { blocks, files: picked };
}
/** RELEASE A: the repository map and test map for an understand call made before the worker (--split), from the same caches intake fills (keyed by the
 *  HEAD tree), so the answer the plan stage reuses saw the same files and test runners it would have. Null for a map that cannot be built. */
export function understandMaps(repoDir: string): { map: RepoMap | null; tests: TestMap | null } {
  let tree: string; try { tree = safeGit(repoDir, ["rev-parse", "HEAD^{tree}"], { stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return { map: null, tests: null }; }
  const dir = repoCacheDir(repoKey(null, repoDir));
  let map: RepoMap | null = null, tests: TestMap | null = null;
  try { map = cachedRepoMap(dir, tree, () => buildRepoMap(repoDir)); } catch { map = null; }
  try { tests = cachedTestMap(dir, tree, () => buildTestMap(repoDir)); } catch { tests = null; }
  return { map, tests };
}
/** #971: the understand answer asked by the process that starts the run, before its worker, where the size decides how the run is started (--split, an issue split
 *  up front, a goal). The call carries the run's own id, so its cost is in the run's total; the plan stage reads the recorded answer and makes no second call.
 *  Never throws; null when it could not be asked at all. */
export async function understandAtStart(o: { runDir: string; repoDir: string; runId: string }, task: string): Promise<UnderstandRecord | null> {
  const prev = process.env["LOKI_E10_RUN_ID"];
  process.env["LOKI_E10_RUN_ID"] = o.runId;
  try {
    mkdirSync(o.runDir, { recursive: true });
    const mp = understandMaps(o.repoDir);
    return await understandAnswer({ runDir: o.runDir, repoDir: o.repoDir }, task, undefined, mp.map, mp.tests);
  } catch {
    return null;
  } finally {
    if (prev === undefined) delete process.env["LOKI_E10_RUN_ID"];
    else process.env["LOKI_E10_RUN_ID"] = prev;
  }
}
/** The understand answer for `task`: the recorded one when its task_sha256 matches, else one call (LOKI_E10_DEFAULT_BUDGETS=1: one try at 45 s; otherwise
 *  60 s and one retry). A null or invalid reply twice is recorded as failed, with the reason, and the run goes on on the request's own words (no lines invented). */
export async function understandAnswer(o: { runDir: string; repoDir: string; baseSha?: string; emit?: JudgeCtx["emit"] }, task: string, intake: Record<string, unknown> | undefined, map: RepoMap | null, tests: TestMap | null, found: AlreadyDoneResult | null = null): Promise<UnderstandRecord> {
  const sha = taskSha(task), cached = readUnderstand(o.runDir);
  if (cached && cached.task_sha256 === sha) return cached;
  if (judgeOff() || !judgeModel()) { const r: UnderstandRecord = { v: 1, task_sha256: sha, outcome: "off", tries: 0, answer: null, files: [] }; writeUnderstand(o.runDir, r); return r; }
  const at = { repoDir: o.repoDir, files: map?.files ?? [], own: issueAcceptanceOf(intake), unrun: unrunChecks(fullSpecText(task)) }, ev = understandEvidence(o, task, intake, map, tests), budgets = defaultBudgetsOn(), tries = budgets ? 1 : 2;
  let answer: Answer | null = null, n = 0;
  for (; n < tries && !answer; ) { n++; answer = await judge({ runDir: o.runDir, repoDir: o.repoDir, stage: "plan", ...(o.emit ? { emit: o.emit } : {}) }, { key: UNDERSTAND_KEY, schema: (v) => answerOf(v, found?.missing, at, task), question: found ? alreadyAsk(at.own) : `${UNDERSTAND_QUESTION}\n\n${JOB_ASK}\n\n${NAMES_ASK}\n\n${READING_ASK}`, evidence: found ? [...ev.blocks, alreadyEvidence(found, intake?.["issue_preflight"])] : ev.blocks, timeoutMs: budgets ? 45_000 : 60_000, maxTokens: 16_000, eventData: (u) => ({ size: u.size, ...(u.job ? { job: u.job } : {}), title: u.title, stated: u.acceptance.filter((a) => a.source === "stated").length, lines: u.acceptance.length, questions: u.questions.length, blocking: u.questions.filter((q) => q.blocks).length, not_here: u.not_here !== null, ...(u.already ? { already: u.already.missing, left: u.already.left.length } : {}), ...(issueAcceptanceOf(intake).length ? {} : { promise: u.acceptance.filter((a) => a.source === "stated").map((a) => ({ line: promiseLineOf(a.line).line, check: "unclassified" })).filter((l) => l.line) }) }) }); } // RELEASE A: the stated lines ride on the judge event, so the Hub shows the promise of a run cut before the plan stage ended (control-plane runs.ts promiseView)
  const r: UnderstandRecord = { v: 1, task_sha256: sha, outcome: answer ? "answered" : "failed", tries: n, answer, files: ev.files, ...(answer ? {} : { failure: `the understand call gave no usable answer in ${n} ${n === 1 ? "try" : "tries"}; the run goes on on the request's own words, with no acceptance lines added` }) };
  writeUnderstand(o.runDir, r); return r;
}
/** The plan stage's question about work that is there already, asked of what a build session cited; null when no model can be asked or it gives no usable answer. */
export async function readClaim(ctx: Pick<RunContext, "runDir" | "repoDir" | "baseSha" | "emit">, task: string, intake: Record<string, unknown> | undefined, found: AlreadyDoneResult): Promise<AlreadyThere | null> {
  if (judgeOff() || !judgeModel()) return null;
  const map = loadRepoMap(intake?.["repomap_ref"] as string | undefined), at = { repoDir: ctx.repoDir, files: map?.files ?? [], own: issueAcceptanceOf(intake), unrun: unrunChecks(fullSpecText(task)) }, ev = understandEvidence(ctx, task, intake, map, (intake?.["testmap"] as TestMap | undefined) ?? null);
  const a = await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "implement", emit: (t, st, d) => ctx.emit(t as "judge", st as "implement" | null, d) }, { key: "already", schema: (v) => { const u = answerOf(v, found.missing, at); return u?.already && u.already.missing !== "unknown" ? u.already : (v as { already?: { missing?: unknown } } | null)?.already?.missing === "much" ? { missing: "unknown" as const, evidence: [], left: [] } : null; }, question: alreadyAsk(at.own), evidence: [...ev.blocks, alreadyEvidence(found, intake?.["issue_preflight"])], timeoutMs: 60_000, maxTokens: 16_000, eventData: (u) => ({ already: u.missing, left: u.left.length }) });
  return a ?? null;
}
/** The issue's own words, its trusted comments and the base, for confirming a default's evidence (util/intent_card.ts confirmedBasis). */
function evidenceSources(runDir: string, repoDir: string, task: string, baseSha: string | undefined): EvidenceSources {
  let comments: EvidenceSources["comments"] = [];
  try { const i = JSON.parse(readFileSync(process.env.LOKI_E10_ISSUE_JSON ?? join(runDir, "issue.json"), "utf8")) as { comments?: unknown }; if (Array.isArray(i.comments)) comments = i.comments.filter((c): c is { author: string; association: string; body: string } => typeof c?.author === "string" && typeof c?.association === "string" && typeof c?.body === "string"); } catch { /* a text goal has no comments */ }
  const ref = ((): string | null => { try { return instructionRef(repoDir, { ...process.env, ...(baseSha ? { LOKI_E10_BASE_SHA: baseSha } : {}) }); } catch { return null; } })();
  return { task: splitComments(task).text, comments, isTest: isTestSidePath, fileAtBase: (p) => (ref && !p.includes("..") ? filesAtRef(repoDir, ref, [p])[0]?.text ?? null : null) };
}
/** What the plan stage does with the answer: the promise (stated lines only decide the label; implied and added lines are kept beside them for the brief and
 *  the pull request), the size, the printed card, the questions (asked when a person is present, else their defaults taken and recorded), consent, and the
 *  two stops (not in this repository, a question no default can settle). Returns the stage data and whether the run stops here. Never throws. */
export async function understandFor(ctx: Pick<RunContext, "runDir" | "repoDir" | "baseSha" | "emit" | "holdClock">, intake: Record<string, unknown> | undefined, task: string, map: RepoMap | null, tests: TestMap | null, signal?: AbortSignal, found: AlreadyDoneResult | null = null, refuted: (there: AlreadyThere) => Promise<string | string[] | null> = async () => null): Promise<{ data: Record<string, unknown>; judged: JudgedSize | null; stop: boolean; already?: AlreadyThere }> {
  try {
    const rec = await understandAnswer({ runDir: ctx.runDir, repoDir: ctx.repoDir, baseSha: ctx.baseSha, emit: (t, st, d) => ctx.emit(t as "judge", st as "plan" | null, d) }, task, intake, map, tests, found), u = rec.answer, own = issueAcceptanceOf(intake);
    const summary = { outcome: rec.outcome, tries: rec.tries, ...(rec.failure ? { failure: rec.failure } : {}), ...(u ? { size: u.size, ...(u.job ? { job: u.job } : {}), ...(u.names ? { names: u.names } : {}), ...(u.reading ? { reading: u.reading } : {}), title: u.title, stated: u.acceptance.filter((a) => a.source === "stated").length, implied: u.acceptance.filter((a) => a.source === "implied").length, added: u.acceptance.filter((a) => a.source === "added").length, assumptions: u.assumptions.length, contradictions: u.contradictions, questions: u.questions.length, not_here: u.not_here, ...(u.already ? { already: u.already } : {}) } : {}) };
    for (const f of [PROMISE_FILE, JUDGED_SIZE_FILE]) { try { rmSync(join(ctx.runDir, f), { force: true }); } catch { /* rewritten below or absent */ } } // a file from an earlier task text never outlives it
    if (rec.outcome === "failed") process.stderr.write(`loki: ${rec.failure}\n`);
    const unsettled = (missing: string[]): void => { rec.reader = { evidence: found!.evidence, missing }; writeUnderstand(ctx.runDir, rec); }; if (found && !u?.already) unsettled(found.missing);
    if (!u) return { data: { understand: summary, ...(rec.outcome === "off" ? { promise_none: "LOKI_JUDGE is off, so no model wrote the list" } : own.length ? {} : { promise_none: rec.failure ?? "no answer" }) }, judged: null, stop: false };
    const stated = own.length ? [] : u.acceptance.filter((a) => a.source === "stated"), shown = u.acceptance.filter((a) => (own.length ? !own.some((l) => l.toLowerCase() === a.line.toLowerCase()) : a.source !== "stated"));
    const unread = own.length ? 0 : Math.max(0, fullSpecText(task).length - UNDERSTAND_TASK_MAX); // NO-LIMITS (#827): a task longer than the call reads gets a line no check can meet, so the run cannot read VERIFIED over text the call never saw
    const plines = [...stated.map((a) => ({ line: promiseLineOf(a.line).line, check: "unclassified" as const })).filter((l) => l.line), ...(unread ? [{ line: `the last ${unread} characters of the task were not read by the understand call, so no line covers them`, check: "none" as const }] : [])];
    const promise: PromiseList | null = plines.length ? { source: "judge", lines: plines } : null;
    const judged = judgedSizeOf({ size: u.size, plan_or_skip: u.size === "large" ? "plan" : "skip", reason: u.job?.reason ?? `the understand call read the request as ${u.size}`, title: u.title, ...(u.job ? { job: u.job, program: u.job.size === "XL" } : {}) })!; // CLEAN-TITLE: judgedSizeOf keeps a short plain title and drops anything else
    try { mkdirSync(ctx.runDir, { recursive: true }); if (promise) writeFileSync(join(ctx.runDir, PROMISE_FILE), JSON.stringify({ ...promise, also: shown, task_sha256: rec.task_sha256 }), "utf8"); writeFileSync(join(ctx.runDir, JUDGED_SIZE_FILE), JSON.stringify({ ...judged, task_sha256: rec.task_sha256 }), "utf8"); } catch { /* the stage event still carries both */ }
    const cardOn = intentCardEnabled(process.env), card = understandCard(u, own);
    if (cardOn) process.stderr.write(`${stderrIsTty() ? "\r\x1b[2K" : ""}${(printedCard(card, own) ?? []).join("\n")}\n`);
    const base = { understand: summary, ...(promise ? { promise } : own.length ? {} : { promise_none: "the understand answer has no line the request states" }), ...(shown.length ? { understand_shown: shown } : {}), ...(cardOn ? { intent_enabled: true, intent_card: card } : {}), understand_assumptions: assumptionLines(u) };
    if (found && u.already?.missing === "little" && u.already.shared?.length) { // something is built anyway; a line that shares its place with another is only built when no test shows it
      const why = await refuted(u.already); if (typeof why !== "string") { u.already = settledShared(u.already, why ?? []); writeUnderstand(ctx.runDir, rec); }
    }
    if (found && u.already?.missing === "nothing") { // the code is there: no question about how to build it is worth asking, unless one of its tests says otherwise
      const why = await refuted(u.already); if (why === null) return { data: base, judged, stop: true, already: u.already };
      if (Array.isArray(why)) { // one place in the code was named for these lines too, and no test shows them: they are what is left to build (#874)
        u.already = { missing: "little", evidence: u.already.evidence, left: why };
        writeUnderstand(ctx.runDir, rec);
        process.stderr.write(`loki: most of this is already there; no test shows it for ${why.length === 1 ? `"${why[0]!}"` : `${why.length} of the lines`}, so that is built.\n`);
      } else { unsettled([why]); process.stderr.write(`loki: this reads as already there, but ${why}, so the whole request is built.\n`); }
    }
    if (u.not_here) return { data: { ...base, out_of_repo: true, spec_conflict_reason: `out-of-repo: ${u.not_here.reason}${u.not_here.evidence ? ` (evidence: ${u.not_here.evidence})` : ""}` }, judged, stop: true }; // FC-OUT-OF-REPO: the same BLOCKED path the plan session's scope file used
    // ASK ONCE: with a person present every question is asked (numbered choices, Enter takes the default, no timeout); without one each default is taken and recorded,
    // and the run stops only on a question that blocks (no default can be defended) unless LOKI_E10_ASSUME=1 (the resume choice that proceeds on defaults).
    const qs = u.questions, here = attended(process.env), src = evidenceSources(ctx.runDir, ctx.repoDir, task, ctx.baseSha), answers: NonNullable<UnderstandRecord["asked"]>["answers"] = [];
    const prior = rec.asked && rec.asked.answers.length === qs.length ? rec.asked : null; // a resumed stage with the same task never asks twice
    const held = <T>(wait: () => Promise<T>, asks = true): Promise<T> => (ctx.holdClock && here && asks ? ctx.holdClock(wait) : wait()); // a person's answer time counts against no cap or stage limit; nothing is held when no one is asked
    const got = prior ? null : here && qs.length ? await held(() => workerAsk(qs.map((q) => ({ question: q.question, choices: q.choices, default: defaultIndex(q), why: q.default_reason.slice(0, 160) })), ctx.runDir, process.env, (d) => ctx.emit("variant", "plan", d), signal)) : null;
    if (prior) answers.push(...prior.answers);
    else for (const [i, q] of qs.entries()) {
      const d = defaultIndex(q), person = got?.[i];
      if (typeof person === "number") answers.push({ question: q.question, choice: person, by: "person", basis: "answered", evidence: "the person chose it before the build" });
      else if (q.blocks && process.env.LOKI_E10_ASSUME !== "1") answers.push({ question: q.question, choice: null, by: "none", basis: "none", evidence: "no default can be defended from the evidence" });
      else { const c = confirmedBasis(q.default_reason, src, d === null ? "" : q.choices[d]!, q.choices.filter((_, k) => k !== d)); answers.push({ question: q.question, choice: d, by: d === null ? "none" : "default", basis: d === null ? "none" : c.basis, evidence: d === null ? "the default names none of the choices" : c.evidence }); }
    }
    if (!prior) writeUnderstand(ctx.runDir, { ...rec, asked: { attended: here && got !== null, answers } });
    const blocked = qs.flatMap((q, i) => (answers[i]?.by === "none" && q.blocks ? [q] : []));
    const decisions = qs.flatMap((q, i) => { const a = answers[i]; return a && !(a.by === "none" && q.blocks) ? [decisionLine(q, a.choice, a.basis, a.evidence, a.by === "default" ? q.default_reason : "")] : []; });
    // the choices the reading records are settled from evidence here: intake has no reading yet
    const cx = { repoDir: ctx.repoDir, comments: [...src.comments], reading: u.reading };
    const votes = await voteOpenChoices(task, cx);
    decisions.push(...emitChoiceLines(resolveChoices(task, { ...cx, votes })));
    const data = { ...base, ...(decisions.length ? { understand_decisions: decisions } : {}) };
    if (blocked.length) { const q = blocked[0]!; return { data: { ...data, question_blocked: true, spec_conflict_reason: `question before the build: ${blocked.map((b) => `${b.question} Choices: ${b.choices.map((c, k) => `${k + 1}. ${c}`).join("; ")}`).join(" | ")}`, spec_conflict_question: { summary: cleanLine(q.question, 240), choices: q.choices.filter((c) => c.length <= 80).slice(0, 4) } }, judged, stop: true }; }
    if (await held(() => workerConfirm(ctx.runDir, process.env, (d) => ctx.emit("variant", "plan", d), (l) => process.stderr.write(`${l}\n`), signal), confirmRequested(process.env))) return { data: { ...data, intent_declined: true }, judged, stop: true };
    return { data, judged, stop: false };
  } catch (e) { return { data: { understand: { outcome: "failed", failure: `the understand step failed: ${String((e as Error)?.message ?? e).slice(0, 200)}` } }, judged: null, stop: false }; }
}
const cleanLine = (t: string, n: number): string => { const c = Array.from(t.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim()); return c.length > n ? `${c.slice(0, n - 3).join("")}...` : c.join(""); };
const promiseNote = (p: { promise?: PromiseList }): string => (p.promise ? `; ${p.promise.lines.length} promised line${p.promise.lines.length === 1 ? "" : "s"} written before the build` : "");

export const planStage: Stage = {
  name: "plan",
  targetS: 45,
  limitS: 90,

  async run(ctx: RunContext, signal: AbortSignal): Promise<StageResult> {
    const prior = ctx.outputs();
    if (issueRunBrief(ctx.provider, prior.intake?.source)) startSetupCheck(ctx.repoDir, ctx.runDir, (s) => runSetupScript(ctx.repoDir, s, undefined, process.env, ctx.runDir)); // SETUP CHECK (e10ext/repomemory.ts): Loki's own run of the stored setup starts beside this session and puts back any tracked file it changes (withTrackedRestored); implement waits for it
    const task = loadTaskText(ctx, prior.intake?.task as string | undefined);
    const fullTask = fullSpecText(task); // a spec handed over as its file: the files it names are matched over the whole file, not the head the task carries
    const repomapRef = prior.intake?.repomap_ref as string | undefined;
    const loaded = loadRepoMap(repomapRef);
    const repoMap: RepoMap = loaded ?? { files: [], entries: [], truncated: false };
    const testMap = (prior.intake?.testmap as TestMap | undefined) ?? null;

    const cw = await import("../../commands/issues_run.ts").then((m) => m.continuedWork(ctx.runDir)).catch(() => null);
    if (cw) { // the request was read and sized by the attempt this run goes on from: its record stands, and the size is that of what is open
      const size = cw.holds.length > 2 ? "normal" : "small", before = readEvents(join(cw.dir, "events.jsonl")).findLast((e) => e.stage === "plan" && (e.type === "stage.completed" || e.type === "stage.skipped"))?.data ?? {}, { reason: _r, duration_s: _d, iteration_ids: _i, plan: _p, ...kept } = before;
      for (const f of [PROMISE_FILE, UNDERSTAND_FILE]) if (existsSync(join(cw.dir, f))) copyFileSync(join(cw.dir, f), join(ctx.runDir, f));
      sizeEstimate(process.env, size); ctx.emit("variant", null, { size, size_by: "open items", reasons: [`${cw.holds.length} open item${cw.holds.length === 1 ? "" : "s"} on the pull request`], ...(cw.checks_only ? { checks_only: true } : {}) });
      seedPlanScope(ctx.runDir, namedFiles(fullTask, loaded));
      return { status: "skipped", data: { ...kept, size }, reason: "goes on with a pull request: its open items are the work" };
    }
    const rule = sizeTask(task, loaded); // E-45: a task that is not large skips this session and the implementer plans
    // RELEASE A UNDERSTAND: one call reads the request before any session (understandFor), and its size is the run's size (sizing.ts effectiveSize)
    const hit = await settleAlreadyCheck(ctx.runDir); let ran: Awaited<ReturnType<typeof alreadyChecks>> = [];
    const testsOf = (f: string): string[] => (testMap ? ctx.tests.impacted(testMap, [f]).map((t) => t.path) : []);
    const und = await understandFor(ctx, prior.intake, task, loaded, testMap, signal, hit, async (there) => {
      ran = await alreadyChecks(ctx, [...hit!.evidence.slice(0, 1), ...there.evidence], testMap, signal);
      const red = alreadyRefuted(ran), alike = red ? [] : unshownLines(there, ran, testsOf);
      return red ?? (alike.length ? alike : null);
    }), judged = und.judged;
    const sz = effectiveSize(rule, judged);
    const mode = planMode();
    const cheapFirst = routerEnabled(process.env); // LOKI_ROUTER: the build starts on a smaller model, so Opus plans a hard task
    const hard = cheapFirst ? hardReason(sz.size, loaded, task, judged !== null) : null;
    const routedPlan = hard !== null;
    const ownList = ownListSkipsPlan(mode, prior.intake?.source, issueAcceptanceOf(prior.intake).length), bare = bareRun(ctx.provider, prior.intake?.source); // BARE-SESSION D6 (LOKI_E10_PLAN=always is refused with bare at start)
    // E-64: wall.ts makes this same check to skip itself; a forced plan (LOKI_E10_PLAN=always) also forces "wall", since it still gets its own Wall.
    const path = mode === "always" || (wallEnabled() && wallOnLeanOn()) ? "wall" : smallTaskPath(sz.size, hasRelevantTests(task, loaded, testMap, ctx.tests.impacted));
    // RELEASE A: consent, the card and the out-of-repository stop now come from the understand call, so small and normal tasks never keep a plan session for them.
    // One exception (lead ruling 2026-12-17): with a Wall that will run for a normal task, the session stays, because seal.ts mutCap
    // reads behavior_change only when Wall files exist and only this session writes it. The Wall is off by default, so a default run is unchanged.
    const strictWallPlan = wallEnabled() && sz.size === "normal" && path === "wall";
    const skip = und.stop || bare || mode === "never" || ownList || (mode === "auto" && sz.size !== "large" && !routedPlan && !strictWallPlan);
    sizeEstimate(process.env, sz.size); ctx.emit("variant", null, { size: sz.size, size_by: judged ? "model" : "rule", reasons: sz.reasons, ...(judged ? { judged: { ...judged, used: true } } : {}), plan_mode: mode, plan_skipped: skip, wall_model: wallEnabled() ? wallModel() : null, small_task_path: path });
    const split = prior.intake?.source !== "issue" && judged?.size === "large" && !textSplitOn(process.env) && !process.env[SPLIT_PART_ENV] ? splitSuggestion(judged) : null; // #815: the split sentence for a text goal read as several pieces (the Hub's Promised card reads it)
    if (split) process.stderr.write(`${stderrIsTty() ? "\r\x1b[2K" : ""}${split}\n`); // the worker's stdout is the event stream: a person reads stderr
    const pm = { ...und.data, size: sz.size, ...(split ? { split_note: split } : splitNoteData(ctx.runDir)) };
    if (hit && und.already) { // ALREADY THERE: the run ends here with its evidence (machine.ts foundThere): the tests that ran are its checks, the stop is its result
      return { status: "completed", data: { plan: "", relevant_files: [], iteration_ids: [`${ctx.runId}-already-done`], ...pm, already_satisfied: true, already: und.already, stop: alreadyStop(und.already, hit.evidence.slice(0, 1), prior.intake?.issue_preflight, ran, { lines: thereLines(und.already, ran, testsOf), unrun: await unrunHere(ctx, testMap, und.already.unrun ?? []) }), checks: ran } };
    }
    if (und.stop) { return { status: "completed", data: { plan: "", relevant_files: [], iteration_ids: [], ...pm } }; } // a stop must reach outputs.plan (machine.ts reads out_of_repo, question_blocked and intent_declined there)
    if (skip && mode === "auto") seedPlanScope(ctx.runDir, namedFiles(fullTask, loaded)); // the scope guard reads plan-scope.json
    if (skip && (ownList || bare) && !Array.isArray(und.data["intent_card"])) await applyIntent("", intentCardEnabled(process.env), ctx.runDir, () => {}, issueAcceptanceOf(prior.intake)); // #701: no understand card was printed, but the issue's own acceptance lines are still shown
    if (skip) return { status: "skipped", data: pm, reason: (bare ? BARE_PLAN_REASON : mode === "never" ? "LOKI_E10_PLAN=0" : ownList ? OWN_LIST_REASON : `${sz.size === "small" ? "small" : "normal"} task: implementer plans`) + promiseNote(pm as { promise?: PromiseList }) };

    const relevantFiles = selectRelevantFiles(fullTask, repoMap, undefined, ctx.repoDir);
    const outputPath = planOutputPath(ctx.runDir);

    const iterationId = `${ctx.runId}-plan`;
    const cardOn = intentCardEnabled(process.env);
    { const known = [...new Set([...relevantFiles, ...(readUnderstand(ctx.runDir)?.files ?? [])])].slice(0, 200); if (known.length) process.env[GUIDANCE_PATHS_ENV] = JSON.stringify(known); } // RELEASE A: the plan session reads CLAUDE.md and AGENTS.md on the path to the files it is given and the understand call named (runner/providers.ts projectGuidanceRead)
    const runPlan = (onOpus: boolean, again = false) => ctx.sessions.run({
      stage: "plan",
      brief: buildPlanBrief(task, relevantFiles, outputPath, join(ctx.runDir, PLAN_SCOPE_FILE), cheapFirst, cardOn, true, true, understoodAssumptions(prior.intake, und.data) ?? prior.intake?.assumptions, issueAcceptanceOf(prior.intake).length > 0) + preflightBriefBlock(prior.intake).map((b) => `\n\n${b}`).join(""),
      tier: "fast",
      iterationId,
      limitS: planStage.limitS,
      signal,
      cwd: ctx.repoDir,
      outputs: [outputPath, join(ctx.runDir, PLAN_SCOPE_FILE)], // HARNESS-OUTPUTS: the two files the brief names; the rest of .loki/ stays denied
      ...(onOpus ? { model: "opus" } : again ? { model: "sonnet" } : {}),
    });
    const opusPlans = cheapFirst && ctx.provider === "claude" && envOverride(process.env) === null;
    let session = await runPlan(opusPlans);
    let planModelNote: string | null = null;
    if (opusPlans && !session.killed && session.exit !== 0) { // Opus unavailable: Sonnet plans, and the stage's record says so
      planModelNote = `the Opus plan session failed (${session.exit === MAX_TURNS_EXIT ? "turn cap reached" : `exit ${session.exit}`}), so Sonnet planned`;
      session = await runPlan(false, true);
    }

    // E-61: a non-killed error exit fails this stage (never read as an empty plan); mustJump (machine.ts) still lets the flow continue: implement falls back to planning the change itself.
    if (!session.killed && session.exit !== 0) {
      mkdirSync(ctx.runDir, { recursive: true });
      const stderrPath = join(ctx.runDir, `${iterationId}.stderr.log`);
      writeFileSync(stderrPath, session.stderrTail ?? "", "utf8");
      return { status: "failed", reason: classifyExitCause(session.exit, false, undefined, session.stderrTail, ctx.provider), data: { iteration_ids: [iterationId], duration_s: session.durationS, stderr_path: stderrPath, ...pm } };
    }

    const rawPlan = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
    // T3: empty plan or LOKI_INTENT_CARD=0 is silent and changes nothing.
    const ic = await applyIntent(rawPlan, cardOn, ctx.runDir, (d) => ctx.emit("variant", "plan", d), issueAcceptanceOf(prior.intake));
    const plan = planForBrief(ic.rest, relative(ctx.repoDir, outputPath)); // repo-relative: the session's cwd is the repository, and the plan text reaches the PR body
    const oor = planOutOfRepo(ctx.runDir); // FC-OUT-OF-REPO: ends the run as BLOCKED before implement/fix spend anything
    return {
      status: "completed",
      data: {
        plan,
        relevant_files: relevantFiles,
        iteration_ids: [iterationId],
        duration_s: session.durationS,
        ...pm, // the understand data; the plan session's own card below replaces the understand card it read
        ...ic.data,
        ...(oor ? { out_of_repo: true, spec_conflict_reason: `out-of-repo: ${oor.reason}` } : {}),
        ...(planModelNote ? { plan_model_note: planModelNote } : {}),
        ...readBehaviorChange(ctx.runDir), // T2: model-declared
      },
    };
  },
};
export const stage = planStage;
