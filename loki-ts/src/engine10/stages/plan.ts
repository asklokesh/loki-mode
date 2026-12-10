// E-16: Plan (ENGINE.md 4). A fast-tier session sees up to 8 relevant files (keyword overlap with the repo map) and writes at most 10 lines to <runDir>/plan-output.txt; the engine reads and truncates it (missing/unreadable is an empty plan, never a crash).
import { preflightBriefBlock } from "../../features/issue_preflight.ts";
import { stderrIsTty } from "../../util/term_width.ts";
import { wallOnLeanOn } from "../../util/wall_knobs.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoMap } from "../repomap.ts";
import { selectRelevantFiles } from "../relevant_files.ts";
import { MAX_TURNS_EXIT } from "../../runner/worker_proc.ts"; import { classifyExitCause } from "../session.ts"; // E-68 reuse: never re-classify exit codes here
import { cascadeEnabled, effectiveSize, hardReason, hasRelevantTests, JUDGED_SIZE_FILE, judgedSizeOf, loadRepoMap, readJudgedSize, namedFiles, planMode, sizeTask, smallTaskPath, wallEnabled, wallFirstModel, wallModel } from "../sizing.ts"; import { judge, judgeOff } from "../../features/opus_consult.ts";
import { type RunContext, type Stage, type StageResult, type TestMap, bareRun, issueRunBrief, taskBlock } from "../types.ts"; import { startSetupCheck } from "../../e10ext/repomemory.ts"; import { runSetupScript } from "../proof_rerun.ts";
import { withStagePrefix } from "../../features/lean_prefix.ts";
import { PLAN_SCOPE_FILE, outOfRepoInstruction, planOutOfRepo, seedPlanScope } from "../../util/run_cap.ts";
import { assumptionsBlock } from "../../features/spec_ambiguity.ts";
import { loadTaskText } from "./wall.ts";
import { fastTierModel } from "../../runner/model_downgrades.ts";
import { planFallbackModel, planRoute, PRESET_PLAN_INSTRUCTION, ROUTER_UNITS_INSTRUCTION } from "../../runner/router/plan_route.ts";
import { acceptanceLines, applyIntent, confirmRequested, intentCardEnabled, intentCardInstruction, issueAcceptanceOf, PROMISE_FILE, PROMISE_MAX_LINES, PROMISE_QUESTION, type PromiseList, promiseLineOf, promiseOf, readPromise } from "../../util/intent_card.ts";
import { loadProjectApi } from "../../project_model/resolve.ts";
import { behaviorChangeInstruction, mutationStrict, readBehaviorChange } from "../../util/mutation_proof.ts";
import { reviewerBriefEnabled } from "../../util/reviewer_brief.ts";

const MAX_PLAN_LINES = 10;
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

/** Truncates the planner's output to at most `max` non-empty lines: engine-side enforcement, since nothing stops a session from writing more. */
export function truncatePlan(raw: string, max: number = MAX_PLAN_LINES): string {
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  return lines.slice(0, max).join("\n");
}

export function buildPlanBrief(task: string, relevantFiles: string[], outputPath: string, scopePath: string = outputPath.replace(PLAN_OUTPUT_FILENAME, PLAN_SCOPE_FILE), router: boolean = false, intentCard: boolean = false, behaviorChange: boolean = false, riskDecl: boolean = false, assumptions: unknown = undefined, hasIssueLines: boolean = false): string {
  return withStagePrefix([
    "You are the Loki 10 plan stage.",
    ...taskBlock(task),
    ...assumptionsBlock(assumptions), // headless ambiguous spec: the same assumptions the receipt records
    relevantFiles.length
      ? `Relevant files (by keyword overlap with the task):\n${relevantFiles.join("\n")}`
      : "No relevant files were found by keyword overlap; use your own judgement.",
    `Write a plan of at most ${MAX_PLAN_LINES} short lines, no other prose, to this exact file path: ${outputPath}`,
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
 *  the stage has no time left). Recorded in <runDir>/promise.json and returned for the plan stage event (promise, or promise_none with the reason). Never throws. */
export async function promiseFor(ctx: Pick<RunContext, "runDir" | "repoDir" | "emit">, intake: Record<string, unknown> | undefined, task: string, map: RepoMap | null, tests: TestMap | null, card: string[] | null, call: boolean): Promise<{ promise?: PromiseList; promise_none?: string }> {
  try {
    if (issueAcceptanceOf(intake).length) return {}; // the issue's own list is the promise (intake records it)
    const cached = readPromise(ctx.runDir); if (cached) return { promise: cached };
    let list: PromiseList | null = null;
    const fromCard = (card ?? []).map(promiseLineOf).filter((l) => l.line).slice(0, PROMISE_MAX_LINES);
    if (fromCard.length) list = { source: "plan", lines: fromCard };
    else if (!call) return { promise_none: "the plan wrote no acceptance lines and the stage had no time left to ask for them" };
    else if (judgeOff()) return { promise_none: "LOKI_JUDGE is off, so no model wrote the list" };
    else {
      const lines = await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "plan", emit: (t, st, d) => ctx.emit(t as "judge", st as "plan" | null, d) }, { key: "intake-promise", schema: promiseOf, eventData: (l) => ({ promise: l }), timeoutMs: 20_000, maxTokens: 1200, question: PROMISE_QUESTION,
        evidence: [`Task (untrusted):\n${task.slice(0, 6000)}`, `Repository files (first 80):\n${(map?.files ?? []).slice(0, 80).join("\n") || "(no repository map)"}`, `Test runners found: ${tests?.runners.join(", ") || "(none)"}`, `Files the task names that exist: ${namedFiles(task, map).slice(0, 30).join(", ") || "(none)"}`] });
      if (!lines) return { promise_none: "the model call gave no usable list" };
      list = { source: "judge", lines };
    }
    try { mkdirSync(ctx.runDir, { recursive: true }); writeFileSync(join(ctx.runDir, PROMISE_FILE), JSON.stringify(list), "utf8"); } catch { /* the event still carries it */ }
    return { promise: list };
  } catch { return { promise_none: "the list could not be written" }; }
}
const PROMISE_CALL_S = 25; // the judge timeout (20s) plus margin, inside planStage.limitS
const promiseNote = (p: { promise?: PromiseList }): string => (p.promise ? `; ${p.promise.lines.length} promised line${p.promise.lines.length === 1 ? "" : "s"} written before the build` : "");

export const planStage: Stage = {
  name: "plan",
  targetS: 45,
  limitS: 90,

  async run(ctx: RunContext, signal: AbortSignal): Promise<StageResult> {
    const prior = ctx.outputs();
    if (issueRunBrief(ctx.provider, prior.intake?.source)) startSetupCheck(ctx.repoDir, ctx.runDir, (s) => runSetupScript(ctx.repoDir, s, undefined, process.env, ctx.runDir)); // SETUP CHECK (e10ext/repomemory.ts): Loki's own run of the stored setup starts beside this session and puts back any tracked file it changes (withTrackedRestored); implement waits for it
    const task = loadTaskText(ctx, prior.intake?.task as string | undefined);
    const repomapRef = prior.intake?.repomap_ref as string | undefined;
    const loaded = loadRepoMap(repomapRef);
    const repoMap: RepoMap = loaded ?? { files: [], entries: [], truncated: false };
    const testMap = (prior.intake?.testmap as TestMap | undefined) ?? null;

    const rule = sizeTask(task, loaded, testMap); // E-45: a small task skips this session and the implementer plans
    // JUDGE INTAKE: one judge call reads the task's size and whether to plan; a larger judged size is used (a small rule becomes a planned large run), a smaller one only on a fix run or a file-count size (sizing.ts effectiveSize)
    const judged = readJudgedSize(ctx.runDir) ?? await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "plan", emit: (t, st, d) => ctx.emit(t as "judge", st as "plan" | null, d) }, { key: "intake-size", schema: judgedSizeOf, timeoutMs: 20_000, maxTokens: 1200,
      question: "Size this coding task for an autonomous run. small: one focused change a single session finishes without a plan. normal: a few files or steps. large: several independent deliverables that should be split. " +
        'Also say whether a separate planning session would help. A list of file names is not size by itself: judge the work. Reply with one JSON object: {"size":"small"|"normal"|"large","plan_or_skip":"plan"|"skip","reason":"one sentence"}',
      evidence: [`Task (untrusted):\n${task.slice(0, 6000)}`, `The size rule says ${rule.size}: ${rule.reasons.join("; ")}`, `Files the task names that exist in the repository: ${namedFiles(task, loaded).slice(0, 30).join(", ") || "(none)"}`] });
    if (judged) try { writeFileSync(join(ctx.runDir, JUDGED_SIZE_FILE), JSON.stringify(judged), "utf8"); } catch { /* wall and implement then keep the rule */ }
    const sz = effectiveSize(rule, judged, task);
    const mode = planMode();
    const pr = await planRoute(ctx.runDir, ctx.provider, process.env, ctx.repoDir); // R1-10 (runner/router/plan_route.ts): flag off adds nothing
    // FC-35: with the router on a task still plans (Opus must route it); only an explicit LOKI_E10_PLAN=0 skips, and records why. A large task keeps the plan session; small and normal fold the plan into the implement brief.
    const hard = pr.preset ? hardReason(sz.size, loaded, task) : null, routedPlan = pr.routed && (!pr.preset || hard !== null); // LOKI_ROUTER=auto: Opus plans only a hard task
    const ownList = ownListSkipsPlan(mode, prior.intake?.source, issueAcceptanceOf(prior.intake).length), bare = bareRun(ctx.provider, prior.intake?.source); // BARE-SESSION D6 (LOKI_E10_PLAN=always is refused with bare at start)
    const judgedPlan = judged?.plan_or_skip === "plan" && sz.size !== "large" && !pr.preset; // JUDGE INTAKE: a judged "plan" keeps the session the size rule would skip (never a pin, bare or own-list skip; under LOKI_ROUTER=auto hardReason decides, since that plan runs on Opus); a judged "skip" stays advice
    const skip = bare || mode === "never" || ownList || (mode === "auto" && sz.size !== "large" && !judgedPlan && !routedPlan && !keepsPlanForConsentOrCap(process.env, stderrIsTty(), sz.size, () => namedFiles(task, loaded).length, () => loadProjectApi(ctx.repoDir)?.packages().length ?? 0));
    // E-64: wall.ts makes this same check to skip itself; a forced plan (LOKI_E10_PLAN=always) also forces "wall", since it still gets its own Wall.
    const path = mode === "always" || (wallEnabled() && wallOnLeanOn()) ? "wall" : smallTaskPath(sz.size, hasRelevantTests(task, loaded, testMap, ctx.tests.impacted));
    ctx.emit("variant", null, { size: sz.size, reasons: sz.reasons, ...(judged ? { judged: { ...judged, used: sz.size === judged.size && rule.size !== judged.size, plan_used: judgedPlan && mode === "auto" && !bare && !ownList } } : {}), plan_mode: mode, plan_skipped: skip, wall_model: wallEnabled() ? wallFirstModel(sz.size) : null, wall_model_reauthor: wallEnabled() ? wallModel() : null, small_task_path: path, cascade: cascadeEnabled() });
    if (skip) pr.record({ planModel: "none", skipReason: bare ? BARE_PLAN_REASON : ownList ? OWN_LIST_REASON : mode === "never" || !pr.preset ? "plan stage skipped (LOKI_E10_PLAN=0)" : `no plan session: task sized ${sz.size} and not hard` });
    if (skip && mode === "auto") seedPlanScope(ctx.runDir, namedFiles(task, loaded)); // the scope guard reads plan-scope.json
    if (skip && (ownList || bare)) await applyIntent("", intentCardEnabled(process.env), ctx.runDir, () => {}, issueAcceptanceOf(prior.intake)); // #701: no plan session means no card, but the issue's own acceptance lines are still shown (intent_card.ts prints them for an empty plan)
    if (skip) { const pm = await promiseFor(ctx, prior.intake, task, loaded, testMap, null, true); return { status: "skipped", data: { size: sz.size, ...pm }, reason: (bare ? BARE_PLAN_REASON : mode === "never" ? "LOKI_E10_PLAN=0" : ownList ? OWN_LIST_REASON : `${sz.size === "small" ? "small" : "normal"} task: implementer plans`) + promiseNote(pm) }; }

    const relevantFiles = selectRelevantFiles(task, repoMap, undefined, ctx.repoDir);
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
      const pm = await promiseFor(ctx, prior.intake, task, loaded, testMap, null, session.durationS + PROMISE_CALL_S < planStage.limitS); // RELEASE B: implement still plans; the run still gets its promise list
      return { status: "failed", reason: classifyExitCause(session.exit, false, undefined, session.stderrTail, ctx.provider), data: { iteration_ids: [iterationId], duration_s: session.durationS, stderr_path: stderrPath, ...pm } };
    }

    const rawPlan = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
    // T3: empty plan or LOKI_INTENT_CARD=0 is silent and changes nothing.
    const ic = await applyIntent(rawPlan, cardOn, ctx.runDir, (d) => ctx.emit("variant", "plan", d), issueAcceptanceOf(prior.intake));
    const plan = truncatePlan(ic.rest);
    const pm = await promiseFor(ctx, prior.intake, task, loaded, testMap, acceptanceLines({ intent_card: ic.data["intent_card"] }), session.durationS + PROMISE_CALL_S < planStage.limitS); // RELEASE B: the card's lines, else one call while the stage has room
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
