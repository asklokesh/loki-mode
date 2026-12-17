// loki-ts/src/engine10/stages/intake.ts -- E-04 Intake (ENGINE.md section 4). Deterministic: dirty-tree refusal, branch creation, .git/info/exclude, the issue already-done check, repo map / test map build, plus one cached Project Model discovery session (EL-W1-01). No PRD. Task arrives as literal text (LOKI_E10_TASK_TEXT) or issue.json (LOKI_E10_ISSUE_JSON, default <runDir>/issue.json); outputs task text, title, repo, resumed for later stages.
import { clipWords, stderrIsTty, taskTitle } from "../../util/term_width.ts"; import { readJudgedSize, SPLIT_PART_ENV } from "../sizing.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { STAGE_BUDGETS, workRoadOn, type RunContext, type RunnerName, type Stage, type StageResult, type TestMap } from "../types.ts";
import { buildRepoMap } from "../repomap.ts";
import { cachedRepoMap, readTestMapCache, repoCacheDir, repoKey, writeTestMapCache } from "../cache.ts";
import { githubRepoFromUrl, readOriginUrl } from "../supervisor.ts";
import { type AlreadyDoneResult, buildAlreadyDoneCommentArgv, checkAlreadyDone, renderAlreadyDoneComment } from "../already_done.ts";
import { deferAlreadyDone, speedEnabled } from "../../features/speed/already_done_async.ts";
import { hooks } from "../hooks.ts";
import { snapshotContract } from "../../features/contract.ts";
import { intakeBaseMerge, intakePrBase, lazyZeroBaseline, stackedOnLokiRun, startFromRefusal, unmergedEvidence, unmergedEvidenceNote } from "../../util/base_guard.ts";
import { ignoreSnapshot } from "../../util/check_result.ts"; import { intakeProjectModel } from "../../project_model/discover.ts"; import { INSTALL_CAP_MS, intakeDeps, type DepsTiming, type IntakeTiming, type PhaseTiming } from "../../project_model/install.ts"; import { sha256 } from "./seal.ts"; import { splitDirty, untrackedAtIntake, snapshotUntracked } from "../../e10ext/preexisting_dirty.ts";
import { issueAcceptance } from "../../util/intent_card.ts"; import { fullSpecText } from "../../util/spec_file.ts"; import { safeGit } from "../../util/safe_git.ts"; import { hiddenRunnerConfigs } from "../../features/runner_config.ts"; import { baseOnDemandOn, multiPackageRepo, baselineCmdS, BASELINE_CMD_TIMEOUT_S, ensureProfile, intakeBudgetNote, intakeCapS, readinessNotice, writeBaselineRecord, repoReadiness, SUITE_BASELINE_BUDGET_S } from "../../runner/repo_profile.ts";
import { GUIDE_FILES, snapshotGuides } from "../../project_model/guides.ts"; import { filesAtRef, instructionRef } from "../../e10ext/knowledge_facts.ts"; import { verifyCommandRows } from "../../project_model/package_suite.ts"; import { untestableReason } from "../testmap.ts";
import { ambiguityGate, rankedRemedy, rankedRemedyEnabled, voteOpenChoices, type ChoiceCtx } from "../../features/spec_ambiguity.ts"; import { triageGate } from "../../features/triage.ts";
import { confirmPreflightStop, preflightOverturnLine, readPreflight, type PreflightReport } from "../../features/issue_preflight.ts"; import { execSpecPrefetchOn, prefetchExecSpec } from "../../features/exec_spec.ts"; import { wallEnabled } from "../sizing.ts"; import { wallConcurrent } from "../../util/wall_knobs.ts";
export interface IntakeOptions { taskText?: string; issueJsonPath?: string; }
interface IssueFields { state: string | null }
/** owner/repo#number, when the issue JSON carries both (GitHub); null for anything else, never guessed. */
function issueRefOf(raw: { repo?: unknown; number?: unknown }): string | null { return typeof raw.repo === "string" && raw.repo && typeof raw.number === "number" ? `${raw.repo}#${raw.number}` : null; }
function git(repoDir: string, args: string[]): string { return safeGit(repoDir, args).trim(); }
/** Tracked-only dirty check: untracked files never block Intake. */
function dirtyTrackedFiles(repoDir: string): string[] {
  const out = git(repoDir, ["status", "--porcelain", "--untracked-files=no"]); return out === "" ? [] : out.split("\n").filter((l) => !/^[ MADRCU?!]{1,2} (.+)$/.exec(l)?.[1]!.split(" -> ").every((f) => /^"?\.loki\//.test(f))); // FC-LOKI-DIR-DIRT: .loki/ is Loki's own state (excluded from every diff and commit); a repo that once committed it is never dirty through it. The caller's trim can eat line 1's leading space, hence the 1-2 char status
}
function ensureBranch(repoDir: string, branch: string, from?: string): void {
  try { safeGit(repoDir, ["checkout", "-b", branch, ...(from ? [from] : [])], { repoDrivers: true }); } catch {
    // Resume, or the branch already exists for another reason: reuse it.
    safeGit(repoDir, ["checkout", branch], { repoDrivers: true });
  }
}
/** Appends ".loki/" to .git/info/exclude, once. Not .gitignore, so it adds no diff. */
function excludeLokiDir(repoDir: string): void {
  // A linked worktree has a .git FILE; ask git where info/exclude lives (the common dir).
  let path = join(repoDir, ".git", "info", "exclude");
  try { path = resolve(repoDir, git(repoDir, ["rev-parse", "--git-path", "info/exclude"])); } catch { /* keep the plain-checkout path */ }
  const existing = existsSync(path) ? readFileSync(path, "utf8") : ""; if (existing.split("\n").some((l) => l.trim() === ".loki/")) return;
  mkdirSync(dirname(path), { recursive: true }); const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  appendFileSync(path, `${sep}.loki/\n`);
}
function loadIssue(path: string): IssueFields {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return { state: typeof raw.state === "string" ? raw.state.toLowerCase() : null };
}
/** The separate already-done confirmation session runs for issue tasks (an issue can be stale) and when LOKI_E10_ALREADY_DONE_CHECK=1. A direct task skips it: the implement session already answers LOKI_ALREADY_DONE with file:line evidence, so the outcome stays reachable without a second session (h2h 2026-11-01: 20 of 48 runs paid for it, none was already done). */
export const alreadyDoneCheckOn = (source: "text" | "issue", env: NodeJS.ProcessEnv = process.env): boolean => (source === "issue" && !env[SPLIT_PART_ENV]) || env.LOKI_E10_ALREADY_DONE_CHECK === "1"; // #827: a part of a split or a program (its issue file is the driver's, never a stale issue) asks no separate already-done session; its implement session still answers LOKI_ALREADY_DONE
/** True only on a deterministic, positive signal: a false negative (state unknown) must never claim already-done. */
function isAlreadyDone(issue: IssueFields): boolean { return issue.state === "closed"; } // gh 2.105.0 reports no merged flag on closedByPullRequestsReferences, so the issue state is the only signal here (loki-mode#723); the preflight stop checks the merged pull request itself
/** SPEED-EXEC-SPEC-PREFETCH: start the exec-spec generator call the Wall stage will make on the lean path (wall.ts wallRoute decides, for both), so the model writes while intake runs the
 *  baseline. Off the lean path, with the Wall authored alongside implement, under the CLI invoker or with exec spec off, nothing starts. Never throws. */
async function prefetchLeanExecSpec(ctx: RunContext, task: string, repoMap: ReturnType<typeof buildRepoMap>, testmap: TestMap, signal: AbortSignal): Promise<PhaseTiming> {
  if (!execSpecPrefetchOn()) return { skipped: "the CLI invoker or exec spec off" };
  try {
    const { wallRoute, execSpecCall } = await import("./wall.ts"); // lazy: wall.ts imports the verify stage
    const route = wallRoute(ctx, task, repoMap, testmap);
    if (!route.lean) return { skipped: "not the lean path: no exec spec call to start" };
    if (wallEnabled() && wallConcurrent()) return { skipped: "the Wall is authored alongside implement" };
    return prefetchExecSpec(execSpecCall(ctx, task, route.runners, testmap.tests.map((t) => t.path), signal)) ? { ms: 0 } : { skipped: "the exec spec prelude starts no call" };
  } catch { return { skipped: "prefetch setup failed" }; }
}
export async function runIntake(ctx: RunContext, signal: AbortSignal, opts: IntakeOptions = {}): Promise<StageResult> {
  const held: { fold: string | null } = { fold: null }; // per call: set only when the supervisor would fold the Readiness line into the last line; a failed intake never reaches that line, so it is printed here
  const flush = (): void => { if (held.fold) process.stderr.write(`${held.fold}\n`); held.fold = null; };
  let r: StageResult;
  try { r = await runIntakeBody(ctx, signal, opts, held); } catch (e) { flush(); throw e; }
  if (r.status === "failed") flush();
  return r;
}
async function runIntakeBody(ctx: RunContext, signal: AbortSignal, opts: IntakeOptions, held: { fold: string | null }): Promise<StageResult> {
  const t0 = Date.now(); if (signal.aborted) return { status: "failed", data: {}, reason: "aborted before intake started" };
  const { blocking: dirty, preexisting } = splitDirty(ctx.repoDir, dirtyTrackedFiles(ctx.repoDir));
  if (dirty.length > 0) return { status: "failed", data: { blocker: "dirty_tracked_tree" }, reason: `dirty tracked tree: ${dirty.join(", ")}; loki never stashes or commits your edits: commit them or run git stash push -m wip yourself, then rerun the same command` }; // AN-08: the class travels in the stage.failed event
  let baseSha = git(ctx.repoDir, ["rev-parse", "HEAD"]); const startBranch = ((): string | null => { try { return git(ctx.repoDir, ["symbolic-ref", "-q", "--short", "HEAD"]) || null; } catch { return null; } })(); // RW-01: a detached HEAD checkout has no branch (symbolic-ref -q exits 1); the run starts from that commit like any other
  // FC-STACKED-ON-LOKI-RUN (the success note is the start line plus the stacked_loki_skip event data, never raw stderr): HEAD is an earlier run's unaccepted output (every commit past the PR target is a Loki-Run commit): branch from the PR target tip, leave that branch untouched.
  // PR-BASE begin (util/base_guard.ts prBasePlan, decided by the supervisor before any spend): the user's branch tip is not in the pull request's target, so the run branch is created from the target tip. The user's branch is never moved; a checkout git refuses is a refusal here, never a fall back to HEAD.
  const startFrom = /^[0-9a-f]{40}$/.test(process.env.LOKI_E10_START_FROM ?? "") ? process.env.LOKI_E10_START_FROM! : null;
  if (startFrom) { try { safeGit(ctx.repoDir, ["checkout", "-b", ctx.branch, startFrom], { repoDrivers: true }); baseSha = startFrom; ctx.baseSha = baseSha; } catch { return { status: "failed", data: { blocker: "base_not_in_target" }, reason: startFromRefusal(process.env.LOKI_E10_PR_TARGET ?? startFrom, startBranch, ctx.repoDir) }; } }
  // PR-BASE end
  let stacked = startFrom ? null : stackedOnLokiRun(ctx.repoDir); if (stacked) { try { ensureBranch(ctx.repoDir, ctx.branch, stacked.base_sha); baseSha = stacked.base_sha; ctx.baseSha = baseSha; } catch { stacked = null; process.stderr.write(`${stderrIsTty() ? "\r\x1b[2K" : ""}engine10: skip not applied (checkout failed); base stays HEAD\n`); } } if (!stacked && !startFrom) ensureBranch(ctx.repoDir, ctx.branch);
  // SEAL-ASSUME-02: ignore_snapshot is taken at each return below, after the baseline run (ensureProfile) and the dependency install (intakeDeps): the ignored files Loki itself produced are the start state, only the agent's changes are noted.
  const tree = git(ctx.repoDir, ["rev-parse", "HEAD^{tree}"]); excludeLokiDir(ctx.repoDir);
  const issueJsonPath = opts.issueJsonPath ?? process.env.LOKI_E10_ISSUE_JSON ?? join(ctx.runDir, "issue.json");
  const taskText = opts.taskText ?? process.env.LOKI_E10_TASK_TEXT;
  let source: "text" | "issue"; let taskSha256: string;
  let task = taskText ?? "";
  let alreadySatisfied = false;
  let preflight: PreflightReport | null = null; // issue intake preflight (features/issue_preflight.ts): the supervisor's gh and git report, read back from the run dir
  let issueRef: string | null = null; let issueComments: NonNullable<ChoiceCtx["comments"]> = [];
  if (existsSync(issueJsonPath)) {
    source = "issue";
    const raw = readFileSync(issueJsonPath, "utf8");
    taskSha256 = sha256(raw);
    const i = JSON.parse(raw) as { title?: unknown; body?: unknown; repo?: unknown; number?: unknown; comments?: unknown };
    task = [i.title, i.body].filter((x) => typeof x === "string" && x !== "").join("\n\n");
    const recorded = readPreflight(ctx.runDir); preflight = confirmPreflightStop(recorded, ctx.repoDir, baseSha); const overturned = preflightOverturnLine(recorded, preflight); if (overturned) process.stderr.write(`${overturned}\n`); if (preflight) ctx.emit("issue.preflight", "intake", { issue: preflight.issue, calls: preflight.calls, seconds: preflight.seconds, prior_art: preflight.prior_art.length, covering_open: preflight.prior_art.filter((r) => r.kind === "pr" && r.state === "OPEN" && r.closes === "yes").map((r) => r.number), unknown: preflight.unknown.length, stop: preflight.stop?.kind ?? null });
    alreadySatisfied = isAlreadyDone(loadIssue(issueJsonPath)) || preflight?.stop !== undefined; // a merged pull request that closes the issue and is on this base stops the run with its evidence
    issueRef = issueRefOf(i);
    if (Array.isArray(i.comments)) issueComments = i.comments.filter((c): c is NonNullable<ChoiceCtx["comments"]>[number] => typeof c?.author === "string" && typeof c?.association === "string" && typeof c?.body === "string"); // fetch_issue kept only OWNER, MEMBER and COLLABORATOR comments
  } else if (taskText !== undefined) {
    source = "text";
    taskSha256 = sha256(taskText);
  } else {
    return { status: "failed", data: {}, reason: "no task text and no issue.json: nothing to intake" };
  }
  const origin = readOriginUrl(ctx.repoDir);
  // resumed is constant false: the engine has no resume.
  const evidence = hooks.runtimeEvidence?.(task) ?? null; // GAME10-08a: pasted traces, request/response pairs and tracker URLs, recorded with a content hash; data only, never run
  const asks = source === "issue" || workRoadOn() ? issueAcceptance(source === "text" ? fullSpecText(task) : task) : []; // BIG-SPEC: a spec given as its file has its acceptance lines read from the whole file, not the head the task carries // RW-02 ONE ROAD: a text task on the work road has its own acceptance list read the same way // Q1 ISSUE-ACCEPTANCE: the issue's own acceptance list, verbatim (util/intent_card.ts); absent when it has none, so other runs keep their keys
  const cont = source === "issue" && existsSync(join(ctx.runDir, "continue.json")) ? await import("../../commands/issues_run.ts").then((m) => { const c = m.readContinue(ctx.runDir); return c ? { c, block: m.continueTaskBlock(c) } : null; }) : null; // #687: a continued draft; its holds join the issue text as the work
  if (source === "issue" && existsSync(join(ctx.runDir, "continue.json")) && (!cont || cont.c.base_sha !== baseSha)) return { status: "failed", data: {}, reason: cont ? `continue: the run started at ${baseSha.slice(0, 12)}, not at the draft's base ${cont.c.base_sha.slice(0, 12)}` : "continue: continue.json is unreadable; nothing was changed" };
  if (cont) task += cont.block;
  const common = { ...intakePrBase(ctx.repoDir, process.env, startBranch, startFrom !== null), ...(preflight ? { issue_preflight: preflight } : {}), ...(asks.length ? { issue_acceptance: asks } : {}), ...(evidence ? { runtime_evidence: evidence } : {}), ...(stacked ? { stacked_loki_skip: stacked } : {}), task, ...(cont ? { continued_from: { pr_url: cont.c.pr_url, branch: cont.c.branch, head_sha: cont.c.head_sha, holds: cont.c.holds.length, ...(cont.c.continues ? { continues: { run_id: cont.c.continues.run_id, lines_met: cont.c.continues.lines_met, lines_total: cont.c.continues.lines_total, findings: cont.c.continues.findings, fix_run: cont.c.continues.fix_run, proof_reused: !!cont.c.continues.proof } } : {}) } } : {}), ...(source === "issue" ? { title: clipWords(task.split("\n")[0]!.trim(), 72) /* E1: cut at a word with "...", never mid-word; the full task stays in data.task */ } : ((mt) => ({ title: taskTitle(task, mt), title_source: mt ? "model" : "task" }))(readJudgedSize(ctx.runDir)?.title)) /* CLEAN-TITLE: a text task gets the title the intake judge wrote (or its first clause); the full task stays in data.task */, repo: githubRepoFromUrl(origin) ?? origin, resumed: false, contract_snapshot: snapshotContract(ctx.repoDir), preexisting_untracked: untrackedAtIntake(ctx.repoDir), preexisting_untracked_blobs: snapshotUntracked(ctx.repoDir), ...(Object.keys(preexisting).length > 0 ? { preexisting_dirty: preexisting } : {}) };
  if (alreadySatisfied) {
    // Deterministic exit: no repo/test map needed, and never a session/LLM call.
    return { status: "completed", data: { ...common, ignore_snapshot: ignoreSnapshot(ctx.repoDir), task_sha256: taskSha256, source, base_sha: baseSha, tree, branch: ctx.branch, already_satisfied: true, ...(preflight?.stop ? { evidence: preflight.stop.evidence, covered_by_pr: preflight.stop.pr } : {}) } };
  }
  const choiceCtx: ChoiceCtx = { repoDir: ctx.repoDir, comments: issueComments }, votes = await voteOpenChoices(task, choiceCtx); const gate = triageGate(task, ctx.repoDir, ambiguityGate(task, { ...choiceCtx, votes })); const ambiguity = gate.data; // precedent vote (spec_ambiguity.ts voteOpenChoices): one tool-less call per undecided either/or with siblings; the settled choice lines go to the assumptions (receipt, brief, label); nothing here stops a run (RELEASE A: what the request leaves open is asked by the understand call in the plan stage); triage (features/triage.ts) only records the class here
  if (gate.stop) return { status: "failed", data: { ...common, task_sha256: taskSha256, source, base_sha: baseSha, tree, branch: ctx.branch, ...gate.stop.failData }, reason: gate.stop.reason };
  mkdirSync(ctx.runDir, { recursive: true });
  const repomapRef = join(ctx.runDir, "repomap.json");
  const cacheDir = repoCacheDir(repoKey(null, ctx.repoDir)); // same dir sizing.ts and context.ts read; keyed by HEAD^{tree}, so an unchanged tree skips the repo walk and test detection
  const tm: IntakeTiming = { setup: { ms: Date.now() - t0, at: 0 } }, lap = (): (() => number) => { const t = Date.now(); return () => Date.now() - t; }, at = (): number => Date.now() - t0; let walkCached = true; const walkAt = at(), walkEnd = lap(); // every phase carries `at`, its start in ms after intake began
  let repoMap: ReturnType<typeof buildRepoMap>;
  try { repoMap = cachedRepoMap(cacheDir, tree, () => { walkCached = false; return buildRepoMap(ctx.repoDir); }); } catch (e) { const m = e instanceof Error ? e.message : String(e); if (!m.startsWith("repository map not built")) process.stderr.write(`loki: the repository map failed (${m.split("\n")[0]}); continuing without one\n`); repoMap = { files: [], entries: [], truncated: false }; } // a file-list failure was already said on stderr by listRepoFiles; any other reason is printed here. Nothing was cached: this run goes on without a map, the next run tries again
  writeFileSync(repomapRef, JSON.stringify(repoMap));
  let testmap = readTestMapCache(cacheDir, tree);
  if (!testmap) { walkCached = false; testmap = await ctx.tests.detect(ctx.repoDir); try { writeTestMapCache(cacheDir, tree, testmap); } catch { /* an unwritable cache only costs the next run a rebuild */ } }
  tm.repo_walk = { ms: walkEnd(), at: walkAt, cached: walkCached };
  tm.exec_spec_prefetch = await prefetchLeanExecSpec(ctx, task, repoMap, testmap, signal); // SPEED-EXEC-SPEC-PREFETCH: the Wall stage's generator call starts now and runs while the baseline below does
  let guideRef: string | null = null; try { guideRef = instructionRef(ctx.repoDir, { ...process.env, LOKI_E10_BASE_SHA: ctx.baseSha }); } catch { guideRef = null; } // READ PATH (ADR-0007 section 5): AGENTS.md and the other guides at the base on the default branch, never the run branch; null (no repository or no commit): the working tree
  const guidesAtBase = guideRef ? (rel: string): Map<string, string> => new Map(filesAtRef(ctx.repoDir, guideRef!, GUIDE_FILES.map((f) => (rel === "." ? f : `${rel}/${f}`))).map((x) => [x.path.slice(rel === "." ? 0 : rel.length + 1), x.text])) : undefined;
  const guides = snapshotGuides(ctx.repoDir, repoMap.files.filter((f) => /(?:^|\/)(?:AGENTS|CLAUDE|CONTRIBUTING|README)\.md$/.test(f) && f.includes("/") && f.split("/").length <= 4).map((f) => dirname(f)), guidesAtBase); // REPO-GUIDES: the repository's own test and setup instructions, read once here (no model call) and kept for the run
  const baselineAt = at(), baselineEnd = lap(), baselineOn = process.env.LOKI_REPO_BASELINE !== "0";
  const defer = baselineOn && baseOnDemandOn() && multiPackageRepo(ctx.repoDir); // RW-01: a multi-package repository runs no suite on base before the model starts; verify measures on base what is red on head
  const icap = intakeCapS(), built = baselineOn ? ensureProfile(ctx.repoDir, { timeoutS: icap === null ? baselineCmdS(ctx.capS) : Math.min(baselineCmdS(ctx.capS), icap), ...(defer ? { defer: true } : {}) }) : null, baselineMs = baselineEnd(); if (icap !== null && built && !built.reused && built.profile.baseline.timed_out && icap < baselineCmdS(ctx.capS)) intakeBudgetNote(baselineMs / 1000, "root baseline cut off on base"); // R3 LOKI_E10_INTAKE_CAP_S: the root baseline and the suite baselines below share one budget // REPOMEM: commands + a baseline test run on the untouched tree, reused while the manifests are unchanged; never throws
  const readiness = built ? readinessNotice(ctx.repoDir, repoReadiness(built.profile, undefined, built.profile.commands.some((c) => c.kind === "test") ? [] : verifyCommandRows(ctx.repoDir, testmap as { runners: RunnerName[]; evidence?: Partial<Record<RunnerName, string>> }))) : null; // once per repo and score: a repo-config grade is not part of every run's outcome
  if (readiness && process.env.LOKI_E10_READINESS_FOLD === "1") held.fold = readiness;
  else if (readiness) process.stderr.write(`${readiness}\n`); // FV-readiness-env-3; D48 default mode: the supervisor folds it into the last line instead
  const untestable = untestableReason(testmap.runners, repoMap.files, process.env, ctx.repoDir); // FR05: said before any session, on every run, never folded
  if (untestable) process.stderr.write(`${stderrIsTty() ? "\r\x1b[2K" : ""}loki: cannot run this repo's tests on this machine: ${untestable}. The run continues, but it cannot end VERIFIED.\n`);
  // E-66: "already implemented" as a first-class outcome. A deterministic evidence search over repoMap/testmap/CHANGELOG, confirmed by one short cheap-model session that must cite files; no candidate evidence means no session call (checkAlreadyDone's own gate).
  const adOn = alreadyDoneCheckOn(source), adAt = at(), adEnd = lap(), already = speedEnabled() || !adOn ? null : await checkAlreadyDone(ctx, signal, task, repoMap, testmap); tm.already_done = !adOn ? { skipped: "direct task: the implement session reports LOKI_ALREADY_DONE itself" } : speedEnabled() ? { skipped: "deferred past intake (LOKI_SPEED)" } : { ms: adEnd(), at: adAt }; // D61-04: LOKI_SPEED=1 defers it past intake
  const alreadyData = (already: AlreadyDoneResult): Record<string, unknown> => {
    // The comment always exists (there is always something to tell the operator once evidence confirms no change is needed); only an issue run has somewhere to post it, so only that case gets an
    // argv. A text run gets the same body, but printed by the CLI (main(), below) instead -- posting an issue comment for a run with no issue would be meaningless.
    const comment = renderAlreadyDoneComment(already.evidence);
    const bodyFile = join(ctx.runDir, "already-done-comment.md");
    writeFileSync(bodyFile, comment, "utf8");
    const commentArgv = source === "issue" && issueRef ? buildAlreadyDoneCommentArgv(ctx.runId, issueRef, bodyFile) : undefined;
    return { already_satisfied: true, evidence: already.evidence, iteration_ids: [`${ctx.runId}-already-done`], comment, ...(commentArgv ? { comment_argv: commentArgv } : {}) };
  };
  const remedy = rankedRemedyEnabled() ? rankedRemedy(task) : null; // F1 LOKI_E10_RANKED_REMEDY: the issue's first-ranked remedy (deterministic), read by implement
  const base = { ...common, ...ambiguity, ...(remedy ? { ranked_remedy: remedy.first } : {}), task_sha256: taskSha256, source, base_sha: baseSha, tree, branch: ctx.branch, ...(readiness ? { readiness } : {}), ...(untestable ? { untestable } : {}), ...(guides.tests.length || guides.setup.length || guides.bans.length || guides.ignored.length ? { repo_guides: guides } : {}) };
  // FC-15: the claim rests on the PR target. Evidence only in target..HEAD means no claim; Loki's own work there is reported, never refused.
  const stale = already ? unmergedEvidence(ctx.repoDir, already.paths, startBranch) : null;
  if (already && !stale) return { status: "completed", data: { ...base, ignore_snapshot: ignoreSnapshot(ctx.repoDir), ...alreadyData(already) } };
  if (stale) process.stderr.write(`engine10: ${stale.lokiOwn ? unmergedEvidenceNote(stale) : `evidence for the task is on ${stale.branch ?? "HEAD"} but not on ${stale.target}; implementing`}\n`); // L5/L6: the operator sees it when the run goes on to implement
  const pmAt = at(), pmEnd = lap(), pm = await intakeProjectModel(ctx, signal, t0, testmap); tm.project_model = Object.keys(pm).length ? { ms: pmEnd(), at: pmAt, cached: (pm["project_model"] as { cached?: boolean }).cached === true } : { skipped: "project model disabled or unavailable" }; const dt: DepsTiming = {}, depsAt = at(), depsData = await intakeDeps(icap === null ? ctx : { ...ctx, baselineLeftS: Math.max(0, icap - Math.ceil(baselineMs / 1000)) }, signal, testmap.runners, dt); if (baselineOn) writeBaselineRecord(ctx.repoDir, ctx.runDir);
  tm.deps_install = dt.install && "ms" in dt.install ? { ...dt.install, at: depsAt } : dt.install ?? { skipped: "install step did not run" }; tm.suite_baseline = baselineOn ? { ms: baselineMs + (dt.baseline_ms ?? 0), at: baselineAt, cached: built?.reused ?? false } : { skipped: "LOKI_REPO_BASELINE=0" };
  const zbAt = at(), zbEnd = lap(), zero_baseline = lazyZeroBaseline(ctx.repoDir); tm.zero_baseline = { ms: zbEnd(), at: zbAt }; tm.zero_probe = { skipped: "lazy: verify measures only its zero-run candidates on base (util/base_guard.ts lazyZeroBaseline)" }; // recorded last, after Loki's own install and baseline: since_ms is when an agent could first touch the environment
  let baseSync: Record<string, unknown> | null = null; // BASE-SYNC (#762): the draft head merged with its moved target; the baseline above ran on the target tip
  if (cont?.c.base_merge && /^[0-9a-f]{40}$/.test(cont.c.base_merge.target_sha) && /^[0-9a-f]{40}$/.test(cont.c.base_merge.orig_base)) { const bm = cont.c.base_merge, r = intakeBaseMerge(ctx.repoDir, ctx.runId, ctx.branch, cont.c.head_sha, bm); if (r.ok) baseSync = { state: r.state, target: bm.target, target_sha: bm.target_sha, orig_base: bm.orig_base, head: cont.c.head_sha, conflicts: r.conflicts }; else { baseSha = bm.orig_base; ctx.baseSha = baseSha; baseSync = { state: "failed", target: bm.target, target_sha: bm.target_sha, orig_base: bm.orig_base, head: cont.c.head_sha, why: r.why }; process.stderr.write(`loki: ${r.why}; the run builds on the draft as before (its baseline ran on ${bm.target})\n`); } }
  else if (cont) { try { safeGit(ctx.repoDir, ["merge", "--ff-only", "--quiet", cont.c.head_sha], { repoDrivers: true }); } catch { return { status: "failed", data: { ...base }, reason: `continue: could not move ${ctx.branch} from the base ${baseSha.slice(0, 12)} to the draft head ${cont.c.head_sha.slice(0, 12)} (a file in the way?); nothing was changed` }; } } // #687: the baseline above ran on the base; the work goes on from the draft's head
  else if (source === "issue") { // CLAIM-FENCE (ADR-0007): the run's work goes on from its empty claim commit, so its one push fast-forwards the claimed branch; the base stays the measured base
    const cl = await import("../../commands/issues_run.ts").then((m) => m.heldClaim(ctx.runDir)).catch(() => null), par = ((): string => { try { return cl ? git(ctx.repoDir, ["rev-parse", `${cl.tip}^`]) : ""; } catch { return ""; } })();
    if (cl && cl.mode === "created" && cl.base === baseSha && par === baseSha) { try { safeGit(ctx.repoDir, ["merge", "--ff-only", "--quiet", cl.tip], { repoDrivers: true }); } catch { process.stderr.write(`loki: the run branch could not take its claim commit ${cl.tip.slice(0, 12)}; it publishes on ${ctx.branch} instead\n`); } }
    else if (cl && cl.mode === "created") process.stderr.write(`loki: the claim commit ${cl.tip.slice(0, 12)} is not on this run's base ${baseSha.slice(0, 12)}; the run publishes on ${ctx.branch} instead\n`);
  }
  const data = { ...base, ...(baseSync ? { base_sync: baseSync, base_sha: baseSha } : {}), ...(stale?.lokiOwn ? { unmerged_loki_work: { branch: stale.branch, target: stale.target, commits: stale.commits, message: unmergedEvidenceNote(stale) } } : {}), ...pm, ...depsData, zero_baseline, hidden_cfg: (() => { try { return hiddenRunnerConfigs(ctx.repoDir); } catch { return null; } })(), ignore_snapshot: ignoreSnapshot(ctx.repoDir), intake_timing: tm, repomap_ref: repomapRef, testmap, already_satisfied: false };
  if (speedEnabled() && adOn) deferAlreadyDone(ctx, signal, task, repoMap, testmap, (a) => { if (unmergedEvidence(ctx.repoDir, a.paths, startBranch)) throw new Error("evidence not on the PR target"); Object.assign(data, alreadyData(a)); });
  return { status: "completed", data };
}
export const stage: Stage = {
  name: "intake",
  ...STAGE_BUDGETS.intake, limitS: STAGE_BUDGETS.intake.limitS + INSTALL_CAP_MS / 1000 + BASELINE_CMD_TIMEOUT_S + SUITE_BASELINE_BUDGET_S, // one table (types.ts); discovery gets what remains of its limit, plus the FC-DEPS-NOT-INSTALLED install and per-command baseline caps
  run: (ctx, signal) => runIntake(ctx, signal),
};
