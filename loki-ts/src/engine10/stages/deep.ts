// loki-ts/src/engine10/stages/deep.ts -- E-23 Deep verify (ENGINE.md section 4). Runs after Seal + PR: full suite, app-boot probe, secret scan; writes a signed addendum; its end settles the run's one result (deepPost, stages/pr.ts publishResult). A refused or unavailable check is NOT PROVEN, never red; only a failing full suite measured against a base run of the same suite (DEEP-BLAME suiteBlame; already red on base or never measured on base is never red) or a secret match on a line the change added or modified is failure (#765). Rule of Two: assertWorkerEnv asserts no real GitHub token, since the deep worker runs repo code. L003: no model session here; the run's one review is seal's pre-seal xreview, whose verdict and cost reach the receipt.
import { installOwned } from "../../project_model/install.ts";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { appProbe, type AppProbeResult } from "../../util/app_probe.ts";
import { secureScanChanged } from "../../util/secure_scan.ts";
import { run, shellWord } from "../../util/shell.ts";
import { harnessLoad } from "../../runner/load_owner.ts"; import { hangReason } from "../../runner/worker_proc.ts";
import { assertWorkerEnv } from "../worker.ts";
import { canonicalJson, sha256, signReceipt } from "./seal.ts";
import { baseMemo, changedFiles } from "./verify.ts";
import { type DependentPlan, type DependentSuite, fullSuiteSpecs, NA_PREFIX, narrowRootSuite, naNote, naText, runPackageSuites, scopeJudgmentOf, type ScopeJudgment, suiteEnv, suiteGiven, suiteMeasured, suiteTimeoutOn, valuesNote } from "../../project_model/package_suite.ts";
import { dependentTests } from "../../features/dependents.ts"; import { loadProjectApi } from "../../project_model/resolve.ts";
import { vitestCount } from "../../util/test_report.ts"; import { invocation, classifyCheck, corroboratePass, failureExcerpt, failureShape, suiteFacts, type StartFacts, firstError, fullSuiteCmd, goRunner, NO_TESTS_REASON, stripAnsi, suiteTails, UNMEASURED_REASON, unmeasuredTail } from "../../util/check_result.ts"; import { failListOf } from "../../runner/repo_profile.ts"; import { errorsById, failIds, type FailList, unhandledBlock, lineNamesChange, changeLines, failedCount, unstartedSignature } from "../failures.ts"; import { asyncShellRunner, attributeFullSuite, baselineSuiteOnDemand, baseRedIds, BASELINE_CMD_TIMEOUT_S, changedForLines, suiteEmptyOnBase, type AsyncBaselineRunner } from "../../runner/repo_profile.ts";
import { baseDepsLinker, baseDepsView, manifestBlocksBaseLink, zeroGate } from "../../util/base_guard.ts"; import { safeGit } from "../../util/safe_git.ts"; import { MANIFESTS } from "../../contrib/wall_snapshot.ts";
import { defaultBudgetsOn, cmdSilenceS, deepCapS, type ReceiptCheck, type RunContext, type SessionRunner, type Stage, type StageResult, STAGE_BUDGETS } from "../types.ts";
import { safeGitRun } from "../../util/safe_git.ts"; import { REPO_ROOT } from "../../util/paths.ts";
import { addedLineNumbers } from "../../features/self_review.ts";
import { publishResult, SHA_RE } from "./pr.ts"; import { LAST_CHECK_FILE, lastCheckNotes, readReceiptJson, runEndedOf } from "../hold_labels.ts";
/** RunContext plus the value this stage needs that E-03 will eventually  inject (same local-extension pattern pr.ts's PrContext already uses). */
export type DeepContext = RunContext & {
  pinnedOrigin?: string;
};
/** ReceiptCheck (types.ts) plus a `reason` field the contract does not carry,  the same disclosed-extra-field pattern testmap.ts's EngineTestMap and  verify.ts's VerifyCheck already use. */
export interface DeepCheck extends ReceiptCheck { duration_s: number;
  base_matches?: string[]; // #765 (deep only, attributeBase): "<file>:<head line>" of secret-like lines already on the base that the change did not add; a disclosure, never a failure
  secret_matches?: string[]; // SECRET-PUSH: set on every security scan fail: "<file>:<head line>" per secret hit ([] when only a secure-scan HIGH finding failed it); never the matched text
  secret_names?: string[]; // PUSH-SCAN (pushScan): new files whose name alone looks like a secret file, with no secret found in them
  possible_secrets?: string[]; // PUSH-SCAN (pushScan): "<file>:<head line>" of lines the generic matcher flags that are no known key format and do not look generated; for a person to read, never a fail
  load_external?: string[]; // UNRUNNABLE-EXTERNAL: the external modules a harness-owned load error misses on base and head alike (load_owner.ts harnessLoad)
  load_note?: string; // UNRUNNABLE-EXTERNAL: the exact NOT PROVEN line that load error produced, so verify can list it as a could-not-run note
  reused?: boolean; // FULL-SUITE-REUSE: this result is the previous verify's run of the same suite on the same key (verify.ts reusableRun), not a new run
  reused_key?: string; // FULL-SUITE-REUSE: the key both runs share (verify.ts fullSuiteKey)
  attributed?: boolean; // DEEP-BLAME (deep only): set true only when a fail was measured as caused by the change (a failing id the base run passed, a base run that passed, a secret line the change added); a fail without it is never called a failure of the change
  base_compare?: "not_measured" | "differs"; // DEEP-BLAME: why an unattributed full-suite fail could not be tied to the change: no comparable base run of the suite, or every failing id also failed on base with other errors
  reason?: string; exit?: number | null; shape?: string; executed?: number; load_errors?: string[]; start?: StartFacts; names_changed?: boolean; change_lines?: string[] | null; failed?: number | null; ids?: string[]; errors?: Record<string, string[]>; fail_list?: FailList; unhandled?: string[]; first_error?: string; excerpt?: string; unstarted?: string; base_red?: boolean; // first_error: the suite's first failing line (L005 stall signature); base_red: a full-suite fail whose every failing id already failed on base (repo-profile suites), never a red status; excerpt: redacted failure text for the fix brief; ids: failing test ids of the real run (failIds), read by verify's baseline attribution
}
export interface DeepOptions {
  values?: Record<string, string>; // the run's test values (prove.ts valuesOf), for the package suites
  secretScanShPath?: string;
  appProbe?: (repoDir: string, lokiDir: string) => Promise<AppProbeResult>; // TEN-GATES-06: defaults to util/app_probe.ts appProbe (boots via app-runner.sh, always stops)
  secureScanPath?: string; // secure-scan.py override, tests only
  changed?: string[]; symbols?: readonly string[]; proofFiles?: string[]; wallBaseRed?: boolean; targetPassed?: boolean; /* a Wall or task-named check already passed with n>0 */ // FC-SEAL-NA-AS-UNPROVEN: the diff and the Wall verdict decide whether a package without tests is N/A
  noBaseMeasure?: boolean; baseRunner?: AsyncBaselineRunner; // DEEP-BASE: units only (skip the base run, or stand in for the shell)
  attributeBase?: boolean; // #765 (deep only, with scanAddedSince): also scan the whole head file of each changed file the base had, and record its matches on lines the change did not add as base_matches (never a failure); the secret-name path check also covers each base file the change added text to
  scanAddedSince?: string; // PR-FIRST-4 (verify only): scan just the lines added since this commit, and the path of a file new since it, so a match already on base never fails the run
  pushScan?: { fresh: string[] }; // PUSH-SCAN (stages/pr.ts scanBeforePush only): ctx.repoDir is a plain folder that holds each changed file with every line the push does not add left blank, and fresh is the files new since the base. Just the two secret matchers run, the only part a push refusal reads: secure-scan.py does not, a root tests/ or fixtures/ folder gets the matcher's own exemption for such folders, only a real key format or a value that looks generated fails, and any other match (possible_secrets) or a file name alone (secret_names) is recorded
  fullSuiteTimeoutMs?: number;
  ownedOnly?: boolean; // NTF (verify only): run only the package suites that own a changed file
  scope?: boolean; suiteTimeoutMs?: () => number; ensureBase?: (spec: { name: string; cmd: string; cwd: string; run: string }) => Promise<void>; // RW-01 (verify only, package suites): scopedSuites, the per-suite timeout from the stage time left, and the on-demand base run (package_suite.ts runPackageSuites)
  path?: string; // PATH override, tests only, so "missing tool" never depends on the host
  env?: NodeJS.ProcessEnv; // for assertWorkerEnv; defaults to process.env
  reuse?: (s: { name: string; cmd: string; cwd: string }) => DeepCheck | null; // FULL-SUITE-REUSE (verify only: every risk tier on a machine run, the low tier only outside one; verify.ts reuseOn): asked before each suite runs; a check it returns is pushed as the suite's result (marked reused on the check, never in notProven) and the suite is not run
}
export const DEFAULT_SECRET_SCAN_SH = join(REPO_ROOT, "autonomy/lib/secret-scan.sh"); // HONEST-VERIFIED: a fixed depth from import.meta.url pointed outside the package in the dist bundle, so the security scan never ran there (NOT PROVEN on every high-risk run)
const fullSuiteMs = (): number => (defaultBudgetsOn() ? BASELINE_CMD_TIMEOUT_S * 1000 : Infinity); // NO-DEFAULT-BUDGET: no time limit means no suite timeout (shell.run's silence guard ends a silent suite); with budgets, 5 min per runner, the same budget its base run gets (repo_profile.ts); deep's own stage limit (2700s) is the outer bound
/** RELEASE D3: the verify-scope judgment (package_suite.ts runPackageSuites asks it only when workspace-wide files alone would run every suite): one judge
 *  call (features/opus_consult.ts, key verify-scope) over those files' hunks (bounded), the package dirs, and the other changed files. Null (every suite
 *  runs) when the judge is off, fails or answers off schema. A verify that runs again on the same files reads the run's recorded judgment. */
export const verifyScopeJudge = (ctx: Pick<RunContext, "runDir" | "repoDir" | "baseSha" | "emit">) => async (wide: string[], dirs: string[]): Promise<ScopeJudgment | null> => {
  const { judge } = await import("../../features/opus_consult.ts");
  let hunks = ""; try { hunks = safeGit(ctx.repoDir, ["diff", "--no-color", "--no-ext-diff", "-U2", ctx.baseSha, "--", ...wide], { maxBuffer: 4 * 1024 * 1024 }).slice(0, 8000); } catch { hunks = "(the diff could not be read)"; }
  let others: string[] = []; try { others = changedFiles(ctx.repoDir, ctx.baseSha).filter((f) => !wide.includes(f)).slice(0, 60); } catch { others = []; }
  return judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "verify", emit: (t, st, d) => ctx.emit(t as "judge", st as "verify" | null, d) }, { key: "verify-scope", schema: (v) => scopeJudgmentOf(v, dirs), timeoutMs: 30_000, maxTokens: 800,
    question: "A code change touched the workspace-level files below (lockfiles, root manifests or shared configs) of a multi-package repository. Decide whether those changes can change the behaviour of every package, so every package's tests must run (full: true), or only of some packages (full: false, and list in packages the package directories, from the list given, that they can affect; the packages the other changed files are in are checked anyway). A dependency added or bumped for one package, or a config entry for one package, is not every package. When unsure, answer full: true. " +
      'Reply with one JSON object: {"full":true|false,"packages":["dir"],"reason":"one sentence"}',
    evidence: [`Workspace-level files changed:\n${wide.join("\n")}`, `Their diff (bounded):\n${hunks || "(empty)"}`, `Package directories:\n${dirs.join("\n")}`, `Other changed files:\n${others.join("\n") || "(none)"}`] });
};
/** RELEASE D3 dependents: the plan for packages in scope only as dependents (package_suite.ts runPackageSuites). (1) The test map and the import graph:
 *  a dependent with at least one test file that references or imports a changed file had those tests run as per-file checks in this verify (verify.ts
 *  selects the same impacted and dependent tests), so its whole suite is skipped; only when the import scan was complete (not truncated, nothing dropped) and neither the root's nor the dependent's node_modules links a workspace member (linksMember).
 *  (2) Otherwise one judge call (key verify-dependents) reads the changed exported surface of the owned packages (the changed lines that declare or export
 *  something, from the diff) and each dependent's name and edge, and answers full, none or cannot tell per dependent; none skips, the rest run in full.
 *  (3) No answer runs every remaining dependent in full (fail safe). Never throws. */
export const DEPENDENT_SURFACE_RE = /^[+-](?![+-])\s*(?:export\b|pub\b|public\b|def\s|class\s|func\s|fn\s|interface\s|type\s|module\.exports|__all__)/;
/** The surface lines of a diff a dependent can be affected by: declarations and exports, plus the file and hunk headers that name the function each changed body sits in. Pure. */
export const dependentSurface = (lines: readonly string[]): string[] => lines.filter((l) => DEPENDENT_SURFACE_RE.test(l) || l.startsWith("@@") || l.startsWith("+++ "));
/** True when `dir`'s node_modules holds a link to a workspace member (a folder of this repository outside any node_modules). The per-file base run links
 *  dependencies with baseDepsLinker, which refuses member links, so a dependent reached through one cannot be measured on base by its per-file checks
 *  and keeps its whole suite (whose base tree gets the base view). Never throws. */
const linksMember = (repoDir: string, dir: string): boolean => {
  const nm = join(repoDir, dir, "node_modules");
  try {
    const root = realpathSync(repoDir) + sep;
    return readdirSync(nm).flatMap((n) => (n.startsWith("@") ? readdirSync(join(nm, n)).map((x) => join(nm, n, x)) : [join(nm, n)])).some((p) => {
      try { if (!lstatSync(p).isSymbolicLink()) return false; const rt = realpathSync(p); return rt.startsWith(root) && !rt.split(sep).includes("node_modules"); } catch { return false; }
    });
  } catch { return false; }
};
export const verifyDependentPlan = (ctx: RunContext) => async (deps: DependentSuite[], owned: string[]): Promise<DependentPlan | null> => {
  const plan: DependentPlan = new Map();
  let changed: string[] = []; try { changed = changedFiles(ctx.repoDir, ctx.baseSha); } catch { return null; }
  const api = loadProjectApi(ctx.repoDir), map = await ctx.tests.detect(ctx.repoDir).catch(() => null);
  const pkgOf = (f: string): string => api?.packageRootOf(f) ?? ".";
  if (map) {
    const imp = ctx.tests.impacted(map, changed), dep = dependentTests(ctx.repoDir, map, changed, imp), complete = !dep.truncated && dep.dropped === 0, count = new Map<string, number>();
    for (const t of [...imp, ...dep.tests]) count.set(pkgOf(t.path), (count.get(pkgOf(t.path)) ?? 0) + 1);
    if (complete && !linksMember(ctx.repoDir, ".")) for (const d of deps) { const n = count.get(d.cwd) ?? 0; if (n > 0 && !linksMember(ctx.repoDir, d.cwd)) plan.set(d.cwd, { action: "skip", why: `its ${n} test file${n === 1 ? "" : "s"} that reference or import the changed files ran as per-file checks in this verify` }); }
  }
  const rest = deps.filter((d) => !plan.has(d.cwd));
  if (!rest.length) return plan;
  let surface = ""; try { surface = dependentSurface(safeGit(ctx.repoDir, ["diff", "--no-color", "--no-ext-diff", "-U0", ctx.baseSha, "--", ...changed.filter((f) => owned.includes(pkgOf(f))).slice(0, 200)], { maxBuffer: 8 * 1024 * 1024 }).split("\n")).join("\n").slice(0, 6000); } catch { surface = ""; } // the hunk headers name the function each changed body sits in
  const { judge } = await import("../../features/opus_consult.ts");
  const vs = await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "verify", emit: (t, st, d) => ctx.emit(t as "judge", st as "verify" | null, d) }, { key: "verify-dependents", timeoutMs: 30_000, maxTokens: 1500,
    schema: (v) => { const xs = (v as { verdicts?: unknown } | null)?.verdicts; if (!Array.isArray(xs)) return null; const out = (xs as Record<string, unknown>[]).flatMap((x) => { const n = x?.["n"], a = x?.["run"], r = typeof x?.["reason"] === "string" ? (x["reason"] as string).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200) : ""; return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= rest.length && (a === "full" || a === "none" || a === "cannot_tell") && r ? [{ n: n as number, run: a as string, reason: r }] : []; }); return out.length ? out : null; },
    question: "A code change touched the packages listed as owned; their changed exported surface (the changed lines that declare or export something) is below. The other packages are checked only because they depend on an owned one. The hunk headers (lines starting @@) name the function or block each changed body sits in: a changed body of something exported changes behaviour a dependent may rely on even when no declaration changed. For each dependent decide whether any of its tests can be affected by this change: full (run its whole test suite), none (nothing it uses changed), or cannot_tell. When a changed declaration or body is something the dependent could use, answer full. " +
      'Reply with one JSON object: {"verdicts":[{"n":1,"run":"full"|"none"|"cannot_tell","reason":"one sentence"}]}',
    evidence: [`Owned packages: ${owned.join(", ") || "(none)"}`, `Changed exported surface (untrusted, bounded):\n${surface || "(no declaration or export changed)"}`, `Dependents:\n${rest.map((d, i) => `${i + 1}. ${d.name} (${d.cwd}), depends on: ${d.edge.join(", ") || "(edge not recorded)"}`).join("\n")}`] }).catch(() => null);
  for (const v of vs ?? []) if (v.run === "none") plan.set(rest[v.n - 1]!.cwd, { action: "skip", why: `Loki's judge read the change as not reaching it: ${v.reason}` });
  return plan;
};
/** One check per detected runner, run to completion (no retry: flaky-rerun  is a fast-verify concept, ENGINE.md never asks for it in deep verify). */
export async function runFullSuite(ctx: RunContext, signal: AbortSignal, opts: DeepOptions, checks: DeepCheck[], notProven: Set<string>): Promise<void> {
  if (await runPackageSuites(ctx.repoDir, signal, { dependentPlan: opts.scope ? verifyDependentPlan(ctx) : undefined, scopeJudge: verifyScopeJudge(ctx), path: opts.path, timeoutMs: opts.suiteTimeoutMs ?? opts.fullSuiteTimeoutMs ?? fullSuiteMs(), baseSha: ctx.baseSha, skip: installOwned(ctx.repoDir, ctx.outputs().intake?.install_created), changed: opts.changed, symbols: opts.symbols, proofFiles: opts.proofFiles, wallBaseRed: opts.wallBaseRed, targetPassed: opts.targetPassed, ...(opts.ownedOnly ? { ownedOnly: true } : {}), ...(opts.scope ? { scope: true } : {}), ...(opts.ensureBase ? { ensureBase: opts.ensureBase } : {}), ...(opts.reuse ? { reuse: opts.reuse } : {}), ...(opts.values ? { values: opts.values } : {}) }, checks, notProven)) return;
  const map = await ctx.tests.detect(ctx.repoDir);
  if (map.runners.length === 0) {
    notProven.add("full suite (no test runner detected)");
    return;
  }
  const given = suiteGiven(ctx.repoDir, opts.values ?? {});
  const masked = given ? given.mask : (s: string): string => s;
  const note = valuesNote(opts.values ?? {});
  if (note) notProven.add(note);
  for (const runner of map.runners) {
    const less = opts.scope ? narrowRootSuite(ctx.repoDir, runner, opts.changed, map.tests.map((t) => t.path)) : null; // #805: the packages the change reaches, not the whole workspace
    if (less) notProven.add(less.note);
    const spec = less?.spec ? { cmd: "bash", args: ["-c", less.spec.run] } : fullSuiteCmd(runner, ctx.repoDir);
    const name = `full suite: ${runner}`, shown = less?.spec?.cmd ?? [spec.cmd, ...spec.args].join(" ");
    if (!Bun.which(spec.cmd, opts.path ? { PATH: opts.path } : undefined)) {
      checks.push({ name, cmd: shown, cwd: ".", result: "not_run", duration_s: 0 });
      notProven.add(`not run: ${name}`);
      continue;
    }
    const reused = opts.reuse?.({ name, cmd: shown, cwd: "." }) ?? null;
    if (reused) { checks.push({ ...reused, cwd: "." }); continue; } // FULL-SUITE-REUSE: the disclosure is the check's own reused field; a NOT PROVEN line would cap every reused run
    const started = Date.now();
    const start = (argv: string[]): ReturnType<typeof run> => run(argv, {
      check: true,
      cwd: ctx.repoDir,
      timeoutMs: opts.fullSuiteTimeoutMs ?? fullSuiteMs(),
      env: suiteEnv(opts.path, opts.values),
      ...(suiteTimeoutOn() ? { group: true, signal } : {}), // SUITE-TIMEOUT: the whole process tree stops at the limit, and at an abort (its own group is outside the worker's)
    });
    const r = await start([spec.cmd, ...spec.args]);
    const durationS = (Date.now() - started) / 1000;
    if (signal.aborted) {
      checks.push({ name, cmd: shown, cwd: ".", result: "not_run", duration_s: durationS });
      notProven.add(`not run: ${name} (aborted)`);
      continue;
    }
    if (r.timedOut && suiteTimeoutOn()) { const why = r.hung ? hangReason(r.hung) : r.silent ? `stopped after ${cmdSilenceS()}s with no output` : `timed out after ${Math.round((opts.fullSuiteTimeoutMs ?? fullSuiteMs()) / 1000)}s`; checks.push({ name, cmd: shown, cwd: ".", result: "not_run", duration_s: durationS, reason: why }); notProven.add(`not run: ${name} (${why})`); continue; } // SUITE-TIMEOUT (dev2 ink s1, pipx s2): a suite killed at its limit is not_run, never FAILED
    const out = masked(stripAnsi(`${r.stdout}\n${r.stderr}`)), hl = r.exitCode === 0 ? undefined : await harnessLoad({ repoDir: ctx.repoDir, baseSha: ctx.baseSha, skip: installOwned(ctx.repoDir, ctx.outputs().intake?.install_created), out, cmd: spec.cmd, args: spec.args, signal, ...(opts.path ? { env: { PATH: opts.path } } : {}) }), lr = hl?.reason;
    if (lr) { const note = `${lr} (${name}; harness-owned)`; checks.push({ name, cmd: shown, cwd: ".", result: "not_run", duration_s: durationS, ...(hl!.external.length ? { load_external: hl!.external, load_note: note } : {}) }); notProven.add(note); continue; } // FC-02: harness-owned, never a code failure; UNRUNNABLE-EXTERNAL: the missing external modules and the line they produced
    let cls = await corroboratePass(classifyCheck({ kind: "test", ok: r.exitCode === 0, out, streams: { stdout: masked(stripAnsi(r.stdout)), stderr: masked(stripAnsi(r.stderr)) }, ...goRunner(spec.cmd, spec.args) }), out, less?.spec ? less.spec.run : spec.cmd, less?.spec ? undefined : spec.args, { cwd: ctx.repoDir, env: suiteEnv(opts.path, opts.values), signal });
    if (r.exitCode === 0 && cls.reason === UNMEASURED_REASON) { const n = await vitestCount(ctx.repoDir, less?.spec ? less.spec.cmd : [spec.cmd, ...spec.args].map(shellWord).join(" "), (l) => start(["bash", "-c", l])); if (n !== null) cls = { result: "pass", n }; } // VITEST-JSON
    const uncounted = await suiteMeasured(cls, r.exitCode, { repoDir: ctx.repoDir, baseSha: ctx.baseSha, line: less?.spec ? less.spec.run : [spec.cmd, ...spec.args].map(shellWord).join(" "), cwd: ".", env: suiteEnv(opts.path, opts.values), timeoutMs: opts.fullSuiteTimeoutMs ?? fullSuiteMs(), tookS: durationS, signal, skip: installOwned(ctx.repoDir, ctx.outputs().intake?.install_created) }); if (uncounted && "cls" in uncounted) cls = uncounted.cls; else if (uncounted) notProven.add(`${NA_PREFIX}${name} stays not run: ${uncounted.why}`);
    if (cls.result === "not_run" && r.exitCode === 0 && opts.targetPassed === true && suiteEmptyOnBase(ctx.repoDir, ctx.baseSha, shown, shown, cls, out)) { notProven.add(`${NA_PREFIX}${name} (ran 0 tests on base and head; the Wall or a task-named check passed with executed tests)`); continue; } // a full suite that discovers nothing is a disclosed note, not a gate, once a target check proved the change
    checks.push({ name, cmd: shown, ...invocation(ctx.repoDir, ctx.repoDir, [spec.cmd, ...spec.args], masked), result: cls.result, duration_s: durationS, ...(cls.count ? { count: cls.count } : {}), ...(cls.result === "not_run" ? { reason: cls.reason ?? NO_TESTS_REASON } : {}), ...(cls.result === "fail" ? { exit: r.exitCode, ...(failIds(out).length ? {} : { shape: failureShape(out) }), ids: failIds(out), errors: Object.fromEntries(errorsById(out)), ...failListOf(out), ...(unhandledBlock(out).length ? { unhandled: unhandledBlock(out) } : {}), first_error: firstError(out), excerpt: failureExcerpt(out, ctx.repoDir), ...suiteFacts(out), names_changed: stripAnsi(out).split("\n").some(lineNamesChange(opts.changed ?? [])), change_lines: changeLines(out, changedForLines(ctx.repoDir, ctx.baseSha, opts.changed ?? []), opts.symbols ?? []), failed: failedCount(out), ...(unstartedSignature(out) ? { unstarted: unstartedSignature(out)! } : {}) } : {}) }); // UNSTARTED: the one start error every test stopped on, compared with the base run in verify // SILENT-IDS facts: the lines naming the change and the printed failed count // FC-16: exit 0 with no executed tests is not a pass
    suiteTails.set(checks.at(-1)!, unmeasuredTail(cls, out));
    if (cls.result === "not_run") notProven.add(`not run: ${name} (${cls.reason ?? NO_TESTS_REASON})`);
  }
}
/** ENGINE.md section 4 app boot: util/app_probe.ts boots via autonomy/app-runner.sh, probes health and always stops the PID it  recorded. Its checks land as-is; a not_run (no app, missing runtime, throw) is NOT PROVEN, never fail and never pass. */
async function runAppBoot(ctx: RunContext, opts: DeepOptions, checks: DeepCheck[], notProven: Set<string>): Promise<string> {
  let r: AppProbeResult;
  try { r = await (opts.appProbe ?? appProbe)(ctx.repoDir, join(ctx.repoDir, ".loki")); } catch (err) { r = { checks: [{ name: "app boot", cmd: "autonomy/app-runner.sh", result: "not_run", duration_s: 0, reason: `app probe threw: ${(err as Error).message}` }], pid: null, url: null }; }
  if (!r.checks.some((c) => c.name === "app boot")) notProven.add("not run: app boot (app probe reported no result)");
  for (const c of r.checks) { if (c.result === "n/a") { notProven.add(`${NA_PREFIX}${c.name} (${c.reason ?? "not applicable"})`); continue; } checks.push(c as DeepCheck); if (c.result === "not_run") notProven.add(`not run: ${c.name} (${c.reason ?? "no reason given"})`); }
  return r.log ?? "";
}
/** SECRET-PUSH: the 0-based line indexes of `rel` (under `root`) that secret-scan.sh's content matcher flags, at most `cap`, found by bisection:
 *  the matcher is per line (grep and its deny filter read one line at a time), so a slice hits exactly when one of its lines does. Each probe
 *  keeps the file's relative name, so the matcher's path exemptions apply as they did. Null when the file cannot be read or a probe fails. */
export async function secretLines(scriptPath: string, root: string, rel: string, cap = 5, strength = ""): Promise<number[] | null> {
  let lines: string[];
  try { lines = readFileSync(join(root, rel), "utf8").split("\n"); } catch { return null; }
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const dir = mkdtempSync(join(tmpdir(), "loki-secline-")), probe = join(dir, rel), found: number[] = [];
  const hits = async (lo: number, hi: number): Promise<boolean> => {
    writeFileSync(probe, lines.slice(lo, hi).join("\n") + "\n");
    const r = await run(["bash", "-c", '. "$1" || exit 3; _commit_scan_secret_file "$2" "$3"', "_", scriptPath, probe, strength], { timeoutMs: 10_000 });
    if (r.exitCode !== 0 && r.exitCode !== 1) throw new Error(`probe exit ${r.exitCode}`);
    return r.exitCode === 0;
  };
  const walk = async (lo: number, hi: number): Promise<void> => {
    if (found.length >= cap || hi <= lo || !(await hits(lo, hi))) return;
    if (hi - lo === 1) { found.push(lo); return; }
    const mid = (lo + hi) >> 1; await walk(lo, mid); await walk(mid, hi);
  };
  try { mkdirSync(dirname(probe), { recursive: true }); await walk(0, lines.length); return found; } catch { return null; } finally { rmSync(dir, { recursive: true, force: true }); }
}
/** PUSH-SCAN: test data and templates (.env.example, tests/certs/ca.pem), the paths secret-scan.sh's content matcher treats the same way: their name says nothing. */
const NAME_EXEMPT = /(^|\/)(__tests__|tests?|spec|e2e|fixtures|__fixtures__)\/|\.(example|sample|template|dist)(\.|$)|\.(test|spec)\./;
/** `bash -c` body, run with `_ <secret-scan.sh> <content|path|both|firm> <file>...`: prints each file that matches. Exit 0 none, 1 matches, 3 not loaded. */
export const SECRET_SCAN_FILES = 'script="$1"; mode="$2"; shift 2; . "$script" || exit 3; hit=0; for f in "$@"; do if { [ "$mode" != path ] && _commit_scan_secret_file "$f" "$mode"; } || { case "$mode" in path|both) _commit_path_looks_secret "$f" ;; *) false ;; esac; }; then printf "%s\\n" "$f"; hit=1; fi; done; exit "$hit"';
/** One "security scan" check over the changed files: secret-scan.sh's two matchers (sourced, never edited) plus secure-scan.py.  A secret hit or a HIGH secure-scan finding is fail; else a missing or broken scanner is not_run (NOT PROVEN), never pass. */
export async function runSecretScan(ctx: RunContext, changed: string[], opts: DeepOptions, checks: DeepCheck[], notProven: Set<string>): Promise<void> {
  const scriptPath = opts.secretScanShPath ?? DEFAULT_SECRET_SCAN_SH, name = "security scan", cmd = opts.pushScan ? "secret-scan.sh" : "secret-scan.sh + secure-scan.py";
  if (!existsSync(scriptPath)) { checks.push({ name, cmd, result: "not_run", duration_s: 0 }); notProven.add(`not run: ${name} (secret-scan.sh not found)`); return; }
  if (changed.length === 0) { checks.push({ name, cmd, result: "pass", duration_s: 0 }); return; }
  // Every scan runs on repo-relative names (from repoDir, or from the added-lines copy), so a parent directory such as
  // /home/u/credential-service/ never reaches the path heuristic.  A killed scan (null exit) is -1, never a clean 0 or 1.
  const started = Date.now(), gaps: string[] = [], reasons: string[] = [], outs: { code: number; hits: string[]; mode: string }[] = [];
  const scan = async (mode: string, cwd: string, files: string[]): Promise<void> => {
    if (!files.length) return;
    const pre = opts.pushScan && mode !== "path" ? "./" : ""; // the matcher exempts test data by "*/tests/*": without a leading folder, tests/x at the root never matched it
    const s = await run(["bash", "-c", SECRET_SCAN_FILES, "_", scriptPath, mode, ...files.map((f) => pre + f)], { cwd, timeoutMs: 30_000 });
    outs.push({ code: s.exitCode ?? -1, hits: s.stdout.split("\n").map((l) => l.trim().slice(l.startsWith(pre) ? pre.length : 0)).filter(Boolean), mode });
  };
  // SECRET-PUSH: where each secret hit is, as "<file>:<head line>" (never the matched text). `lineOf` maps a scanned line index to its head line.
  const located = new Map<string, string[]>(), baseMatches: string[] = [];
  const locate = async (cwd: string, lineOf: (f: string, i: number) => number | null): Promise<void> => {
    for (const f of new Set(outs.filter((o) => o.mode !== "path" && o.code !== 3).flatMap((o) => o.hits))) {
      const idx = await secretLines(scriptPath, cwd, f);
      located.set(f, idx === null ? [`${f} (line not located)`] : idx.map((i) => { const n = lineOf(f, i); return n === null ? `${f} (line not located)` : `${f}:${n}`; }));
    }
  };
  const possible: string[] = [];
  let sec: Awaited<ReturnType<typeof secureScanChanged>>;
  if (opts.pushScan) {
    await scan("content", ctx.repoDir, changed);
    const flagged = outs.filter((o) => o.code !== 3).flatMap((o) => o.hits), unfinished = outs.splice(0).filter((o) => o.code !== 1 || o.hits.length === 0).map((o) => ({ ...o, hits: [] })); // the matches are judged again below; a scan that did not finish stays a gap
    await scan("firm", ctx.repoDir, flagged);
    const firm = new Set(outs.flatMap((o) => o.hits));
    for (const f of firm) located.set(f, (await secretLines(scriptPath, ctx.repoDir, f, 5, "firm"))?.map((i) => `${f}:${i + 1}`) ?? [`${f} (line not located)`]);
    for (const f of flagged) if (!firm.has(f)) possible.push(...((await secretLines(scriptPath, ctx.repoDir, f))?.map((i) => `${f}:${i + 1}`) ?? [`${f} (line not located)`]));
    outs.push(...unfinished);
    await scan("path", ctx.repoDir, opts.pushScan.fresh);
    sec = { ok: true, findings: [] };
  } else if (opts.scanAddedSince) {
    const base = opts.scanAddedSince, root = mkdtempSync(join(tmpdir(), "loki-verify-secscan-")), fresh: string[] = [], copied: string[] = [], unread: string[] = [], headLines = new Map<string, number[]>(), hadBase: string[] = [], addedTo: string[] = [];
    try {
      for (const f of changed) {
        if (!existsSync(join(ctx.repoDir, f))) continue; // deleted: nothing added
        const atBase = (await safeGitRun(ctx.repoDir, ["cat-file", "-e", `${base}:${f}`], { timeoutMs: 10_000 })).exitCode === 0;
        let added: string | null = null;
        if (atBase) {
          // --text: a modified binary shows its added bytes, never a bare "Binary files differ" that reads as nothing added.
          const d = await safeGitRun(ctx.repoDir, ["diff", "--no-color", "--text", "--no-renames", "-U0", base, "--", f], { timeoutMs: 20_000 });
          if (d.exitCode !== 0) { unread.push(f); continue; } // a failed or killed diff is unread, never an empty (clean) file
          hadBase.push(f);
          added = d.stdout.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)).join("\n");
          if (!added) continue; // nothing added to this file
          addedTo.push(f);
          headLines.set(f, addedLineNumbers(d.stdout));
        } else fresh.push(f);
        mkdirSync(dirname(join(root, f)), { recursive: true });
        if (added === null) copyFileSync(join(ctx.repoDir, f), join(root, f)); else writeFileSync(join(root, f), added + "\n");
        copied.push(f);
      }
      if (unread.length > 0) gaps.push(`added lines could not be read: ${unread.join(", ")}`);
      await scan("content", root, copied);
      // The path heuristic is the primary guard for a secret-named file whatever its value looks like (secret-scan.sh). Verify checks only the
      // paths new since base; deep (attributeBase) also checks every base file the change added text to, so text added to an existing
      // secrets/credentials.json still fails. A base file the change only deleted from adds nothing and is not checked.
      await scan("path", ctx.repoDir, opts.attributeBase ? [...fresh, ...addedTo] : fresh);
      await locate(root, (f, i) => { const m = headLines.get(f); return m ? (m[i] ?? null) : i + 1; }); // a fresh file was copied whole
      sec = await secureScanChanged(root, copied, opts.secureScanPath);
      if (opts.attributeBase && hadBase.length > 0) { // #765: the lines the base already had are attributed to it; a scan that cannot finish here leaves no disclosure and changes nothing
        const b = await run(["bash", "-c", SECRET_SCAN_FILES, "_", scriptPath, "content", ...hadBase], { cwd: ctx.repoDir, timeoutMs: 30_000 });
        if (b.exitCode === 1) for (const f of b.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
          const idx = await secretLines(scriptPath, ctx.repoDir, f, 20), mine = new Set(headLines.get(f) ?? []);
          for (const i of idx ?? []) if (!mine.has(i + 1)) baseMatches.push(`${f}:${i + 1}`);
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  } else {
    await scan("both", ctx.repoDir, changed);
    await locate(ctx.repoDir, (_f, i) => i + 1);
    sec = await secureScanChanged(ctx.repoDir, changed, opts.secureScanPath);
  }
  // A hit printed before a scan died is still a hit; any exit outside 0 / 1-with-hits / 3 means the scan did not finish.
  // PUSH-SCAN: the path heuristic was written for an auto-commit, where a false hit only leaves a file uncommitted. Before a push a name alone (.npmrc with
  // engine-strict=true, a public ca.pem) is recorded for a person to read, not failed.
  const byName = (o: { mode: string }): boolean => !!opts.pushScan && o.mode === "path", seen = outs.filter((o) => o.code !== 3);
  const hits = [...new Set(seen.filter((o) => !byName(o)).flatMap((o) => o.hits))], names = [...new Set(seen.filter(byName).flatMap((o) => o.hits))].filter((f) => !hits.includes(f) && !NAME_EXEMPT.test(f)), high = sec.findings.filter((f) => String(f.severity).toUpperCase() === "HIGH");
  if (outs.some((o) => o.code === 3)) gaps.push("secret-scan.sh failed to load");
  for (const o of outs) if (o.code !== 0 && o.code !== 3 && !(o.code === 1 && o.hits.length > 0)) gaps.push(`secret scan did not finish (exit ${o.code})`);
  if (!sec.ok) gaps.push(sec.error ?? "secure-scan failed");
  const matches = hits.flatMap((f) => { const l = located.get(f); return l && l.length > 0 ? l : [`${f} (file name looks like a secret file)`]; }); // a hit with no flagged line came from the path matcher
  if (hits.length > 0) reasons.push(`secret match: ${matches.join(", ")}`);
  if (high.length > 0) reasons.push(`secure-scan: ${high.map((f) => `${f.rule}: ${f.file}:${f.line}`).join(", ")}`);
  const result = reasons.length > 0 ? "fail" : gaps.length > 0 ? "not_run" : "pass";
  checks.push({ name, cmd, result, duration_s: (Date.now() - started) / 1000, ...(result === "pass" ? {} : { reason: (result === "fail" ? reasons : gaps).join("; ") }), ...(result === "fail" ? { secret_matches: matches } : {}), ...(baseMatches.length ? { base_matches: baseMatches } : {}), ...(names.length ? { secret_names: names } : {}), ...(possible.length ? { possible_secrets: possible } : {}) });
  if (result === "not_run") notProven.add(`not run: ${name} (${gaps.join("; ")})`);
}
/** DEEP-BASE (lead review of DEEP-BLAME): a red full suite whose base was never measured (verify scoped it out, so baseline.json kept it "deferred") is
 *  measured now: the same command once (plus the flaky probe baselineSuiteOnDemand runs) in a detached worktree of the run's base commit, with the head's
 *  dependency dirs linked under the same guards verify's base tree uses (baseDepsLinker, baseDepsView, BASE-LINK-SCOPE), bounded by the head run's own
 *  timeout (none by default: the silence guard and deep's stage cap, as on head). The record goes to the repo profile (what attributeFullSuite and baseRedIds read) and to base-runs.json in
 *  the BASE-MEMO format. A suite whose deps cannot be linked is not run: a base run without them measures nothing. The worktree is removed on every path. */
export async function measureSuiteBases(ctx: RunContext, signal: AbortSignal, checks: DeepCheck[], changed: readonly string[], timeoutMs: number, runner0?: AsyncBaselineRunner, values: Record<string, string> = {}): Promise<void> {
  const given = suiteGiven(ctx.repoDir, values), red = checks.filter((c) => c.result === "fail" && c.cmd && (given || baseRedIds(ctx.repoDir, ctx.baseSha, c.cmd) === null)); // with values the record may be of a run without them: baselineSuiteOnDemand says
  if (!red.length || signal.aborted) return;
  let specs: { name: string; cmd: string; cwd: string; run: string }[] = [];
  try { specs = fullSuiteSpecs(ctx.repoDir, (await ctx.tests.detect(ctx.repoDir)).runners); } catch { return; }
  const todo = red.flatMap((c) => { const sp = specs.find((x) => x.name === c.name && x.cmd === c.cmd); return sp ? [{ c, sp }] : []; });
  if (!todo.length) return;
  const memo = baseMemo(ctx.runDir, ctx.baseSha);
  // no base worktree: every red suite stays not_measured
  await withDeepBase(ctx, changed, async (dir, link) => {
    for (const { sp } of todo) {
      if (signal.aborted) break;
      const cwd = join(dir, sp.cwd), linked = link(cwd) && (cwd === dir || link(dir));
      if (!linked && [sp.cwd, "."].some((d) => ["node_modules", ".venv"].some((x) => existsSync(join(ctx.repoDir, d, x))))) continue; // not_measured: its deps cannot be given to the base run
      const shell = runner0 ?? asyncShellRunner(signal, given);
      const rec: AsyncBaselineRunner = async (cmd, at, ms) => { const r = await shell(cmd, at, ms); if (!given && !r.timedOut && !r.missing && !signal.aborted) memo.put(memo.key(dir, { cmd: "sh", args: ["-c", cmd], cwd: at }, linked), { ok: r.code === 0, out: r.out } as never); return r; };
      await baselineSuiteOnDemand(ctx.repoDir, ctx.baseSha, sp, dir, rec, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs / 1000) : Infinity, () => signal.aborted, given?.names);
    }
    memo.save();
  });
}
/** The lines of a start's log that name an error, each under itself without what differs from one start to the next: paths of the checkout, numbers, ids and times. In the order of the log. */
export function appErrors(log: string, dir: string): Map<string, string> {
  let real = dir; try { real = realpathSync(dir); } catch { /* gone */ }
  const strip = (l: string): string => stripAnsi(l).split(real).join("").split(dir).join("").split(basename(dir).toLowerCase()).join("").replace(/\b[0-9a-f]{8,}\b|\d+/gi, "N").replace(/\s+/g, " ").trim();
  return new Map(log.split(/[\r\n]+/).map((l): [string, string] => [strip(l), stripAnsi(l).replace(/\s+/g, " ").trim()]).filter(([l]) => /error|exception|denied|refused|not found|no such|cannot|can't|failed|unable|missing|in use|already allocated/i.test(l)).reverse()); // reversed, so the first of two equal lines is the one kept
}
/** #765: a red app start or health check is compared with the base commit (verify.ts bootOutcome has the same rule): the change is blamed only when the same
 *  check passes there. When the app does not start on either, for the very same errors, this machine cannot start it (a missing image or service), so the start
 *  was not checked. The base copy first gets the files git does not track (.env and the like), so it starts with what the change had. Any other pair of failures stays open.
 *  The two starts follow each other: appProbe stopped the app of the change, containers included, before it returned. */
export async function compareAppWithBase(ctx: RunContext, signal: AbortSignal, checks: DeepCheck[], changed: readonly string[], notProven: Set<string>, headLog = "", opts: DeepOptions = {}): Promise<void> {
  const red = checks.filter((c) => APP_CHECKS.has(c.name) && c.result === "fail");
  if (!red.length) return;
  const notRun = (c: DeepCheck, why: string): void => { delete c.base_compare; c.result = "not_run"; c.reason = why; notProven.add(`not run: ${c.name} (${why})`); };
  const boot = red.find((c) => c.name === "app boot"), taken = /address already in use|EADDRINUSE|port is already allocated/i.test(headLog);
  if (boot && taken) return notRun(boot, "another program on this machine already uses the app's port");
  for (const c of red) c.base_compare = "not_measured";
  if (opts.noBaseMeasure || signal.aborted) return;
  if (sharedVolumes(ctx.repoDir)) return; // the base copy's app would write to the same data
  await withDeepBase(ctx, changed, async (dir, link) => {
    const dirs = [".", ...listDirs(ctx.repoDir).filter((d) => existsSync(join(dir, d)))].filter((d) => DEP_DIRS.some((x) => existsSync(join(ctx.repoDir, d, x))));
    if (!dirs.every((d) => link(join(dir, d)))) return; // the base cannot get its dependencies: a failure there would say nothing
    if (!copyUntracked(ctx.repoDir, dir)) return; // nor one that only misses an ignored file such as .env
    const r = await (opts.appProbe ?? ((d: string, l: string) => appProbe(d, l, { ownProject: `loki-base-${randomBytes(6).toString("hex")}` })))(dir, join(dir, ".loki")), of = (n: string): string | undefined => r.checks.find((c) => c.name === n)?.result;
    for (const c of red) if (of(c.name) === "pass") { delete c.base_compare; c.attributed = true; }
    const mine = appErrors(headLog, ctx.repoDir), theirs = appErrors(r.log ?? "", dir);
    if (boot && of("app boot") === "fail" && mine.size > 0 && mine.size === theirs.size && [...mine.keys()].every((k) => theirs.has(k))) notRun(boot, `the app does not start on this machine with or without the change, with the same error: ${[...mine.values()].at(-1)!.slice(0, 160)}`);
  });
}
/** True when the compose file names a volume outside its own project (external, or with a fixed name), or cannot be read: an older app started beside it could change the user's data. */
export function sharedVolumes(repoDir: string): boolean {
  const f = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml", "compose.override.yaml", "compose.override.yml", "docker-compose.override.yaml", "docker-compose.override.yml"].map((n) => join(repoDir, n)).filter((p) => existsSync(p));
  try { return f.some((p) => Object.values(((Bun.YAML.parse(readFileSync(p, "utf8")) as { volumes?: Record<string, { external?: unknown; name?: unknown } | null> } | null)?.volumes ?? {})).some((v) => v !== null && typeof v === "object" && (v.external !== undefined || v.name !== undefined))); } catch { return true; }
}
/** Copies what git does not track from the checkout into the base copy (which only this user can read, and which is removed right after). Dependency folders are linked instead, and caches are left out. False when something could not be copied whole: the base would then start with less. */
export function copyUntracked(from: string, to: string): boolean {
  const skip = ["node_modules", ".venv", ".loki", ".loki-knowledge", ".git", "coverage", "__pycache__", ".pytest_cache", ".next", ".turbo", ".cache"].map((d) => `:(exclude,glob)**/${d}/**`);
  let files: string[];
  try { files = safeGit(from, ["ls-files", "-z", "--others", "--", ".", ...skip], { maxBuffer: 16 * 1024 * 1024 }).split("\0").filter((f) => f !== "" && !/(?:^|\/)\.DS_Store$|\.(?:log|tsbuildinfo)$/.test(f)); } catch { return false; }
  if (files.length > 500) return false;
  try {
    for (const f of files) {
      const st = lstatSync(join(from, f));
      if (!st.isFile() || st.size > 5 * 1024 * 1024) return false;
      if (existsSync(join(to, f))) continue; // the base commit tracks a file of that name
      mkdirSync(dirname(join(to, f)), { recursive: true }); copyFileSync(join(from, f), join(to, f));
    }
    return true;
  } catch { return false; }
}
const APP_CHECKS: ReadonlySet<string> = new Set(["app boot", "http probe"]), DEP_DIRS = ["node_modules", ".venv"];
const listDirs = (d: string): string[] => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => e.name); } catch { return []; } };
/** Runs `use` in a throwaway checkout of the base commit, with `link` giving a folder of it the dependencies of the run's own checkout. Does nothing when the checkout cannot be made, and always removes it. */
async function withDeepBase(ctx: RunContext, changed: readonly string[], use: (dir: string, link: (cwd: string) => boolean) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "e10-deepbase-")), git = (args: string[]): void => { safeGit(ctx.repoDir, args, { stdio: "ignore", repoDrivers: true }); };
  try {
    git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", dir, ctx.baseSha]);
    const g0 = zeroGate((ctx.outputs().intake as { zero_baseline?: unknown } | undefined)?.zero_baseline), gate = { ...g0, ignored: [] as string[] };
    const linker = baseDepsLinker(dir, ctx.repoDir, gate), view = baseDepsView(dir, ctx.repoDir, gate);
    await use(dir, (cwd) => !manifestBlocksBaseLink(changed, relative(dir, cwd) || ".", (f) => MANIFESTS.test(f)) && (linker(cwd) || view(cwd)));
  } catch { /* the base stays not measured */ } finally {
    try { git(["worktree", "remove", "--force", dir]); } catch { /* pruned below */ }
    rmSync(dir, { recursive: true, force: true });
    try { git(["worktree", "prune"]); } catch { /* best effort */ }
  }
}
/** DEEP-BASE: the full-suite checks' base side, in order: measure a red suite never measured on base, then the same base attribution verify uses (L003), so a
 *  suite already red on base never marks the PR red. Exported for the units: runDeep's own wiring. */
export async function attributeDeep(ctx: RunContext, signal: AbortSignal, checks: DeepCheck[], changed: string[], opts: DeepOptions = {}): Promise<void> {
  if (!opts.noBaseMeasure) await measureSuiteBases(ctx, signal, checks, changed, opts.fullSuiteTimeoutMs ?? fullSuiteMs(), opts.baseRunner, opts.values);
  const fa = attributeFullSuite(ctx.repoDir, ctx.baseSha, checks, [], changed);
  for (const c of checks) if (fa.preExistingChecks.includes(c.name)) Object.assign(c, { base_red: true, reason: `every failing test id already failed on base ${ctx.baseSha.slice(0, 12)}` });
}
/** DEEP-BLAME (FireLater PRs 112, 114, 115 on 11.216.1): deep verify ran every package suite, the frontend suite was red on this machine, verify had never
 *  measured it on base (scoped verify ran only the backend suite, so baseline.json kept it "deferred"), attributeFullSuite could not compare it, and deep
 *  called it "fails on this change" with a red loki/deep-verify on backend-only pull requests whose own Frontend CI passed. A full-suite fail that the base
 *  comparison did not excuse is the change's only when the base run of the same command was measured (baseRedIds, the record verify writes) and passed, or
 *  a failing id passed there. No comparable base run: not_measured; every failing id also red on base (other errors): differs. Neither is a red status. */
export function suiteBlame(repoDir: string, baseSha: string, c: Pick<DeepCheck, "cmd" | "ids">): Pick<DeepCheck, "attributed" | "base_compare"> {
  const base = baseRedIds(repoDir, baseSha, c.cmd);
  if (base === null) return { base_compare: "not_measured" };
  if (base.size === 0 || (c.ids ?? []).some((i) => !base.has(i))) return { attributed: true };
  return { base_compare: "differs" };
}
/** DEEP-BLAME: marks each failing check with what was measured and returns the commit status state. A full-suite fail not already red on base goes through
 *  suiteBlame, a red app start or health check was compared in compareAppWithBase; the secret scan reads only lines the change added, so its fail is the change's. Only an attributed fail is
 *  "failure": a fail whose cause is not known is success with a description that names it (GitHub statuses have no neutral, "error" is a red X too, and a
 *  "pending" nothing resolves is the DEEP-POST bug). */
export function blameDeepChecks(repoDir: string, baseSha: string, checks: DeepCheck[], suiteNames: ReadonlySet<string>): "success" | "failure" | "error" {
  for (const c of checks) if (c.result === "fail" && !c.base_red && !APP_CHECKS.has(c.name)) Object.assign(c, suiteNames.has(c.name) ? suiteBlame(repoDir, baseSha, c) : { attributed: true });
  if (checks.some((c) => c.result === "fail" && c.attributed === true)) return "failure";
  const open = checks.filter((c) => c.result === "fail" && c.base_compare === "not_measured");
  if (!open.length) return "success";
  // DEEP-BASE: a suite red here whose base could not be measured is green only when every other check passed (or was measured red on base); otherwise
  // "error" (Loki could not finish its check), never "failure" (that says the change broke it) and never a quiet green beside an unchecked app boot.
  // An app that fails with the change and was not compared is never green: no suite result stands in for it.
  return !open.some((c) => APP_CHECKS.has(c.name)) && checks.every((c) => open.includes(c) || c.result === "pass" || (c.result === "fail" && (c.base_red === true || c.base_compare === "differs"))) ? "success" : "error";
}
export async function runDeep(ctx: DeepContext, signal: AbortSignal, opts: DeepOptions = {}): Promise<StageResult> {
  if (signal.aborted) return { status: "failed", data: {}, reason: "aborted before deep verify started" };
  try { assertWorkerEnv(opts.env ?? process.env); } catch (err) { return { status: "failed", data: {}, reason: (err as Error).message }; }
  let changed: string[];
  try { changed = changedFiles(ctx.repoDir, ctx.baseSha, installOwned(ctx.repoDir, ctx.outputs().intake?.install_created)); } catch (err) { return { status: "failed", data: {}, reason: `git diff against base failed: ${(err as Error).message}` }; }
  const checks: DeepCheck[] = [];
  const notProven = new Set<string>();
  const stored = opts.values ? { values: opts.values, why: null } : (await import("./prove.ts")).valuesOf(ctx.repoDir, ctx.runDir), withValues: DeepOptions = { ...opts, values: stored.values };
  if (stored.why) notProven.add(`${NA_PREFIX}test values: none given (${stored.why})`);
  await runFullSuite(ctx, signal, { ...withValues, changed }, checks, notProven);
  await attributeDeep(ctx, signal, checks, changed, withValues);
  const suiteNames = new Set(checks.map((c) => c.name)); // the full-suite checks: the only ones compared with a base run
  const appLog = await runAppBoot(ctx, opts, checks, notProven);
  await compareAppWithBase(ctx, signal, checks, changed, notProven, appLog, opts);
  await runSecretScan(ctx, changed, { ...opts, scanAddedSince: ctx.baseSha, attributeBase: true }, checks, notProven); // #765: only lines the change added or modified can fail; a match already on the base is base_matches
  const statusState = blameDeepChecks(ctx.repoDir, ctx.baseSha, checks, suiteNames);
  const notProvenList = [...notProven].filter((n) => !naNote(n)), notApplicable = [...notProven].filter(naNote).map(naText);
  const seal = ctx.outputs().seal as { receipt_sha256?: string } | undefined;
  const addendumBody = {
    schema: "loki.v10.receipt-addendum/1" as const,
    run_id: ctx.runId,
    base_receipt_sha256: seal?.receipt_sha256 ?? null,
    checks,
    not_proven: notProvenList, ...(notApplicable.length ? { not_applicable: notApplicable } : {}),
    status_state: statusState,
  };
  const addendumSha256 = sha256(canonicalJson(addendumBody));
  const sig = signReceipt(`${ctx.runId}-deep`, addendumSha256);
  const addendum = { ...addendumBody, addendum_sha256: addendumSha256, verification: { jwt: sig.jwt, kid: sig.kid } };
  mkdirSync(ctx.runDir, { recursive: true });
  writeFileSync(join(ctx.runDir, LAST_CHECK_FILE), JSON.stringify(addendum, null, 2) + "\n");
  ctx.emit("deep.completed", "deep", { checks, status_state: statusState, addendum_sha256: addendumSha256 });
  return { status: "completed", data: { checks, addendum_sha256: addendumSha256, status_state: statusState, not_proven: notProvenList, ...(notApplicable.length ? { not_applicable: notApplicable } : {}) } };
}
export const deepStage: Stage = {
  name: "deep",
  ...STAGE_BUDGETS.deep,
  run: (ctx, signal) => runDeep(ctx as DeepContext, signal),
};
export const stage = deepStage;
/** `engine10 deep-worker <run-id> <provider> <model> <origin>`: the detached post-PR deep verify the supervisor spawns (origin is appended at spawn time). Stage outputs and base sha come from the run's event log; events go nowhere (the child's stdio is ignored and only the supervisor writes events.jsonl), runDeep writes the addendum. Exit 0 once it is written, 1 when deep verify failed to run, 2 on bad args. */
export async function deepWorker(args: string[], deps: { opts?: DeepOptions } = {}): Promise<number> {
  const [runId, provider = "claude", model = "", origin = ""] = args;
  if (!runId) { process.stderr.write("engine10 deep-worker: missing run id\n"); return 2; }
  const repoDir = process.cwd(), lokiRoot = join(repoDir, ".loki"), runDir = join(lokiRoot, "runs", runId);
  rmSync(join(runDir, LAST_CHECK_FILE), { force: true }); // an earlier attempt's last check is not this one's
  const { readEvents } = await import("../events.ts"), { eventsRelPath } = await import("../../util/engine_origin.ts"), { outputsFromEvents, runBaseOverride } = await import("../../util/run_outputs.ts");
  let outputs: ReturnType<typeof outputsFromEvents>, moved: string | null = null;
  try { const events = readEvents(join(repoDir, eventsRelPath(runId))); outputs = outputsFromEvents(events); moved = runBaseOverride(events); } catch (err) { process.stderr.write(`engine10 deep-worker: cannot read run events: ${(err as Error).message}\n`); return 1; }
  const baseSha = moved ?? outputs["intake"]?.["base_sha"]; // a resume that merged a moved target measures from there, as seal did
  if (typeof baseSha !== "string" || !baseSha) { process.stderr.write("engine10 deep-worker: run has no recorded base sha\n"); return 1; }
  (await import("../../util/run_pid.ts")).adoptFolder(repoDir, runId); // the supervisor is gone but this folder stays on the run branch until finishDeferredRun: the one-run-per-folder record is now this process's
  const resolved = model || (await import("../session.ts")).resolveModel(provider);
  const sessions: SessionRunner = { run: () => Promise.reject(new Error("deep verify starts no model session (L003)")) }; // its cost could never reach the sealed receipt
  // ctx.model is the run's own model passed through (a DeepContext field, not a session option object); built without a conditional spread so the never-below-raw guard does not read it as a session pin.
  const pinned = origin ? { pinnedOrigin: origin } : {};
  const ctx: DeepContext = {
    runId, repoDir, runDir, baseSha, branch: `loki/${runId}`, provider, model: resolved, deep: true, capS: deepCapS(),
    emit: () => {}, sessions, failovers: () => [],
    tests: new (await import("../testmap.ts")).RealTestMapProvider(),
    cost: { read: () => ({ usd: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }) },
    clock: { now: () => Date.now() }, outputs: () => outputs as never,
    ...pinned,
  };
  const ac = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => ac.abort());
  const r = await runDeep(ctx, ac.signal, deps.opts); process.stderr.write((await import("../../util/base_guard.ts")).finishDeferredRun(repoDir, runId)); // the run-end cleanup the supervisor deferred while this ran
  if (r.status !== "completed") { process.stderr.write(`engine10 deep-worker: ${r.reason ?? r.status}\n`); return 1; }
  return 0;
}

/** Notes that the last check of a run gave no result (it could not start, or it died), so the result stops waiting for one. */
export const noLastCheck = (runDir: string, runId: string, why: string): void => writeFileSync(join(runDir, LAST_CHECK_FILE), `${JSON.stringify({ schema: "loki.v10.receipt-addendum/1", run_id: runId, base_receipt_sha256: readReceiptJson(join(runDir, "receipt.json"))?.["receipt_sha256"] ?? null, checks: [], not_proven: [why], status_state: "error" }, null, 2)}\n`);
/** The end of a run that opened a pull request, once nothing can change its result any more: the one result is written (result.json) and put where the pull
 *  request, the issue, Slack and the webhook show it. Returns what could not be done; null when the run has no events. */
export async function endLastCheck(a: { repoDir: string; runDir: string; runId: string; origin: string; env: NodeJS.ProcessEnv; scriptPath?: string }): Promise<string[] | null> {
  const ro = await import("../../util/run_outputs.ts"), r = ro.settleResult(a.runDir, a.runId); if (!r) return null;
  const head = String(readReceiptJson(join(a.runDir, "receipt.json"))?.["head_sha"] ?? "");
  const claim = (await import("../../commands/issues_run.ts").catch(() => null))?.heldClaim(a.runDir); // the pull request is changed only while its branch is still where this run left it
  const env = { ...a.env, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: a.origin, ...(claim ? { _LOKI_CLAIM_FENCE: `${claim.branch} ${claim.tip}` } : {}) };
  const last = ro.lastCheckOf(a.runDir, a.runId), add = last === "running" ? null : last;
  const out = a.origin ? await publishResult({ r, notes: lastCheckNotes(add), repoDir: a.repoDir, runDir: a.runDir, headSha: SHA_RE.test(head) ? head : "", pinnedOrigin: a.origin, env, ...(a.scriptPath ? { scriptPath: a.scriptPath } : {}) }) : ["no pinned origin: nothing was posted"];
  await (await import("../../util/slack_events.ts")).notifyEvent(a.env, "finished", { ...ro.noticeOf(a.repoDir, a.runDir, r), events: (await import("../events.ts")).readEvents(join(a.runDir, "events.jsonl")) });
  return out;
}

/** `engine10 deep-post <run-id> <deep-pid> <origin>`: the end of the last check. The deep worker runs the repository's own suites, so it holds no GitHub
 *  credential; this process runs no repository code. It waits for the worker's pid and for the run's own last event, reads the addendum, writes the run's one
 *  result (result.json) and puts it where the pull request and the issue show it. A worker that died without an addendum settles the result all the same, so
 *  nothing stays pending. Only an addendum of the receipt on disk counts; when the run went on and sealed another one, this check changes nothing. Exit 1 when the pull request kept an earlier state. */
export async function deepPost(args: string[], deps: { pushScriptPath?: string; pushExtraEnv?: Record<string, string>; pollMs?: number; waitCapMs?: number; addendumGraceMs?: number } = {}): Promise<number> {
  const [runId, pidArg = "", origin = ""] = args, pid = Number(pidArg);
  if (!runId || !/^e10-[A-Za-z0-9-]+$/.test(runId) || !Number.isInteger(pid) || pid <= 1) { process.stderr.write("engine10 deep-post: usage: deep-post <run-id> <deep-pid> <origin>\n"); return 2; }
  const repoDir = process.cwd(), runDir = join(repoDir, ".loki", "runs", runId), pollMs = deps.pollMs ?? 2000, capMs = deps.waitCapMs ?? (deepCapS() + 300) * 1000; // NO-DEFAULT-BUDGET: Infinity waits while the deep worker lives (its own guards end it)
  const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } }, sleep = (): Promise<void> => new Promise((r) => setTimeout(r, pollMs));
  // NO-DEFAULT-BUDGET (fable-planner review): with no cap the wait must still end. It ends when the pid's start time changes (the worker exited and the pid
  // was reused, even by another user, where kill(0) reads EPERM), or once the worker's addendum has existed for addendumGraceMs (the worker writes it last).
  const startOf = (): string => { try { const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 }); return r.status === 0 ? r.stdout.trim() : ""; } catch { return ""; } };
  const { lastCheckOf } = await import("../../util/run_outputs.ts"), checked = (): boolean => { const l = lastCheckOf(runDir, runId); return l !== null && l !== "running"; }, sealed = (): unknown => readReceiptJson(join(runDir, "receipt.json"))?.["receipt_sha256"] ?? null, mine = sealed();
  const born = startOf(), graceMs = deps.addendumGraceMs ?? 60_000; let sawAdd: number | null = null;
  const waiting = (): boolean => { if (!alive() || (born !== "" && startOf() !== born)) return false; if (checked()) { sawAdd ??= Date.now(); if (Date.now() - sawAdd >= graceMs) return false; } return true; };
  for (const t0 = Date.now(); waiting() && Date.now() - t0 < capMs; ) await sleep();
  const { readEvents } = await import("../events.ts"), { runOwnerAlive } = await import("../../util/run_pid.ts"), ended = (): boolean => runEndedOf(readEvents(join(runDir, "events.jsonl"))) !== "unfinished";
  while (!ended() && runOwnerAlive(runDir)) await sleep(); // a short check can end before the run that started it has written its last event
  if (sealed() !== mine) { process.stderr.write(`engine10 deep-post: run ${runId} went on and has a newer result, so this one changes nothing\n`); return 0; }
  if (!checked()) noLastCheck(runDir, runId, "the last check ended without a result"); // none, torn, or of another run or receipt
  const out = await endLastCheck({ repoDir, runDir, runId, origin, env: { ...process.env, ...deps.pushExtraEnv }, ...(deps.pushScriptPath ? { scriptPath: deps.pushScriptPath } : {}) }); if (!out) { process.stderr.write(`engine10 deep-post: run ${runId} has no events\n`); return 1; }
  for (const n of out) process.stderr.write(`engine10 deep-post: ${n}\n`);
  return out.some((n) => n.startsWith("commit status") || n.startsWith("no pinned origin")) ? 1 : 0;
}
