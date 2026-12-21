// E-15: Wall author (ENGINE.md 4). One provider session, cwd a fresh temp dir holding only task.md and repomap.txt (never sees the code), writes loki_wall_* tests, copied into the repo (never on abort/kill/timeout, E-54) and
// sealed under <runDir>/wall/ (sha256 each); wall.sealed before Implement; clean base-tree pass short-circuits to already_satisfied. E-64: skipped outright on the small-task lean path (plan.ts logs the same decision).
import type { ServedRun } from "../../util/mutation_proof.ts";
import { specificPin } from "../../util/claude_model.ts";
import { wallOnLeanOn } from "../../util/wall_knobs.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { goPackagePath } from "../../runner/repo_profile.ts";
import { wallRequiredCases } from "../../features/self_review.ts";
import { basename, dirname, join, relative } from "node:path";
import { defaultBudgetsOn, type RunContext, type RunnerName, type Stage, type StageResult, type TestMap, type TestRef, taskBlock } from "../types.ts";
import { clauseDroppedNote, extractClauses, untaggedClauses, type ClauseSet } from "../../util/spec_file.ts";
import { unitSpec } from "../../features/speed/unit_mode.ts";
import type { ReadOnlyFile } from "./implement.ts";
import { withStagePrefix } from "../../features/lean_prefix.ts";
import { RUNNER_HINT, wallManifestFor } from "../../e10ext/wall_hints.ts";
import { hasRelevantTests, isTinyGreenfield, WALL_TINY_BOUND, loadRepoMap, namedFiles, planMode, repoMapText, sizeFor, sizeTask, smallTaskPath, wallEnabled, wallFirstModel, wallLimitS, wallOutputCap, wallModel, capToRunTier } from "../sizing.ts";
import { sha256, wallGreenOnBaseOf } from "./seal.ts"; import { publishSealed, removeHoldout, sealStageDir, stashHoldout, wallHoldoutRatio } from "../../util/holdout.ts";
import { clauseEvidenceBlock, evidenceOf, ingestWallCases, wallCasesBrief, wallCasesRunner, withUnreproducedEvidence, type WallEvidence } from "../../util/wall_cases.ts"; import { commandFor } from "./verify.ts"; import { guessRunner, harnessRunners, missingStackTool, projectInterpreter, type EngineTestMap } from "../testmap.ts";
import type { ProjectApi } from "../../project_model/api.ts"; import { loadProjectApi } from "../../project_model/resolve.ts";
import { failIds } from "../failures.ts";
import { baseFailureClass, type FailureClass, proofExcerpt, sealedWallDir, assertionFailure, proofGoPanicOn, proofDidNotRaiseOn, pytestDidNotRaiseOnly, pytestFailedCaseTexts, baseAssertFrames, reportedNeedsSource, type ReportedErrors, baseJobs, classify, plannedGoDir, goPackageBrief, goPackageClash, corroboratePass, corroborateGoPassSync, goRunner, harnessSkipCode, classifyCheck, mapPool, NO_RUNNER_REASON, notRunReason, plainTestEnv, spawnCollect, spawnGroupSync, stripAnsi } from "../../util/check_result.ts";
import { conventionViolation, conventionsBrief, dotenvFileRead, outOfRepoReask, outOfRepoTarget, phantomReason, phantomRepoPaths, readPackageConventions, rustArities, rustCallClash, vacuousCheck } from "../../project_model/conventions.ts"; // FC-23

import { dotnetTestProject } from "../../util/stack_tools.ts";
import { EXEC_SPEC_BRIEF_FILE, EXEC_SPEC_TELEMETRY_FILE, execSpecAuthor, execSpecEnabled, execSpecModel } from "../../features/exec_spec.ts"; import { probeIntake, tournamentEnabled, writeTournamentInput } from "../../features/tournament.ts"; import { wallConcurrent } from "../../util/wall_knobs.ts"; import { nrdEnabled, nrdProbeIntake } from "../../features/no_regression.ts";
const WALL_PREFIX = "loki_wall_";

export interface WallSealedFile { path: string; sha256: string; runner?: RunnerName; } // path: absolute, in the repo working tree

// Runs the sealed Wall tests on the base tree; local since types.ts has no "execute tests" contract yet. not_run (D42 (3)): no real result; counts toward neither pass nor fail. Optional for pre-D42(3) fakes.
/** interpreter: "system" is set by the base runner itself when the file ran under the system interpreter, so no caller keys a decision on the reason wording */
export interface NotRunRow { file: string; reason: string; interpreter?: "system"; }
export interface BaseTestRunner { run(repoDir: string, files: TestRef[]): { pass: number; fail: number; not_run?: number }; /** FC-69: why each not_run file of the LAST run was not executed */ lastNotRunFiles?: NotRunRow[]; /** TEN-SPEED-19: one result per file, input order, at most `jobs` processes at once */ runEach?(repoDir: string, files: TestRef[], jobs: number, corroborate?: boolean): Promise<BaseEachResult[]>; }
export const BASE_RUN_TIMEOUT_MS = 60_000; // same per-check budget as verify.ts's CHECK_TIMEOUT_MS
/** NO-DEFAULT-BUDGET: a base run's per-file limit, BASE_RUN_TIMEOUT_MS only with LOKI_E10_DEFAULT_BUDGETS=1; otherwise none, and a file's run stops only
 *  after cmdSilenceS() with no output (spawnGroupSync and spawnCollect arm the silence guard for a non-finite limit), as a verify check does. */
export const baseRunTimeoutMs = (env: NodeJS.ProcessEnv = process.env): number => (defaultBudgetsOn(env) ? BASE_RUN_TIMEOUT_MS : Infinity);
export { sealedWallCopy, sealedWallDir } from "../../util/check_result.ts";
export { classify, notRunReason, pytestCollectionIsRed } from "../../util/check_result.ts"; // moved to util/check_result.ts (core line budget)
// One process per file, through verify's own interpreter resolution (E-98a) so a missing `python` is never misread as a failing test. env is explicit, matching verify.ts's runOnce (its default PATH lookup can otherwise resolve a
// snapshot from process start, not the live env).
export class RealBaseTestRunner implements BaseTestRunner {
  lastNotRunFiles: NotRunRow[] = []; lastFailLines: Record<string, string[]> = {}; // AWE-2: each failing file's own output lines (proofExcerpt), read by the proof card; never a verdict input
  lastAssertFrames: Record<string, number[][] | null> = {}; lastDnrCases: Record<string, string[] | null> = {}; // PROOF-DID-NOT-RAISE: per file whose base failure counted only through DID NOT RAISE, its failing test cases (pytestFailedCaseTexts); a verdict input (seal.ts failThenPass) // RELEVANCE-PER-CASE: unlike lastFailLines, a verdict input: per file whose base failure counted as an assertion, the frame lines of each assertion block in that file (baseAssertFrames), read by seal.ts proofRelevance
  lastIds: Record<string, string[]> = {}; // #873: the failing cases each file printed; seal.ts measures the lines those cases run
  lastOut: Record<string, string> = {}; // #938: the end of each red file's own output; engine10/label_v2.ts compares its assertion between runs
  lastClass: Record<string, FailureClass> = {}; // #890: why each file that did not pass failed; a verdict input (util/mutation_proof.ts asks for a stub run by it)
  constructor(private readonly api?: ProjectApi | null, private readonly timeoutMs: number = baseRunTimeoutMs(), private readonly extraEnv: Record<string, string> = {}, private readonly trustSystem = false, private readonly reported: ReportedErrors = { observed: [], wanted: [] }) {} // trustSystem: the repo declares no Python environment, so the system interpreter IS its interpreter and its base result counts (seal.ts failThenPass; the Wall path never sets it). FC-01: undefined = load the repo's cached Project Model per run
  /** The same runner with `env` added to its extra env (mutation_proof.ts editableBaseEnv). */
  withEnv(env: Record<string, string>): RealBaseTestRunner { return new RealBaseTestRunner(this.api, this.timeoutMs, { ...this.extraEnv, ...env }, this.trustSystem, this.reported); }
  private given: { status: number | null; output: string } | null = null;
  /** run() of one file whose command somebody else ran, with the services the test needs: read exactly as run() reads its own. */
  async runServed(repoDir: string, f: TestRef, by: ServedRun, ms: number): Promise<ReturnType<RealBaseTestRunner["run"]>> {
    const { cmd, args, cwd } = commandFor(f, repoDir, this.api === undefined ? loadProjectApi(repoDir) : this.api);
    this.given = await by({ cmd, args: f.runner === "pytest" ? [...args, "-rfE"] : args, cwd, env: this.extraEnv, ms }); try { return this.run(repoDir, [f]); } finally { this.given = null; }
  }
  run(repoDir: string, files: TestRef[]): { pass: number; fail: number; not_run: number; assertFail: number } {
    this.lastNotRunFiles = []; this.lastFailLines = {}; this.lastAssertFrames = {}; this.lastDnrCases = {};
    this.lastClass = {};
    this.lastIds = {};
    this.lastOut = {};
    let pass = 0, fail = 0, not_run = 0, assertFail = 0; const not_run_files: NotRunRow[] = []; const api = this.api === undefined ? loadProjectApi(repoDir) : this.api; for (const f of files) {
      const { cmd, args, interpreter, cwd } = commandFor(f, repoDir, api);
      const r = this.given ?? spawnGroupSync(cmd, f.runner === "pytest" ? [...args, "-rfE"] : args, { cwd, timeoutMs: Math.max(1000, this.timeoutMs), env: { ...plainTestEnv(), ...this.extraEnv } }); // FC-69: plain env in, ANSI stripped out; group-kill launcher reaps a grandchild runner
      const status = r.status, out = stripAnsi(r.output), base = classify(f, status, out, repoDir, this.trustSystem ? undefined : interpreter);
      if (status !== 0) this.lastIds[f.path] = failIds(out);
      if (status !== 0) this.lastOut[f.path] = out.slice(-65536);
      if (status !== 0) this.lastClass[f.path] = baseFailureClass(f.runner, out, status, this.reported, ((): string => { try { return readFileSync(join(repoDir, f.path), "utf8"); } catch { return ""; } })());
      const result = base === "not_run" && status === 0 && f.runner === "go" && interpreter !== "system" && corroborateGoPassSync(classifyCheck({ kind: "test", ok: true, out, ...goRunner(cmd, args) }), out, cmd, args.filter((a, k) => a !== "-run" && args[k - 1] !== "-run"), { cwd, env: plainTestEnv() }).result === "pass" ? "pass" : base; // same Go exit 0 corroboration as runEach, synchronous
      if (result === "pass") pass++; else if (result === "fail") { fail++; this.lastFailLines[f.path] = proofExcerpt(out, [repoDir, (() => { try { return realpathSync(repoDir); } catch { return repoDir; } })()]); if (assertionFailure(f.runner, out, this.reported, reportedNeedsSource(this.reported) || (f.runner === "go" && proofGoPanicOn()) ? (() => { /* REPORTED-KIND: an observed type alone needs the test source too (pyjwt read src "" and never counted) */ try { return readFileSync(join(repoDir, f.path), "utf8"); } catch { return ""; } })() : "")) { assertFail++; this.lastAssertFrames[f.path] = baseAssertFrames(f.runner, out, f.path); if (f.runner === "pytest" && proofDidNotRaiseOn() && pytestDidNotRaiseOnly(out)) this.lastDnrCases[f.path] = pytestFailedCaseTexts((() => { try { return readFileSync(join(repoDir, f.path), "utf8"); } catch { return ""; } })(), out); } } else { not_run++; not_run_files.push({ file: f.path, reason: notRunReason(status, interpreter), ...(interpreter === "system" ? { interpreter } : {}) }); }
    }
    this.lastNotRunFiles = not_run_files; return { pass, fail, not_run, assertFail };
  }
  async runEach(repoDir: string, files: TestRef[], jobs: number, corroborate = false, remaining?: () => number): Promise<BaseEachResult[]> { // TEN-SPEED-19: same classification as run(), at most `jobs` processes at once
    const api = this.api === undefined ? loadProjectApi(repoDir) : this.api; return mapPool(files, jobs, async (f) => { const { cmd, args, interpreter, cwd } = commandFor(f, repoDir, api), r = await spawnCollect(cmd, f.runner === "pytest" ? [...args, "-rfE"] : args, { cwd, env: plainTestEnv(), timeoutMs: Math.max(1000, Math.min(this.timeoutMs, remaining?.() ?? this.timeoutMs)) }), out = stripAnsi(r.output), base = classify(f, r.status, out, repoDir, this.trustSystem ? undefined : interpreter), result = corroborate && base === "not_run" && r.status === 0 && f.runner === "go" && interpreter !== "system" && (await corroboratePass(classifyCheck({ kind: "test", ok: true, out, ...goRunner(cmd, args) }), out, cmd, args.filter((a, k) => a !== "-run" && args[k - 1] !== "-run") /* corroboration refuses the -run regex, so it reruns the package */, { cwd, env: plainTestEnv() })).result === "pass" ? "pass" : base; return { pass: +(result === "pass"), fail: +(result === "fail"), not_run: +(result === "not_run"), notRunFiles: result === "not_run" ? [{ file: f.path, reason: notRunReason(r.status, interpreter), ...(interpreter === "system" ? { interpreter } : {}) }] : [] }; }, () => remaining !== undefined && remaining() <= 0); // remaining: the caller's budget; no new file starts once it is spent
  }
}

export interface BaseEachResult { pass: number; fail: number; not_run: number; notRunFiles: NotRunRow[]; } export interface WallOptions { baseRunner?: BaseTestRunner; }
/** E-45: the Wall repo map is paths only, capped, so the (sonnet) brief stays short. */
export const WALL_MAP_MAX_LINES = 200;

/** COST-14: static output budget, placed before any run-specific text so it stays in the cache-stable prefix. */
export const WALL_OUTPUT_BUDGET = "Output budget: write one test file, one assertion block per acceptance line, no docstrings, and no closing summary.";

/** FC-WALL-OUT-OF-REPO-TARGET: static, cache-stable, sits beside the output budget before any run-specific text. */
export const WALL_REPO_PATHS = "Reach repo code by repo-relative paths, never via home dir, $HOME or ~/. A file the task names keeps that path from the repo root (a bare name such as rotate.sh is at the root), never beside your test file.";

export function buildWallBrief(task: string, repomapText = "", runners: RunnerName[] = [], hasManifest = false, conventions = "", acceptance: string[] = [], location: string | null = null, clauses: ClauseSet | null = null, evidence: WallEvidence | null = null, tiny = false): string { // location: repo-relative destination directory; "" is the repo root; null is unknown (no line)
  return withStagePrefix([
    "You are the Loki 10 Wall author.",
    WALL_OUTPUT_BUDGET,
    WALL_REPO_PATHS,
    ...(tiny ? [WALL_TINY_BOUND] : []),
    `You cannot see the repository. This directory holds only task.md and repomap.txt${hasManifest ? " and wall_manifest.txt (signatures, runner config, test layout and test-style examples)" : ""}.`,
    ...(repomapText ? [`Repository paths (repomap.txt):\n${repomapText}`] : []),
    ...taskBlock(task),
    ...(acceptance.length ? [`Acceptance criteria frozen for this unit (each must be covered by a test):\n${acceptance.map((a) => `Acceptance: ${a}`).join("\n")}`] : []),
    ...clauseEvidenceBlock(clauses, evidence),
    "Write behavioral acceptance tests that prove the task is done. A test that errors on import, uses another framework's globals, or fails for a reason unrelated to the task is discarded. Negative case: for each acceptance line include one assertion that rejects bad input or would fail before the fix.",
    `Test runner: ${runners.map((r) => RUNNER_HINT[r]).find(Boolean) ?? "the framework named in repomap.txt"}`,
    ...(conventions ? [conventions] : []),
    ...(location === "" ? ["Each file you write is copied to the repository root before it runs, so __dirname and import.meta.dir resolve to the repository root, not this directory."] : location ? [`Each file you write is copied to ${location}/ (relative to the repository root) before it runs, so __dirname and import.meta.dir resolve to that directory, not this one and not the repo root. Build repo paths from it (join(__dirname, ${[...location.split("/").filter(Boolean)].map(() => '".."').join(", ") || '"."'}, "<repo path>")) or from process.cwd() only when you know the runner starts at the root.`] : []),
    `Start file names with "${WALL_PREFIX}" (JS/TS: end in .test.<ext>). Write nothing else.`,
  ].join("\n\n"));
}

/** RunContext carries no task text; read it as intake.ts does: prior.intake.task, else issue.json title+body, else LOKI_E10_TASK_TEXT. */
export function loadTaskText(ctx: RunContext, fromPrior: string | undefined): string {
  if (fromPrior) return fromPrior;
  const issueJsonPath = process.env.LOKI_E10_ISSUE_JSON ?? join(ctx.runDir, "issue.json");
  if (existsSync(issueJsonPath)) {
    try {
      const issue = JSON.parse(readFileSync(issueJsonPath, "utf8")) as { title?: string; body?: string };
      const text = [issue.title, issue.body].filter((s) => typeof s === "string" && s.length > 0).join("\n\n");
      if (text) return text;
    } catch { /* malformed issue.json: fall through to the text-mode env var */ }
  }
  return process.env.LOKI_E10_TASK_TEXT ?? "";
}

// Alongside an existing detected test file, else by the runner's test-visibility rule. Java: the build tool only sees src/test/java (HV1-03b). Go is package-directory scoped: a test in tests/ cannot see root package code and
// only compiles through an implementer shim that is never committed, so the Wall goes beside the first planned or named .go file (the repo root without one). Every other runner sees code from a top-level tests/.
function wallTargetDir(repoDir: string, existingTests: TestRef[], runners: RunnerName[] = [], texts: string[] = []): string {
  const first = existingTests[0];
  if (!first && runners.includes("dotnet")) return join(repoDir, dirname(dotnetTestProject(repoDir) ?? "tests/x")); // R02: the Wall file must live inside a test project
  if (!first && runners.some((r) => r === "maven" || r === "gradle" || r === "javac")) return join(repoDir, "src", "test", "java"); // HV1-03b: the build tool only sees Java tests here
  if (!first && runners.includes("go")) return plannedGoDir(repoDir, texts).dir;
  return first ? join(repoDir, dirname(first.path)) : join(repoDir, "tests");
}
/** Runner for a generated file: extension decides for Python/Go, a JS/TS file takes the repo's detected JS runner; anything else never guesses (unselectable). */

/** WC-01a: what wallAuthor hands installWall. Sealed copies live under <runDir>/wall; nothing here touches repoDir. */
export interface WallAuthored { kind: "authored"; staged?: boolean; execSpec?: Record<string, unknown>; model?: string; iterationId?: string; task: string; sizeName: string; runners: RunnerName[]; targetDir: string; generated: string[]; contents: Map<string, string>; discarded: { file: string; reason: string }[]; manifestSha256?: string; holdoutDir?: string; clauses?: ClauseSet; evidence?: WallEvidence; }
export type WallAuthorOutcome = { kind: "done"; result: StageResult } | WallAuthored;

/** The task's size, the runners a Wall or exec spec targets, and whether the lean path applies (Wall skipped; the exec spec runs there when it is on). One function for wallAuthor
 *  and intake's exec-spec prefetch (SPEED-EXEC-SPEC-PREFETCH), so both take the same decision on the same inputs. */
export function wallRoute(ctx: Pick<RunContext, "repoDir" | "externalPatch" | "tests"> & { runDir?: string }, task: string, repoMap: ReturnType<typeof loadRepoMap>, testMap: TestMap | null): { sz: ReturnType<typeof sizeTask>; runners: RunnerName[]; lean: boolean; api: ProjectApi | null; targetRoot: string } {
  const existingTests: TestRef[] = testMap?.tests ?? [];
  const sz = sizeFor(ctx.runDir, task, repoMap, testMap); // JUDGE INTAKE: the size plan used (sizing.ts effectiveSize)
  const scopeDir = wallTargetDir(ctx.repoDir, existingTests), api = loadProjectApi(ctx.repoDir), scopePkg = api?.packageOf(`${relative(ctx.repoDir, scopeDir)}/x`);
  const engineMap = testMap as EngineTestMap | null;
  const firstTest = existingTests[0]?.path;
  const targetRoot = scopePkg?.root ?? (firstTest ? engineMap?.testPackages?.[firstTest] : undefined) ?? ".";
  const packageTests = existingTests.filter((t) => (api?.packageRootOf(t.path) ?? engineMap?.testPackages?.[t.path] ?? ".") === targetRoot);
  const focus = namedFiles(task, repoMap);
  const runners: RunnerName[] = testMap ? harnessRunners(engineMap?.packageRunners?.[targetRoot] ?? (packageTests.length ? [...new Set(packageTests.map((t) => t.runner))] : testMap.runners), repoMap?.files ?? [], process.env, ctx.repoDir, focus) : [];
  return { sz, runners, api, targetRoot, lean: !ctx.externalPatch && planMode() !== "always" && !(wallEnabled() && wallOnLeanOn()) && smallTaskPath(sz.size, hasRelevantTests(task, repoMap, testMap, ctx.tests.impacted)) === "lean" };
}
/** The exec-spec call execSpecWall makes, built from the same inputs; intake passes it to prefetchExecSpec so the generator call overlaps the baseline run. */
export const execSpecCall = (ctx: Pick<RunContext, "repoDir" | "runId" | "sessions">, task: string, runners: RunnerName[], existingTests: string[], signal: AbortSignal): Parameters<typeof execSpecAuthor>[0] =>
  ({ task, repoDir: ctx.repoDir, runners, existingTests, sessions: ctx.sessions as never, iterationId: `${ctx.runId}-execspec`, signal, ...(nrdEnabled() ? { probe: nrdProbeIntake() } : tournamentEnabled() ? { probe: probeIntake } : {}) });

/** Session plus compile check. Writes only <runDir>/wall (sealed copies); repoDir is read, never written. */
export async function wallAuthor(ctx: RunContext, signal: AbortSignal, retry?: { model: string; suffix: string; note?: string | undefined }): Promise<WallAuthorOutcome> {
  const done = (result: StageResult): WallAuthorOutcome => ({ kind: "done", result });
  if (signal.aborted) return done({ status: "failed", data: {}, reason: "aborted before wall started" });
  const WALL_OFF = "Wall session off (default; LOKI_E10_WALL=1 turns it on)";
  if (!wallEnabled() && !execSpecEnabled()) return done({ status: "skipped", data: {}, reason: WALL_OFF });

  const prior = ctx.outputs();
  const task = loadTaskText(ctx, prior.intake?.task as string | undefined);
  const repomapRef = prior.intake?.repomap_ref as string | undefined;
  const testMap = (prior.intake?.testmap as TestMap | undefined) ?? null;
  const existingTests: TestRef[] = testMap?.tests ?? [];

  // E-64: skip Wall too on the lean path (plan.ts, which always runs, logs this same decision on "variant"). LOKI_E10_PLAN=always forces a plan even for a small task, so the lean path never applies: a forced plan still gets the
  // Wall's independent acceptance tests. An external diff (CW-12) never takes the lean skip: the Wall is its only independent proof.
  const repoMap = loadRepoMap(repomapRef);
  const { sz, runners, lean, api, targetRoot } = wallRoute(ctx, task, repoMap, testMap);
  if (lean) {
    const leanWhy = `${sz.size} task with a relevant visible test: Wall skipped, verify runs that test at the end`;
    if (!execSpecEnabled()) return done({ status: "skipped", data: { size: sz.size }, reason: leanWhy });
    if (wallEnabled() && wallConcurrent()) return done({ status: "skipped", data: { size: sz.size, exec_spec: { status: "skipped" } }, reason: `${leanWhy}; exec spec not run: with the Wall on it is authored alongside implement (LOKI_E10_WALL_CONCURRENT=0 runs it first)` });
    return execSpecWall(ctx, signal, task, sz.size, runners, existingTests.map((t) => t.path), leanWhy);
  }
  if (!wallEnabled()) return done({ status: "skipped", data: {}, reason: WALL_OFF }); // exec spec on, not the lean path: the Wall stays off

  if (testMap && runners.length === 0) { const miss = missingStackTool(repoMap?.files ?? [], process.env, ctx.repoDir); return done({ status: "skipped", data: { size: sz.size, files: [], no_runner: true, skip_code: harnessSkipCode(), not_proven: [miss ? `Wall not run: ${miss.tool} is not installed on this machine, so this repo could not be tested (harness-owned); ${miss.install}` : "Wall skipped: no runnable test command for this stack"] }, reason: miss ? `${miss.tool} is not installed: the Wall cannot run this repo's tests (harness-owned, not proven); ${miss.install}` : "no runnable test command detected: the Wall cannot write a runnable check" }); } // FC-17: decided before any model session

  // TEN-COST-09: a pytest-only Wall under the system interpreter is classified not_run (classify, notRunReason), so the author session would be paid for and discarded. Skip it before any session ONLY when the holdout is off: with it on, held files never go through the base-run classify and verify runs them on the system interpreter, which drives fix rounds and the seal, so the Wall must still run. The held count is unknown before authoring, so ratio 0 is the only provable zero. Seal reads not_proven and the verdict can never be VERIFIED by this Wall.
  if (testMap && runners.every((r) => r === "pytest") && projectInterpreter(ctx.repoDir) === "system" && wallHoldoutRatio() === 0) return done({ status: "skipped", data: { size: sz.size, files: [], no_interpreter: true, not_proven: ["Wall skipped: no project test interpreter"] }, reason: "Wall skipped: no project test interpreter" });

  const tree = prior.intake?.tree as string | undefined;
  const repomapText = repoMapText(ctx.repoDir, tree, repomapRef, WALL_MAP_MAX_LINES);

  const srcTexts = [typeof prior.plan?.plan === "string" ? prior.plan.plan : "", task], targetDir = wallTargetDir(ctx.repoDir, existingTests, runners, srcTexts), pkg = api?.packageOf(`${relative(ctx.repoDir, targetDir)}/x`); // FC-23: the target package's own module system, read by a parser
  const conv = readPackageConventions(join(ctx.repoDir, pkg?.root ?? targetRoot), pkg?.runner ?? null);
  const readText = (f: string): string | undefined => { try { return readFileSync(f, "utf8"); } catch { return undefined; } };
  // A Wall file the target's own compiler would reject is discarded before it reaches the tree (never a fix round, never a block): a module-system clash or a Go package clause the directory cannot build with. A Rust argument-count clash depends on the code implement writes, so installCore decides it after implement (wallInstallReject).
  const reject = (name: string, content: string): string | null => conventionViolation(conv, name, content) ?? goPackageClash(targetDir, name, content);
  const cwd = mkdtempSync(join(tmpdir(), "loki-e15-wall-"));
  const wm = wallManifestFor(ctx.repoDir, tree, task); // D77: flag-gated, null (as if off) on any failure
  for (const [n, c] of [["task.md", task], ["repomap.txt", repomapText], ...(wm ? [["wall_manifest.txt", wm.text]] : [])] as [string, string][]) writeFileSync(join(cwd, n), c, "utf8");

  const clauseSet = extractClauses(task), evidence = evidenceOf(prior.intake?.runtime_evidence);
  const model = retry?.model ?? wallFirstModel(sz.size), iterationId = `${ctx.runId}-wall${retry?.suffix ?? ""}`; // COST-11
  const session = await ctx.sessions.run({
    stage: "wall",
    brief: buildWallBrief(task, repomapText, runners, !!wm, conventionsBrief(conv), [...(unitSpec()?.acceptance ?? []), ...wallRequiredCases(ctx.runDir, task)], relative(ctx.repoDir, targetDir), clauseSet, evidence, isTinyGreenfield(sz.size, task, testMap)) + wallCasesBrief(runners) + goPackageBrief(ctx.repoDir, targetDir, runners, srcTexts, (d) => goPackagePath(readText, ctx.repoDir, d)) + (retry?.note ? `\n\n${retry.note}` : ""), // CCR-06: "" unless LOKI_E10_WALL_CASES=1 on a Python repo
    // E-45: pinned cheaper model; development tier because the planning tier yields to the LOKI_SESSION_MODEL=opus pin.
    tier: "development",
    model, ...specificPin("test", "LOKI_E10_WALL_TIER"), // ROLE-MODELS: LOKI_E10_WALL_TIER is narrower than the test role
    iterationId,
    limitS: wallLimitS(sz.size), maxOutputTokens: wallOutputCap(), // W1-S3
    signal,
    cwd,
  });
  if (session.killed || session.exit === null) { rmSync(cwd, { recursive: true, force: true }); return done({ status: "failed", data: { iteration_ids: [iterationId], model }, reason: "wall session aborted, killed, or timed out", killed: true }); } // E-54: also covers killed-from-outside (exit:null, "killed before exiting" per types.ts)
  const casesBad = ingestWallCases(cwd, runners, ctx.repoDir); if (casesBad) { rmSync(cwd, { recursive: true, force: true }); return done({ status: "failed", data: { iteration_ids: [iterationId], model }, reason: casesBad }); } // CCR-06: invalid structured output fails closed with a named reason, never free-form code
  const planText = typeof prior.plan?.plan === "string" ? prior.plan.plan : null, repoFiles = repoMap?.files ?? [];
  const goPkgPath = goPackagePath(readText, ctx.repoDir, targetDir), planned = runners.includes("go") ? plannedGoDir(ctx.repoDir, srcTexts) : null, goTested = planned?.pkg && planned.dir !== targetDir ? goPackagePath(readText, ctx.repoDir, planned.dir) : undefined; // the Wall directory's import path, and the package under test when the Wall sits elsewhere (a black-box tests/ package)
  const oor = (): { name: string; why: string }[] => readdirSync(cwd).filter((f) => f.startsWith(WALL_PREFIX)).flatMap((name) => { const text = readFileSync(join(cwd, name), "utf8"), why = outOfRepoTarget(text) ?? dotenvFileRead(text) ?? vacuousCheck(name, text, goPkgPath, goTested) ?? phantomReason(phantomRepoPaths(text, name, targetDir, ctx.repoDir, planText, task), repoFiles, relative(ctx.repoDir, targetDir), pkg?.root ?? "", task); return why ? [{ name, why }] : []; });
  const bad1 = oor(); if (bad1.length > 0 && !wallCasesRunner(runners) && !signal.aborted && !ctx.overCap?.()) await ctx.sessions.run({ stage: "wall", brief: withStagePrefix(outOfRepoReask("Rewrite these Wall files in place, keeping the same names and acceptance coverage.", bad1)), tier: "development", model, ...specificPin("test", "LOKI_E10_WALL_TIER"), iterationId: `${iterationId}-oor`, limitS: wallLimitS(sz.size), maxOutputTokens: wallOutputCap(), signal, cwd }); // FC-WALL-OUT-OF-REPO-TARGET: re-ask once in the same directory with the precise reason
  const oorBad = new Map(oor().map((b) => [b.name, b.why])), all = readdirSync(cwd).filter((f) => f.startsWith(WALL_PREFIX)), held = stashHoldout({ runId: ctx.runId, repoDir: ctx.repoDir, srcDir: cwd, targetDir, names: all.filter((n) => !oorBad.has(n) && !reject(n, readFileSync(join(cwd, n), "utf8"))), runnerOf: (n) => guessRunner(n, runners) }), generated = all.filter((n) => !held?.names.has(n)); // P12-05: the held-out subset never reaches the repo, runDir or the implementer
  const sealedDir = sealStageDir(ctx.runId, ctx.repoDir); rmSync(sealedDir, { recursive: true, force: true }); // staged outside the repo tree; publishSealed moves it to <runDir>/wall at install
  if (generated.length > 0) mkdirSync(sealedDir, { recursive: true });

  const contents = new Map<string, string>();
  const discarded: { file: string; reason: string }[] = []; // FC-23: a file the package's own compiler would reject is harness-owned: sealed copy only, never in the tree
  for (const name of generated) {
    const content = readFileSync(join(cwd, name), "utf8"), oorWhy = oorBad.get(name), bad = oorWhy ?? reject(name, content);
    writeFileSync(join(sealedDir, name), content, "utf8");
    if (oorWhy) discarded.push({ file: name, reason: `${oorWhy}; wall test discarded after one rewrite request` }); else if (bad) discarded.push({ file: name, reason: `${bad}; wall test did not compile under the package config` }); else contents.set(name, content);
  }
  rmSync(cwd, { recursive: true, force: true });
  return { kind: "authored", ...(generated.length > 0 ? { staged: true } : {}), model, iterationId, task, sizeName: sz.size, runners, targetDir, generated, contents, discarded, ...(clauseSet.clauses.length ? { clauses: clauseSet } : {}), ...(evidence ? { evidence } : {}), ...(wm ? { manifestSha256: wm.sha256 } : {}), ...(held ? { holdoutDir: held.dir } : {}) };
}

/** LOKI_E10_EXEC_SPEC on the lean path (features/exec_spec.ts): one tool-less generator call, a harness base run per case, and only the
 *  binding cases (red on base, every expected value stated by the issue) sealed as this run's Wall file through installWall. Advisory
 *  cases reach implement as a brief block only (<runDir>/exec-spec-brief.txt), never sealed, never blocking. */
async function execSpecWall(ctx: RunContext, signal: AbortSignal, task: string, sizeName: string, runners: RunnerName[], existingTests: string[], leanWhy: string): Promise<WallAuthorOutcome> {
  const iterationId = `${ctx.runId}-execspec`, out = await execSpecAuthor(execSpecCall(ctx, task, runners, existingTests, signal));
  writeTournamentInput(ctx.runDir, out); // LOKI_E10_TOURNAMENT: the Go probe cases and the full spec file, for implement's gate
  const summary = { status: out.status, reason: out.reason, ...(out.runner ? { runner: out.runner } : {}), atoms: out.atoms, sites: out.sites, binding: out.binding, advisory: out.advisory, guards: out.guards, dropped: out.dropped, ...(out.relation ? { relation: out.relation.cases } : {}), ...(out.uncoveredSites?.length ? { uncovered_sites: out.uncoveredSites } : {}), ...(out.prefetch ? { prefetch: out.prefetch } : {}), duration_s: out.durationS };
  if (out.brief) { try { mkdirSync(ctx.runDir, { recursive: true }); writeFileSync(join(ctx.runDir, EXEC_SPEC_BRIEF_FILE), out.brief, "utf8"); } catch { /* best effort: implement runs without the block */ } }
  try { mkdirSync(ctx.runDir, { recursive: true }); writeFileSync(join(ctx.runDir, EXEC_SPEC_TELEMETRY_FILE), JSON.stringify({ status: out.status, seconds: out.durationS, binding: out.binding.length, ...(out.generatorUsd !== undefined ? { usd: out.generatorUsd } : out.runner ? { iteration_id: iterationId } : {}) }), "utf8"); } catch { /* best effort: the receipt then omits exec_spec */ } // the receipt's exec_spec block (seconds and dollars of this stage)
  const spent = out.runner ? { iteration_ids: [iterationId] } : {}; // a generator session ran: its spend reaches the ledger
  const sealedFiles = [...(out.file && out.targetRel ? [{ rel: out.targetRel, text: out.file }] : []), ...(out.relation ? [{ rel: out.relation.targetRel, text: out.relation.file }] : [])]; // the generated spec and the harness's relation cases share one package directory
  if (out.status !== "sealed" || sealedFiles.length === 0) return { kind: "done", result: { status: "skipped", data: { size: sizeName, exec_spec: summary, ...spent }, reason: `${leanWhy}; ${out.reason}` } };
  const sealedDir = sealStageDir(ctx.runId, ctx.repoDir); rmSync(sealedDir, { recursive: true, force: true }); mkdirSync(sealedDir, { recursive: true });
  for (const f of sealedFiles) writeFileSync(join(sealedDir, basename(f.rel)), f.text, "utf8");
  return { kind: "authored", staged: true, execSpec: summary, model: execSpecModel(), iterationId, task, sizeName, runners: [out.runner as RunnerName], targetDir: join(ctx.repoDir, dirname(sealedFiles[0]!.rel)), generated: sealedFiles.map((f) => basename(f.rel)), contents: new Map(sealedFiles.map((f) => [basename(f.rel), f.text])), discarded: [] };
}

/** The install-time compile check, run once implement has written its code: a Rust Wall call whose argument count no definition in the crate has AS IT NOW STANDS (so a task that changes a constructor keeps the test that proves it). `afterImplement` false (the sequential Wall installs before implement): nothing is decided here; the delivery over a Wall conflict handles a Wall file that then fails to compile. */
export function wallInstallReject(repoDir: string, task: string, runners: RunnerName[], afterImplement: boolean): (name: string, content: string) => string | null {
  if (!afterImplement || !runners.includes("cargo")) return () => null;
  let ar: ReturnType<typeof rustArities> | null = null;
  return (name, content) => name.endsWith(".rs") ? rustCallClash(repoDir, name, content, task, (ar ??= rustArities(repoDir))) : null;
}
/** Copy the sealed files into repoDir, emit wall.sealed, run the base run in baseDir, drop not_run files. */
export function installWall(ctx: RunContext, a: WallAuthored, baseDir: string, opts: WallOptions = {}): StageResult { const g = installCore(ctx, a, baseDir, opts), first = g.next(); if (first.done) return first.value as StageResult; return g.next(null).value as StageResult; } // TEN-SPEED-19: sequential base run; installWallAsync runs it concurrently
export async function installWallAsync(ctx: RunContext, a: WallAuthored, baseDir: string, opts: WallOptions = {}): Promise<StageResult> { const g = installCore(ctx, a, baseDir, opts), first = g.next(); if (first.done) return first.value as StageResult; const y = first.value as { runner: BaseTestRunner; tests: TestRef[] }, jobs = baseJobs();
  return g.next(jobs > 1 && y.runner.runEach && y.tests.length > 1 ? await y.runner.runEach(baseDir, y.tests, jobs) : null).value as StageResult; } // LOKI_E10_BASE_JOBS > 1 and a runner with runEach: concurrent base run
function* installCore(ctx: RunContext, a: WallAuthored, baseDir: string, opts: WallOptions): Generator<{ runner: BaseTestRunner; tests: TestRef[] }, StageResult, BaseEachResult[] | null> {
  const { generated, contents, discarded, targetDir, runners } = a;
  if (generated.length > 0) { mkdirSync(targetDir, { recursive: true }); if (!publishSealed(ctx.runId, ctx.repoDir, ctx.runDir) && a.staged) return { status: "failed", data: {}, reason: "wall sealed copies missing: the staged Wall directory in the system temp directory was removed before install" }; } const sealedFiles: WallSealedFile[] = [], readOnlyFiles: ReadOnlyFile[] = [], wallTests: TestRef[] = [];
  const late = wallInstallReject(ctx.repoDir, a.task, runners, baseDir !== ctx.repoDir);
  for (const name of generated) {
    const content = contents.get(name); if (content === undefined) continue; // discarded: sealed copy only
    const lateWhy = late(name, content); if (lateWhy) { discarded.push({ file: name, reason: `${lateWhy}; wall test did not compile against the implemented code` }); continue; }
    const dest = join(targetDir, name), runner = guessRunner(name, runners, relative(ctx.repoDir, dest));
    writeFileSync(dest, content, "utf8");
    sealedFiles.push({ path: dest, sha256: sha256(content), ...(runner ? { runner } : {}) }); readOnlyFiles.push({ path: dest, content });
    if (runner) wallTests.push({ runner, path: relative(ctx.repoDir, dest) });
  }
  ctx.wallSealed = true;
  ctx.emit("wall.sealed", "wall", { files: sealedFiles, ...(a.manifestSha256 ? { manifest_sha256: a.manifestSha256 } : {}) });
  const baseRunner = opts.baseRunner ?? new RealBaseTestRunner(baseDir !== ctx.repoDir ? loadProjectApi(ctx.repoDir) : undefined), baseRun = { pass: 0, fail: 0, not_run: discarded.length }, notRunFiles: { file: string; reason: string }[] = []; // A-103: one file at a time; a file with no real result (not_run) proves nothing, so it leaves the tree and Implement's read-only set. Its sealed copy stays under runDir/wall; base_run.not_run lets Seal list it. The base copy carries no .loki, so its Project Model comes from the repo: a monorepo Wall file runs in its own package (it ran from the copy's root and needed a vitest in the user's npx cache).
  for (const f of sealedFiles) { const rel = relative(ctx.repoDir, f.path); if (!wallTests.some((t) => t.path === rel)) notRunFiles.push({ file: rel, reason: NO_RUNNER_REASON }); } // FC-WALL-FILE-WITHOUT-RUNNER-SILENTLY-DROPPED: a sealed file no runner can run is named, never dropped
  const each = yield { runner: baseRunner, tests: wallTests }; for (const [i, t] of wallTests.entries()) {
    const e = each?.[i], r = e ?? baseRunner.run(baseDir, [t]), abs = join(ctx.repoDir, t.path); baseRun.pass += r.pass; baseRun.fail += r.fail; baseRun.not_run += r.not_run ?? 0; notRunFiles.push(...(e ? e.notRunFiles : baseRunner.lastNotRunFiles ?? [])); if (r.pass + r.fail === 0) { rmSync(abs, { force: true }); for (const l of [sealedFiles, readOnlyFiles] as { path: string }[][]) l.splice(0, l.length, ...l.filter((f) => f.path !== abs)); }
  }
  // Gate on generated.length, not wallTests.length: an unselectable (guessRunner() null) file is sealed but never run, and must never be silently missing from the already_satisfied count.
  const unselectable = generated.length - wallTests.length;
  // D42 (3): not_run refuses the seal too -- never short-circuit on a base run that never proved anything.
  const alreadySatisfied = generated.length > 0 && unselectable === 0 && baseRun.fail === 0 && (baseRun.not_run ?? 0) === 0 && baseRun.pass === generated.length;

  return withUnreproducedEvidence({
    status: "completed",
    data: {
      files: sealedFiles,
      ...(a.manifestSha256 ? { manifest_sha256: a.manifestSha256 } : {}), ...(a.execSpec ? { exec_spec: a.execSpec } : {}),
      readOnlyFiles,
      base_run: baseRun,
      ...(notRunFiles.length ? { not_run_files: notRunFiles } : {}),
      iteration_ids: [a.iterationId ?? `${ctx.runId}-wall`],
      already_satisfied: false, ...(alreadySatisfied ? { green_on_base: true } : {}), ...(a.holdoutDir ? { holdout_dir: a.holdoutDir } : {}), // opaque path only: names stay in the private store
      ...(discarded.length ? { discarded } : {}),
      ...(a.clauses ? { clauses: a.clauses.clauses.length, ...untaggedData(a.clauses, contents), ...(a.clauses.dropped ? { not_proven: [clauseDroppedNote(a.clauses.dropped)] } : {}) } : {}),
    },
  }, a.evidence, alreadySatisfied, generated.length === 0);
}

const untaggedData = (set: ClauseSet, files: Map<string, string>): Record<string, string[]> => { const u = untaggedClauses(set, files); return { ...(u.untagged.length ? { untagged: u.untagged } : {}), ...(u.untagged_files.length ? { untagged_files: u.untagged_files } : {}) }; }; // listed, never silently counted as covered
const WALL_SESSION_MAX_S = 300; // the largest size default of sizing.ts wallLimitS is 180; 300 is the floor a rung is sized for
export const WALL_BASE_FILES = 4; // files one rung's base run is sized for; RealBaseTestRunner spawns once per file at BASE_RUN_TIMEOUT_MS each
/** One rung at its worst: a max session (the user's LOKI_E10_WALL_LIMIT_S when larger, it is no longer clamped) plus a per-file base run. The stage holds two rungs.
 *  These only matter with LOKI_E10_DEFAULT_BUDGETS=1: otherwise the machine arms no Wall stage timer and the retry always has room. */
export const wallRungS = (env: NodeJS.ProcessEnv = process.env): number => Math.max(WALL_SESSION_MAX_S, wallLimitS("normal", env)) + WALL_BASE_FILES * (BASE_RUN_TIMEOUT_MS / 1000);
export const wallStageLimitS = (env: NodeJS.ProcessEnv = process.env): number => 2 * wallRungS(env);
export const distrustGreenBase = (d: Record<string, unknown>): Record<string, unknown> => ({ ...d, already_satisfied: false, already_satisfied_distrusted: true, base_run: { ...((d.base_run ?? {}) as Record<string, unknown>), not_run: 1, unproven: true } }); // Fail closed for EVERY consumer (wall, discard.alreadySatisfied, seal wallGreenOnBase): an untrusted green base run is recorded as unproven (not_run), which all of them already refuse. Shared by machine.ts (concurrent Wall) and runWall (budget-blocked cheap rung).

/** Brief note for the one re-author after an attempt left no Wall test that ran: the base-run counts and the per-file reasons, so the rewrite can run. Built only from harness-recorded fields. */
export function reauthorNote(d: Record<string, unknown>): string {
  const b = (d.base_run ?? {}) as Record<string, unknown>, rows = [...((d.discarded as { file: string; reason: string }[] | undefined) ?? []), ...((d.not_run_files as { file: string; reason: string }[] | undefined) ?? [])];
  return ["Your previous Wall attempt left no test that ran on the base tree, so it proved nothing and was dropped.", `Base run: pass ${Number(b.pass ?? 0)}, fail ${Number(b.fail ?? 0)}, not run ${Number(b.not_run ?? 0)}.`, ...rows.slice(0, 5).map((r) => `- ${String(r.file)}: ${String(r.reason).slice(0, 300)}`), "Write the Wall again so every test runs. An assertion about behaviour the repository already has must pass on the base tree; only assertions about the new behaviour may fail there."].join("\n");
}
export const WALL_REAUTHOR_EXHAUSTED = "Wall re-authored once and still no Wall test ran on the base tree";

export async function runWall(ctx: RunContext, signal: AbortSignal, opts: WallOptions = {}): Promise<StageResult> {
  const t0 = Date.now(), a = await wallAuthor(ctx, signal);
  const first = a.kind === "done" ? a.result : await installWallAsync(ctx, a, ctx.repoDir, opts);
  if (a.kind === "authored" && a.execSpec) return first; // an exec spec is never re-authored by a Wall session: its cases were already filtered on base
  // COST-11: a cheaper first rung is re-authored exactly once on wallModel() when its result cannot be trusted: nothing usable (nothing written, all discarded or not_run), a killed or timed-out session (N3), or a Wall already green on the base tree (B1: a haiku test that passes before the change may be vacuous, so the sonnet result decides already_satisfied). Never loops. Any doubt escalates.
  const cheap = a.kind === "authored" ? a.model : (first.data.model as string | undefined) ?? "", killed = a.kind === "done" && first.killed === true, usable = a.kind === "authored" && first.status === "completed";
  const unusable = usable && ((first.data.files as unknown[] | undefined) ?? []).length === 0, green = usable && !unusable && (first.data.already_satisfied === true || first.data.reproduction_green_on_base === true || wallGreenOnBaseOf({ wall: first.data })); // same green test seal applies
  const nrf = (first.data.not_run_files as NotRunRow[] | undefined) ?? [], noInterp = nrf.length > 0 && nrf.every((x) => x.interpreter === "system"); // every not_run is "ran under the system interpreter": no rewrite can run without a project interpreter, so re-authoring only adds cost
  const dropped = unusable && ((Number(((first.data.base_run ?? {}) as Record<string, unknown>).not_run ?? 0) > 0 && !noInterp) || ((first.data.discarded as unknown[] | undefined) ?? []).length > 0); // a Wall test was written and then dropped (no real base result or did not compile), as opposed to nothing written
  const budgetLeft = !defaultBudgetsOn() || wallStageLimitS() * 1000 - (Date.now() - t0) >= wallRungS() * 1000; // with budgets the retry must fit its own session plus base run inside the stage limit, from the same sizes; without, there is no stage limit to fit
  if (!(unusable || green || killed) || !cheap || signal.aborted || (cheap === wallModel() && !dropped) || (noInterp && !dropped && !killed && !green)) return first; /* no project interpreter and nothing dropped: no second Wall can run either, so none is bought */ // a same-model rung re-authors only when a written Wall test was dropped and none ran (the rewrite gets the base-run results); a green or killed same-model result stands
  if (!budgetLeft) return green && first.data.reproduction_green_on_base !== true ? { ...first, data: distrustGreenBase(first.data) } : first; // fail closed: an unchecked cheap-rung green must not stand as already_satisfied
  if (a.kind === "authored") { for (const f of (first.data.files as { path: string }[] | undefined) ?? []) rmSync(f.path, { force: true }); rmSync(sealedWallDir(ctx.runDir), { recursive: true, force: true }); ctx.wallSealed = false; } // drop the abandoned attempt's installed copies, sealed copies and held-out tests so none leak into the retry
  removeHoldout(ctx.runId, ctx.repoDir);
  const r2Model = capToRunTier(wallModel(), ctx.model, ["LOKI_E10_WALL_TIER", "LOKI_MODEL_OVERRIDE"]);
  ctx.emit("wall.reauthor", "wall", { from_model: cheap, to_model: r2Model, reason: killed ? "first author session killed or timed out" : green ? "first author green on the base tree" : "no usable test from the first author" });
  const b = await wallAuthor(ctx, signal, { model: r2Model, suffix: "-r2", note: dropped ? reauthorNote(first.data) : undefined }), second = b.kind === "done" ? b.result : await installWallAsync(ctx, b, ctx.repoDir, opts);
  const ids = [...((first.data.iteration_ids as string[] | undefined) ?? []), ...((second.data.iteration_ids as string[] | undefined) ?? [])];
  const still = second.status === "completed" && ((second.data.files as unknown[] | undefined) ?? []).length === 0; // the one re-author is spent: a second empty Wall is disclosed, never retried
  return { ...second, data: { ...second.data, iteration_ids: ids, reauthored: true, ...(still ? { not_proven: [...((second.data.not_proven as string[] | undefined) ?? []), WALL_REAUTHOR_EXHAUSTED] } : {}) } }; // both tiers' spend reaches the ledger via iteration_ids
}

export const wallStage: Stage = {
  name: "wall",
  targetS: 45,
  get limitS() { return wallStageLimitS(); }, // B2: room for both rungs (each a session at the wallLimitS cap plus a base run), so the sonnet retry is never cut off by the stage ceiling; read per run so a user's Wall limit sizes it
  run: (ctx, signal) => runWall(ctx, signal),
};
/** WC-01b: the split halves, read by the machine unless LOKI_E10_WALL_CONCURRENT=0. */
export const stage = Object.assign(wallStage, { split: { author: wallAuthor, install: installWall } });
