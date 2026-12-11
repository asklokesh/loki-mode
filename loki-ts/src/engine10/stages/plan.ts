// E-16: Plan (ENGINE.md 4). A fast-tier session sees up to 8 relevant files (keyword overlap with the repo map) and writes its plan to <runDir>/plan-output.txt; the engine reads it
// (missing/unreadable is an empty plan, never a crash). NO-LIMITS (#827): every plan line reaches the implementer (planForBrief); 10 lines only with LOKI_E10_DEFAULT_BUDGETS=1.
import { fullSpecText } from "../../util/spec_file.ts";
import { preflightBriefBlock } from "../../features/issue_preflight.ts";
import { stderrIsTty } from "../../util/term_width.ts";
import { wallOnLeanOn } from "../../util/wall_knobs.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { RepoMap } from "../repomap.ts";
import { selectRelevantFiles } from "../relevant_files.ts";
import { MAX_TURNS_EXIT } from "../../runner/worker_proc.ts"; import { classifyExitCause } from "../session.ts"; // E-68 reuse: never re-classify exit codes here
import { cascadeEnabled, effectiveSize, hardReason, hasRelevantTests, intakeSizeAsk, JUDGED_SIZE_FILE, loadRepoMap, splitNoteData, readJudgedSize, namedFiles, planMode, sizeTask, smallTaskPath, wallEnabled, wallFirstModel, wallModel } from "../sizing.ts"; import { judge, judgeOff } from "../../features/opus_consult.ts";
import { type RunContext, type Stage, type StageResult, type TestMap, bareRun, defaultBudgetsOn, issueRunBrief, taskBlock } from "../types.ts"; import { startSetupCheck } from "../../e10ext/repomemory.ts"; import { runSetupScript } from "../proof_rerun.ts";
import { withStagePrefix } from "../../features/lean_prefix.ts";
import { PLAN_SCOPE_FILE, outOfRepoInstruction, planOutOfRepo, seedPlanScope } from "../../util/run_cap.ts";
import { assumptionsBlock } from "../../features/spec_ambiguity.ts";
import { loadTaskText } from "./wall.ts";
import { fastTierModel } from "../../runner/model_downgrades.ts";
import { planFallbackModel, planRoute, PRESET_PLAN_INSTRUCTION, ROUTER_UNITS_INSTRUCTION } from "../../runner/router/plan_route.ts";
import { acceptanceLines, applyIntent, confirmRequested, intentCardEnabled, intentCardInstruction, issueAcceptanceOf, PROMISE_FILE, type PromiseLine, type PromiseList, promiseLineOf, promiseMaxLines, promiseOf, promiseQuestion, readPromise } from "../../util/intent_card.ts";
import { loadProjectApi } from "../../project_model/resolve.ts";
import { behaviorChangeInstruction, mutationStrict, readBehaviorChange } from "../../util/mutation_proof.ts";
import { reviewerBriefEnabled } from "../../util/reviewer_brief.ts";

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

/** The plan session is also the consent gate and the cap sizer. LOKI_CONFIRM keeps it at every size; for a normal task it is also kept when the intent card is shown on a terminal, or when the task names no files in a multi-package repo (nothing else would size the run cap). A small task never plans. The counts are lazy: they are read only when reached. */
export function keepsPlanForConsentOrCap(env: NodeJS.ProcessEnv, tty: boolean, size: string, named: () => number, packages: () => number): boolean {
  if (confirmRequested(env)) return true;
  return size === "normal" && ((intentCardEnabled(env) && tty) || (named() === 0 && packages() > 1));
}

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

export function buildPlanBrief(task: string, relevantFiles: string[], outputPath: string, scopePath: string = outputPath.replace(PLAN_OUTPUT_FILENAME, PLAN_SCOPE_FILE), router: boolean = false, intentCard: boolean = false, behaviorChange: boolean = false, riskDecl: boolean = false, assumptions: unknown = undefined, hasIssueLines: boolean = false): string {
  return withStagePrefix([
    "You are the Loki 10 plan stage.",
    ...taskBlock(task),
    ...assumptionsBlock(assumptions), // headless ambiguous spec: the same assumptions the receipt records
    relevantFiles.length
      ? `Relevant files (by keyword overlap with the task):\n${relevantFiles.join("\n")}`
      : "No relevant files were found by keyword overlap; use your own judgement.",
    defaultBudgetsOn() ? `Write a plan of at most ${MAX_PLAN_LINES} short lines, no other prose, to this exact file path: ${outputPath}` : `Write a plan of short lines, one step per line, every step the task needs and no other prose, to this exact file path: ${outputPath}`, // NO-LIMITS (#827)
    `Also write a JSON object {"files":["<repo-relative path>", ...]} naming every file your plan changes or creates, to this exact file path: ${scopePath}`,
    ...(router ? [ROUTER_UNITS_INSTRUCTION.replace("<scope>", scopePath)] : []),
    ...(intentCard ? [intentCardInstruction(hasIssueLines)] : []),
    ...(behaviorChange ? [behaviorChangeInstruction(scopePath)] : []), // T2: strict only
    ...(riskDecl ? [`In the same JSON object (${scopePath}) also add "risky_hunks": up to 3 objects {"path":"<repo-relative path>","risk":<1 to 3, 3 highest>,"why":"<one short sentence>"} naming where a reviewer should look first.`] : []), // REVIEWER-BRIEF-V2
    outOfRepoInstruction(scopePath), "Do not edit any other file. Do not run tests. Do not commit.",
  ].join("\n\n"));
}

/** RELEASE B PROMISE LIST (util/intent_card.ts): a run whose intake recorded no acceptance list of its own gets one before implement, written by a model:
 *  the plan card's Acceptance lines when the plan session wrote some, else one judge call over the task and the repository (no call when `call` is false:
 *  the stage has no time left). Recorded in <runDir>/promise.json and returned for the plan stage event (promise, or promise_none with the reason). Never throws.
 *  NO-LIMITS (#827): without LOKI_E10_DEFAULT_BUDGETS=1 the judge reads the whole task (a spec handed over as its file included), in parts of
 *  PROMISE_PART_CHARS when it is longer, with the same key and question per part; a part that gives no usable list becomes a line marked not checkable
 *  (check none) naming that part, so the run cannot read VERIFIED over a part of the task no line covers. With budgets on: one call over the first 6000 characters. */
export async function promiseFor(ctx: Pick<RunContext, "runDir" | "repoDir" | "emit">, intake: Record<string, unknown> | undefined, task: string, map: RepoMap | null, tests: TestMap | null, card: string[] | null, call: boolean): Promise<{ promise?: PromiseList; promise_none?: string }> {
  try {
    if (issueAcceptanceOf(intake).length) return {}; // the issue's own list is the promise (intake records it)
    const cached = readPromise(ctx.runDir); if (cached) return { promise: cached };
    let list: PromiseList | null = null;
    const fromCard = (card ?? []).map(promiseLineOf).filter((l) => l.line).slice(0, promiseMaxLines());
    if (fromCard.length) list = { source: "plan", lines: fromCard };
    else if (!call) return { promise_none: "the plan wrote no acceptance lines and the stage had no time left to ask for them" };
    else if (judgeOff()) return { promise_none: "LOKI_JUDGE is off, so no model wrote the list" };
    else {
      const budgets = defaultBudgetsOn(), parts = budgets ? [{ text: task.slice(0, 6000), from: 1, to: 0 }] : textParts(fullSpecText(task), PROMISE_PART_CHARS), got: PromiseLine[] = [], missed: string[] = [];
      for (const [i, part] of parts.entries()) {
        const lines = await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "plan", emit: (t, st, d) => ctx.emit(t as "judge", st as "plan" | null, d) }, { key: "intake-promise", schema: promiseOf, eventData: (l) => ({ promise: l, ...(parts.length > 1 ? { part: i + 1, parts: parts.length } : {}) }), timeoutMs: budgets ? 20_000 : 120_000, maxTokens: budgets ? 1200 : 8000, question: promiseQuestion(process.env, { k: i + 1, n: parts.length }),
          evidence: [`Task (untrusted)${parts.length > 1 ? `, part ${i + 1} of ${parts.length} (lines ${part.from} to ${part.to})` : ""}:\n${part.text}`, `Repository files (first 80):\n${(map?.files ?? []).slice(0, 80).join("\n") || "(no repository map)"}`, `Test runners found: ${tests?.runners.join(", ") || "(none)"}`, `Files the task names that exist: ${namedFiles(budgets ? task : part.text, map).slice(0, 30).join(", ") || "(none)"}`] });
        if (lines) { for (const l of lines) if (!got.some((g) => g.line === l.line)) got.push(l); } else missed.push(`part ${i + 1} of ${parts.length} of the task (lines ${part.from} to ${part.to}) has no acceptance line: the model call gave no usable list for it`);
      }
      if (!got.length) return { promise_none: "the model call gave no usable list" };
      list = { source: "judge", lines: [...got, ...missed.map((line) => ({ line, check: "none" as const }))] };
    }
    try { mkdirSync(ctx.runDir, { recursive: true }); writeFileSync(join(ctx.runDir, PROMISE_FILE), JSON.stringify(list), "utf8"); } catch { /* the event still carries it */ }
    return { promise: list };
  } catch { return { promise_none: "the list could not be written" }; }
}
const PROMISE_CALL_S = 25; // the judge timeout (20s) plus margin, inside planStage.limitS; checked only with LOKI_E10_DEFAULT_BUDGETS=1 (#827: the call is never skipped for time otherwise)
/** NO-LIMITS (#827): the size of one part of a long task the promise judge reads (one call's evidence, well inside what the provider takes). */
export const PROMISE_PART_CHARS = 24000;
/** `text` in parts of at most `max` characters, split at line ends (a longer line is split inside), each with its 1-based first and last line. Pure. */
export function textParts(text: string, max: number): { text: string; from: number; to: number }[] {
  const out: { text: string; from: number; to: number }[] = []; let cur: string[] = [], size = 0, from = 1, to = 1;
  const flush = (): void => { if (cur.length) out.push({ text: cur.join("\n"), from, to }); cur = []; size = 0; };
  for (const [i, l0] of text.split("\n").entries()) {
    for (let l = l0, first = true; first || l.length; first = false) {
      const piece = l.slice(0, max); l = l.slice(piece.length);
      if (size + piece.length + 1 > max && cur.length) flush();
      if (!cur.length) from = i + 1;
      cur.push(piece); size += piece.length + 1; to = i + 1;
    }
  }
  flush();
  return out.length ? out : [{ text: "", from: 1, to: 1 }];
}
export const promiseRoom = (durationS: number): boolean => !defaultBudgetsOn() || durationS + PROMISE_CALL_S < planStage.limitS; // the skeptic's correction: planStage.limitS is a constant, so the gate is the budgets switch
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

    const rule = sizeTask(task, loaded, testMap); // E-45: a small task skips this session and the implementer plans
    // JUDGE INTAKE: one judge call reads the task's size and whether to plan; a larger judged size is used (a small rule becomes a planned large run), a smaller one only on a fix run or a file-count size (sizing.ts effectiveSize)
    const judged = readJudgedSize(ctx.runDir) ?? await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "plan", emit: (t, st, d) => ctx.emit(t as "judge", st as "plan" | null, d) }, intakeSizeAsk(task, rule, namedFiles(fullTask, loaded))); // #815: a text task's answer may already be recorded by the supervisor (one call per run)
    if (judged) try { writeFileSync(join(ctx.runDir, JUDGED_SIZE_FILE), JSON.stringify(judged), "utf8"); } catch { /* wall and implement then keep the rule */ }
    const sz = effectiveSize(rule, judged, task);
    const mode = planMode();
    const pr = await planRoute(ctx.runDir, ctx.provider, process.env, ctx.repoDir); // R1-10 (runner/router/plan_route.ts): flag off adds nothing
    // FC-35: with the router on a task still plans (Opus must route it); only an explicit LOKI_E10_PLAN=0 skips, and records why. A large task keeps the plan session; small and normal fold the plan into the implement brief.
    const hard = pr.preset ? hardReason(sz.size, loaded, task) : null, routedPlan = pr.routed && (!pr.preset || hard !== null); // LOKI_ROUTER=auto: Opus plans only a hard task
    const ownList = ownListSkipsPlan(mode, prior.intake?.source, issueAcceptanceOf(prior.intake).length), bare = bareRun(ctx.provider, prior.intake?.source); // BARE-SESSION D6 (LOKI_E10_PLAN=always is refused with bare at start)
    const judgedPlan = judged?.plan_or_skip === "plan" && sz.size !== "large" && !pr.preset; // JUDGE INTAKE: a judged "plan" keeps the session the size rule would skip (never a pin, bare or own-list skip; under LOKI_ROUTER=auto hardReason decides, since that plan runs on Opus); a judged "skip" stays advice
    const skip = bare || mode === "never" || ownList || (mode === "auto" && sz.size !== "large" && !judgedPlan && !routedPlan && !keepsPlanForConsentOrCap(process.env, stderrIsTty(), sz.size, () => namedFiles(fullTask, loaded).length, () => loadProjectApi(ctx.repoDir)?.packages().length ?? 0));
    // E-64: wall.ts makes this same check to skip itself; a forced plan (LOKI_E10_PLAN=always) also forces "wall", since it still gets its own Wall.
    const path = mode === "always" || (wallEnabled() && wallOnLeanOn()) ? "wall" : smallTaskPath(sz.size, hasRelevantTests(task, loaded, testMap, ctx.tests.impacted));
    ctx.emit("variant", null, { size: sz.size, reasons: sz.reasons, ...(judged ? { judged: { ...judged, used: sz.size === judged.size && rule.size !== judged.size, plan_used: judgedPlan && mode === "auto" && !bare && !ownList } } : {}), plan_mode: mode, plan_skipped: skip, wall_model: wallEnabled() ? wallFirstModel(sz.size) : null, wall_model_reauthor: wallEnabled() ? wallModel() : null, small_task_path: path, cascade: cascadeEnabled() });
    if (skip) pr.record({ planModel: "none", skipReason: bare ? BARE_PLAN_REASON : ownList ? OWN_LIST_REASON : mode === "never" || !pr.preset ? "plan stage skipped (LOKI_E10_PLAN=0)" : `no plan session: task sized ${sz.size} and not hard` });
    if (skip && mode === "auto") seedPlanScope(ctx.runDir, namedFiles(fullTask, loaded)); // the scope guard reads plan-scope.json
    if (skip && (ownList || bare)) await applyIntent("", intentCardEnabled(process.env), ctx.runDir, () => {}, issueAcceptanceOf(prior.intake)); // #701: no plan session means no card, but the issue's own acceptance lines are still shown (intent_card.ts prints them for an empty plan)
    if (skip) { const pm = { ...(await promiseFor(ctx, prior.intake, task, loaded, testMap, null, true)), ...splitNoteData(ctx.runDir) }; return { status: "skipped", data: { size: sz.size, ...pm }, reason: (bare ? BARE_PLAN_REASON : mode === "never" ? "LOKI_E10_PLAN=0" : ownList ? OWN_LIST_REASON : `${sz.size === "small" ? "small" : "normal"} task: implementer plans`) + promiseNote(pm) }; }

    const relevantFiles = selectRelevantFiles(fullTask, repoMap, undefined, ctx.repoDir);
    const outputPath = planOutputPath(ctx.runDir);

    const iterationId = `${ctx.runId}-plan`;
    const cardOn = intentCardEnabled(process.env);
    const runPlan = (onSonnet: boolean) => ctx.sessions.run({
      stage: "plan",
      brief: buildPlanBrief(task, relevantFiles, outputPath, join(ctx.runDir, PLAN_SCOPE_FILE), pr.routed && !pr.preset, cardOn, mutationStrict(), reviewerBriefEnabled(), prior.intake?.assumptions, issueAcceptanceOf(prior.intake).length > 0) + preflightBriefBlock(prior.intake).map((b) => `\n\n${b}`).join("") + (pr.preset ? `\n\n${PRESET_PLAN_INSTRUCTION}` : ""),
      tier: "fast",
      iterationId,
      limitS: planStage.limitS,
      signal,
      cwd: ctx.repoDir,
      outputs: [outputPath, join(ctx.runDir, PLAN_SCOPE_FILE)], // HARNESS-OUTPUTS: the two files the brief names; the rest of .loki/ stays denied
      ...pr.pinFor(onSonnet, ctx.model),
    });
    let session = await runPlan(false);
    let planModel = pr.planModel(fastTierModel(process.env));
    let planModelNote: string | null = null;
    if (pr.pinOpus && !session.killed && session.exit !== 0) { // Opus unavailable: the fallback plans (never below the run model), and the receipt says so
      planModel = planFallbackModel(ctx.model); planModelNote = `Opus plan session failed (${session.exit === MAX_TURNS_EXIT ? "turn cap reached" : `exit ${session.exit}`}); the plan ran on ${planModel}`;
      session = await runPlan(true);
    }

    // E-61: a non-killed error exit fails this stage (never read as an empty plan); mustJump (machine.ts) still lets the flow continue: implement falls back to planning the change itself.
    if (!session.killed && session.exit !== 0) {
      pr.record({ planModel, planModelNote, skipReason: `plan session failed (exit ${session.exit})` });
      mkdirSync(ctx.runDir, { recursive: true });
      const stderrPath = join(ctx.runDir, `${iterationId}.stderr.log`);
      writeFileSync(stderrPath, session.stderrTail ?? "", "utf8");
      const pm = { ...(await promiseFor(ctx, prior.intake, task, loaded, testMap, null, promiseRoom(session.durationS))), ...splitNoteData(ctx.runDir) }; // RELEASE B: implement still plans; the run still gets its promise list
      return { status: "failed", reason: classifyExitCause(session.exit, false, undefined, session.stderrTail, ctx.provider), data: { iteration_ids: [iterationId], duration_s: session.durationS, stderr_path: stderrPath, ...pm } };
    }

    const rawPlan = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
    // T3: empty plan or LOKI_INTENT_CARD=0 is silent and changes nothing.
    const ic = await applyIntent(rawPlan, cardOn, ctx.runDir, (d) => ctx.emit("variant", "plan", d), issueAcceptanceOf(prior.intake));
    const plan = planForBrief(ic.rest, relative(ctx.repoDir, outputPath)); // repo-relative: the session's cwd is the repository, and the plan text reaches the PR body
    const pm = { ...(await promiseFor(ctx, prior.intake, task, loaded, testMap, acceptanceLines({ intent_card: ic.data["intent_card"] }), promiseRoom(session.durationS))), ...splitNoteData(ctx.runDir) }; // RELEASE B: the card's lines, else one call while the stage has room
    const route_record = pr.record({ planModel, planModelNote }), oor = planOutOfRepo(ctx.runDir); // FC-OUT-OF-REPO: ends the run as BLOCKED before implement/fix spend anything
    return {
      status: "completed",
      data: {
        plan,
        relevant_files: relevantFiles,
        iteration_ids: [iterationId],
        duration_s: session.durationS,
        ...ic.data,
        ...pr.units(), ...(oor ? { out_of_repo: true, spec_conflict_reason: `out-of-repo: ${oor.reason}` } : {}),
        ...(route_record ? { route_record } : {}),
        ...readBehaviorChange(ctx.runDir), // T2: model-declared, strict only
        ...pm,
      },
    };
  },
};
export const stage = planStage;
