// FC-16 (D86, L3/L5): the ONE place a check result is classified. A test check that executed zero tests is never a pass: it is
// not_run (NOT PROVEN, owned by the harness) with reason "no tests executed". A runner whose count cannot be parsed is the same,
// reported as unknown. A success verdict (VERIFIED or ALREADY_SATISFIED) needs at least one Loki-executed check with n>0 and a
// pass (hasExecutedProof). Every site that sets result "pass" for a test run routes through classifyCheck.

import { checkCommand, checksInContainer, SANDBOX_HOLD, sandboxRefused } from "../runner/container_check.ts";
import { isDeployCredential } from "../ship/credentials.ts";
import { gradleInitScript, installHint, repoTestCommand } from "./stack_tools.ts";
import { dotnetBuildFailedBeforeAnyTest, dotnetFullCmd, dotnetSummary, dotnetTestCmd } from "./dotnet_test.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { hangGuard, HANG_KIT_SRC, killGroup, SAFE_BUN_FLAGS, type HungInfo } from "../runner/worker_proc.ts";
import { startStep } from "./steps.ts";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readlinkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { withheldFile } from "./withheld.ts";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { siteFor } from "../project_model/resolve.ts";
import { guideFile, guideSuite } from "../project_model/guides.ts";
import type { ProjectApi } from "../project_model/api.ts";
import { CARGO_TEST_FILE_RE, isTestFile } from "../engine10/testmap.ts"; import { failCount } from "../engine10/failures.ts";
import type { RunnerName, TestRef } from "../engine10/types.ts"; import { armTimer, cmdSilenceS, hangSampleS, hangWatchS } from "../engine10/types.ts"; import type { FailureGroup } from "../engine10/failures.ts";
import { declaresPythonDep } from "./lock_ecosystems.ts";
import { UNITTEST_DISCOVER_ARGS } from "./python_build_check.ts";
import { safeGit, safeGitSpawn, tokenFreeEnv } from "./safe_git.ts";
import { CONNECTION_ENV } from "../engine10/session.ts";
import { maskOutbound, redactSecrets, UNSAFE_TERMINAL_CHARS_RE } from "./redact.ts";
import { clauseGapOf, extractClauses, weakAssertionNote } from "./spec_file.ts";
import { langOf, maskCode, symbolSpans } from "./context_pack.ts";
import { escapeRegex } from "./regex_escape.ts";

/** Preserve the runnable command before any display formatting or temporary reporter options.
 *  Opaque holdouts and arguments that need masking must never travel as runnable text. */
export function invocation(root: string, dir: string, argv: string[], mask = (s: string): string => s): { cwd?: string; argv?: string[] } {
  const cwd = relative(root, dir) || ".";
  if (isAbsolute(cwd) || cwd === ".." || cwd.startsWith("../")) return {};
  const text = argv.join(" ");
  const sensitive = /(?:^|\s)--?(?:[\w.-]+[-_.])?(?:password|passwd|secret|token|api[-_]key|authorization)(?=[\s=])/i;
  return { cwd, ...(!sensitive.test(text) && argv.every((a) => maskOutbound(a) === a) && maskOutbound(mask(text)) === text ? { argv: [...argv] } : {}) };
}

/** FC-69: the ONE child env for every harness-run test or verify command. A user's FORCE_COLOR=3 makes node:test, pytest, jest and
 *  friends emit ANSI that defeats line-anchored result parsers; FORCE_COLOR=0 + NO_COLOR=1 keeps the output plain. CI is left as is.
 *  FC-87: the base is token-filtered (GH_TOKEN family and SSH_AUTH_SOCK dropped), so a test command never carries credentials whatever the parent.
 *  The person's own database and cache settings are left out, as they are for a session and the proof: a test must never reach the database of the shell
 *  Loki was started from. */
export function plainTestEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(tokenFreeEnv(base))) if (typeof v === "string" && !CONNECTION_ENV.test(k) && !isDeployCredential(k)) e[k] = v; // a deploy login belongs to the deploy step alone (ship/credentials.ts), also when the start had no --deploy
  e["FORCE_COLOR"] = "0"; e["NO_COLOR"] = "1";
  e["CI"] = "1"; // SAME-ENV-AS-BASE: the base runs (repo_profile.ts shellRunner, asyncShellRunner) set CI=1, and pytest prints its short summary untruncated only under CI; a head run without it read "FAILED id - Mod..." where base read the whole error, so a failure identical on base looked different (realpr 10 on 11.200.0)
  e["NX_DAEMON"] = "false"; // an Nx daemon outlives the check and keeps rewriting files (pnpm-lock.yaml) after the commit stage
  delete e["CLICOLOR_FORCE"];
  delete e["CLAUDECODE"]; if (e["AGENT"] === "1") delete e["AGENT"]; // Bun hides passing test names and rewords "No tests found!" for an agent, so a run started inside one read differently
  return testHomeEnv(e);
}
/** TEST-HOME (LOKI_E10_TEST_HOME_ISOLATION; unset = "xdg", `0` opts out, `home` also moves HOME): a harness-run test command must not write into the user's
 *  home (a hermes-agent test run created ~/.hermes). Every command that takes plainTestEnv (verify's checks, the baseline, the full suites, the Wall,
 *  the proof script) gets XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME and XDG_STATE_HOME pointed at one directory owned by this process (under
 *  $LOKI_SCRATCH when the run has one, else a temp directory removed at exit). The model session never takes this env. Toolchains that keep a cache or
 *  an install under an XDG directory keep the real one through their own variable (set only when the user has not set it): uv, corepack, pre-commit,
 *  mise, and on Linux pip, Go's build cache and env file, poetry, yarn, playwright, cypress, deno and hatch; the user's XDG git config stays readable
 *  through a link. `home` (opt-in, not the default) also points HOME at that directory and pins the toolchains that live under HOME (cargo, rustup, bun,
 *  npm, Go, pip, pyenv, nvm, asdf, volta, gradle, dotnet, docker, the global git config). It is not the default because one variable cannot keep Python's
 *  per-version user site on macOS (~/Library/Python/<version>): a system python3 would lose packages installed with `pip install --user`. */
export type TestHomeMode = "off" | "xdg" | "home";
export const testHomeMode = (env: NodeJS.ProcessEnv = process.env): TestHomeMode => { const v = (env["LOKI_E10_TEST_HOME_ISOLATION"] ?? "").trim().toLowerCase(); return /^(0|off|false|no)$/.test(v) ? "off" : v === "home" ? "home" : "xdg"; };
let testHomeDir: string | null = null, testHomeReady = false;
function testHomeRoot(env: Record<string, string>): string | null {
  if (testHomeDir && existsSync(testHomeDir)) return testHomeDir;
  try {
    const scratch = env["LOKI_SCRATCH"];
    if (scratch && existsSync(scratch)) { testHomeDir = join(scratch, "test-home"); mkdirSync(testHomeDir, { recursive: true, mode: 0o700 }); }
    else { const d = mkdtempSync(join(tmpdir(), "loki-test-home-")); testHomeDir = d; process.once("exit", () => { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }); }
    return testHomeDir;
  } catch { testHomeDir = null; return null; }
}
export function testHomeEnv(e: Record<string, string>): Record<string, string> {
  const mode = testHomeMode(e); if (mode === "off") return e;
  const home = e["HOME"] || homedir(), root = testHomeRoot(e); if (!root || !home) return e;
  const mac = process.platform === "darwin", real = { config: e["XDG_CONFIG_HOME"] || join(home, ".config"), data: e["XDG_DATA_HOME"] || join(home, ".local", "share"), cache: e["XDG_CACHE_HOME"] || join(home, ".cache"), state: e["XDG_STATE_HOME"] || join(home, ".local", "state") };
  const pin = (k: string, v: string): void => { if (!e[k]) e[k] = v; };
  // What each tool would have used without the redirect: XDG-derived on every platform first, then the Linux-only ones (on macOS these tools use ~/Library, which the XDG variables do not move).
  pin("UV_CACHE_DIR", join(real.cache, "uv")); pin("UV_PYTHON_INSTALL_DIR", join(real.data, "uv", "python")); pin("UV_TOOL_DIR", join(real.data, "uv", "tools"));
  pin("COREPACK_HOME", join(real.cache, "node", "corepack")); pin("PRE_COMMIT_HOME", join(real.cache, "pre-commit"));
  pin("MISE_DATA_DIR", join(real.data, "mise")); pin("MISE_CACHE_DIR", join(real.cache, "mise")); pin("MISE_CONFIG_DIR", join(real.config, "mise")); pin("MISE_STATE_DIR", join(real.state, "mise"));
  if (!mac) {
    pin("GOCACHE", join(real.cache, "go-build")); pin("GOENV", join(real.config, "go", "env")); pin("PIP_CACHE_DIR", join(real.cache, "pip"));
    pin("POETRY_CACHE_DIR", join(real.cache, "pypoetry")); pin("YARN_CACHE_FOLDER", join(real.cache, "yarn"));
    pin("PLAYWRIGHT_BROWSERS_PATH", join(real.cache, "ms-playwright")); pin("CYPRESS_CACHE_FOLDER", join(real.cache, "Cypress")); pin("DENO_DIR", join(real.cache, "deno"));
    pin("HATCH_DATA_DIR", join(real.data, "hatch")); pin("HATCH_CACHE_DIR", join(real.cache, "hatch"));
  }
  const dirs = { XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state") };
  if (!testHomeReady || !existsSync(dirs.XDG_CONFIG_HOME)) try { // once per process: this env is built for every spawned check
    for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
    const gitCfg = join(real.config, "git"), link = join(dirs.XDG_CONFIG_HOME, "git"); // the user's XDG git config (identity, global ignore) stays readable
    if (existsSync(gitCfg) && !existsSync(link)) { try { symlinkSync(gitCfg, link); } catch { /* git then reads ~/.gitconfig alone */ } }
    testHomeReady = true;
  } catch { return e; }
  Object.assign(e, dirs);
  if (mode === "home") {
    const lib = (...p: string[]): string => join(home, "Library", ...p), has = (p: string): boolean => existsSync(p);
    pin("CARGO_HOME", join(home, ".cargo")); pin("RUSTUP_HOME", join(home, ".rustup")); pin("BUN_INSTALL", join(home, ".bun")); pin("npm_config_cache", join(home, ".npm"));
    if (has(join(home, ".npmrc"))) pin("npm_config_userconfig", join(home, ".npmrc"));
    const gopath = e["GOPATH"] || join(home, "go"); pin("GOPATH", gopath); pin("GOMODCACHE", join(gopath, "pkg", "mod"));
    if (mac) { pin("GOCACHE", lib("Caches", "go-build")); pin("GOENV", lib("Application Support", "go", "env")); pin("PIP_CACHE_DIR", lib("Caches", "pip")); }
    for (const [k, d] of [["PYENV_ROOT", ".pyenv"], ["NVM_DIR", ".nvm"], ["ASDF_DATA_DIR", ".asdf"], ["VOLTA_HOME", ".volta"], ["GRADLE_USER_HOME", ".gradle"], ["DOCKER_CONFIG", ".docker"]] as const) if (has(join(home, d))) pin(k, join(home, d));
    pin("DOTNET_CLI_HOME", home); pin("NUGET_PACKAGES", join(home, ".nuget", "packages"));
    if (has(join(home, ".gitconfig"))) pin("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
    if (!mac) pin("PYTHONUSERBASE", join(home, ".local"));
    const h = join(root, "home");
    try {
      mkdirSync(h, { recursive: true, mode: 0o700 });
      if (mac && has(lib("Python")) && !existsSync(join(h, "Library", "Python"))) { mkdirSync(join(h, "Library"), { recursive: true }); try { symlinkSync(lib("Python"), join(h, "Library", "Python")); } catch { /* the user site is then empty */ } } // macOS keeps one user site per Python version under ~/Library/Python
      e["HOME"] = h;
    } catch { /* HOME stays */ }
  }
  return e;
}
export const NO_TESTS_REASON = "no tests executed";
/** The one owner of where a sealed Wall copy lives: wall/<basename> of the run's withheld files (util/withheld.ts). Lives here (not wall.ts) because wall.ts imports this module; wall.ts re-exports it. */
export const sealedWallDir = (runDir: string): string => withheldFile(runDir, "wall");
export const sealedWallCopy = (runDir: string, path: string): string => join(sealedWallDir(runDir), basename(path));
export const NO_RUNNER_REASON = "no runner of this repo runs this file"; // FC-WALL-FILE-WITHOUT-RUNNER-SILENTLY-DROPPED: the one wording wall.ts (not_run_files) and verify.ts (not_proven) share, so seal dedups them
/** Machine-readable reason the Wall found no harness runner when bun was off (LOKI_WALL_HARNESS_RUNNER=0) or missing from PATH (the pre-spawn Bun.which check), else the repo simply has no toolchain; recorded as skip_code on the Wall skip. */
/** The skip_code values a check or stage can carry: the harnessSkipCode set plus tool_not_on_path (a runner command missing from PATH). */
export type SkipCode = "harness_runner_disabled" | "bun_not_on_path" | "no_toolchain" | "tool_not_on_path";
export const harnessSkipCode = (env: NodeJS.ProcessEnv = process.env): Exclude<SkipCode, "tool_not_on_path"> => (env.LOKI_WALL_HARNESS_RUNNER === "0" ? "harness_runner_disabled" : Bun.which("bun", { PATH: env.PATH ?? "" }) ? "no_toolchain" : "bun_not_on_path");
export const GO_EXIT0_REASON = "test count could not be confirmed: go test output is produced by the code under test and cannot confirm execution (a Go exit 0 is never a pass)";
export const UNCONFIRMED_REASON = "test count could not be confirmed";
/** Real failure evidence in a failed run: a failed test line, a go build or setup failure, a go compiler error line, or "N failed|errors". */
const FAIL_EVIDENCE = /\[(?:build|setup) failed\]|^--- FAIL|^[\w./-]+\.go:\d+:\d+: \S|\b[1-9]\d* (?:failed|errors?)\b/m;
/** Extra failure evidence honoured only for a Go runner under a non-zero exit: a package FAIL line (log.Fatal, init panic, timeout) or a panic. */
const GO_FAIL_EVIDENCE = /^FAIL\t\S+\t[\d.]+s$|^panic: /m;
export const UNMEASURED_REASON = "executed count unmeasured (Loki could not parse the runner summary, harness-owned)";
/** UNMEASURED-TAIL: the last 40 lines of a check that read UNMEASURED_REASON, ANSI stripped and secrets redacted, kept on its test.result event only (never the receipt).
 *  hm155462 (11.158.0) left 227 unmeasured checks with no output at all, so the cause could only be replayed from the scorer's logs of other files. */
export const UNMEASURED_TAIL_LINES = 40;
export const unmeasuredTail = (c: { result?: unknown; reason?: unknown }, out: string): { out_tail?: string } =>
  c.result === "not_run" && c.reason === UNMEASURED_REASON ? { out_tail: redactSecrets(stripAnsi(out).trimEnd().split("\n").slice(-UNMEASURED_TAIL_LINES).map((l) => l.replace(UNSAFE_TERMINAL_CHARS_RE, "")).join("\n")) } : {};
/** The same tail for a full suite, by its check, until verify writes the check's event. */
export const suiteTails = new WeakMap<object, { out_tail?: string }>();

/** PRETTY LOKI_E10_PYTEST_PRETTY (default on, =0 opts out): a repo that loads pytest-pretty (pydantic) prints "Results (0.66s):" then "   271 passed", "    25 skipped"
 *  and no "N passed in Xs" line, so every pytest check read "executed count unmeasured". The block counts only when it ends the output and every line in it is a count. */
export const pytestPrettyOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PYTEST_PRETTY"] ?? "").trim()) /* on by default since 11.141.3 (dev2 2-seed A3.2), =0 opts out */;
/** Executed-test count from the runner's FINAL summary only (node TAP/spec trailer, pytest last line, jest/vitest "Tests"
 *  line, cargo "test result:", go "[no test"), never test names or captured stdout above it; null = no summary. 0 = empty or
 *  all skipped, never a pass (A-111). Node counts a testless file as one pseudo-test named after the file: discounted only when its name is the path under test (A-111b). */
export function ran(raw: string, path?: string, ok?: boolean): number | null {
  const out = stripAnsi(raw);
  const n = (s: string, re: RegExp): number => +(s.match(re)?.[1] ?? 0);
  const blk = out.trimEnd().match(/(?:^|\n)((?:(?:#|\u2139) \w+ [\d.]+(?:\n|$)){5,})$/)?.[1];
  if (blk) { const c = n(blk, /(?:#|\u2139) pass (\d+)/) + n(blk, /(?:#|\u2139) fail (\d+)/); const nm = out.match(/^(?:ok \d+ - |\u2714 )(\S+\.[cm]?[jt]s)(?: \(|$)/m)?.[1]; return c === 1 && nm && (!path || basename(nm) === basename(path)) ? 0 : c; }
  const cg = cargoTrailer(out);
  if (cg.length) return cg.reduce((t, l) => t + n(l, /(\d+) passed/) + n(l, /(\d+) failed/), 0);
  if (ok === true && cargoMergedDoctestOn() && /^\s*Finished `test` profile\b/m.test(out) && !/^running \d+ tests?\b|^test result: /m.test(out)) return 0; // CMD: a green cargo test with no test target at all ran 0 tests
  const g = goCount(out, ok);
  if (g !== undefined) return g;
  const tail = tailLines(out);
  if (pytestPrettyOn()) { // PRETTY: pytest-pretty replaces pytest's own "N passed in Xs" with a "Results (Xs):" block of one count per line, read from the last lines only
    const k = tail.map((x) => x.trim()).lastIndexOf(tail.map((x) => x.trim()).filter((x) => /^Results \([\d.]+m?s\):$/.test(x)).pop() ?? "\u0000");
    if (k >= 0) { const body = tail.slice(k + 1).map((x) => /^\s+(\d+) (passed|failed|errors?|skipped|xfailed|xpassed|deselected|warnings?)$/.exec(x)); if (body.length && body.every(Boolean)) return body.reduce((t, m) => t + (/^(?:passed|failed|errors?)$/.test(m![2]!) ? +m![1]! : 0), 0); }
  }
  const l = tail.filter((x) => /^(?:=+ )?(?:\d+ \w+.*|no tests ran) in [\d.]+s|^\s*Tests?:?\s+\d|^No tests found/.test(x) && (!/^\s*Tests?:?\s+\d/.test(x) || tail.some((y) => /^\s*Test (?:Files|Suites):?\s+\d/.test(y)))).pop(); // forge guard: a bare "Tests: 5 passed" needs its "Test Files|Suites" sibling in the trailer
  if (!l) return perFileRunnerCount(out);
  return /^(?:=+ )?no tests (?:ran|found)|^No tests found|skipped|deselected/i.test(l) || /\d+ (?:passed|failed|errors?)/.test(l) ? n(l, /(\d+) passed/) + n(l, /(\d+) failed/) + n(l, /(\d+) errors?/) : null;
}
/** PER-FILE: a repo wrapper that runs each test file in its own pytest process (hermes-agent's scripts/run_tests.sh, via run_tests_parallel.py) swallows a
 *  passing file's pytest output and prints only its own "=== Summary: 1 files, 1 tests passed, 0 failed (100% complete) in 3.7s (14 workers) ===", followed by
 *  a durations note and a per-file time table of up to 17 lines, so the pytest trailer rule never matched and every passing check read "executed count unmeasured".
 *  Read only as ran()'s fallback. The runner's own trailer shapes are popped from the end and the Summary must then be the last line, and the only one in the output;
 *  anything else after it (the FLAKY block or the failure report, which echo test output) leaves the run unmeasured. Counts passed + failed + errors, never skipped. */
const PER_FILE_SUMMARY = /^=== Summary: \d+ files?, (\d+) tests? passed, (\d+) failed(?:, (\d+) errors?)?(?:, \d+ files? CRASHED)?(?:, \d+ skipped)?(?:; FAILED: \d+ of \d+ files?(?: \(\d+ at import\/collection\))?)? \(\d+% complete\) in [\d.]+s \(\d+ workers?\) ===$/;
const PER_FILE_TRAILER = /^ {2}Durations cached to \S+ \(\d+ files?\)$|^=== Per-file subprocess time distribution ===$|^ {2}Files: +\d+$|^ {2}Total subprocess CPU-wall: |^ {2}P50: [\d.]+s +P90: |^ {2}<1s: \d+ files? |^ {2}Top \d+ slowest:$|^ {3,}[\d.]+s {2}\S|^ {2}note: platforms\(.*\) tests \(in \d+ files?\) were SKIPPED on this host |^=== \u2717 NO TESTS RAN \S+ 0 collected across \d+ files?\. This is NOT a pass\. ===$|^ {2}Common causes: |^ {2}Check the per-file output above for the real error\.$/;
function perFileRunnerCount(out: string): number | null {
  const ls = out.split("\n").filter((x) => x.trim());
  if (ls.filter((x) => x.startsWith("=== Summary: ")).length !== 1) return null;
  while (ls.length && PER_FILE_TRAILER.test(ls[ls.length - 1]!)) ls.pop();
  const m = PER_FILE_SUMMARY.exec(ls[ls.length - 1] ?? "");
  return m ? +m[1]! + +m[2]! + +(m[3] ?? 0) : null;
}
/** FC-69: the ONE ANSI stripper every tool-output parser reads through (CSI, 8-bit CSI, OSC; CRLF folded to LF). */
export const stripAnsi = (s: string): string => s.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "").replace(/(?:\u001b\[|\u009b)[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\u001b[()][0-9A-Za-z]/g, "" /* the character set half of a terminfo reset, which older rustup prints between "error:" and its words */).replace(/\r\n?/g, "\n");
/** The runner's own trailer: the last 12 non-empty lines. Earlier lines are test output and never a summary (forged-summary guard, M1). */
const tailLines = (out: string): string[] => out.split("\n").filter((x) => x.trim()).slice(-12);
/** A line shaped like a summary that testCount reads, wherever it stands. A stream holding one is never ignored beside the other stream's count. */
const SUMMARY_LINE = [
  /^(?:#|\u2139) (?:tests|pass|fail) \d+/, // node
  /^\s*test result: /, // cargo
  /^(?:ok|FAIL|\?)\s+\S+\s+(?:\(cached\)|[\d.]+s\b|\[(?:no test files|build failed|setup failed)\])|^\s*--- (?:PASS|FAIL):/, // go
  /^\s*Results \([\d.]+m?s\):$/, // pytest-pretty
  /^(?:=+ )?(?:\d+ \w+.*|no tests ran) in [\d.]+s|^\s*Tests?:?\s+\d|^No tests found|^=== Summary: /, // pytest, jest, vitest, per file
  /^\s*Test (?:Files|Suites):?\s+\d|^\s*No test files found/,
  /^Ran \d+ tests? (?:across|in) |^\s*\d+ (?:pass|fail)\s*$/, // bun, unittest
  /^\s*\d+ (?:passed|failed|flaky|passing|failing)\b|^\s*\d+ tests? (?:passed|failed)\s*$/, // playwright, mocha, ava
  /^\d+% tests passed\b|^\s*Executed \d+ (?:tests?, with|out of \d+ tests?:)|\bTest run with \d+ tests?\b/, // ctest, XCTest, bazel, Swift Testing
];
export const summaryLine = (line: string): boolean => SUMMARY_LINE.some((re) => re.test(line));
/** The count of one stream alone, for a joined text that gave none: the other stream must hold no summary line. Two summaries are never added or chosen between. */
function oneStreamCount(s: { stdout: string; stderr: string }, path?: string, ok?: boolean): number | null {
  const a = testCount(s.stdout, path, ok), b = testCount(s.stderr, path, ok);
  const bare = (t: string): boolean => !stripAnsi(t).split("\n").some(summaryLine) && !javaSummary(t) && !dotnetSummary(t);
  if (a !== null && b === null) return bare(s.stderr) ? a : null;
  if (b !== null && a === null) return bare(s.stdout) ? b : null;
  return null;
}
/** cargo test: one segment per "running N tests" header; a segment counts only through its LAST line being "test result:" (the real
 *  trailer). A "test result:" printed by a test (--nocapture) is followed by "test x ... ok" lines, so it never counts. The final
 *  segment must qualify, else nothing does. */
const CARGO_NOISE = /^\s*(?:Compiling|Finished|Running|Doc-tests|Fresh|Blocking|Downloaded|Downloading|Updating|Locking|Adding|Packaging|Building)\b|^(?:warning|error|note|help)\b|^\s*(?:-->|=\s|\||\d+\s*\||\^|~)|^(?:Some errors have detailed|For more information about)/;
/** CMD LOKI_E10_CARGO_MERGED_DOCTEST (default on, =0 opts out): rustdoc's merged-doctests note (Rust 2024 edition), "all doctests ran in Xs; merged doctests compilation
 *  took Ys", prints after a doctest segment's own "test result:" trailer. It is cargo's note, not test output: dropped from segment bodies and from the stream's tail, so the
 *  segment and the run read measured. And a green `cargo test` with no test target at all (a fuzz or bin-only crate prints only "Finished") ran 0 tests, never an unparsed summary. */
export const cargoMergedDoctestOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_CARGO_MERGED_DOCTEST"] ?? "").trim()) /* on by default since 11.141.3 (dev2 2-seed A3.2), =0 opts out */;
const DOCTEST_NOTE = /^all doctests ran in [\d.]+s\b/;
const cargoNoise = (l: string): boolean => CARGO_NOISE.test(l) || (cargoMergedDoctestOn() && DOCTEST_NOTE.test(l));
function cargoLines(out: string): string[] {
  const ls = out.split("\n").filter((x) => x.trim());
  while (ls.length && cargoNoise(ls[ls.length - 1]!)) ls.pop(); // cargo's own stderr (Finished, Running, warnings, "error: test failed") lands AFTER the stdout trailer when the streams are joined stdout-then-stderr
  return ls;
}
function cargoTrailer(out: string): string[] {
  const ls = cargoLines(out);
  const segs = cargoSegs(ls).map((g) => g.body);
  // Threat model: libtest runs inside the process that executes the code under test, so code can print a "test result: ok. N passed" line and std::process::exit(0)
  // (nothing in-process is unforgeable). libtest prints each test's own "test <name> ... ok" line only AFTER that test returns, so an early exit leaves the
  // summary claiming more passes than the segment has ok lines. A summary whose passed count exceeds its segment's distinct ok lines (or the dots of -q output) makes the WHOLE run unmeasured,
  // never just that segment. Under --nocapture a test's own output (a print!, a should_panic message) splits "test x ... " from its "ok"; a pending name followed by a line ending in "ok" counts as one ok line.
  // This reading alone does not match ok lines to real test names; corroboratePass does that against the runner's own listing for a plain `cargo test` command.
  const dotsOf = (body: string[]): number => body.filter((l) => /^[.iF]+(?:\s+\d+\/\d+)?$/.test(l.trim())).reduce((t, l) => t + (l.match(/\./g)?.length ?? 0), 0);
  let forged = false;
  const lastOf = (g: string[]): string | undefined => {
    const l = g[g.length - 1];
    if (!l?.startsWith("test result: ")) return undefined;
    const passed = +(l.match(/(\d+) passed/)?.[1] ?? 0), body = g.slice(0, -1);
    if (passed > Math.max(cargoNames(body).ok.size, dotsOf(body))) { forged = true; return undefined; }
    return l;
  };
  if (!segs.length) { const g: string[] = []; for (let k = ls.length - 1; k >= 0 && ls[k]!.startsWith("test result: "); k--) g.push(ls[k]!); return g.every((x) => !/[1-9]\d* passed/.test(x)) ? g : []; } // headerless trailer: no libtest header or ok lines to check, so only a zero-pass summary (never a pass) keeps its base reading; a claimed pass is unmeasured
  if (!lastOf(segs[segs.length - 1]!)) return [];
  const sums = segs.flatMap((g) => lastOf(g) ?? []);
  return forged ? [] : sums;
}
/** libtest segments: one per "running N tests" header (N kept), body = the lines after it except cargo's Running and Doc-tests notes. */
function cargoSegs(ls: readonly string[]): { n: number; body: string[] }[] {
  const segs: { n: number; body: string[] }[] = [];
  for (const l of ls) {
    const h = /^running (\d+) tests?\b/.exec(l);
    if (h) segs.push({ n: +h[1]!, body: [] });
    else if (segs.length && !/^\s*(?:Running |Doc-tests |Doctest)/.test(l) && !(cargoMergedDoctestOn() && DOCTEST_NOTE.test(l))) segs[segs.length - 1]!.body.push(l); // CMD: the merged-doctests note follows a doctest segment's trailer
  }
  return segs;
}
/** The names a libtest segment body reports ok and ignored, each without libtest's " - should panic" or rustdoc's " - compile[ fail]" suffix. */
function cargoNames(body: readonly string[]): { ok: Set<string>; ignored: Set<string> } {
  const ok = new Set<string>(), ignored = new Set<string>(), bare = (x: string): string => x.replace(/ - (?:should panic|compile(?: fail)?)$/, "");
  let pending: string | undefined;
  for (const raw of body) {
    // Only leading whitespace is trimmed: libtest prints "test x ... " with a trailing space before the test's own output (a should_panic message, a print! without newline), which splits it from its "ok".
    const l = raw.trimStart(), m = /^test (.+?) \.\.\.(?: (.*))?$/.exec(l);
    if (m) {
      const rest = m[2] ?? "";
      pending = undefined;
      if (/^ignored\b/.test(rest)) ignored.add(bare(m[1]!));
      else if (rest !== "FAILED") { if (/ok$/.test(rest)) ok.add(bare(m[1]!)); else pending = bare(m[1]!); }
    } else if (pending !== undefined && /ok$/.test(l.trimEnd())) { ok.add(pending); pending = undefined; }
  }
  return { ok, ignored };
}
/** bun test: only when the final line is "Ran N tests across", the nearest " N pass" / " N fail" lines above it. null = not bun output. */
function bunCount(out: string): number | null {
  const ls = out.split("\n").filter((x) => x.trim());
  if (!/^Ran \d+ tests? across \d+ files?\./.test(ls[ls.length - 1] ?? "")) return null;
  const blk = ls.slice(-9, -1);
  const last = (k: string): number => +(blk.map((x) => x.match(new RegExp(`^\\s*(\\d+) ${k}\\s*$`))?.[1]).filter(Boolean).pop() ?? 0);
  return last("pass") + last("fail");
}
/** python -m unittest: "Ran N tests in Xs" then OK / FAILED as the last two lines. Skipped and expected failures did not execute.
 *  L3: user code (an atexit handler) can print a forged trailer after a real one, so the trailer is never trusted alone: an
 *  second "Ran" block, or a verdict that contradicts the exit code, makes the count unknown (null). */
function unittestCount(out: string, ok?: boolean): number | null {
  const ls = out.split("\n").filter((x) => x.trim()), v = ls[ls.length - 1] ?? "", r = ls[ls.length - 2]?.match(/^Ran (\d+) tests? in [\d.]+s$/);
  if (!r || !/^(?:OK|FAILED)\b/.test(v)) return null;
  if (ls.filter((x) => /^Ran \d+ tests? in [\d.]+s$/.test(x)).length > 1) return null; // a second block may be an atexit forgery (also of an all-skipped "OK (skipped=N)")
  if ((ok === true && v.startsWith("FAILED")) || (ok === false && v.startsWith("OK"))) return null; // verdict contradicts the exit code
  return Math.max(0, +r[1]! - +(v.match(/skipped=(\d+)/)?.[1] ?? 0) - +(v.match(/expected failures=(\d+)/)?.[1] ?? 0));
}
const GO_PKG_RE = /^(?:ok|FAIL|\?)\s+\S+\s+(?:\(cached\)|[\d.]+s\b|\[(?:no test files|build failed|setup failed)\])/;
/** go test (-v): executed tests = top-level "--- PASS|FAIL" across every package. "[no test files]" is 0 only when no package ran tests.
 *  Non-verbose "ok pkg 0.1s" carries no count: null (unmeasured). undefined = not go output. */
function goCount(out: string, ok?: boolean): number | null | undefined {
  const lines = out.split("\n");
  if (!lines.some((x) => GO_PKG_RE.test(x))) return undefined;
  // a result line counts only after its own "=== RUN name"; a name that ever reports SKIP never counts (a forged PASS then t.Skip); the LAST status wins
  const last = new Map<string, string>(), seen = new Set<string>(), skip = new Set<string>(), failPkg = ok !== true && lines.some((x) => /^FAIL\s+\S+\s+[\d.]+s\b/.test(x));
  for (const x of lines) {
    const r = x.match(/^=== RUN\s+(\S+)/), m = x.match(/^--- (PASS|FAIL|SKIP): (\S+)/);
    if (r) seen.add(r[1]!); else if (m && (seen.has(m[2]!) || (m[1] === "FAIL" && failPkg))) { last.set(m[2]!, m[1]!); if (m[1] === "SKIP") skip.add(m[2]!); } // non-verbose go prints a FAIL line without "=== RUN"; a failing package line vouches for it, only when the run failed
  }
  for (const k of skip) last.set(k, "SKIP");
  if (ok === true && [...last.values()].includes("FAIL")) return null; // a FAIL line contradicts exit 0: forged (TestMain os.Exit(0)), unmeasured
  const t = [...last.values()].filter((v) => v !== "SKIP").length;
  if (t > 0) return t;
  if (lines.some((x) => /^(?:=== RUN|PASS$|FAIL$|testing: warning: no tests to run)/.test(x))) return 0;
  return lines.filter((x) => GO_PKG_RE.test(x)).every((x) => /\[no tests? (?:files|to run)\]/.test(x)) ? 0 : null;
}
/** Go is package-directory scoped: a test in tests/ cannot see root package code and only compiles through an implementer shim that is never committed. The Wall goes beside the first planned or named
 *  .go file in the texts (plan, then task), or at the repo root without one; pkg is a sibling's package clause, else "main" when its sentence says package main, else the directory name (the file stem only at the repo root). */
const GO_SRC = /(?<![\w./-])((?:[\w.-]+\/)*[\w-]+)\.go(?!\w)/g;
const GO_DIR = /(?<![\w./:$-])((?:[\w.-]+\/)*[\w-]*[A-Za-z0-9][\w-])\/(?![\w{]|\.\w)|\b(?:director(?:y|ies)|folder|dir)\s+`((?:[\w.-]+\/)*[\w-]+)`/g;
// A package name is taken only when tied to the directory: "package X" right after it ("as package X", "directory as package X") or "package main in <dir>";
// "package" as an English noun elsewhere ("the npm package manager in api/") only shows the sentence talks about a package, the name stays the directory's.
const GO_PKG_AFTER = /^[\s,(:;-]*(?:(?:directory|dir|folder)\s+)?(?:(?:as|named|called)\s+)?(?:the\s+)?package\s+`?(?!(?:for|is|that|which|with|and|to|the|in|of|a|an|name|path)\b)([A-Za-z_]\w*)`?/;
const GO_MAIN_BEFORE = /\bpackage\s+main\s+(?:in|under|at|inside|within|into|to)\s+(?:the\s+)?(?:directory\s+)?$/;
const GO_IDENT = /^[A-Za-z_]\w*$/, GO_MAJOR = /^v\d+$/;
const GO_KEYWORDS = new Set("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var".split(" "));
const goRel = (r: string): string => r.replace(/^(?:\.\/)+/, "");
const GO_NON_PKG_WORD = /^(?:tests?|docs?|scripts?|vendor|node_modules)$/;
/** Go's own ignore rule: testdata and any segment starting with _ or . never hold a package the toolchain builds. */
const goIgnoredPath = (rel: string): boolean => rel.split("/").some((g) => g === "testdata" || g.startsWith("_") || g.startsWith("."));
const goSiblingPkg = (dir: string): string | undefined => existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".go") && !f.endsWith("_test.go")).map((f) => /^package\s+(\w+)/m.exec(readFileSync(join(dir, f), "utf8"))?.[1]).find(Boolean) : undefined;
export function plannedGoDir(repoDir: string, texts: string[]): { dir: string; pkg: string | null } {
  for (const t of texts) for (const sentence of t.split(/(?<=[.!?])\s+|\n+/)) for (const m of sentence.matchAll(GO_SRC)) {
    const stem = goRel(m[1]!), rel = dirname(`${stem}.go`), base = stem.split("/").pop()!;
    if (stem.endsWith("_test") || base.startsWith("_") || base.startsWith(".") || (rel !== "." && goIgnoredPath(rel))) continue;
    const dir = join(repoDir, rel === "." ? "" : rel);
    // package main counts only when tied to this file (a main.go stem, "<file> as package main", "package main in <file>"), never from another path in the sentence
    const all = [...sentence.matchAll(GO_SRC)], k = all.findIndex((x) => x.index === m.index), after = sentence.slice(m.index! + m[0].length, all[k + 1]?.index ?? sentence.length), before = sentence.slice(k > 0 ? all[k - 1]!.index! + all[k - 1]![0].length : 0, m.index!);
    const tiedMain = base === "main" || GO_PKG_AFTER.exec(after)?.[1] === "main" || GO_MAIN_BEFORE.test(before);
    // Package order: a sibling's clause; only a backticked "package `X`" or "(package X)" in the task (every bare "package" is prose); package main tied to this file; the directory's name; a root file's go.mod module
    // (last element, no /vN); and only when all of those give nothing, the file's stem. A name that is no identifier or is a major-version path (v2) is skipped, and none valid gives no brief line.
    const em = /\bpackage\s+`([A-Za-z_]\w*)`|\(package\s+([A-Za-z_]\w*)\)/.exec(texts[texts.length - 1] ?? ""), explicit = em ? (em[1] ?? em[2]) : undefined;
    const mod = rel === "." && existsSync(join(repoDir, "go.mod")) ? /^module\s+(\S+)/m.exec(readFileSync(join(repoDir, "go.mod"), "utf8"))?.[1]?.replace(/\/v\d+$/, "").split("/").pop() : undefined;
    const okName = (n: string | undefined): n is string => n !== undefined && GO_IDENT.test(n) && !GO_MAJOR.test(n);
    const named = (explicit !== undefined && !GO_KEYWORDS.has(explicit) ? explicit : undefined) ?? [tiedMain ? "main" : undefined, rel === "." ? undefined : rel.split("/").pop()!, mod, base].find(okName) ?? null; // an explicit name is already an identifier and legal even as vN
    return { dir, pkg: goSiblingPkg(dir) ?? named };
  }
  // No .go file named: a named package directory (a leading ./ is fine, backslash paths stay at the root). Per sentence, a directory counts when the word "package" sits
  // between its neighbouring directory mentions or it already holds a Go package; the package is a sibling's clause, else the one tied to the directory, else its name.
  for (const t of texts) for (const sentence of t.split(/(?<=[.!?])\s+|\n+/)) {
    const ms = [...sentence.matchAll(GO_DIR)].filter((m) => { const r = goRel((m[1] ?? m[2])!); return !goIgnoredPath(r) && !r.split("/").some((g) => GO_NON_PKG_WORD.test(g)); });
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i]!, rel = goRel((m[1] ?? m[2])!), dir = join(repoDir, rel), sibling = goSiblingPkg(dir);
      const start = i === 0 ? 0 : ms[i - 1]!.index! + ms[i - 1]![0].length, end = i + 1 < ms.length ? ms[i + 1]!.index! : sentence.length;
      const tied = GO_PKG_AFTER.exec(sentence.slice(m.index! + m[0].length, end))?.[1] ?? (GO_MAIN_BEFORE.test(sentence.slice(start, m.index!)) ? "main" : undefined);
      if (!tied && !sibling && !/\bpackage\b/.test(sentence.slice(start, end))) continue;
      const name = rel.split("/").pop()!; // no stem here: a directory name that is no Go identifier or is vN gives no brief
      return { dir, pkg: sibling ?? tied ?? (GO_IDENT.test(name) && !GO_MAJOR.test(name) ? name : null) };
    }
  }
  return { dir: repoDir, pkg: null };
}
/** The package a Go directory already declares: a non-test file's clause, else a test file's clause without its _test suffix (a black-box tests/ directory holds only _test.go files); undefined with no .go file. */
export const goDirPackage = (dir: string): string | undefined => goSiblingPkg(dir) ?? (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith("_test.go")).map((f) => /^package\s+(\w+)/m.exec(readFileSync(join(dir, f), "utf8"))?.[1]?.replace(/_test$/, "")).find(Boolean) : undefined);
/** A Go Wall file whose package clause the directory it lands in cannot build with (Go allows one package per directory, plus its external <pkg>_test). Null when it fits or the directory holds no Go file yet. */
export function goPackageClash(dir: string, name: string, content: string): string | null {
  if (!name.endsWith(".go")) return null;
  const want = goDirPackage(dir), got = /^\s*package\s+(\w+)/m.exec(content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""))?.[1];
  return !want || !got || got === want || got === `${want}_test` ? null : `Go package clause "package ${got}" does not match "package ${want}" of the directory it lands in, so that directory would not build`;
}
/** The Wall author's Go package line. In the package directory: that package, identifiers used directly. In another directory that already holds Go files (a black-box tests/ package): that directory's package, with the package under test imported by its import path (importPathOf, from go.mod). */
export const goPackageBrief = (repoDir: string, targetDir: string, runners: readonly string[], texts: string[], importPathOf?: (dir: string) => string | undefined): string => {
  if (!runners.includes("go")) return "";
  const p = plannedGoDir(repoDir, texts);
  if (p.pkg && p.dir === targetDir) return `\n\nGo: your test files sit in the package directory, so each one starts with "package ${p.pkg}" and uses the package's identifiers directly.`;
  const here = goDirPackage(targetDir), imp = p.pkg && p.dir !== targetDir ? importPathOf?.(p.dir) : undefined;
  return here ? `\n\nGo: your test files are copied into ${relative(repoDir, targetDir) || "the repository root"}/, whose existing Go files declare "package ${here}". Start each file with "package ${here}"; any other package clause breaks that directory's build and the file is discarded.${imp ? ` Import the package under test as "${imp}" and call its identifiers qualified (${p.pkg}.Name).` : ""}` : "";
};
/** One shared Go-runner detection for every caller (verify, deep, per-package suites): a shell command line or an argv. Chosen from the command, never from output. The answer is tri-state (see runsTool): a command word in command position is the tool, or the command is fully resolved and does not run it, or some word could not be resolved and the old any-word rule decides. Detecting go too often only fails closed (exit 0 is not_run, and corroboratePass accepts only a plain `go test` line). */
/** The ONE command-shape test for every runner we corroborate (go, cargo), tri-state. The narrow command-position answer is final only when every command word resolved to the tool itself, a known wrapper walked through, or a KNOWN non-tool runner (KNOWN_RUNNERS). An unknown command word, a variable command word ($GO) or a shell whose flags did not parse to -c leaves the command unresolved, and mentionsTool then falls back to the old any-word basename rule over the whole command, which fails closed. */
const KNOWN_RUNNERS = new Set(["pytest", "python", "python3", "node", "npm", "yarn", "pnpm", "bun", "deno", "jest", "vitest", "mocha", "make", "cd", "echo", "true", "ruby", "rspec", "bundle", "mvn", "gradle", "dotnet", "php", "phpunit", "mix", "swift", "ctest", "tox", "xcodebuild", "bazel"]);
const SHELL_WORDS = new Set(["sh", "bash", "zsh", "dash", "ksh"]), RESERVED_WORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}"]);
// wrapper -> its flags that take a separate value (a value-less flag is skipped alone)
const WRAPPERS: Record<string, readonly string[]> = { env: ["-u", "-C", "--unset", "--chdir"], nice: ["-n"], timeout: ["-s", "-k", "--signal", "--kill-after"], xargs: ["-n", "-L", "-P", "-I", "-s", "-d", "-E", "-a"], sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U"], doas: ["-u", "-C"], stdbuf: ["-i", "-o", "-e"], ionice: ["-c", "-n", "-p"], npx: ["-p", "--package"], bunx: [], pnpx: [], arch: [], taskset: ["-c"], chrt: [], time: ["-f", "-o"], command: [], exec: [], builtin: [], nohup: [], setsid: [], unbuffer: [], caffeinate: [], echo: [], printf: [] }; // echo and printf are doubtful wrappers on purpose: `echo go` stays a hit
/** Split a shell line into simple commands (arrays of unquoted words): quotes and backslashes are honoured, and `;`, `&`, `|`, a newline, a parenthesis and a backtick end one command. */
function simpleCommands(line: string): string[][] {
  const out: string[][] = []; let cur: string[] = [], w = "", has = false, q = "";
  const endWord = (): void => { if (has) cur.push(w); w = ""; has = false; };
  const endCmd = (): void => { endWord(); if (cur.length) out.push(cur); cur = []; };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) { if (ch === q) q = ""; else if (q === '"' && ch === "\\" && i + 1 < line.length) w += line[++i]; else w += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; has = true; } else if (ch === "\\" && i + 1 < line.length) { w += line[++i]; has = true; }
    else if (/\s/.test(ch)) { if (ch === "\n") endCmd(); else endWord(); }
    else if (";&|()`".includes(ch)) { if (ch === "(" && w === "$") { w = ""; has = false; } endCmd(); }
    else { w += ch; has = true; }
  }
  endCmd(); return out;
}
/** Whether one simple command runs `tool`, tri-state: NO (resolved, not the tool), YES (the command word after reserved words, VAR=val assignments, redirections and known wrappers with their flags has basename `tool`), UNKNOWN (an unknown or variable command word, or a shell whose flags did not parse to -c). A path or argument named like the tool (pytest tests/go, make DIR=go, a package-manager test script passed --grep cargo) is a resolved NO. */
const NO = 0, YES = 1, UNKNOWN = 2;
type Tri = 0 | 1 | 2;
const triOr = (a: Tri, b: Tri): Tri => (a === YES || b === YES ? YES : a === UNKNOWN || b === UNKNOWN ? UNKNOWN : NO);
const TOOL_ALIASES: Record<string, readonly string[]> = { cargo: ["cargo-nextest", "cross"] }; // cargo front ends: cross and cargo-nextest run cargo, so they count as cargo
const INLINE_CODE_FLAGS = new Set(["-c", "-e", "-r", "-p", "--eval"]), INTERPRETERS = new Set(["python", "python3", "node", "ruby", "php"]);
const GO_VERSIONED = /^(?:go\d+(?:\.\d+){0,2}(?:rc\d+|beta\d+)?|gotip)$/; // the golang.org/dl wrappers (go1.22, go1.22.3, go1.23rc1, gotip) run go
const wordIsTool = (tool: string, w: string): boolean => { const name = basename(w); return name === tool || (TOOL_ALIASES[tool]?.includes(name) ?? false) || (tool === "go" && GO_VERSIONED.test(name)); };
/** A variable that stands for the tool: GO, CARGO, GOCMD, GOTOOL, GO_BIN, CARGO_BIN (the tool name leads it or is one of its underscore parts). make DIR=go is not one, and neither are the tool's path and config variables. */
const TOOL_PATH_VARS = new Set(["path", "root", "home", "dir", "cache", "modcache", "version", "toolchain", "flags", "os", "arch", "proxy"]);
const varNamesTool = (tool: string, v: string): boolean => {
  const l = v.toLowerCase(), last = l.split("_").pop()!;
  if (l === "gobin" || TOOL_PATH_VARS.has(last) || (l.startsWith(tool) && TOOL_PATH_VARS.has(l.slice(tool.length)))) return false; // the tool's own path and config variables (GOPATH, GOROOT, CARGO_HOME, GO_VERSION) never name the binary
  return l.startsWith(tool) || l.split("_").includes(tool);
};
const assignsTool = (tool: string, a: string): boolean => { const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(a); return m !== null && varNamesTool(tool, m[1]!) && (wordIsTool(tool, m[2]!) || varIsTool(tool, m[2]!)); };
const SPAWN_API = /\b(?:system|popen|Popen|subprocess|check_output|check_call|exec|execFile|execFileSync|execSync|spawn|spawnSync|child_process|run|call)\b|`/;
const DYNAMIC_CMD = /["']\s*\+\s*["']|["']\s+["']|\.join\(|\bchr\(|\bformat\(|\bf["']|%[sd]|\\x[0-9a-f]{2}|base64|fromCharCode|\$\{|\beval\b|\bgetattr\b|\bimport_module\b/;
/** Inline interpreter code that runs the tool: `tool <arg>` text, the tool as a whole quoted argv element (a list-form spawn in Python or Node whose first element is the tool name), or code that spawns a process from a command built at run time (string concat, join, format), which cannot be read and so fails closed. */
function inlineRunsTool(tool: string, code: string): boolean {
  if (new RegExp(`\\b${tool}\\s+\\S`).test(code) || new RegExp(`["'](?:[^"']*/)?${tool}["']`).test(code)) return true;
  return SPAWN_API.test(code) && DYNAMIC_CMD.test(code);
}
/** A `$`-word that stands for the tool: a variable named like it ($GO, "$CARGO", ${GO}) or one whose default is the tool (${GO:-go}). */
const varIsTool = (tool: string, w: string): boolean => [...w.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?/g)].some((m) => m[1]!.toLowerCase() === tool || (m[2] !== undefined && wordIsTool(tool, m[2])));
/** Arguments of a known runner that still run the tool: TOOL=tool assignment args (make test GO=go) and inline interpreter code that invokes it (python3 -c 'os.system("go test")'). A path or other-named variable (make DIR=go) stays a resolved NO. */
function argsRunTool(tool: string, args: readonly string[]): boolean {
  return args.some((a, j) => { const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(a); return m ? assignsTool(tool, a) : INLINE_CODE_FLAGS.has(args[j - 1] ?? "") && inlineRunsTool(tool, a); });
}
function runsTool(tool: string, words: readonly string[], depth: number): Tri {
  let i = 0, assigned = false; // assigned: a prefix TOOL=tool assignment (GO=go make test) hands the tool to whatever runner follows
  for (;;) {
    while (i < words.length && (RESERVED_WORDS.has(words[i]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^\d*[<>]/.test(words[i]!))) { if (assignsTool(tool, words[i]!)) assigned = true; i += /^\d*[<>]+$/.test(words[i]!) ? 2 : 1; }
    const w = words[i]; if (w === undefined) return NO;
    if (w.includes("$")) return varIsTool(tool, w) ? YES : UNKNOWN;
    const name = basename(w); if (wordIsTool(tool, w)) return YES;
    if (SHELL_WORDS.has(name)) {
      for (let j = i + 1; j < words.length && /^-/.test(words[j]!); j++) if (/^-[A-Za-z]*c[A-Za-z]*$/.test(words[j]!)) return depth < 4 && words[j + 1] !== undefined && !/^-/.test(words[j + 1]!) ? anyCommandRuns(tool, words[j + 1]!, depth + 1) : UNKNOWN;
      return UNKNOWN;
    }
    if (name === "eval") return depth < 4 ? anyCommandRuns(tool, words.slice(i + 1).join(" "), depth + 1) : UNKNOWN;
    if (name === "rustup" && words[i + 1] === "run") { i += 3; continue; }
    if (["pnpm", "yarn", "bun", "npm"].includes(name) && ["exec", "x", "dlx"].includes(words[i + 1] ?? "")) { i += 2; continue; }
    const vf = WRAPPERS[name];
    if (!vf) return KNOWN_RUNNERS.has(name) && !(name === "bazel" && words[i + 1] !== "test") ? assigned || ((name === "make" || INTERPRETERS.has(name)) && argsRunTool(tool, words.slice(i + 1))) ? YES : NO : UNKNOWN;
    i++;
    for (; i < words.length; i++) {
      const a = words[i]!;
      if (name === "env" && a === "-S") return depth < 4 && words[i + 1] !== undefined ? anyCommandRuns(tool, words[i + 1]!, depth + 1) : UNKNOWN;
      if (a === "--") continue;
      if (a.startsWith("-")) { if (vf.includes(a)) i++; continue; }
      if (assignsTool(tool, a)) assigned = true;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a) || (name === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(a))) continue;
      break;
    }
  }
}
const anyCommandRuns = (tool: string, line: string, depth = 0): Tri => simpleCommands(line).reduce<Tri>((acc, c) => triOr(acc, runsTool(tool, c, depth)), NO);
/** The command as a word list: an argv as is, a line split on whitespace. */
const commandWords = (cmd: string, args?: readonly string[]): string[] => (args ? [cmd, ...args] : cmd.trim().split(/\s+/));
/** Whether the command (a shell line, or an argv) runs `tool`. A resolved command answers from command position, so a mere path or argument named like the tool does not turn an honest pass into not_run; an unresolved one falls back to the old rule (ANY word whose basename is the tool), which only fails closed. */
function mentionsTool(tool: string, cmd: string, args?: readonly string[]): boolean {
  let r: Tri = args ? runsTool(tool, [cmd, ...args], 0) : anyCommandRuns(tool, cmd);
  if (args && r !== YES && [cmd, ...args].some((a) => /[;&|()`]/.test(a))) r = triOr(r, anyCommandRuns(tool, [cmd, ...args].join(" "))); // an argv element carrying shell syntax is also read as a line
  if (r !== UNKNOWN) return r === YES;
  return commandWords(cmd, args).some((t) => t.split(/[\s"'`();&|<>${}\[\],=]+/).some((x) => x !== "" && wordIsTool(tool, x)));
}
/** One shared Go-runner detection for every caller (verify, deep, per-package suites): a shell command line or an argv, decided by the tri-state mentionsTool (command position when every command word resolved, otherwise the old any-word rule). Chosen from the command, never from output. Detecting go too often only fails closed (exit 0 is not_run, and corroboratePass accepts only a plain `go test` line). */
export function goRunner(cmd: string, args?: readonly string[]): { runner: "go" } | Record<string, never> {
  return mentionsTool("go", cmd, args) ? { runner: "go" } : {};
}
/** A `go test -json` stream is judged whole (goJson: a head-truncated or buffer-cut stream reads as torn, so the check reads not_run), so every runner that captures one keeps up to this much instead of the 64 KB tail or the 1 MiB spawn buffer. */
export const GO_JSON_KEEP = 16 * 1024 * 1024;
export const goJsonStream = (cmd: string, args?: readonly string[]): boolean => goRunner(cmd, args).runner === "go" && commandWords(cmd, args).includes("-json");
const CARGO_GLOBAL_FLAGS = new Set(["-v", "-vv", "--verbose", "-q", "--quiet", "--frozen", "--locked", "--offline"]), CARGO_OTHER_SUBS = new Set(["build", "check", "clippy", "fmt", "doc", "clean", "fetch", "tree", "run", "bench", "metadata", "update", "install", "publish", "package", "login", "search", "vendor"]);
/** A cargo invocation parsed strictly: `cargo [known global flags, their values consumed] <sub> [args]`, nothing before cargo (no wrapper, no shell, no +toolchain shim). null = not a plain invocation. */
function parseCargo(toks: readonly string[]): { global: string[]; sub: string; rest: string[] } | null {
  if (basename(toks[0] ?? "") !== "cargo" || toks.some((t) => /[&|;$`"'<>()\\]/.test(t))) return null;
  let k = 1;
  for (; k < toks.length; k++) {
    const t = toks[k]!;
    if (CARGO_GLOBAL_FLAGS.has(t) || /^--(?:color|config)=./.test(t)) continue;
    if ((t === "--color" || t === "--config") && toks[k + 1] !== undefined) { k++; continue; }
    break;
  }
  return toks[k] === undefined || toks[k]!.startsWith("-") || toks[k]!.startsWith("+") ? null : { global: toks.slice(1, k), sub: toks[k]!, rest: toks.slice(k + 1) };
}
/** go test -json: every non-empty line is a test2json event (or a "go: " tool note), else null (parse doubt). The go command frames the test
 *  binary's stdout as events, but test or implementation code that prints \x16-marked lines can make the framing emit run/pass events for tests that never ran;
 *  the stream alone is therefore not proof (see corroboratePass). failed = a test or package
 *  reported fail; failedTests = the Test names that failed; passed = top-level tests with a "run" event and a final pass (a skip never counts);
 *  complete = every started package has exactly one start and exactly one package-level terminal event, with no repeated run event. Exit 0 plus a complete event stream is counted from this alone, never from plain output (see GO_EXIT0_REASON). */
function goJson(out: string): { failed: boolean; failedTests: string[]; passed: number; passedNames: string[]; complete: boolean } | null {
  let any = false, failed = false, dirty = false, noTests = false;
  const status = new Map<string, string>(), ranSet = new Set<string>(), pkgs = new Set<string>(), failedTests = new Set<string>(), starts = new Map<string, number>(), done = new Map<string, number>();
  for (const x of out.split("\n")) {
    if (!x.trim() || /^go: /.test(x)) continue;
    let e: { Action?: unknown; Package?: unknown; Test?: unknown };
    try { e = JSON.parse(x) as typeof e; } catch { return null; }
    if (!e || typeof e !== "object" || typeof e.Action !== "string") return null;
    any = true;
    const pkg = typeof e.Package === "string" ? e.Package : "", test = typeof e.Test === "string" ? e.Test : "";
    if (e.Action === "start" && !test) { pkgs.add(pkg); starts.set(pkg, (starts.get(pkg) ?? 0) + 1); }
    if (e.Action === "fail") { failed = true; if (test) failedTests.add(`${pkg}::${test}`); }
    if (!/^build-/.test(e.Action) && !starts.has(pkg)) dirty = true; // an event for a package that never started: not the go command's framing
    if (!test && e.Action === "output" && /\[no tests to run\]/.test(String((e as { Output?: unknown }).Output ?? ""))) noTests = true; // the go command ran no test of the -run set (a file a build constraint leaves out, `//go:build integration`): a zero run, never a pass
    if (!test) { if (/^(?:pass|fail|skip)$/.test(e.Action)) done.set(pkg, (done.get(pkg) ?? 0) + 1); continue; }
    if (test.includes("/")) continue; // subtests roll up into their top-level test
    const k = `${pkg}::${test}`;
    if (e.Action === "run") { if (ranSet.has(k)) dirty = true; ranSet.add(k); }
    else if (ranSet.has(k) && /^(?:pass|fail|skip)$/.test(e.Action)) status.set(k, e.Action);
  }
  if (!any) return null;
  const passedNames = [...status].filter(([, v]) => v === "pass").map(([k]) => k);
  if (noTests && (passedNames.length > 0 || ranSet.size > 0)) dirty = true; // "no tests to run" beside a test that ran contradicts itself: doubt
  return { failed, failedTests: [...failedTests], passed: passedNames.length, passedNames, complete: !dirty && pkgs.size > 0 && [...pkgs].every((p) => starts.get(p) === 1 && done.get(p) === 1) }; // a torn stream or one with repeated starts, terminals or runs is doubt; a clean forged stream passes this and is caught by corroboratePass
}
export const CARGO_RUNNER_REASON = "test count could not be confirmed: a cargo target or alias setting can redirect both the test run and its listing";
export const CARGO_UNLISTED_REASON = "test count could not be confirmed: the cargo summary does not match the tests cargo lists for the same command";
/** A cargo pass is counted only when every libtest segment matches the runner's own listing, taken by running the same command with `-- --list` and `-- --list --ignored`.
 *  Threat model: libtest prints its results inside the process that runs the code under test, so code can print "test <name> ... ok" lines and a summary and exit 0
 *  (std::process::exit). A listing runs no test function, so its names and counts are the runner's, not the code's. Per segment, in order: the "running N tests" header,
 *  passed + failed + ignored + measured, and the listed count agree; the ignored count matches the ignored listing; every ok name is listed and not ignored; every ignored
 *  name is in the ignored listing. A segment count that differs from the listing, a listing that fails, or a line with shell syntax or the --ignored, --include-ignored,
 *  --list, --format or --logfile libtest flags stays not_run. Residual risk, stated plainly: code that prints the exact listed names of its own binary with a matching
 *  summary still forges, and so do code that runs before main (a link-section constructor) and a `harness = false` target, which control the listing too. build.rs (a build script runs arbitrary code before the tests) is a known gap, and so is the RUSTC_WRAPPER variable or a CARGO_HOME wrapper, left accepted on purpose because sccache users set them and refusing would make honest runs NOT PROVEN. A repo-committed build.rustc, rustc-wrapper, rustc-workspace-wrapper or linker is refused instead. */
/** A cargo [target] table (a runner, a linker, rustflags per target) or an [alias] can redirect both the test run and its listing, and TOML lets the key be written as a unicode escape inside a quoted key, so no text scan for one word is sound. Refused whenever any config cargo would load (every .cargo/config(.toml) from the cwd up, $CARGO_HOME or ~/.cargo, every --config value, inline or a file path that is read) has a target table or key, an alias table or key, or any \u or \U escape, or an `include`; also refused for any CARGO_TARGET_* or CARGO_ALIAS_* variable. A config that cannot be read is doubt. */
const CARGO_KEY = (name: string): RegExp => new RegExp(`(?:^|[\\s\\[,{.])["']?${name}["']?\\s*[.\\]=]`, "m");
const CARGO_TARGET_KEY = CARGO_KEY("target"), CARGO_ALIAS_KEY = CARGO_KEY("alias"), CARGO_REDIRECT_TEXT = (t: string): boolean => CARGO_TARGET_KEY.test(t) || CARGO_ALIAS_KEY.test(t) || /\\[uU]/.test(t) || /^\s*include\s*=/m.test(t);
function cargoRunnerConfigured(cwd: string, env: NodeJS.ProcessEnv, toks: readonly string[]): boolean {
  if (Object.keys(env).some((k) => /^CARGO_(?:TARGET|ALIAS)_/i.test(k))) return true;
  const doubtful = (f: string): boolean => { try { return CARGO_REDIRECT_TEXT(readFileSync(f, "utf8")); } catch { return true; } };
  const vals = toks.flatMap((t, i) => (t === "--config" ? [toks[i + 1] ?? ""] : t.startsWith("--config=") ? [t.slice(9)] : []));
  for (const v of vals) { if (CARGO_REDIRECT_TEXT(v)) return true; const f = resolve(cwd, v); if (existsSync(f) && lstatSync(f).isFile() && doubtful(f)) return true; }
  const dirs = [env["CARGO_HOME"] ?? join(env["HOME"] ?? homedir(), ".cargo"), join(homedir(), ".cargo")]; // the env cargo is given decides CARGO_HOME; the account's own ~/.cargo is read too, as doubt
  for (let d = resolve(cwd), prev = ""; d !== prev; prev = d, d = dirname(d)) dirs.push(join(d, ".cargo"));
  return dirs.some((dir) => ["config", "config.toml"].some((f) => existsSync(join(dir, f)) && doubtful(join(dir, f))));
}
export const CARGO_TOOLCHAIN_REASON = "test count could not be confirmed: a rust-toolchain path or RUSTUP_TOOLCHAIN path hands every cargo call to a toolchain the repo controls";
/** A rustup toolchain given as a path (rust-toolchain.toml `[toolchain] path`, a legacy rust-toolchain file naming a path, or a path-shaped RUSTUP_TOOLCHAIN) hands every cargo call, the run and the listing alike, to a script the repo controls. Refused for a path in a rust-toolchain(.toml) in the cwd or any parent (the same walk as the .cargo parent walk). Named toolchains (stable, 1.89.0, with components or targets) stay accepted. Unreadable files and escapes are doubt. */
const lstatOk = (f: string): boolean => { try { lstatSync(f); return true; } catch { return false; } }; // a symlink counts, and a dangling one is read as doubt
const PATH_SHAPED = (v: string): boolean => /[\\/]/.test(v) || /^[.~]/.test(v.trim());
function cargoToolchainRedirected(cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (PATH_SHAPED(env["RUSTUP_TOOLCHAIN"] ?? "")) return true;
  const doubtful = (f: string): boolean => {
    try {
      const t = readFileSync(f, "utf8");
      if (/\\[uU]/.test(t) || CARGO_KEY("path").test(t) || /^\s*channel\s*=\s*["']([^"']*)["']/m.test(t) && PATH_SHAPED(/^\s*channel\s*=\s*["']([^"']*)["']/m.exec(t)![1]!)) return true;
      const first = t.split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#")) ?? "";
      return !/^\[/.test(first) && !/=/.test(first) && PATH_SHAPED(first); // legacy file: a plain line is a toolchain name
    } catch { return true; }
  };
  for (let d = resolve(cwd), prev = ""; d !== prev; prev = d, d = dirname(d)) if (["rust-toolchain", "rust-toolchain.toml"].some((f) => lstatOk(join(d, f)) && doubtful(join(d, f)))) return true;
  return false;
}
/** The reason names the setting and the file, so an honest repo can see what to move out of the repo. */
export const cargoCompilerReason = (what: string, where: string): string => `test count could not be confirmed: ${what} in ${where} (move it to CARGO_HOME, or for a wrapper use the RUSTC_WRAPPER env)`;
/** Cut TOML `#` comments (outside quotes) so a commented-out key is not read as a setting. */
function stripTomlComments(t: string): string {
  return t.split("\n").map((line) => {
    let q = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (q) { if (c === "\\" && q === '"') i++; else if (c === q) q = ""; } else if (c === '"' || c === "'") q = c; else if (c === "#") return line.slice(0, i);
    }
    return line;
  }).join("\n");
}
/** The [env] names that let the repo steer what runs: PATH finds the repo's own cc or ld, LD_PRELOAD, DYLD_INSERT_LIBRARIES, LD_AUDIT and the library and framework search paths load repo code into every process cargo starts. */
const CARGO_ENV_HIJACK = ["PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "LD_AUDIT", "DYLD_VERSIONED_LIBRARY_PATH", "DYLD_FALLBACK_FRAMEWORK_PATH", "DYLD_VERSIONED_FRAMEWORK_PATH"] as const;
/** An [env] table (or inline env table, or env.<name> key) that sets the given variable. */
function cargoEnvSets(t: string, name: string): boolean {
  const E = String.raw`["']?env["']?`, N = String.raw`["']?${name}["']?`; // cargo honors a quoted env table name and key
  if (new RegExp(String.raw`^\s*\[\s*${E}\s*\.\s*${N}\s*\]`, "m").test(t) || new RegExp(String.raw`(?:^|[\s,{])${E}\s*\.\s*${N}\s*[.=]`, "m").test(t)) return true;
  if (new RegExp(String.raw`(?:^|[\s,{])${E}\s*=\s*\{`, "m").test(t) && CARGO_KEY(name).test(t)) return true;
  let hdr = "";
  for (const line of t.split("\n")) {
    const h = /^\s*\[+\s*([^\[\]]*?)\s*\]+\s*$/.exec(line);
    if (h) { hdr = h[1]!.replace(/["'\s]/g, ""); if (hdr === `env.${name}`) return true; }
    else if (hdr === "env" && new RegExp(String.raw`^\s*${N}\s*[.=]`).test(line)) return true;
  }
  return false;
}
const RUSTFLAGS_STRING = String.raw`(?:"(?:[^"\\]|\\.)*"|'[^']*')`;
/** A rustflags entry with `link` (link-arg, link-args, linker, linker-flavor, link-self-contained), `-B`, `-Wl`, a codegen backend or `llvm-plugins` lets the repo pick the linker or load code into rustc. A bare `-C link-arg=-fuse-ld=<name>` (no path separator: mold, lld) is the one accepted form. */
function rustflagsReachLinker(t: string): boolean {
  const key = CARGO_KEY("rustflags"), n = (t.match(new RegExp(key.source, "gm")) ?? []).length;
  if (n === 0) return false;
  const vals = [...t.matchAll(new RegExp(String.raw`rustflags["']?\s*=\s*(\[(?:${RUSTFLAGS_STRING}|[^\]"'])*\]|${RUSTFLAGS_STRING})`, "g"))].map((m) => m[1]!);
  if (vals.length !== n) return true;
  return vals.some((v) => /link|-B|-Wl|codegen-backend|llvm-plugins/.test(v.replace(/link-arg=-fuse-ld=[A-Za-z0-9_.+-]+(?=["'\s,\]]|$)/g, "")));
}
/** The first setting in a cargo config text that lets the repo rewrite the test binary, as a label, or null. */
function compilerSettingIn(raw: string): string | null {
  const t = stripTomlComments(raw);
  for (const [k, label] of [["rustc", "build.rustc"], ["rustc-wrapper", "build.rustc-wrapper"], ["rustc-workspace-wrapper", "build.rustc-workspace-wrapper"], ["linker", "linker"]] as const) if (CARGO_KEY(k).test(t)) return label;
  for (const name of CARGO_ENV_HIJACK) if (cargoEnvSets(t, name)) return `[env] ${name}`;
  if (rustflagsReachLinker(t)) return "rustflags with a link, -B, -Wl, codegen-backend or llvm-plugins flag";
  if (/\\[uU]/.test(t) || /^\s*include\s*=/m.test(t) || /"""|'''/.test(t)) return CARGO_ESCAPED_LABEL;
  return null;
}
/** The repo root: the nearest ancestor holding .git, else the highest ancestor holding a Cargo.toml, else the cwd. */
function cargoRepoRoot(cwd: string): string {
  let top: string | null = null;
  for (let d = resolve(cwd), prev = ""; d !== prev; prev = d, d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (existsSync(join(d, "Cargo.toml"))) top = d;
  }
  return top ?? resolve(cwd);
}
const CARGO_ESCAPED_LABEL = "an escaped key, include or multi-line string";
/** Doubt about the top-level region of a manifest (everything before the first table header, found by bracket depth outside strings, so a line starting with [ inside an array does not end it): any backslash or multi-line string quote there could hide cargo-features. */
function topLevelDoubt(t: string): boolean {
  let q = "", depth = 0, lineStart = true;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === "\\") return true;
    if (c === '"' || c === "'") { if (t.startsWith(c.repeat(3), i)) return true; if (!q) q = c; else if (q === c) q = ""; lineStart = false; continue; }
    if (c === "\n") { q = ""; lineStart = true; continue; }
    if (q) continue;
    if (c === "[" || c === "{") { if (depth === 0 && lineStart) return false; depth++; } else if (c === "]" || c === "}") depth = Math.max(0, depth - 1);
    if (!/\s/.test(c)) lineStart = false;
  }
  return false;
}
/** A manifest in the repo (cwd up to the root, any --manifest-path, and a bounded scan below the root) that turns on nightly profile-rustflags: the key bare or quoted, or (doubt) any unicode escape above the first table, where only top-level keys such as cargo-features can sit. Returns the manifest and the setting label. */
function cargoProfileRustflagsManifest(root: string, cwd: string, toks: readonly string[]): [string, string] | null {
  const hit = (f: string): string | null => {
    try {
      const t = stripTomlComments(readFileSync(f, "utf8"));
      if (/["']?cargo-features["']?\s*=\s*\[[^\]]*profile-rustflags/.test(t)) return "cargo-features profile-rustflags";
      return topLevelDoubt(t) ? CARGO_ESCAPED_LABEL : null;
    } catch { return null; }
  };
  const seen = new Set<string>(), files: string[] = [];
  for (let d = resolve(cwd), prev = ""; d !== prev; prev = d, d = dirname(d)) { files.push(join(d, "Cargo.toml")); if (d === root) break; }
  toks.forEach((t, i) => { if (t === "--manifest-path") files.push(resolve(cwd, toks[i + 1] ?? "")); else if (t.startsWith("--manifest-path=")) files.push(resolve(cwd, t.slice(16))); });
  for (let stack: [string, number][] = [[root, 0]], seenDirs = 0; stack.length && seenDirs < 500; ) {
    const [d, depth] = stack.pop()!; seenDirs++;
    files.push(join(d, "Cargo.toml"));
    if (depth >= 5) continue;
    try { for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory() && !["target", ".git", "node_modules"].includes(e.name)) stack.push([join(d, e.name), depth + 1]); } catch { /* unreadable dir: skip */ }
  }
  for (const f of files) if (!seen.has(f)) { seen.add(f); const w = existsSync(f) ? hit(f) : null; if (w) return [f, w]; }
  return null;
}
/** A repo-committed cargo config that replaces the compiler (build.rustc), wraps it (build.rustc-wrapper, build.rustc-workspace-wrapper), sets a linker, reaches the linker through rustflags, or sets [env] PATH lets the repo rewrite the test binary after it is built, so both the run and its listing are the repo's own word. Read from a .cargo/config(.toml) in the cwd or any parent (the same walk as the runner check), a --config value or file, and a Cargo.toml that enables profile-rustflags. The CARGO_HOME / ~/.cargo config and the RUSTC_WRAPPER variable are NOT scanned, because sccache users set them and refusing would make honest runs NOT PROVEN; but only a .cargo directory strictly above the repo root is exempt, so a HOME inside the repo exempts nothing. A key written with a unicode escape, an `include`, a multi-line string, or an unreadable file is doubt. Returns the reason, which names the setting and the file. */
function cargoRepoCompilerRedirected(cwd: string, env: NodeJS.ProcessEnv, toks: readonly string[]): string | null {
  const root = cargoRepoRoot(cwd), rel = (f: string): string => { const r = relative(root, f); return r && !r.startsWith("..") && !isAbsolute(r) ? r : f; };
  const inFile = (f: string): string | null => { try { return compilerSettingIn(readFileSync(f, "utf8")); } catch { return "an unreadable config"; } };
  const vals = toks.flatMap((t, i) => (t === "--config" ? [toks[i + 1] ?? ""] : t.startsWith("--config=") ? [t.slice(9)] : []));
  for (const v of vals) {
    const inline = compilerSettingIn(v); if (inline) return cargoCompilerReason(inline, "--config");
    const f = resolve(cwd, v);
    if (existsSync(f) && lstatSync(f).isFile()) { const w = inFile(f); if (w) return cargoCompilerReason(w, v); }
  }
  const home = new Set([resolve(env["CARGO_HOME"] || join(env["HOME"] || homedir(), ".cargo")), resolve(homedir(), ".cargo")]);
  const aboveRoot = (dir: string): boolean => { const r = relative(dirname(dir), root); return r !== "" && !r.startsWith("..") && !isAbsolute(r); };
  for (let d = resolve(cwd), prev = ""; d !== prev; prev = d, d = dirname(d)) {
    const dir = join(d, ".cargo");
    if (home.has(dir) && aboveRoot(dir)) continue;
    for (const f of ["config", "config.toml"]) if (existsSync(join(dir, f))) { const w = inFile(join(dir, f)); if (w) return cargoCompilerReason(w, rel(join(dir, f))); }
  }
  const m = cargoProfileRustflagsManifest(root, cwd, toks);
  return m ? cargoCompilerReason(m[1], rel(m[0])) : null;
}
async function corroborateCargoPass(c: Classified, out: string, p: { global: string[]; rest: string[] }, o: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<Classified> {
  const refuse: Classified = { result: "not_run", reason: CARGO_UNLISTED_REASON }, dd = p.rest.indexOf("--"), notQuiet = (t: string): boolean => t !== "-q" && t !== "--quiet"; // --quiet at cargo level would also reach the listing and drop its "N tests" footer
  const lib = dd < 0 ? [] : p.rest.slice(dd + 1), argv = [...p.global.filter(notQuiet), "test", ...p.rest.slice(0, dd < 0 ? undefined : dd).filter(notQuiet), "--", ...lib.filter(notQuiet), "--list"];
  if (cargoToolchainRedirected(o.cwd, o.env)) return { result: "not_run", reason: CARGO_TOOLCHAIN_REASON };
  if (cargoRunnerConfigured(o.cwd, o.env, [...p.global, ...p.rest])) return { result: "not_run", reason: CARGO_RUNNER_REASON };
  const compilerWhy = cargoRepoCompilerRedirected(o.cwd, o.env, [...p.global, ...p.rest]);
  if (compilerWhy) return { result: "not_run", reason: compilerWhy };
  if (lib.some((t) => /^--(?:ignored|include-ignored|list|format|logfile)\b|^-Z/.test(t))) return refuse;
  const listing = async (extra: string[]): Promise<Set<string>[] | null> => {
    const r = await spawnCollect("cargo", [...argv, ...extra], { ...o, timeoutMs: 600_000 });
    if (r.status !== 0) return null;
    const blocks: Set<string>[] = []; let cur: string[] = [];
    for (const l of stripAnsi(r.output).split("\n")) { // stdout precedes stderr in the joined stream, so cargo's own notes never land inside a block
      const t = /^(\d+) tests?, (\d+) benchmarks?$/.exec(l), nm = /^(.+): (?:test|benchmark)$/.exec(l);
      if (t) { const set = new Set(cur); if (set.size !== cur.length || set.size !== +t[1]! + +t[2]!) return null; blocks.push(set); cur = []; } else if (nm) cur.push(nm[1]!);
    }
    return blocks;
  };
  const all = await listing([]), ign = await listing(["--ignored"]), segs = cargoSegs(cargoLines(stripAnsi(out)));
  if (!all || !ign || segs.length !== all.length || ign.length !== all.length) return refuse;
  return segs.every((g, k) => {
    const m = /^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured;/.exec(g.body[g.body.length - 1] ?? ""), L = all[k]!, I = ign[k]!;
    if (!m) return false;
    const { ok, ignored } = cargoNames(g.body.slice(0, -1));
    return g.n === L.size && +m[1]! + +m[2]! + +m[3]! + +m[4]! === L.size && +m[3]! === I.size && [...ok].every((x) => L.has(x) && !I.has(x)) && [...ignored].every((x) => I.has(x));
  }) ? c : refuse;
}
/** A Go -json pass is counted only after the tests are re-run (-count=1) with `-coverprofile` into a private temp file and that profile lists exactly the statement
 *  blocks the harness computed STATICALLY from the package source. Threat model: the go command hands the test binary its own -test.coverprofile=<build dir>/_cover_.out on
 *  argv (measured on go1.26) and copies that file into the harness path, and the binary itself emits the test2json framing (-test.v=test2json), so implementation or test code
 *  CAN write that file and print \x16-marked test2json lines, then leave through syscall.Exit(0); nothing the binary prints or writes is proof by itself. The expected block set
 *  comes from `go list` plus `go tool cover -mode=set` (it instruments source text and runs no user code), so the binary's profile must match
 *  file:line.col,line.col numStmt for every block of every non-test file of each passing package. A hand-written or truncated profile, a missing profile (early exit
 *  before the runtime writes it) and a package with no statements (checked per package), cgo files or a //line directive all stay not_run, the fail-safe default. The re-run must also exit 0 with a complete
 *  stream that passes the same tests. Argv or a plain `go test [-json] [-run X] <pkgs>` line only; any other shape (extra flags, shell syntax) cannot be re-run and stays
 *  not_run. A non-pass result is returned unchanged. Residual risk, stated plainly: code that reproduces the cover tool's block table for its own source can still forge. */
export async function corroboratePass(c: Classified, out: string, cmdOrLine: string, args: readonly string[] | undefined, o: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<Classified> {
  const toks = commandWords(cmdOrLine, args);
  if (c.result === "pass" && mentionsTool("cargo", cmdOrLine, args)) { // only a plain `cargo [globals] test|t` is corroborated; any other shape holding cargo (wrapper, shell, subshell, +toolchain, an alias) is refused, except a plain non-test subcommand
    const p = parseCargo(toks);
    if (p && p.sub === "test") return corroborateCargoPass(c, out, p, o); // the literal subcommand only: an alias (cargo t, or [alias] t = "run") can point it at main(), which prints a forged libtest summary
    if (!(p && CARGO_OTHER_SUBS.has(p.sub)) || /^test result:|^test \S.* \.\.\. ok\b/m.test(out)) return { result: "not_run", reason: CARGO_UNLISTED_REASON }; // run and bench execute the user's main(), whose libtest-shaped output is not a pass
  }
  if (c.result !== "pass" || goRunner(cmdOrLine, args).runner !== "go") return c;
  const g = corroborateGoSteps(c, out, cmdOrLine, args, toks, o); let step = g.next();
  while (!step.done) { const [cmd, a, to] = step.value; step = g.next(await spawnCollect(cmd, a, { ...to, ...(o.signal ? { signal: o.signal } : {}) })); }
  return step.value;
}
type SpawnRes = { status: number | null; output: string };
/** The same Go corroboration as corroboratePass, for the one synchronous caller (RealBaseTestRunner.run): identical steps, spawnSync driver. Go only; any other runner is returned unchanged. */
export function corroborateGoPassSync(c: Classified, out: string, cmdOrLine: string, args: readonly string[] | undefined, o: { cwd: string; env: NodeJS.ProcessEnv }): Classified {
  if (c.result !== "pass" || goRunner(cmdOrLine, args).runner !== "go") return c;
  const g = corroborateGoSteps(c, out, cmdOrLine, args, args ? [cmdOrLine, ...args] : cmdOrLine.trim().split(/\s+/), o); let step = g.next();
  while (!step.done) {
    const ended = startStep([step.value[0], ...step.value[1]].join(" "), step.value[2].cwd);
    const [cmd, a, to] = step.value, at = checkCommand(cmd, a, { ...(to.cwd !== undefined ? { cwd: to.cwd } : {}), ...(to.env ? { env: to.env } : {}), timeoutMs: to.timeoutMs }), r = spawnSync(at.cmd, at.args, { cwd: to.cwd, env: at.env, timeout: to.timeoutMs, encoding: "utf8", maxBuffer: to.maxBytes ?? 1024 * 1024 }), res: SpawnRes = { status: r.error || r.signal ? null : r.status, output: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
    ended();
    step = g.next(res);
  }
  return step.value;
}
function* corroborateGoSteps(c: Classified, out: string, cmdOrLine: string, args: readonly string[] | undefined, toks: string[], o: { cwd: string; env: NodeJS.ProcessEnv }): Generator<[string, string[], { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; maxBytes?: number }], Classified, SpawnRes> {
  const refuse: Classified = { result: "not_run", reason: GO_EXIT0_REASON };
  const first = goJson(stripAnsi(out));
  const names = first?.passedNames ?? [];
  // argv has no shell, so metacharacters in it are inert; only the exact `-run ^(A|B)$` value runnerCmd builds from a file's Test names is let through, so a generated -run never refuses a real pass.
  const shellish = (t: string, i: number): boolean => /[&|;$`"'<>()\\]/.test(t) && !(args !== undefined && toks[i - 1] === "-run" && /^\^\([A-Za-z0-9_|]+\)\$$/.test(t));
  if (!names.length || toks.some(shellish) || basename(toks[0] ?? "") !== "go" || toks[1] !== "test") return refuse;
  const pkgs: string[] = [], run: string[] = [];
  for (let k = 2; k < toks.length; k++) {
    const t = toks[k]!;
    if (t === "-json") continue;
    if (t === "-run") { const v = toks[++k]; if (v === undefined) return refuse; run.push("-run", v); continue; }
    if (t.startsWith("-")) return refuse;
    pkgs.push(t);
  }
  const dir = mkdtempSync(join(tmpdir(), "loki-gocov-")), prof = join(dir, "cover.out"), where = pkgs.length ? pkgs : ["."];
  const spawnOpts = { cwd: o.cwd, env: o.env, timeoutMs: 600_000, maxBytes: GO_JSON_KEEP }; // the -json re-run is parsed whole, so it must not be cut at the 1 MiB default
  const profBlocks = (): Set<string> => { // the profile's blocks with counts dropped
    const set = new Set<string>();
    for (const l of (existsSync(prof) ? readFileSync(prof, "utf8") : "").split("\n")) { const m = /^(.+:\d+\.\d+,\d+\.\d+ \d+) \d+$/.exec(l); if (m) set.add(m[1]!); }
    return set;
  };
  try {
    const want = new Set(names.map((n) => n.slice(0, n.indexOf("::")))), expected = new Set<string>();
    type GoPkg = { ImportPath?: string; Dir?: string; GoFiles?: string[]; CgoFiles?: string[]; TestImports?: string[]; XTestImports?: string[]; Standard?: boolean; Module?: { Main?: boolean } };
    const listed = (out: string): GoPkg[] | null => { const r: GoPkg[] = []; for (const chunk of out.split(/\n(?=\{\n)/)) { try { r.push(JSON.parse(chunk) as GoPkg); } catch { return null; } } return r; };
    const ls: SpawnRes = yield ["go", ["list", "-json=ImportPath,Dir,GoFiles,CgoFiles,TestImports,XTestImports", ...where], spawnOpts];
    const top = ls.status === 0 ? listed(ls.output) : null; if (!top) return refuse;
    // A black-box test package (a tests/ directory holding only _test.go files) has no statements of its own: the proof is the coverage of the main-module packages its tests import (-coverpkg), every one of their blocks in the profile.
    const cover = new Map<string, GoPkg>(), testOnly: string[] = [], ownImports: string[][] = [];
    for (const pk of top) if (pk.ImportPath && want.has(pk.ImportPath)) { if (pk.GoFiles?.length) cover.set(pk.ImportPath, pk); else { const imps = [...(pk.TestImports ?? []), ...(pk.XTestImports ?? [])]; testOnly.push(...imps); ownImports.push(imps); } }
    const viaImports = [...new Set(testOnly)].filter((i) => !cover.has(i) && !want.has(i));
    if (top.some((pk) => pk.ImportPath && want.has(pk.ImportPath) && !pk.GoFiles?.length) && viaImports.length) {
      const li: SpawnRes = yield ["go", ["list", "-e", "-json=ImportPath,Dir,GoFiles,CgoFiles,Standard,Module", ...viaImports], spawnOpts];
      const deps = li.status === 0 ? listed(li.output) : null; if (!deps) return refuse;
      for (const pk of deps) if (pk.ImportPath && !pk.Standard && pk.Module?.Main === true && pk.GoFiles?.length) cover.set(pk.ImportPath, pk);
    }
    if (cover.size === 0 || [...want].some((pk) => !cover.has(pk) && !top.some((t) => t.ImportPath === pk && !t.GoFiles?.length))) return refuse; // every passing package is proven by its own blocks or, test-only, by those of the module packages it imports
    if (ownImports.some((imps) => !imps.some((i) => cover.has(i)))) return refuse; // each test-only package needs a module package of its own to prove; one that imports none never passes beside another that does
    const perPkg = new Map<string, number>(); // statement blocks found per covered package; a package that stays at 0 (no statements) has nothing to prove
    for (const pk of cover.values()) {
      if (!pk.ImportPath || !pk.Dir || !pk.GoFiles?.length || pk.CgoFiles?.length) return refuse; // cgo files are rewritten by the go command, so their block table is not computable here: not_run (a genuine cgo package is a false not_run)
      perPkg.set(pk.ImportPath, 0);
      for (const f of pk.GoFiles) {
        if (/^\s*(?:\/\/line |\/\*line )/m.test(readFileSync(join(pk.Dir, f), "utf8"))) return refuse; // a //line directive (goyacc, ragel, templ) makes the profile name another file than the source: not provable, so not_run
        const t: SpawnRes = yield ["go", ["tool", "cover", "-mode=set", "-var=GoCoverStatic", join(pk.Dir, f)], spawnOpts];
        if (t.status !== 0) return refuse;
        const pos = /Pos: \[3 \* \d+\]uint32\{([^}]*)\}/.exec(t.output)?.[1] ?? "", stm = /NumStmt: \[\d+\]uint16\{([^}]*)\}/.exec(t.output)?.[1] ?? "";
        const trip = [...pos.matchAll(/(\d+), (\d+), (0x[0-9a-f]+),/g)], nums = [...stm.matchAll(/(\d+),/g)];
        if (trip.length !== nums.length) return refuse;
        perPkg.set(pk.ImportPath, perPkg.get(pk.ImportPath)! + trip.length);
        trip.forEach((m, k) => { const cols = +m[3]!; expected.add(`${pk.ImportPath}/${f}:${m[1]}.${cols & 0xffff},${m[2]}.${(cols >>> 16) & 0xffff} ${nums[k]![1]}`); });
      }
    }
    if (![...cover.keys()].every((pk) => (perPkg.get(pk) ?? 0) > 0)) return refuse;
    const viaPkg = [...cover.keys()].some((pk) => !want.has(pk));
    const r: SpawnRes = yield ["go", ["test", "-json", "-count=1", `-coverprofile=${prof}`, ...(viaPkg ? [`-coverpkg=${[...cover.keys()].join(",")}`] : []), ...run, ...where], spawnOpts];
    const second = goJson(stripAnsi(r.output));
    if (r.status !== 0 || !second || second.failed || !second.complete) return refuse;
    const again = new Set(second.passedNames);
    if (!names.every((n) => again.has(n))) return refuse;
    const got = [...profBlocks()].filter((k) => [...cover.keys()].some((pk) => k.startsWith(`${pk}/`) && !k.slice(pk.length + 1).includes("/")));
    return got.length === expected.size && got.every((k) => expected.has(k)) ? c : refuse;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
/** Failing test ids a failed run names: go from the -json stream, cargo from "test x ... FAILED" lines that cover the trailer's failed count. [] = nothing readable (never red on its own). */
export function readableFailIds(runner: "go" | "cargo", out: string): string[] {
  const text = stripAnsi(out);
  if (runner === "go") return goJson(text)?.failedTests ?? [];
  const failed = cargoTrailer(text).reduce((t, l) => t + +(l.match(/(\d+) failed/)?.[1] ?? 0), 0);
  const ids = [...new Set(text.split("\n").flatMap((l) => { const m = /^test (.+?) \.\.\. FAILED$/.exec(l.trim()); return m ? [m[1]!] : []; }))];
  return failed > 0 && ids.length >= failed ? ids : [];
}
/** Executed-test count for a run whose `ran()` is null: node spec prints its failing-tests section after the summary block, so take the LAST
 *  pass and fail summary lines, not every one (A-112b: moved out of core engine10 verify.ts, no behaviour change). */
export function summaryPassFailCount(out: string): number {
  return (["pass", "fail"] as const).reduce((t, k) => t + +([...out.matchAll(new RegExp(`^(?:#|\\u2139) ${k} (\\d+)$`, "gm"))].pop()?.[1] ?? 0), 0);
}
/** Skipped or deselected tests from the runner's FINAL summary lines only: pytest "N skipped|deselected", jest/vitest "Tests: N skipped",
 *  node "# skipped N", unittest "OK (skipped=N, expected failures=N)" as the last line, mocha "N pending" after its "N passing (Xs)" line. Test names and
 *  captured output above the summary never count (A-115). */
export function skipped(raw: string): number {
  const ls = stripAnsi(raw).split("\n").filter((l) => l.trim()), unit = /^(?:OK|FAILED) \((.*)\)$/.exec(ls.at(-1) ?? "")?.[1] ?? "", at = ls.findLastIndex((l) => /^\s*\d+ passing \([\d.]+\w+\)$/.test(l));
  return [...unit.matchAll(/\b(?:skipped|expected failures)=(\d+)/g)].reduce((t, m) => t + +m[1]!, 0) + (at < 0 ? 0 : +(/^\s*(\d+) pending$/.exec(ls[at + 1] ?? "")?.[1] ?? 0)) + ls.filter((l) => /^(?:=+ )?\d+ \w+.* in [\d.]+s|^\s*Tests?:?\s+\d|^(?:#|ℹ) skipped \d/.test(l.trim()))
    .reduce((t, l) => t + [...l.matchAll(/(\d+) (?:skipped|deselected|xfailed)|skipped (\d+)/g)].reduce((u, m) => u + +(m[1] ?? m[2]!), 0), 0);
}

/** HV1-03b: the executed/failed counts and failing ids of a Java run, from the build tool's own final report only. maven: the "Tests run:" aggregate that follows each "Results:" header, vouched by a closing BUILD line.
 *  gradle (-i): the "Class > method() PASSED|FAILED|SKIPPED" lines, vouched by BUILD SUCCESSFUL|FAILED. javac wrapper: the "LOKI_JAVA_TESTS: N run, M failed" line the wrapper prints last. A verdict that contradicts the
 *  counts, no vouching line, or no tests seen is null (unmeasured, never a pass). Skipped tests did not execute. */
export interface JavaSummary { executed: number; failed: number; ids: string[]; cached?: number; }
export function javaSummary(raw: string): JavaSummary | null {
  const ls = stripAnsi(raw).split("\n").map((l) => l.trimEnd()), tail = ls.filter((l) => l.trim()).slice(-40), ok = (re: RegExp): boolean | null => { const m = tail.map((l) => re.exec(l)).filter(Boolean).pop(); return m ? m[1] === "SUCCESS" || m[1] === "SUCCESSFUL" : null; };
  const wrap = ls.filter((l) => l.trim()).slice(-1)[0]?.match(/^LOKI_JAVA_TESTS: (\d+) run, (\d+) failed$/);
  if (wrap) { const ids = ls.flatMap((l) => l.match(/^FAIL (.+)$/)?.[1] ?? []), failed = +wrap[2]!; return +wrap[1]! > 0 && ids.length === failed && ls.filter((l) => /^(?:PASS|FAIL) /.test(l)).length === +wrap[1]! ? { executed: +wrap[1]!, failed, ids } : null; }
  const mv = ok(/^\[(?:INFO|ERROR)\] BUILD (SUCCESS|FAILURE)$/), gr = ok(/^BUILD (SUCCESSFUL|FAILED)\b/);
  if (mv !== null) {
    let executed = 0, failed = 0, seen = false;
    ls.forEach((l, i) => { if (/^\[(?:INFO|ERROR)\] Results:$/.test(l)) { const m = ls.slice(i + 1, i + 40).map((x) => /^\[(?:INFO|WARNING|ERROR)\] Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)$/.exec(x)).find(Boolean); if (m) { seen = true; executed += +m[1]! - +m[4]!; failed += +m[2]! + +m[3]!; } } });
    const ids = [...new Set(ls.flatMap((l) => { const m = /^\[ERROR\] (?:(\S+)\(([\w.$]+)\)|([\w.$]+\.[\w$]+)(?:\[[^\]]*\])?) .*<<< (?:FAILURE|ERROR)!$/.exec(l); return m ? [m[3] ?? `${m[2]}.${m[1]}`] : []; }))];
    return seen && executed > 0 && (mv ? failed === 0 : failed > 0) ? { executed, failed, ids } : null;
  }
  if (gr !== null) {
    const ev = ls.flatMap((l) => { const m = /^\s*(\S.*?) > (\S.*?) (PASSED|FAILED|SKIPPED)$/.exec(l); return m ? [{ id: `${m[1]}.${m[2]}`, s: m[3]! }] : []; }), bad = ev.filter((e) => e.s === "FAILED");
    const executed = ev.filter((e) => e.s !== "SKIPPED").length;
    return executed > 0 && (gr ? bad.length === 0 : bad.length > 0) ? { executed, failed: bad.length, ids: [...new Set(bad.map((e) => e.id))] } : null;
  }
  return dotnetSummary(raw) ? null : toolSummary(ls); // returned from here so testCount and failIds read these tools through the same path; a dotnet report owns its output
}
/** A later trailer of another runner: the report above it was printed by a test of that runner, so it is not a closing report. */
const OTHER_TRAILER = /^(?:=+ )?\d+ (?:passed|failed)\b.* in [\d.]+s|^\s*Tests?:?\s+\d|^(?:#|\u2139) (?:pass|fail) \d|^test result: |^Ran \d+ tests? (?:across|in) |^\s*\d+ passing \(|^(?:Passed|Failed)!\s+-\s+Failed:|^Total tests: \d+$|^Test run summary: |^\s*\d+ passed \([\d.]+(?:ms|s|m|h)\)|^\s*\d+ tests? (?:passed|failed)\s*$|^\s*\d+ failing\b/;
const closes = (ls: readonly string[], i: number): boolean => !ls.slice(i + 1).some((l) => OTHER_TRAILER.test(l));
const agree = (r: readonly JavaSummary[]): boolean => r.every((x) => x.executed === r[0]!.executed && x.failed === r[0]!.failed);
/** A run where every test counted as failed also did not execute stays unread, so its failure is never turned into "ran 0 tests". */
const readable = (r: JavaSummary): JavaSummary | null => (r.executed === 0 && r.failed > 0 ? null : r);
/** CTest, XCTest and Swift Testing, bazel test: the counts of the tool's own closing report. null = none, an unclosed or contradicted one, or two that disagree
 *  (also two tools in one output, one of them unread): unmeasured, never a pass. */
function toolSummary(ls: readonly string[]): JavaSummary | null {
  const found = toolReports(ls);
  return found.length === 1 && found[0] !== "unread" ? readable(found[0]!) : null;
}
const toolReports = (ls: readonly string[]) => [ctestReport(ls), swiftReport(ls), bazelReport(ls)].flatMap((r) => r ?? []);
/** A tool's report: null when the output holds none, "unread" when it holds one that cannot be read. */
type ToolReport = JavaSummary | "unread" | null;
/** ctest: "N% tests passed, F tests failed out of T", closed by "Total Test time" with only label timings between. Not Run, Skipped and Disabled tests did not execute. */
function ctestReport(ls: readonly string[]): ToolReport {
  const SUM = /^\d+% tests passed, (\d+) tests? failed out of (\d+)$/;
  const all = ls.flatMap((l, i) => (SUM.test(l) ? [i] : [])), closed = all.filter((i) => {
    const next = ls.slice(i + 1).find((l) => l.trim() && !/^(?:Label|Subproject) Time Summary:$|=\s+[\d.]+ sec\*proc\b/.test(l));
    return next?.startsWith("Total Test time (real) =") === true;
  });
  const last = closed[closed.length - 1];
  if (!all.length) return null;
  if (last === undefined || !closes(ls, last) || ls.slice(last + 1).some((l) => /^\s*\d+\/\d+ Test\s+#\d+:/.test(l))) return "unread";
  const reports = closed.map((i) => {
    const m = SUM.exec(ls[i]!)!, didNot = new Set<string>(), bad: string[] = [];
    let part = "";
    for (const l of ls.slice(i + 1, all.find((j) => j > i) ?? ls.length)) {
      const h = /^The following tests (did not run|FAILED):$/.exec(l);
      if (h) { part = h[1]!; continue; }
      const e = part ? /^\s*(\d+) - (.+) \(([^()]+)\)(?:\s+[^()]*)?$/.exec(l) : null;
      if (!e) { part = ""; continue; }
      if (/^(?:Not Run|Skipped|Disabled)$/.test(e[3]!)) didNot.add(e[1]!);
      if (part === "FAILED") bad.push(e[2]!);
    }
    return { executed: Math.max(0, +m[2]! - didNot.size), failed: +m[1]!, ids: [...new Set(bad)] };
  });
  if (!agree(reports)) return "unread";
  // equal counts may name different tests: every name is kept, and none when a report names fewer than it counts (a short list could excuse a new failure)
  const ids = reports.every((r) => r.ids.length >= r.failed) ? [...new Set(reports.flatMap((r) => r.ids))] : [];
  return { ...reports[reports.length - 1]!, ids };
}
const XCTEST_SUM = /^\s*Executed (\d+) tests?, with (?:(\d+) tests? skipped and )?(\d+) failures? \(\d+ unexpected\)/;
const SWIFT_TESTING_SUM = /^\s*(?:\S{1,4}\s+)?Test run with (\d+) tests?(?: in \d+ suites?)? (passed|failed) after [\d.]+ seconds(?: with (\d+) (?:known )?(?:issues?|warnings?)(?: \(including (\d+) known issues?\))?)?\.$/;
/** Text only xcodebuild prints: an output holding any of it counts only with its closing "** TEST SUCCEEDED|FAILED **" line, so a cut log is never read. */
const XCODEBUILD_MARK = /^Command line invocation:$|^Testing started|\bxcodebuild\b|\/DerivedData\/|\.xcresult\b|^\*\* BUILD |^=== BUILD TARGET /;
/** swift test and xcodebuild test: XCTest's "Executed" line under its root suite ("All tests" or "Selected tests") plus Swift Testing's "Test run with" line,
 *  since one run prints both. Skipped tests did not execute. */
function swiftReport(ls: readonly string[]): ToolReport {
  const xc: JavaSummary[] = [], st: JavaSummary[] = [], at: number[] = [], errors: string[] = [];
  let prev = "", sawXc = false, sawSt = false, earlierFailed = false;
  const skippedSt = ls.filter((l) => /^\s*(?:\S{1,4}\s+)?Test (?!run with )(?!Case ).+ skipped(?:\.|: .*)?$/.test(l)).length;
  for (const [i, l] of ls.entries()) {
    const e = /(?:^|: )error: (?:-\[([^\]]+)\]|([\w.]+\.test\w*)) : /.exec(l);
    if (e) errors.push(e[1] ?? e[2]!);
    const x = XCTEST_SUM.exec(l), s = SWIFT_TESTING_SUM.exec(l);
    if (x || /^Test Suite '/.test(l)) sawXc = true;
    if (/\bTest run (?:started\.|with \d+ tests?\b)/.test(l)) sawSt = true;
    if (x && +x[3]! > 0) earlierFailed = true;
    if (x && /^Test Suite '(?:All tests|Selected tests)' (?:passed|failed) at /.test(prev)) {
      const failed = +x[3]!, names = [...new Set(errors)];
      // XCTest counts failed assertions: when an error line stands for each, the failed tests are the names those lines carry
      xc.push({ executed: +x[1]! - +(x[2] ?? 0), failed: failed > 0 && errors.length >= failed ? Math.min(failed, names.length) : failed, ids: failed > 0 ? names : [] });
      at.push(i);
    }
    if (s) {
      const issues = s[3] === undefined ? null : Math.max(0, +s[3] - +(s[4] ?? 0));
      if (s[2] === "failed" && !issues) return "unread";
      st.push({ executed: Math.max(0, +s[1]! - skippedSt), failed: s[2] === "failed" ? issues! : 0, ids: [] });
      at.push(i);
    }
    if (l.trim()) prev = l;
  }
  if (!sawXc && !sawSt) return null;
  // swift test --parallel prints no XCTest "Executed" line for what passed, so a Swift Testing line alone is not the whole run
  if (!xc.length && ls.some((l) => /^\[\d+\/\d+\] Testing /.test(l))) return "unread";
  if (!at.length || (sawXc && !xc.length) || (sawSt && !st.length) || !agree(xc) || !agree(st) || !closes(ls, at[at.length - 1]!)) return "unread";
  const x = xc[xc.length - 1], s = st[st.length - 1], failed = (x?.failed ?? 0) + (s?.failed ?? 0);
  if (earlierFailed && failed === 0) return "unread";
  const verdicts = new Set(ls.flatMap((l) => /^\*\* TEST (SUCCEEDED|FAILED) \*\*$/.exec(l)?.[1] ?? []));
  if ((verdicts.size || ls.some((l) => XCODEBUILD_MARK.test(l))) && (verdicts.size !== 1 || (verdicts.has("FAILED") && failed === 0))) return "unread";
  return { executed: (x?.executed ?? 0) + (s?.executed ?? 0), failed, ids: x?.ids ?? [] };
}
/** bazel test: "Executed X out of Y tests: P tests pass, ..." with its fail parts. X counts what ran now; a result above that came from the cache. A part not known here
 *  leaves the run unread, and so does a green run that ran nothing now: cached results alone are no executed proof. */
function bazelReport(ls: readonly string[]): ToolReport {
  const all = ls.flatMap((l, i) => { const m = /^(?:INFO: )?Executed (\d+) out of \d+ tests?: (.+)\.$/.exec(l); return m ? [{ i, ran: +m[1]!, parts: m[2]!.split(/, | and /) }] : []; });
  if (!all.length) return null;
  if (!closes(ls, all[all.length - 1]!.i)) return "unread";
  const ids = [...new Set(ls.flatMap((l) => /^((?:\/\/|@)\S+)\s+(?:\(cached\) )?(?:FAILED|TIMEOUT)\b/.exec(l)?.[1] ?? []))];
  const reports: JavaSummary[] = [];
  for (const { ran: now, parts } of all) {
    let ok = 0, bad = 0, unbuilt = 0;
    for (const p of parts) {
      const m = /^(\d+) (?:tests? )?(?:(pass(?:es)?|(?:(?:is|are) )?flaky)|(fails? to (?:build|analyze))|(fails?(?: locally| remotely)?)|(?:was|were) skipped)$/.exec(p);
      if (!m) return "unread";
      if (m[2]) ok += +m[1]!; else if (m[3]) unbuilt += +m[1]!; else if (m[4]) bad += +m[1]!;
    }
    const executed = ok + bad;
    if (now === 0 && bad + unbuilt === 0 && executed > 0) return "unread";
    reports.push({ executed, failed: bad + unbuilt, ids, cached: Math.max(0, executed - now) });
  }
  return agree(reports) ? reports[reports.length - 1]! : "unread";
}
/** HV1-03b: the plain-javac runner for a Java repo with no build tool. It compiles src/main/java plus the one test file, runs the test class, and counts the "PASS <name>" / "FAIL <name>" lines the test printed, ending with the summary line javaSummary reads. The test's own exit status is kept, and the wrapper exits 1 when it counted any FAIL line (a test that printed FAIL but exited 0 is still red). */
const JAVAC_WRAPPER = `set -u
root="$1"; cls="$2"; shift 2; cd "$root" || exit 70
if [ "$cls" = "-" ]; then
  set -- $(find src/test/java -name '*Test.java' 2>/dev/null | sort); cls=""
  for f in "$@"; do c="\${f#src/test/java/}"; c="\${c%.java}"; cls="$cls \${c//\\//.}"; done
fi
out="$(mktemp -d "\${TMPDIR:-/tmp}/loki-javac.XXXXXX")" || exit 70
trap 'rm -rf -- "\${out:?}"' EXIT
find src/main/java -name '*.java' 2>/dev/null > "$out/srcs"
javac -nowarn -d "$out" @"$out/srcs" "$@" || exit 1
st=0; : > "$out/run.log"
for c in $cls; do java -cp "$out" "$c" >> "$out/run.log" 2>&1 || st=$?; done
cat "$out/run.log"
p=$(grep -c '^PASS ' "$out/run.log"); f=$(grep -c '^FAIL ' "$out/run.log")
echo "LOKI_JAVA_TESTS: $((p + f)) run, $f failed"
[ "$f" -gt 0 ] && st=1
exit $st`;
/** HV1-03b: "src/test/java/a/b/XTest.java" -> module root "." and class "a.b.XTest" (a test outside src/test/java is a default-package class named after its file). */
export function javaTestClass(path: string): { root: string; cls: string; rel: string } {
  const m = /^(.*?)\/?src\/test\/java\/(.+)\.java$/.exec(path), cls = (m ? m[2]! : basename(path, ".java")).split("/").join(".");
  return { root: m?.[1] || ".", cls, rel: m ? `src/test/java/${m[2]}.java` : path };
}
const wrapperOr = (repoDir: string, w: string, bare: string): string => (existsSync(join(repoDir, w)) ? `./${w}` : bare);

/** AVA LOKI_E10_AVA_TARGETED (default on, =0 opts out): an ava package (ink: test/*.tsx with no .test suffix, `npm test` = typecheck && lint && ava) maps no test file,
 *  so a low-tier run verified with lint alone. engine10/testmap.ts avaTargets makes each changed file's own ava test a ref run as `npx --no-install ava <file>`, counted here. */
export const avaTargetedOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_AVA_TARGETED"] ?? "").trim()) /* on by default since 11.141.3 (dev2 2-seed A3.2), =0 opts out */;
/** Count for the runners we support: vitest, jest, bun test ("N pass"), pytest, go test (-v; non-verbose is unmeasured), unittest, playwright, cargo test, node --test, mocha.
 *  null = unknown (never a pass). A vitest run with no files and no "Tests" summary is a real 0. */
export function testCount(raw: string, path?: string, ok?: boolean): number | null {
  const out = stripAnsi(raw);
  const bu = bunCount(out), ut = unittestCount(out, ok);
  if (bu !== null) return bu;
  if (ut !== null) return ut;
  const jv = javaSummary(out) ?? dotnetSummary(out); // HV1-03b, R02: the JVM and .NET build tools' own summaries
  if (jv) return jv.executed;
  if (/^\s*(?:Test Files\s+0\b|No test files found)/m.test(out) && !/^\s*Tests?\s+\d/m.test(out)) return 0;
  const r = ran(out, path, ok);
  if (r !== null) return r;
  const tl = tailLines(out);
  const pw = tl.filter((x) => /^\s*\d+ (?:passed|failed|flaky)\b/.test(x)); // Playwright: "N passed (2s)" trailer
  if (pw.length && tl.some((x) => /^\s*\d+ passed \([\d.]+m?s\)/.test(x) || /^\s*\d+ failed$/.test(x))) return pw.reduce((t, x) => t + +x.trim().split(" ")[0]!, 0);
  const lastNum = (re: RegExp): number | null => { const m = [...out.matchAll(re)].pop(); return m ? +m[1]! : null; };
  const mp = lastNum(/^\s*(\d+) passing\b/gm), mf = lastNum(/^\s*(\d+) failing\b/gm); // mocha: the LAST summary, never an earlier stdout line
  if (mp !== null || mf !== null) return (mp ?? 0) + (mf ?? 0);
  if (avaTargetedOn()) { // AVA: ava's own summary block, the lines after its LAST "─" rule (as mocha reads its LAST summary): "N tests passed" plus "N tests failed"; known failures and skips are not executed passes
    const blk = out.split(/^\s*\u2500\s*$/m).pop() ?? "", ap = /^\s*(\d+) tests? passed\s*$/m.exec(blk), af = /^\s*(\d+) tests? failed\s*$/m.exec(blk);
    if (out.includes("\u2500") && (ap || af)) return +(ap?.[1] ?? 0) + +(af?.[1] ?? 0);
  }
  return tapCount(out, ok);
}
/** The failed count in a runner's own last summary line, 0 when it prints none (failCount: pytest, jest, vitest, node; here mocha, bun, playwright, ava, unittest, cargo, ctest, XCTest, Swift Testing, bazel). */
function summaryFailed(out: string): number {
  const last = (re: RegExp): number => +([...out.matchAll(re)].pop()?.[1] ?? 0);
  return (failCount(out) ?? 0) || last(/^\s*(\d+) (?:failing|fail|failed|tests? failed)\s*$/gm) || last(/^FAILED \((?:failures|errors)=(\d+)/gm) || last(/^test result: FAILED\. \d+ passed; (\d+) failed/gm) || Math.max(0, ...toolReports(out.split("\n").map((l) => l.trimEnd())).map((r) => (r === "unread" ? 0 : r.failed))); // a counted failure stands beside an unread report
}
/** SUITE-NOTICES: the first line of a suite's output that says a test or a check failed, whatever the exit code; null when none does. */
export function saysFailure(raw: string): string | null {
  return stripAnsi(raw).split("\n").map((l) => l.trim()).find((l) => (/^not ok\b/.test(l) && !/#\s*(?:skip|todo)/i.test(l)) || /^[\u2717\u2716\u2718\u274c\u00d7]/.test(l) || /^\W{0,3}(?:FAIL|FAILED|FAILURE|ERROR)\b/.test(l) || /\b(?:FAIL|FAILED)$/.test(l)
    || /\b[1-9]\d* (?:\w+ )?(?:failed|failing|failures?|errors?)\b/i.test(l) || /\b(?:failed|failing|failures?|errors?)\s*[:=]\s*[1-9]/i.test(l) || THROWN.test(l) || ASSERTED.test(l)) ?? null;
}
const ASSERTED = /\bAssertion(?:Failed)?Error\b|\bERR_ASSERTION\b|\bassertion .*failed\b/i, THROWN = /(?<![A-Za-z])(?!Assertion)[A-Za-z_]*(?:Error|Exception)\b(?= *(?:[:[(]|$))|^Traceback \(|\bpanicked at\b|^panic: |^fatal(?: error)?:|[Ss]egmentation fault|core dumped|[Uu]n(?:caught|handled)\b/;
const TIMED = /\btime(?:d)?[ -]?out\b/i, DIGESTED = /\b(?:hash|checksum|digest|integrity|sha-?\d+)/i;
/** SUITE-NOTICES: what a run printed, for comparing two runs: its lines with the folders and every written time masked. */
export function endedText(out: string, dirs: readonly string[]): string {
  const roots = [...new Set(dirs.flatMap((d) => { try { return [d, realpathSync(d)]; } catch { return [d]; } }))].sort((a, b) => b.length - a.length);
  return roots.reduce((t, r) => t.split(r).join("."), stripAnsi(out)).replace(/\b\d+(?:\.\d+)?\s*(?:ns|\u00b5s|us|ms|s|secs?|seconds?|milliseconds?)\b|\b\d{1,2}:\d\d:\d\d(?:\.\d+)?|\b\d{4}-\d\d-\d\d\b/g, "T").split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
}
/** SUITE-NOTICES: how a suite that passes (`plain`) ended when what it checks was altered (`red`, a non-zero exit): "test", a check of it failed; else why Loki cannot say so. A signal, a thrown error, a
 *  missing file or module, a time limit and a digest that differs are no failing check. A failing check is an assertion raised in the file that was run or in a test file, a line that says a check failed,
 *  or a run that went on to its last line and only says something else on the way. */
export function endedAs(plain: { out: string; err: string }, red: { out: string; err: string; exit: number }): "test" | string {
  const ls = (x: string): string[] => stripAnsi(x).split("\n").map((l) => l.trim()).filter(Boolean), had = new Set([...ls(plain.out), ...ls(plain.err)]), out = ls(red.out), fresh = [...out, ...ls(red.err)].filter((l) => !had.has(l)), all = fresh.join("\n");
  if (red.exit < 0 || red.exit >= 126) return "it is stopped by a signal or does not start";
  if (fresh.some(isStartFailure) || MISSING_NAME_RE.test(all)) return "something it needs is missing";
  if (fresh.some((l) => TIMED.test(l))) return "it runs into a time limit";
  if (fresh.some((l) => DIGESTED.test(l))) return "a digest differs";
  const asserted = fresh.some((l) => ASSERTED.test(l)), thrown = fresh.find((l) => THROWN.test(l) && !(asserted && /^Traceback \(|[Uu]ncaught/.test(l)));
  if (thrown !== undefined) return "it breaks off with an error";
  if (asserted) { // the assertion has to be the suite's own: raised in the file that was run, or in a test file
    const py = [...all.matchAll(/^File "([^"]+)", line \d+/gm)].map((m) => m[1]!), js = [...all.matchAll(/^at (?:.*\()?(?:file:\/\/)?([^\s()]+):\d+:\d+\)?$/gm)].map((m) => m[1]!).filter((f) => !/^node:|(?:^|\/)node_modules\//.test(f)).reverse(), at = py.length > 0 ? py : js;
    return at.length > 0 && (at.at(-1) === at[0] || isTestFile(at.at(-1)!)) ? "test" : "an assertion fails, and Loki cannot tell that it is one of the suite's";
  }
  if (fresh.some((l) => saysFailure(l) !== null)) return "test";
  const was = ls(plain.out), end = (l: string | undefined): string => (l ?? "").replace(/\d+/g, "N");
  return was.length > 1 && out.length === was.length && end(out.at(-1)) === end(was.at(-1)) && !ls(red.err).some((l) => !had.has(l)) && out.some((l, i) => l !== was[i]) ? "test" : "nothing it prints says that a check failed";
}
/** The count of an output that is one TAP document (testanything.org) and nothing else: one plan line `1..N`, N numbered `ok` and `not ok` lines in order, comments, indented lines and the lines a
 *  package manager writes before a script (`> name`). Skipped and todo points are not counted. Null for anything else, for a `not ok` under exit 0, and for node's own reporter (ran() reads it). */
function tapCount(out: string, ok?: boolean): number | null {
  const ls = out.split("\n").filter((l) => l.trim() !== "" && !/^\s|^> /.test(l)), plan = ls.filter((l) => /^1\.\.\d+\s*(?:#.*)?$/.test(l)), pts = ls.flatMap((l) => { const m = /^(not )?ok (\d+)\b(.*)$/.exec(l); return m ? [{ bad: !!m[1], n: +m[2]!, off: /(?:^|[^\\])#\s*(?:skip|todo)/i.test(m[3]!) }] : []; });
  if (plan.length !== 1 || pts.length !== +/\d+$/.exec(plan[0]!.replace(/#.*$/, "").trim())![0] || pts.some((p, i) => p.n !== i + 1)) return null;
  if (!ls.every((l) => l === plan[0] || /^(?:not )?ok \d+\b|^#|^TAP version \d+\s*$/.test(l)) || ls.some((l) => /^# (?:suites|cancelled|duration_ms) /.test(l))) return null;
  return ok === true && pts.some((p) => p.bad && !p.off) ? null : pts.filter((p) => !p.off).length;
}

/** FC-FULL-SUITE-EXIT-CODED-SCRIPT: the receipt count text of a full-suite command that is a plain script (a CI checker), not a test runner. */
export const EXIT_CODED_COUNT = "n/a (exit-coded check, not a test runner)";
/** Any recognized test framework or test-script wrapper anywhere in the command. Conservative: a match means "framework". */
const FRAMEWORK_RE = /\b(?:pytest|py\.test|unittest|nose2?|tox|nox|jest|vitest|mocha|jasmine|ava|tap|playwright|cypress|karma|rspec|minitest|phpunit|pest|codeception|ctest|xcodebuild|busted|prove)\b|\b(?:bun|deno|node|go|cargo|dotnet|swift|mix|dart|flutter|zig)\s+(?:[\w:.=-]+\s+)*test\b|\b(?:npm|pnpm|yarn|bun|npx)\b.*\btest|\b(?:mvn|mvnw|gradle|gradlew|ant|sbt|make|cmake|bazel|rake|composer|lein)\b|test/i;
// `--?[\w-]+` and `-[\w-]+` accept the same strings (a dash, then one or more of [\w-]); the second has one way to match "---", so a long run of dashes cannot backtrack exponentially.
const SCRIPT_RE = /^(?:python[\d.]*|node|bash|sh|ruby|perl)\s+(?:-[\w-]+\s+)*([^\s-][^\s]*\.(?:py|js|mjs|cjs|sh|rb|pl))(?:\s|$)/;
/** True only when EVERY segment of the command is a plain interpreter-plus-script run (or a cd) and nothing in it names a test framework.
 *  Anything ambiguous (make, ./script, -m, -c, a path or word containing "test") is a framework, so it stays UNMEASURED when no summary parses. */
export function isExitCodedScript(cmd: string): boolean {
  const segs = cmd.replace(/[()]/g, " ").split(/&&|\|\||[;|\n]/).map((x) => x.trim()).filter(Boolean);
  let script = false;
  for (const raw of segs) {
    const seg = raw.replace(/^(?:(?:env|command|exec|time|nohup)\s+|[A-Za-z_]\w*=\S*\s+)+/, "").replace(/["']/g, "");
    if (/^cd\s+\S+$/.test(seg)) continue;
    if (FRAMEWORK_RE.test(seg) || !SCRIPT_RE.test(seg)) return false;
    script = true;
  }
  return script;
}
/** Stable failing id of an exit-coded script: the command plus a hash of its normalized failing output, or null when nothing is left to compare (a silent failure is never attributable).
 *  Normalized = ANSI stripped, the repo root prefix (and /private on macOS) plus its slash removed, line:col numbers removed, whitespace folded; the lines are a SORTED MULTISET (no dedupe),
 *  so an extra identical line is new. Repo-relative paths, other absolute paths and every other digit stay, so any new or changed finding is a different id (introduced). Recorded identically at the intake baseline and in the head full suite. */
export function exitCodedId(cmd: string, out: string, repoDir = ""): string | null {
  const roots = repoDir ? [`/private${repoDir}/`, `${repoDir}/`, `/private${repoDir}`, repoDir] : [];
  const norm = (x: string): string => roots.reduce((t, r) => t.split(r).join(""), x).replace(/(?<=\.[A-Za-z0-9]+):\d+(?::\d+)?/g, "").replace(/\s+/g, " ").trim();
  const lines = stripAnsi(out).split("\n").map(norm).filter(Boolean).sort();
  return lines.length ? `exit-coded:${cmd.trim()}:${createHash("sha256").update(lines.join("\n")).digest("hex")}` : null;
}
export interface ClassifyInput { kind: "test" | "static"; ok: boolean; cut?: boolean; missing?: boolean; out: string; path?: string; runner?: "go"; exitCoded?: boolean /* FC-FULL-SUITE-EXIT-CODED-SCRIPT: the command is a plain script (isExitCodedScript), decided by exit code like a static check */; streams?: { stdout: string; stderr: string } /* out apart: read only when out gives no count */ }
export interface Classified { result: "pass" | "fail" | "not_run"; n?: number; reason?: string; count?: string }
/** A suite that discovered nothing: a parsed 0-test count with no skip, pending or todo wording left once explicit zero counts are removed. Skipped tests are not empty discovery (a change that skips the whole suite must never read as "nothing to run"). */
/** A go test -json line that only says a package has no test files: its "[no test files]" output event, or its package-level skip event (no "Test" key). */
const GO_PKG_NO_TESTS = /^\{(?![^\n]*"Test":)[^\n]*"Action":"(?:skip|output)","Package":"[^"]*"(?:,"Output":"\?\s*\\t[^"]*\\t\[no test files\]\\n")?(?:,"Elapsed":[\d.]+)?\}$|^\?\s+\S+\s+\[no test files\]$/;
const emptySubsuiteNaOnCr = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_EMPTY_SUBSUITE_NA"] ?? "").trim());
export function emptyDiscovery(cls: Classified, out: string): boolean {
  if (cls.result !== "not_run" || cls.n !== 0 || !/\bran 0 tests\b/.test(cls.reason ?? "")) return false;
  const text = emptySubsuiteNaOnCr() ? stripAnsi(out).split("\n").filter((l) => !GO_PKG_NO_TESTS.test(l)).join("\n") : out; // EMPTY-SUBSUITE-NA: go test -json marks a package with no test files with a package-level "skip" event, which is not a skipped test
  return !/skip|pending|todo/i.test(stripAnsi(text).replace(/\b0 (?:skipped|pending|todo)\b|\b(?:skipped|pending|todo)\W{1,3}0\b/gi, ""));
}
export const SUITE_FIX_SKIP_NOTE = "fix round skipped: only full-suite failures remained while the change's own targeted tests passed, so those failures are NOT PROVEN unrelated to the change (LOKI_E10_SUITE_FIX_SKIP=0 runs the round)";
/** G5: the failing ids Loki measured as NEW on head, as "check::id" (a failing check with no ids counts once as "check"). Not new: a check verify recorded red
 *  on base (pre_red_checks, base_red_checks), an id it recorded red on base (pre_red), and a harness-owned failure; each held-out failure counts once.
 *  `suiteOnly` keeps only the full-suite checks. Fix-loop progress is this set shrinking; the suite-skip note holds a run only when the suite view is non-empty. */
export function newFailingIds(d: Record<string, unknown> | undefined, suiteOnly = false): Set<string> {
  const list = (k: string): string[] => (Array.isArray(d?.[k]) ? (d![k] as unknown[]).map(String) : []);
  const checks = Array.isArray(d?.checks) ? (d!.checks as Record<string, unknown>[]) : [], pre = new Set([...list("pre_red_checks"), ...list("base_red_checks")]), preIds = new Set(list("pre_red")), out = new Set<string>();
  for (const c of checks) {
    const name = String(c?.name ?? "");
    if (c?.result !== "fail" || pre.has(name) || c?.owner === "harness" || (suiteOnly && !name.startsWith("full suite"))) continue;
    const ids = Array.isArray(c.ids) ? (c.ids as unknown[]).map(String) : [], fresh = ids.filter((i) => !preIds.has(i));
    if (ids.length) for (const i of fresh) out.add(`${name}::${i}`); else out.add(name);
  }
  const held = Number(d?.holdout_failed) > 0 ? Number(d!.holdout_failed) : 0;
  if (!suiteOnly) for (let k = 0; k < held; k++) out.add(`holdout#${k + 1}`);
  return out;
}
/** G5: the suite-skip note (SUITE_FIX_SKIP_NOTE) holds a run only when the skipped full-suite red contains at least one NEW failing id. A suite red only on
 *  ids recorded red on base had nothing new to fix, so the skip was right and must not hold the label (oc63960). */
export const suiteSkipHolds = (d: Record<string, unknown> | undefined): boolean => newFailingIds(d, true).size > 0;
/** G5 LINE-FALLBACK: a test file the change edited or added never ends not_run because the runner's summary could not be parsed. The verdict then comes from
 *  the exit code plus per-test result lines that NAME THIS FILE (summary-parse review of 08952e0e1: a bare check mark, "ok 1" or "--- PASS:" from any program
 *  about any file passed a test that never ran): pytest "<file>::name PASSED" / "FAILED <file>::name", vitest/jest/mocha file lines with a check or cross mark
 *  or a PASS/FAIL header naming the file. TAP "ok N" / "not ok N" count only for a node runner (node --test prints them for the one file it ran). Output that
 *  says no tests ran ("no tests", "0 tests", "collected 0") keeps not_run. A FAIL line fails it, even under exit 0; exit 0 with at least one PASS line and no
 *  FAIL line passes it with n = the PASS lines; nothing recognisable keeps it not_run. Go never takes this path (its own parse decides). The receipt says so
 *  through `count`. */
export const LINE_FALLBACK_COUNT = "measured from the exit code and per-test pass and fail lines (the runner's summary could not be parsed)";
const NO_TESTS_LINE = /\bno tests?\b|\b0 tests?\b|\bcollected 0\b|\bno test files?\b/i;
// The path a per-test line names: pytest "<path>::name PASSED" / "PASSED <path>::name" (and FAILED/ERROR), vitest/jest/mocha "<mark> <path> (..)" and
// "PASS <path>" / "FAIL <path>" headers.
const PASS_PATH = [/^\s*(\S+?)::\S+\s+PASSED\b/, /^\s*PASSED\s+(\S+?)::/, /^\s*(?:\u2713|\u2714|\u221a|PASS)\s+(\S+)/];
const FAIL_PATH = [/^\s*(\S+?)::\S+\s+(?:FAILED|ERROR)\b/, /^\s*(?:FAILED|ERROR)\s+(\S+?)::/, /^\s*(?:\u2715|\u2717|\u00d7|FAIL)\s+(\S+)/];
const pathOf = (line: string, res: RegExp[]): string | null => { for (const r of res) { const m = r.exec(line); if (m?.[1]) return m[1].replace(/[:,]+$/, ""); } return null; };
export function lineVerdict(out: string, ok: boolean, file: string, runner: string): Classified | null {
  if (!file || runner === "go") return null;
  const text = stripAnsi(out), lines = text.split("\n");
  if (NO_TESTS_LINE.test(text)) return null;
  const named = lines.map((l) => ({ l, pass: pathOf(l, PASS_PATH), fail: pathOf(l, FAIL_PATH) })), base = file.split("/").pop()!;
  // summary-parse review (5875e7732): a different file whose name ends in the basename, or the same basename in another directory, never counts. A printed path
  // matches only as the whole repo-relative path, or a suffix of it that starts at a "/" (the cwd-relative form a package runner prints), or a longer path that
  // ends in "/<file>" (an absolute path). The basename alone counts only when the output prints no path with a "/" for any test.
  const anyDir = named.some((x) => (x.pass ?? x.fail ?? "").includes("/"));
  const same = (t: string | null): boolean => !!t && (t === file || (t.includes("/") && file.endsWith(`/${t}`)) || t.endsWith(`/${file}`) || (!anyDir && t === base));
  const tap = runner === "node", passes = named.filter((x) => same(x.pass) || (tap && /^ok \d+\b/.test(x.l))).length, fails = named.some((x) => same(x.fail) || (tap && /^not ok \d+\b/.test(x.l)));
  if (fails) return { result: "fail", count: LINE_FALLBACK_COUNT };
  return ok && passes > 0 ? { result: "pass", n: passes, count: LINE_FALLBACK_COUNT } : null;
}
/** True when rustup's error is all that ran: nothing on stdout, its "error:" line comes first, and no line is cargo's own report of a target that ran. A failing test can print rustup's words. */
const rustupSpokeAlone = (text: string, stdout = ""): boolean => { const l = text.split("\n").filter((x) => x.trim() && !/^(?:info|warning): /.test(x)); return !stdout.trim() && /^error: /.test(l[0] ?? "") && !l.some((x) => /^error: (?:(?:test|doctest|bench) failed|\d+ targets? failed)|^running \d+ tests?\b/.test(x)); };
/** One attempt of one check. static = lint/typecheck/scan (exit code decides, no count). test = a test runner: pass needs n>0. */
export function classifyCheck(i: ClassifyInput): Classified {
  if (i.missing) return { result: "not_run", reason: "tool not found on PATH" };
  if (i.cut) return { result: "not_run", reason: "timed out or aborted" };
  if (i.kind === "static") return { result: i.ok ? "pass" : "fail" };
  const text = stripAnsi(i.out);
  if (!i.ok && spawnFailedTool(text, 1) === "cargo" && rustupSpokeAlone(text, i.streams?.stdout)) return { result: "not_run", reason: `cargo could not be started${installHint("cargo", text)}` }; // rustup had no toolchain to start: the full suite names the command that fixes it and never reads as a failed test
  // Go: the count comes from text a test can forge, so it is never trusted. Exit 0 is never a pass from parsing; a failed run is a
  // fail only when the output shows real failure evidence, else unconfirmed. A parse problem never fails the code and never passes.
  if (i.runner === "go") { // chosen from the command, never from output text a test can print
    const j = goJson(text); // go test -json: a framed event stream
    if (i.ok) {
      if (!j || j.failed || !j.complete) return { result: "not_run", reason: GO_EXIT0_REASON }; // plain or -v output, a fail event under exit 0, or a torn stream: exit 0 alone is never a pass
      return j.passed > 0 ? { result: "pass", n: j.passed } : { result: "not_run", n: 0, reason: `${NO_TESTS_REASON} (ran 0 tests, empty or all skipped)` };
    }
    if (j) return j.failed ? { result: "fail" } : { result: "not_run", reason: UNCONFIRMED_REASON };
    // no usable -json stream (plain or -v output): exit 0 is never a pass from parsing; a failed run is a fail only with real failure evidence
    return FAIL_EVIDENCE.test(text) || GO_FAIL_EVIDENCE.test(text) ? { result: "fail" } : { result: "not_run", reason: UNCONFIRMED_REASON };
  }
  const n = testCount(i.out, i.path, i.ok) ?? (i.streams ? oneStreamCount(i.streams, i.path, i.ok) : null);
  if (i.exitCoded && n === null) return { result: i.ok ? "pass" : "fail", count: EXIT_CODED_COUNT }; // only when no runner summary parses (a wrapper that prints a real summary keeps its count); never carries n: not executed-test proof
  if (!i.ok && FAIL_EVIDENCE.test(text)) return { result: "fail", ...(n !== null ? { n } : {}) }; // L2: a failure is never downgraded by a zero count
  if (n === 0) return { result: "not_run", n: 0, reason: `${NO_TESTS_REASON} (ran 0 tests, empty or all skipped)` };
  if (!i.ok) return { result: "fail", ...(n !== null ? { n } : {}) };
  if (n === null) return { result: "not_run", reason: UNMEASURED_REASON };
  const own = summaryFailed(text); if (own > 0) return { result: "not_run", reason: `the runner counts ${own} failed and exits 0` }; // the output says a test failed: never a pass, whatever the exit code
  const jv: { failed: number; cached?: number } | null = javaSummary(text) ?? dotnetSummary(text); if (jv && jv.failed > 0) return { result: "fail", n }; // HV1-03b: exit 0 with a Java report that counts failures contradicts itself; never a pass
  return { result: "pass", n, ...(jv?.cached ? { count: `${jv.cached} of ${n} results came from the cache` } : {}) };
}
/** True when a check is Loki-executed proof: a pass with n>0. */
export const isExecutedProof = (c: { result?: unknown; n?: unknown }): boolean => c.result === "pass" && typeof c.n === "number" && c.n > 0;
/** Success-verdict gate: at least one executed check with n>0 and a pass. */
export const hasExecutedProof = (checks: ReadonlyArray<{ result?: unknown; n?: unknown }>): boolean => checks.some(isExecutedProof);

/** TEN-GATES-01 (FC-AGENT-PROOF): who authored the evidence behind a check. exogenous = lint/typecheck/static, scans, pre-existing suites, boot, probes;
 *  independent = a Wall file or the holdout; agent_authored = a runner on a path ADDED in the diff; llm_judge = council-style reviewers.
 *  Unknown names are exogenous (fail-closed toward the existing behaviour, same direction as proof-generator.py:286-292). Pure, no wiring. */
export type CheckProvenance = "exogenous" | "independent" | "agent_authored" | "llm_judge";
export interface ProvenanceCtx { addedFiles: readonly string[]; wallFiles: readonly string[]; holdout?: boolean; modifiedFiles?: readonly string[] } // modifiedFiles: pre-existing paths the run edited, deleted or renamed (TEN-GATES-17)
const LLM_JUDGES = new Set(["council", "xreview", "code_review", "devils_advocate", "magic_debate"]);
const NON_RUNNER = new Set(["lint", "typecheck", "holdout", "select-tests"]); // heads verify.ts emits that are not test runners
const normPath = (p: string): string => p.replace(/^(?:\.\/)+/, "");
export function checkProvenance(name: string, ctx: ProvenanceCtx): CheckProvenance {
  const head = name.split(":")[0]!;
  if (LLM_JUDGES.has(head)) return "llm_judge";
  if (head === "holdout") return "independent";
  if (!NON_RUNNER.has(head) && name.includes(":")) { // test checks are named `${runner}:${path}` (verify.ts testCheckName); any other head is a runner
    const p = normPath(name.slice(name.indexOf(":") + 1));
    if (ctx.wallFiles.some((w) => normPath(w) === p)) return "independent";
    if (ctx.addedFiles.some((a) => normPath(a) === p)) return "agent_authored";
    if (ctx.modifiedFiles?.some((m) => normPath(m) === p)) return "agent_authored"; // TEN-GATES-17: a pre-existing test the run edited is no longer the original proof (same direction as the A-119 edit rule)
  }
  return "exogenous";
}
/** True when some executed check (pass, n>0) is not backed solely by agent-authored or LLM-judge evidence. */
export const hasExogenousProof = (checks: ReadonlyArray<{ name?: string; result?: unknown; n?: unknown }>, ctx: ProvenanceCtx): boolean =>
  checks.some((c) => isExecutedProof(c) && ((p) => p !== "agent_authored" && p !== "llm_judge")(checkProvenance(c.name ?? "", ctx)));
/** FC-LEAN-VERIFIED-WITHOUT-CHANGED-SYMBOL: the extensions testmap.ts maps (JS/TS, Python, Go); verify and seal share it. */
export const CODE_FILE_EXT = /\.(?:[cm]?[jt]sx?|py|go)$/;
/** Source of the languages whose declarations no reader here splits in full. */
/** A file that holds code, in a language Loki can mark or not. */
export const holdsCode = (path: string): boolean => CODE_FILE_EXT.test(path) || OTHER_CODE_EXT.test(path) || /\.(?:sh|bash|zsh|vue|svelte|astro|sql|ps1|psm1|bat|cmd|fish|ksh|awk|coffee|pyx|ipynb|erb|ejs|hbs|jinja2?|j2|njk|twig|pug|liquid|cshtml|razor|jsp)$/i.test(path);
export const OTHER_CODE_EXT = /\.(?:rs|java|kts?|scala|groovy|cs|fs|vb|rb|php|swift|mm?|c|cc|cpp|cxx|h|hh|hpp|dart|exs?|erl|hs|clj[cs]?|lua|pl|pm|r|jl|zig|nim)$/i;
const DECL_RE = /\b(?:function\*?|def|class|fn|func|fun|type|interface|struct|enum|trait|object)\s+([A-Za-z_$][\w$]*)/g;
const VAR_DECL_RE = /^(?:export\s+(?:default\s+)?(?:declare\s+)?)?(?:const|let|var|val)\s+([A-Za-z_$][\w$]*)/; // only at column 0: an indented const/let/var is a local, not a changed symbol
const EXPORT_DECL_RE = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=(?!=)/; // a CommonJS module declares the name it hands out (declaredNames reads it the same way)
/** Drops comment text so a word in a comment is never a symbol or a test reference. Over-stripping only costs a false NOT PROVEN. */
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, " ").split("\n").map((l) => (/^\s*\*/.test(l) ? "" : l.replace(/\/\/.*$/, "").replace(/(^|\s)#.*$/, "$1"))).join("\n");
const TEXT_OR_COMMENT_GO = /`[^`]*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g; // a raw string has no escape
const TEXT_OR_COMMENT_PY = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g;
/** Reads one text or comment of a source: gives what stands in its place. `before` is the code before it, whitespace dropped at its end; `newLine`: a line ends between the two. */
type OnPiece = (piece: string, comment: boolean, before: string, newLine: boolean) => string;
const JS_STOP = /[`"'/{}]/g, JS_COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/y, JS_QUOTED = /"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'/y;
const JS_TEMPLATE = /(?:\\[\s\S]|\$(?!\{)|[^`\\$])*(?:`|\$\{|$)/y, JS_REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/y;
/** The code a slash follows when it opens a regular expression; after a name or a closing bracket it divides. */
const REGEX_AFTER = /(?:^|[(,=:[!&|?{;+*%~^-]|=>|\b(?:return|typeof|case|in|of|void|delete|throw|else|do|instanceof|await|yield))$/;
/** JavaScript and TypeScript: templates nest and a regular expression can hold a quote, so one expression cannot tell the comments. */
function jsPieces(src: string, on: OnPiece): string {
  const open: boolean[] = []; // the brackets still open: true for a template's `${`
  let out = "", at = 0, before = "", newLine = false;
  const code = (t: string): void => {
    out += t;
    const kept = t.trimEnd();
    newLine = kept ? t.slice(kept.length).includes("\n") : newLine || t.includes("\n");
    if (kept) before = (before + kept).slice(-40);
  };
  const take = (re: RegExp, from: number): string => {
    re.lastIndex = from;
    return re.exec(src)?.[0] ?? "";
  };
  const text = (t: string): void => {
    out += on(t, false, before, newLine);
    before = '"';
    newLine = false;
  };
  while (at < src.length) {
    JS_STOP.lastIndex = at;
    const stop = JS_STOP.exec(src)?.index ?? src.length;
    code(src.slice(at, stop));
    at = stop;
    const c = src[at];
    if (c === undefined) break;
    const comment = c === "/" && src[at - 1] !== ":" ? take(JS_COMMENT, at) : ""; // "http://" outside quotes is text in markup
    const quoted = c === '"' || c === "'" ? take(JS_QUOTED, at) : c === "/" && !comment && REGEX_AFTER.test(before) ? take(JS_REGEX, at) : "";
    const template = c === "`" || (c === "}" && open.at(-1) === true) ? c + take(JS_TEMPLATE, at + 1) : "";
    if (c === "{") open.push(false);
    else if (c === "}") open.pop();
    if (template.length > 1 && template.endsWith("${")) open.push(true);
    if (comment) out += on(comment, true, before, newLine);
    else if (quoted || template) text(quoted || template);
    else code(c);
    if (template.endsWith("${")) before = "{";
    at += (comment || quoted || template || c).length;
  }
  return out;
}
function mapPieces(src: string, path: string, on: OnPiece): string {
  if (!/\.(?:py|go)$/.test(path)) return jsPieces(src, on);
  return src.replace(path.endsWith(".py") ? TEXT_OR_COMMENT_PY : TEXT_OR_COMMENT_GO, (m) => on(m, /^(?:#|\/\/|\/\*)/.test(m), "", false));
}
const blank = (t: string): string => t.replace(/[^\n]/g, " ");
/** A source with its comments blanked and every line kept in place, strings untouched ("http://a" is no comment): what decides whether a line holds code. */
export const blankComments = (src: string, path: string): string => mapPieces(src, path, (t, comment) => (comment ? blank(t) : t));
/** A source with its comments and the inside of its strings blanked and every character kept in place. The code inside a template or an f-string stays: it runs. */
export function codeText(src: string, path: string): string {
  const quoted = (t: string): string => (/^(["'`])[\s\S]*\1$/.test(t) && t.length > 1 ? `${t[0]}${blank(t.slice(1, -1))}${t.at(-1)}` : blank(t));
  if (!path.endsWith(".py")) return mapPieces(src, path, (t, comment) => (comment ? blank(t) : quoted(t)));
  return src.replace(TEXT_OR_COMMENT_PY, (t: string, at: number) => (t[0] === "#" ? blank(t) : /[fF][rR]?$/.test(src.slice(Math.max(0, at - 2), at)) ? blank(t).split("").map((c, i, all) => (inBraces(t, i) ? t[i]! : all[i] ?? c)).join("") : quoted(t)));
}
const inBraces = (t: string, i: number): boolean => { const open = t.lastIndexOf("{", i - 1), close = t.indexOf("}", i); return open > 0 && t[open - 1] !== "{" && close > 0 && !t.slice(open, i).includes("}") && !t.slice(open + 1, i).includes("{"); };
/** A comment the compiler, the runtime or a check acts on: changing one changes what is built, run or checked, so it is not a change of words. */
const DIRECTIVE = new RegExp([
  String.raw`^//(?:go:|export |line |/\s*<)|^/\*line |^#!`,
  String.raw`^(?://|/\*+)\s*(?:\+build\b|nolint\b|tslint:)|^/\*\s*(?:globals?|exported)\s`,
  String.raw`^#\s*(?:-\*-|noqa\b|(?:type|pragma|pylint|mypy|pyright|ruff|flake8|fmt|isort|cython|distutils|vim?)\s*:)|^#.*coding[:=]`,
  String.raw`^(?://|/\*+)[\s*]*(?:@(?:ts-|jsx|flow|vite-|jest-|vitest-)|[#@]\s*(?:__|source)|(?:eslint|prettier-ignore|biome-|oxlint|deno-|istanbul|webpack|turbopack)|(?:c8|v8)\s)`,
].join("|"));
/** What a source says to the machine: comments of words and blank lines gone, a text over several lines kept whole. In markup a "//" is a comment only where a statement or a list can end. */
function codeLinesOf(src: string, path: string): string {
  const markup = /\.[jt]sx$/.test(path), afterCode = (before: string, newLine: boolean): boolean => /(?:^|[;,{([])$/.test(before) || (newLine && before.endsWith("}"));
  const kept = mapPieces(src, path, (t, comment, before, newLine) => {
    if (!comment) return t.replace(/\n/g, "\u0000");
    return DIRECTIVE.test(t) || (markup && t.startsWith("//") && !afterCode(before, newLine)) ? t : blank(t);
  });
  return kept.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "").join("\n");
}
/** A file whose comments are read as code: the C part of a Go file that imports "C", the dependencies a Python script lists in its head. */
const COMMENTS_ARE_CODE = (src: string, path: string): boolean =>
  (path.endsWith(".go") && /^\s*(?:import\s+)?"C"\s*$/m.test(src)) || (path.endsWith(".py") && /^# \/\/\/ /m.test(src));
/** True when two versions of a file hold the same code, so they differ in comments of words and blank lines only. A docstring is code: the program can read it. */
export const sameCode = (before: string, after: string, path: string): boolean =>
  before === after || (!COMMENTS_ARE_CODE(before, path) && !COMMENTS_ARE_CODE(after, path) && codeLinesOf(before, path) === codeLinesOf(after, path));
const GO_METHOD_RE = /\bfunc\s*\([^)]*\)\s*([A-Za-z_]\w*)/g;
const METHOD_RE = /^\s*(?:(?:public|private|protected|static|async|export|override|final|abstract)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{\s*$/;
const NOT_A_NAME = new Set(["if", "for", "while", "switch", "catch", "function", "return", "else", "with", "constructor"]);
const declNames = (line: string): string[] => {
  const out: string[] = [];
  const code = stripComments(line);
  for (const re of [DECL_RE, GO_METHOD_RE]) for (const m of code.matchAll(re)) out.push(m[1]!);
  const v = VAR_DECL_RE.exec(code), ex = EXPORT_DECL_RE.exec(code); if (ex) out.push(ex[1]!);
  if (v) out.push(v[1]!);
  const m = METHOD_RE.exec(code);
  if (m) out.push(m[1]!);
  return out.filter((n) => !NOT_A_NAME.has(n));
};
/** Names a `git diff -U0` declares or modifies: declarations on added lines, plus the hunk's enclosing declaration (the @@ context) when the hunk removes code or declares nothing itself.
 *  A hunk that touches comments or blank lines only changes nothing a declaration does, so it credits none (#820): git's heading names the function above it, not what it changes.
 *  HONEST-VERIFIED: a removed line that is blank, comment-only, or re-added verbatim (a trailing-newline fix) removes no code, so it never credits the enclosing declaration; otherwise a test of the neighbouring function would hide an unexercised new one. */
export function changedSymbols(diffU0: string, readNew?: (path: string) => string | null): string[] {
  const out = new Set<string>();
  let ctx = "", added: string[] = [], removed: string[] = [], path = "", at = -1;
  const masked = new Map<string, string[]>(), lines = new Map<string, string[] | null>(), fileLines = (p: string): string[] | null => { if (!lines.has(p)) { let t: string | null = null; try { t = readNew?.(p) ?? null; } catch { t = null; } lines.set(p, t === null ? null : t.split("\n")); } return lines.get(p)!; };
  const flush = (): void => {
    const head = added.length > 0 && at >= 0 ? fileLines(path) : null; // the head file tells a line inside a longer comment, which the hunk alone does not
    const starred = (l: string): string => (/^\s*\*(?:\s|\/|$)/.test(l) && !path.endsWith(".py") ? "" : l), alone = (xs: string[]): string[] => blankComments(xs.map(starred).join("\n"), path).split("\n");
    const whole = head && added.every((l, i) => head[at + i] === l) ? (masked.get(path) ?? masked.set(path, blankComments(head.join("\n"), path).split("\n")).get(path)!) : null;
    const addedLines = whole ? whole.slice(at, at + added.length) : alone(added), removedLines = alone(removed);
    const was = new Set(removedLines.map((l) => l.trimEnd())), kept = new Set(addedLines.map((l) => l.trim()));
    const addedCode = addedLines.filter((l) => l.trim() !== "" && !was.has(l.trimEnd())), removedCode = removedLines.some((l) => l.trim() !== "" && !kept.has(l.trim()));
    const own = stripComments(addedCode.join("\n")).split("\n").flatMap(declNames);
    for (const n of own) out.add(n);
    if (removedCode || (own.length === 0 && addedCode.length > 0)) { const names = declNames(ctx); for (const n of names) out.add(n); if (names.length === 0 && (added.length > 0 || removed.length > 0) && readNew && enclosingDeclOn() && path && at >= 0) { const fl = fileLines(path); if (fl) for (const n of enclosingDecl(fl, at)) out.add(n); } } // ENCLOSING-DECL: git's @@ context is the last unindented line, so an edit inside an indented method (JS/TS has no built-in git driver) gets a template-literal or blank context and named nothing; the head file's enclosing declaration names it instead
    added = []; removed = [];
  };
  for (const line of diffU0.split("\n")) {
    if (line.startsWith("+++ ")) { flush(); path = line.startsWith("+++ b/") ? line.slice(6) : ""; at = -1; }
    else if (line.startsWith("@@")) { flush(); ctx = line.replace(/^@@[^@]*@@\s?/, ""); const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line); at = h ? Math.max(0, Number(h[1]) - 1) : -1; } // the hunk's first new line, or for a pure deletion (+c,0) the line before it
    else if (line.startsWith("+") && !line.startsWith("+++")) added.push(line.slice(1));
    else if (line.startsWith("-") && !line.startsWith("---")) removed.push(line.slice(1));
  }
  flush();
  return [...out];
}
const declaredIn = new Map<string, Set<string>>();
/** The names a source declares: its functions, classes, types, members and top-level values. A name it only uses, or writes in a comment or a text, is not one. */
export function declaredNames(path: string, src: string): Set<string> {
  const had = declaredIn.get(src);
  if (had) return had;
  const code = codeText(src, path), out = new Set(symbolSpans(path, src).map((x) => x.name.split(".").pop()!));
  for (const m of code.matchAll(DECL_RE)) out.add(m[1]!);
  for (const re of [/\bfunc\s+\([^)]*\)\s*(\w+)/g, /^(?:export\s+(?:default\s+)?(?:declare\s+)?)?(?:const|let|var|val)\s+([A-Za-z_$][\w$]*)/gm, /^[ \t]*(?:(?:async|static|get|set|public|private|protected|readonly)\s+)*([A-Za-z_$][\w$]*)\s*(?:\([^()\n]*\)\s*(?::[^{=\n]+)?\{|:\s*(?:async\s+)?(?:function\b|\([^()\n]*\)\s*=>))/gm, /\bexports\.([\w$]+)\s*=/g, ...(path.endsWith(".py") ? [/^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)/gm] : [])]) for (const m of code.matchAll(re)) out.add(m[1]!);
  for (const m of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) for (const x of m[1]!.split(",")) { const n = x.trim().split(/\s+as\s+/).pop(); if (n) out.add(n); }
  if (declaredIn.size > 200) declaredIn.clear();
  declaredIn.set(src, out);
  return out;
}
export const declaresName = (path: string, src: string, name: string): boolean => declaredNames(path, src).has(name);
/** PROOF-TEST-SIDE: the code files in which the diff declares or modifies no symbol: changedSymbols on each file's own `git diff -U0` (path -> its diff, null when that
 *  diff could not be read, which counts as no symbol). Each diff holds one file, so its `+++` line is rewritten to the key before changedSymbols reads it: git ends that path
 *  with a tab when it has a space and C-quotes it when it has a non-ASCII byte, and either way the head file was never read for the enclosing declaration (seal.ts proofSupport). */
export function inertCodeFiles(diffs: ReadonlyMap<string, string | null>, readNew?: (path: string) => string | null): Set<string> {
  return new Set([...diffs].filter(([f, d]) => d === null || changedSymbols(d.replace(/^\+\+\+ .*$/m, () => `+++ b/${f}`), readNew).length === 0).map(([f]) => f));
}
/** BASE-RED-SHAPE (LOKI_E10_BASE_RED_SHAPE, default on, =0 off): a red suite whose failing ids cannot be parsed is compared by the shape of its whole
 *  output instead: ANSI already stripped, trailing space and blank lines dropped, and only time-like tokens (durations, clock times, timestamps, hex
 *  addresses) normalized. Counts, names and messages stay, so a new failing test, a changed message or a new count gives a different shape. */
export const baseRedShapeOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_BASE_RED_SHAPE"] ?? "").trim());
/** The lines failureShape hashes (the one normalizer for an output with no parsed test id; verify's no-id base comparison reads the same lines). */
export function failureLines(out: string): string[] {
  return out.split("\n").map((l) => l.replace(/\s+$/, "").replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:._,]+Z?/g, "<ts>").replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, "<clock>").replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|secs|seconds|m|min)\b/g, "<t>").replace(/\b0x[0-9a-f]{4,}\b/gi, "<hex>")).filter((l) => l !== "");
}
/** EXOGENOUS-RED: the facts of one suite run that say whether a base run of it can be compared with a head run. `load_errors`: the first line per module that
 *  could not be found or loaded, at most 12 (a tree whose dependencies do not resolve fails tests the checkout passes: opencode's cli suite ran 123 tests with 84
 *  failures in the base tree against 408 with 8 in the checkout). `executed`: the tests the run executed (ran, or bun's own "Ran N tests" line). */
const LOAD_ERROR_RE = /Cannot find (?:package|module) ['"]|Could not resolve: ["']|preload not found|ModuleNotFoundError: |ERR_MODULE_NOT_FOUND/;
/** The module a load-error line names (its first quoted text; the whole line when it quotes nothing). */
export const loadErrorModule = (line: string): string => { const m = /['"]([^'"]+)['"]/.exec(line)?.[1] ?? line; return m.startsWith("/") ? m.split("/").filter(Boolean).slice(-2).join("/") : m; }; // an absolute path differs between the base tree, the checkout and a temp dir: its last two segments are the key
export function loadErrors(raw: string): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const l of stripAnsi(raw).split("\n").map((x) => x.trim())) {
    if (!LOAD_ERROR_RE.test(l) || seen.has(loadErrorModule(l))) continue;
    seen.add(loadErrorModule(l)); out.push(l.slice(0, 200)); if (out.length >= 12) break;
  }
  return out;
}
export const firstLoadError = (raw: string): string | null => loadErrors(raw)[0] ?? null;
/** UNRUNNABLE-CHECK (runner/repo_profile.ts unrunnableOnBothSides): what one run of a check says about whether it could run at all, read without knowing the
 *  tool. `lines`: its distinct error lines, with paths and numbers replaced so two runs of one tree give the same set whatever order a parallel runner prints
 *  in (at most 60; `more` when there were more, and then nothing is concluded). `start`: how many of them are a start failure, something missing before any
 *  test could run (an executable, a module, a command, a connection). `assertion`: one of them reads like a test that ran and failed. `passed`: the run reports
 *  a test that passed. `failed`: the failed count it prints, or null. closed-set-2 pw43305: two base runs of `npm test` print the same 4 lines (198 and 2
 *  "Executable doesn't exist", 2 reporter lines), 200 failed, none passed; their failureLines sets differ in about 298 lines each way. */
export interface StartFacts { lines: string[]; more?: true; start: number; assertion: boolean; passed: boolean; failed: number | null }
const ERRORISH_RE = /(?:^|[^A-Za-z])(?:[A-Za-z_.]*Error|error|ERROR|[A-Za-z_.]*Exception|FAILED|fatal|panic)(?::|\s)/;
const START_FAILURE_RE = /[Ee]xecutable (?:doesn't|does not) exist|[Ee]xecutable file not found|command not found|: not found(?:$|\s)|No such file or directory|is not installed|Cannot find (?:package|module)|ModuleNotFoundError|No module named|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|preload not found|Could not resolve|ECONNREFUSED|[Cc]onnection refused|could not connect to|cannot open shared object file|spawn \S+ ENOENT/;
/** A line that says something was missing before any test could run (an executable, a module, a command, a connection): UNSTARTED and UNRUNNABLE-CHECK read the same list. */
export const isStartFailure = (line: string): boolean => START_FAILURE_RE.test(line);
const ASSERTION_RE = /assert|\bexpect(?:ed|ation)?\b|\btoBe|\btoEqual|\bshould (?:be|equal|have|not)\b|\bnot equal\b|!=|mismatch/i;
const PASSED_RE = /(?:^|[^\d.])[1-9]\d* (?:passed|passing|pass)\b|^ok\s+\S|^# pass [1-9]/m;
export function startFacts(raw: string): StartFacts {
  const out = stripAnsi(raw), seen = new Set<string>(); let more = false;
  for (const l0 of out.split("\n")) {
    const l = l0.trim(); if (l === "" || !(ERRORISH_RE.test(l) || START_FAILURE_RE.test(l))) continue;
    const n = l.replace(/(?:[A-Za-z]:)?(?:[\w.@+~-]*[/\\]){2,}[\w.@+~-]*/g, "<path>").replace(/\d+/g, "N").slice(0, 240);
    if (seen.size >= 60 && !seen.has(n)) { more = true; continue; }
    seen.add(n);
  }
  const lines = [...seen].sort(), fm = [...out.matchAll(/(?:^|[^\d.])(\d+) (?:failed|failing|failures?)\b/g)].pop();
  return { lines, ...(more ? { more: true as const } : {}), start: lines.filter((x) => START_FAILURE_RE.test(x)).length, assertion: lines.some((x) => !START_FAILURE_RE.test(x) && ASSERTION_RE.test(x)), passed: PASSED_RE.test(out), failed: fm ? +fm[1]! : null };
}
export function suiteFacts(out: string): { executed?: number; load_errors?: string[]; start?: StartFacts } {
  const bun = /^Ran (\d+) tests? across \d+ files?\./m.exec(stripAnsi(out)); // bun's own total: ran() reads no count from bun output
  const n = ran(out) ?? (bun ? +bun[1]! : null), le = loadErrors(out);
  return {
    ...(typeof n === "number" ? { executed: n } : {}),
    ...(le.length ? { load_errors: le } : {}),
    start: startFacts(out),
  };
}
export function failureShape(out: string): string {
  return createHash("sha256").update(failureLines(out).join("\n")).digest("hex");
}
/** ENCLOSING-DECL knob: LOKI_E10_ENCLOSING_DECL (default on, =0 opts out) turns the head-file fallback in changedSymbols off. */
export const enclosingDeclOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_ENCLOSING_DECL"] ?? "").trim());
/** ENCLOSING-DECL: the names declared by the nearest line above `at` (0-based, in the new file) that is less indented than the code at `at` and
 *  declares something (a method, function, class, def, fn...). Lines indented at or beyond the current level are skipped; a less-indented line
 *  that declares nothing (an if or a loop) lowers the level and the walk continues. [] at column 0 or when nothing encloses the line. */
export function enclosingDecl(lines: readonly string[], at: number): string[] {
  const indent = (l: string): number => /^[ \t]*/.exec(l)![0].replace(/\t/g, "    ").length;
  let i = Math.min(at, lines.length - 1);
  while (i >= 0 && lines[i]!.trim() === "") i--;
  if (i < 0) return [];
  let level = indent(lines[i]!);
  for (let j = i - 1; j >= 0 && level > 0; j--) {
    const l = lines[j]!; if (l.trim() === "" || indent(l) >= level) continue;
    const names = declNames(l); if (names.length > 0) return names;
    level = indent(l);
  }
  return [];
}
/** Go methods that satisfy a standard interface and are called by the library, rarely by name in a test: Error/String/GoString/Format always; Unwrap/Is/As only
 *  on a type that also has Error (an error type); Len/Less/Swap only on a type that has all three (sort.Interface); Push/Pop only on a sort.Interface type
 *  (heap.Interface). An exported Push or Is on any other type is ordinary API and is owed a test. `methods` is the receiver type's method names in the file. */
const GO_SORT = ["Len", "Less", "Swap"];
function goInterfaceMethod(name: string, methods: ReadonlySet<string>): boolean {
  if (["Error", "String", "GoString", "Format"].includes(name)) return true;
  if (["Unwrap", "Is", "As"].includes(name)) return methods.has("Error");
  const sorts = GO_SORT.every((m) => methods.has(m));
  return (GO_SORT.includes(name) || name === "Push" || name === "Pop") && sorts && (GO_SORT.includes(name) || (methods.has("Push") && methods.has("Pop")));
}
/** HONEST-VERIFIED-2: languages whose added public functions are tracked (the cap and its claim cover exactly these). */
export const API_FILE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs)$/;
// Not API: generated code, type declarations, and test support code that lives outside *_test/test_* files.
const GENERATED_PATH = /(?:\.pb\.go|_pb2(?:_grpc)?\.pyi?|\.pb\.[cm]?[jt]s|[._-]gen(?:erated)?\.\w+|\.d\.[cm]?ts)$/;
export const TEST_SUPPORT_PATH = /(^|\/)(?:tests?|__tests__|spec|testutils?|testhelpers?|test_?helpers?|testing|testdata|fixtures?|mocks?)\/|(^|\/)conftest\.py$/;
const GENERATED_HEADER = /^\s*(?:\/\/|#)\s*Code generated .* DO NOT EDIT\.?\s*$|@generated\b/m;
/** True when `path` holds no public API a test is owed: a test file, test support code, a generated file or a type declaration file. */
export const notApiFile = (path: string, src = ""): boolean => !API_FILE_EXT.test(path) || isTestFile(path) || TEST_SUPPORT_PATH.test(path) || isGeneratedSource(path, src);
/** True when the path names generated code (protobuf, *.gen.*, .d.ts) or the first 2000 bytes carry a generated-file marker. */
export const isGeneratedSource = (path: string, src = ""): boolean => GENERATED_PATH.test(path) || GENERATED_HEADER.test(src.slice(0, 2000));
const tsExportList = (src: string): Set<string> => new Set([...src.matchAll(/^\s*export\s*\{([^}]*)\}/gm)].flatMap((m) => m[1]!.split(",").map((x) => x.trim().split(/\s+as\s+/)[0]!.trim()).filter(Boolean)).concat([...src.matchAll(/^\s*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/gm)].map((m) => m[1]!)));
/** HONEST-VERIFIED-2: the public functions `head` defines that `base` (the file at the run base, "" for a new file) does not, by qualified name, so a signature-only edit or a moved body is not "added". Spans come from util/context_pack.ts symbolSpans (Python nesting read from the whole file, not from a diff hunk). Public: Python names with no leading underscore on the function or its class (a function nested in a function is private); Go exported funcs, `var X = func`, and exported methods on exported types (standard interface methods excluded); Rust `pub fn`; TS/JS functions and arrow consts that are exported (`export function`, `export const`, `export { f }`), and non-private methods of exported classes. */
export function addedPublicFunctions(path: string, head: string, base: string): string[] {
  if (notApiFile(path, head)) return [];
  const lang = langOf(path); if (lang !== "py" && lang !== "go" && lang !== "rs" && lang !== "ts") return [];
  const spans = symbolSpans(path, head), had = new Set(symbolSpans(path, base).map((x) => x.name)), byName = new Map(spans.map((x) => [x.name, x]));
  const lines = head.split("\n"), exported = lang === "ts" ? tsExportList(head) : new Set<string>(), out = new Set<string>();
  const declOf = (start: number): string => lines.slice(start - 1, start + 4).find((l) => !/^\s*@/.test(l)) ?? "";
  for (const sp of spans) {
    if (sp.container || had.has(sp.name)) continue;
    const parts = sp.name.split("."), name = parts[parts.length - 1]!, parent = parts.length > 1 ? byName.get(parts.slice(0, -1).join(".")) : undefined, decl = declOf(sp.start);
    if (lang === "py") { if (/^\s*(?:async\s+)?def\s/.test(decl) && parts.every((x) => !x.startsWith("_"))) out.add(name); continue; }
    if (lang === "go") { const recv = parent?.name ?? (parts.length > 1 ? parts[parts.length - 2] : undefined); /* the span names a method Type.Method, so an unnamed receiver `func (Version) Major()` reads Version too */ if (/^func\b/.test(decl) && /^[A-Z]/.test(name) && (recv === undefined ? true : /^[A-Z]/.test(recv) && !goInterfaceMethod(name, new Set(spans.filter((x) => x.name.startsWith(`${recv}.`)).map((x) => x.name.slice(recv.length + 1)))))) out.add(name); continue; }
    if (lang === "rs") { if (/\bpub(?:\([^)]*\))?\s+(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s/.test(decl)) out.add(name); continue; }
    const arrowHead = /^\s*(?:export\s+)?(?:const|let|var)\s[^=]*=\s*(?:async\s*)?(?:<[^>]*>\s*)?\(\s*$/.test(decl) ? lines.slice(sp.start - 1, Math.min(sp.end, sp.start + 30)).join("\n") : ""; // a Prettier multi-line arrow `export const f = (\n  items,\n): number => {`
    const fnLike = /\bfunction\b|=>|^\s*(?:(?:public|static|async|override|readonly|get|set)\s+)*[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\s*\(/.test(decl) || /^[^]*?\)\s*(?::[^=]*?)?=>/.test(arrowHead);
    if (!fnLike || name === "constructor" || /^\s*(?:export\s+)?(?:declare\s|type\s)/.test(decl)) continue; // a type alias of a function type and an ambient `declare` have no body to test // a constructor is called as `new Class`, so the class name is the reference (seal checks classes through their methods)
    if (parent) { const cls = declOf(parent.start); if ((/^\s*export\s/.test(cls) || exported.has(parent.name)) && !/^\s*(?:private|protected)\b|#/.test(decl)) out.add(name); }
    else if (/^\s*export\s/.test(decl) || exported.has(name)) out.add(name);
  }
  if (lang === "go") { const vars = (src: string): Set<string> => new Set([...src.matchAll(/^var\s+([A-Z]\w*)\s*=\s*func\b/gm)].map((m) => m[1]!)); const was = vars(base); for (const v of vars(head)) if (!was.has(v)) out.add(v); }
  return [...out];
}
/** Source text with comments AND string literals blanked, so a name inside a string ("intersects" in a message) is never a reference. */
const codeOnly = (src: string): string => stripComments(src.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""'));
const refRe = (sym: string): RegExp => new RegExp(`(?<![\\w$])${escapeRegex(sym)}(?![\\w$])`);
const IDENT = /[\w$]+/g, PLAIN_IDENT = /^[\w$]+$/;
/** Every whole-word identifier in one source (comments and strings stripped; `keepStrings` keeps the strings, so an import path like "./ops" names its module): a symbol is referenced exactly when it is in this set. Built once per source, never per symbol. */
export const identifierSet = (src: string, keepStrings = false): Set<string> => new Set((keepStrings ? stripComments(src) : codeOnly(src)).match(IDENT) ?? []);
/** How often each word of a source stands in it, its strings kept and its comments left out. */
export const wordCounts = (src: string): Map<string, number> => { const n = new Map<string, number>(); for (const w of stripComments(src).match(/[\p{L}\p{N}_$]+/gu) ?? []) n.set(w, (n.get(w) ?? 0) + 1); return n; };
/** Every symbol that no source references as a whole word in code (comments and strings stripped). One pass over each source, then set lookups. */
export function unreferenced(symbols: readonly string[], sources: readonly string[]): string[] {
  const sets = sources.map((x) => identifierSet(x)), plain = symbols.filter((x) => !PLAIN_IDENT.test(x)), code = plain.length ? sources.map(codeOnly) : [];
  return symbols.filter((sym) => (PLAIN_IDENT.test(sym) ? !sets.some((st) => st.has(sym)) : !code.some((src) => refRe(sym).test(src))));
}
/** Symbols that no test source references as a whole word; every symbol when none is referenced, or when the diff declared none (then "(no declared symbol)"). Empty means some passing test source mentions a changed symbol. */
export function symbolGap(symbols: readonly string[], testSources: readonly string[]): string[] {
  if (symbols.length === 0) return ["(no declared symbol)"];
  return unreferenced(symbols, testSources).length === symbols.length ? [...symbols] : [];
}
/** The files among `candidates` (untouched sources, at HEAD) that call a function `changed` defines: the callers that link a test to a changed file through code the run did not edit
 *  (a test calls Invoice.tax_cents in invoice.py, which calls the changed tax.py's invoice_tax_cents, which calls the added line_tax_cents). */
export function callerFiles(changed: readonly { path: string; src: string }[], candidates: readonly { path: string; src: string }[]): { path: string; src: string }[] {
  const names = new Set(changed.flatMap((f) => symbolSpans(f.path, f.src).filter((x) => !x.container).map((x) => x.name.split(".").pop()!)));
  if (names.size === 0) return [];
  return candidates.filter((f) => { for (const n of calledNames(codeOnly(f.src))) if (names.has(n)) return true; return false; });
}
/** Names invoked in already-stripped code: `f(` or `.f(` (whole word before the parenthesis). */
const CALL = /(?<![\w$])([\w$]+)\s*\(/g;
const calledNames = (code: string): Set<string> => new Set([...code.matchAll(CALL)].map((m) => m[1]!));
/** The module a source file is imported as: its basename, or its directory for an index/__init__/mod/lib file (Go: its directory, the package). */
export const moduleToken = (path: string): string => { const parts = path.split("/"), base = (parts.pop() ?? "").replace(/\.[^.]+$/, ""); return path.endsWith(".go") || /^(?:index|__init__|mod|lib|main)$/.test(base) ? (parts.pop() ?? base) : base; };
/** Indirect coverage: starting from the functions a test references, every function a covered function calls (in `files`: the changed files and their untouched callers from callerFiles, at HEAD) is covered too, so a helper split out of an API a test calls is not reported. Returns the names of `unexercised` that stay uncovered.
 *  `seed(name, path)` says whether a test references that function of that file; one pass over each file, then a worklist over name-to-callee sets (linear in the code, no per-pair regex). */
export function exercisedViaCallers(unexercised: readonly string[], seed: (name: string, path: string) => boolean, files: readonly { path: string; src: string }[]): string[] {
  const byName = new Map<string, Set<string>[]>(), seeds: string[] = [];
  for (const f of files) {
    const code = codeOnly(f.src), lines = code.split("\n");
    for (const x of symbolSpans(f.path, f.src)) {
      if (x.container) continue;
      const name = x.name.split(".").pop()!, called = calledNames(lines.slice(x.start, x.end).join("\n"));
      (byName.get(name) ?? byName.set(name, []).get(name)!).push(called);
      if (seed(name, f.path)) seeds.push(name);
    }
  }
  const covered = new Set<string>(seeds), work = [...covered];
  for (let n = work.pop(); n !== undefined; n = work.pop()) for (const called of byName.get(n) ?? []) for (const c of called) if (byName.has(c) && !covered.has(c)) { covered.add(c); work.push(c); }
  return unexercised.filter((f) => !covered.has(f));
}
/** PROOF-REACH (LOKI_E10_PROOF_REACH, default on, =0/off/false/no opts out): a base-red, head-green test of the change also counts as its proof when it reaches a changed symbol through the changed module. */
export const proofReachOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_REACH"] ?? "").trim());
/** PROOF-GO-PKG (LOKI_E10_PROOF_GO_PKG, default on, =0/off/false/no opts out): a Go test file compiles into the package of its directory, so it reaches a changed .go file
 *  in that same directory without importing it, and a method there (a top-level `func (r T) M` in Go) is an entry point the test can name. cal300: in 9 of the 25 merged
 *  fixes held with "test fails without the fix: yes", the relevance reader dropped a same-package Go test; this rule follows such a test into the changed file only. */
export const proofGoPkgOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_GO_PKG"] ?? "").trim());
/** PROOF-REACH: whether a test reaches one of `targets` (changed symbols the base already has) through calls inside the changed files `files` (non-test code, at the head).
 *  Nodes are every span of every file, classes included (a class span covers its methods, so a call that builds the class reaches them); a node's callees are calledNames over
 *  the code-only text of its span. Seeds are the top-level functions and classes of a file whose module the test imports, that the test names in code, and that the base
 *  already has (`onBase`): an entry point the change invented proves nothing, since a test fails on the base for want of it whatever the change does. Reached is the seeds'
 *  call closure plus every callee name of a covered node. Untouched callers are not followed in this version (callerFiles with the pub-gap bounds is the follow-up). */
export function reachesChanged(targets: readonly string[], testSrc: string, files: readonly { path: string; src: string }[], onBase: ReadonlySet<string>, testPath?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (targets.length === 0 || files.length === 0) return false;
  const named = identifierSet(testSrc), imported = identifierSet(testSrc, true), byName = new Map<string, Set<string>[]>(), seeds: string[] = [], callable = new Set(files.flatMap((f) => { const ls = f.src.split("\n"); return symbolSpans(f.path, f.src).filter((x) => { const t = ls.slice(x.start - 1, x.end).join("\n"); return !/^\s*(?:export\s+|pub\s+)*(?:const|let|var|static)\b/.test(t) || /=>|\bfunc(?:tion)?\b|\bfn\b/.test(t); }).map((x) => x.name.split(".").pop()!); }));
  const values = targets.filter((t) => !callable.has(t)); // a changed constant is read, never called
  const goDir = testPath !== undefined && testPath.endsWith(".go") && proofGoPkgOn(env) ? dirname(testPath) : null; // PROOF-GO-PKG: the test's own package directory
  for (const f of files) {
    const samePkg = goDir !== null && f.path.endsWith(".go") && dirname(f.path) === goDir, lines = f.src.split("\n"), viaImport = samePkg || imported.has(moduleToken(f.path));
    for (const x of symbolSpans(f.path, f.src)) {
      const name = x.name.split(".").pop()!, body = lines.slice(x.start - 1, x.end).join("\n"), reads = values.length ? identifierSet(body) : null, called = new Set([...calledNames(codeOnly(body)), ...values.filter((v) => reads!.has(v))]); // the whole span, header line included (a one-line `def make(n): return Box(n)` holds its body there; start is 1-based), stripped on its own so a multi-line string never shifts it
      (byName.get(name) ?? byName.set(name, []).get(name)!).push(called);
      if (viaImport && (!x.name.includes(".") || samePkg) && named.has(name) && onBase.has(name)) seeds.push(name); // a Go method is a top-level declaration of the package, not a member inside a class span
    }
  }
  const covered = new Set<string>(seeds), reached = new Set<string>(seeds), work = [...covered];
  for (let n = work.pop(); n !== undefined; n = work.pop()) for (const called of byName.get(n) ?? []) for (const c of called) { reached.add(c); if (byName.has(c) && !covered.has(c)) { covered.add(c); work.push(c); } }
  return targets.some((t) => reached.has(t));
}
/** TEN-GATES-14: per-gate legibility for `loki verify --explain`. exogenous/independent evidence is exogenous; agent_authored and llm_judge are agent-influenced; absent or unknown provenance is unrecorded, never exogenous. */
export interface ExplainGate { name: string; class: "exogenous" | "agent-influenced" | "unrecorded"; provenance: string | null; result: string; n: number | null; evidence: string }
export function explainGates(receiptPath: string): ExplainGate[] {
  let checks: Array<Record<string, unknown>> = [];
  try { const c = (JSON.parse(readFileSync(receiptPath, "utf8")) as { checks?: unknown }).checks; if (Array.isArray(c)) checks = c.filter((x): x is Record<string, unknown> => !!x && typeof x === "object"); } catch { /* unreadable: no gates */ }
  return checks.map((c) => {
    const p = typeof c.provenance === "string" ? c.provenance : null;
    return { name: String(c.name ?? ""), class: p === "exogenous" || p === "independent" ? "exogenous" : p === "agent_authored" || p === "llm_judge" ? "agent-influenced" : "unrecorded", provenance: p, result: String(c.result ?? "not_run"), n: typeof c.n === "number" ? c.n : null, evidence: String(c.cmd ?? "") };
  });
}
export const printable = (s: string): string => s.replace(UNSAFE_TERMINAL_CHARS_RE, "?"); // receipt text never drives the terminal
/** What the receipt verifier saw: set once it resolves a run receipt and prints its verdict. */
export interface ExplainRec { runId?: string; receiptPath?: string; verdict?: string; reasons?: string[]; receiptSha256?: string | null; independent?: { k: number; of: number } | null; signingKid?: string | null; keyKid?: string | null; headSha?: string | null; receiptVerdict?: string | null; signedRunId?: string | null; signedSha?: string | null }
/** --explain lists each gate after the verdict; --json prints {run_id, run, verdict, exit_code, receipt_sha256, reasons, agent_independent:{k,of}, gates, signing_kid, key_kid, head_sha, receipt_verdict} on stdout (TEN-GATES-26; the last four are always the final keys, read from the parse the signature covers: the JWT header kid of a VERIFIED receipt, the --pubkey thumbprint, the receipt head_sha and verdict) with the human lines on stderr. Read-only: the exit code is the verifier's, unchanged; a TAMPERED receipt's gates are never listed. */
export async function withExplain(args: readonly string[], run: (args: readonly string[], rec: ExplainRec) => Promise<number>): Promise<number> {
  const explain = args.includes("--explain"), json = args.includes("--json");
  if (!explain && !json) return run(args, {});
  const mode = args.find((a) => /^--(export-dsse|seal-composite|sign-deploy|sign-provenance|url)(=|$)/.test(a)); // these print their own documents, not a receipt verdict
  if (mode) return (process.stderr.write(`loki verify: --explain and --json are not supported with ${mode.split("=")[0]}\n`), 2);
  const rec: ExplainRec = {}, w = process.stdout.write;
  if (json) process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  let code: number;
  try { code = await run(args.filter((a) => a !== "--explain" && a !== "--json"), rec); } finally { if (json) process.stdout.write = w; }
  if (!rec.receiptPath || !rec.verdict) return (process.stderr.write("loki verify: --explain and --json apply to a run receipt only; nothing explained\n"), code);
  const gates = rec.verdict === "TAMPERED" ? null : explainGates(rec.receiptPath);
  if (json) return (process.stdout.write(`${JSON.stringify({ run_id: rec.runId ?? null, run: rec.runId ?? null, verdict: rec.verdict, exit_code: code, receipt_sha256: rec.receiptSha256 ?? null, reasons: rec.reasons ?? [], agent_independent: rec.verdict === "TAMPERED" ? null : rec.independent ?? null, gates, signing_kid: rec.verdict === "TAMPERED" ? null : rec.signingKid ?? null, key_kid: rec.verdict === "TAMPERED" ? null : rec.keyKid ?? null, head_sha: rec.verdict === "TAMPERED" ? null : rec.headSha ?? null, receipt_verdict: rec.verdict === "TAMPERED" ? null : rec.receiptVerdict ?? null, signed_run_id: rec.verdict === "TAMPERED" ? null : rec.signedRunId ?? null, signed_sha256: rec.verdict === "TAMPERED" ? null : rec.signedSha ?? null })}\n`), code);
  if (!gates) return (process.stdout.write("explain: receipt TAMPERED; its gates are untrusted and not listed\n"), code);
  process.stdout.write(`explain: ${gates.length} gate${gates.length === 1 ? "" : "s"} (exogenous: evidence the agent could not shape; agent-influenced: agent-authored test or LLM judge; unrecorded: no provenance)\n`);
  for (const g of gates) process.stdout.write(`  gate ${printable(g.name)}: ${g.class} (provenance ${g.provenance === null ? "not recorded" : printable(g.provenance)}), result ${printable(g.result)}, n ${g.n ?? "-"}, evidence: ${printable(g.evidence) || "-"}\n`);
  return code;
}

// RISKTIER: classify risk on the ARTIFACT (the actual diff), never the prompt, and map the tier to a verification plan.
// The bash `loki review --risk` scorer (autonomy/lib/review_risk.py) stays a separate 0-100 advisory view.
export type RiskTier = "low" | "medium" | "high";
export interface DiffFile { path: string; added: number; deleted: number; status?: "added" | "modified" | "deleted"; addedText?: string /* the added lines, one per line, as the patch gave them */; removedText?: string; text?: "read" | "unread" /* set by diffFiles and diffFilesFromPatch: unread = the file changed and its lines could not be read (binary, unreadable) */; addedAt?: number[] /* line number in the new file of each addedText line */; removedAt?: number[] /* where each removedText line sat, as a line number in the new file */; deps?: boolean /* set by diffFiles for a dependency manifest whose dependency set changed */; critical?: string /* set by diffFiles: the repo-derived rule (CODEOWNERS, .loki/config.json critical_paths, or an added publish/push/signing/credential line) that makes this file critical */ }
export interface RiskOverride { from: RiskTier; to: RiskTier; reason: string }
export interface RiskAssessment {
  version: 1; tier: RiskTier; computed: RiskTier; reasons: string[];
  stats: { files: number; lines: number; sensitive: string[]; critical?: string[]; tests_modified: string[]; tests_deleted: string[]; api: string[] };
  checks_selected: string[]; checks_deferred: string[]; // deferred = planned for this tier but NOT run by the fast verify stage; never a pass
  override?: RiskOverride; override_ignored?: string; advisories?: string[]; summary: string;
  reading: "routine" | "look"; look: { path: string; line: number | null; why: string }[]; // routine: tier low and every changed file read line by line; look: a person should look at these places (at most three, each inside the change)
}

const SENSITIVE: [string, RegExp][] = [
  ["auth", /(^|\/)(auth|oauth|sso|session|login|permission|rbac|acl)[\w.-]*(\/|\.|$)/i],
  ["crypto", /(^|\/)(crypt|crypto|jwt|signing|keys?|secrets?|tokens?|credential|password)[\w.-]*(\/|\.|$)/i],
  ["payments", /(^|\/)(payments?|billing|checkout|stripe|invoice)[\w.-]*(\/|\.|$)/i],
  ["migration", /(^|\/)(migrations?|alembic)\/|\.sql$/i],
  ["ci", /(^|\/)(\.github\/(workflows|actions)|\.gitlab-ci\.yml|\.circleci|Jenkinsfile|azure-pipelines)/i],
  ["lockfile", /(^|\/)(package-lock\.json|pnpm-lock\.yaml|bun\.lockb?|go\.sum|[\w-]+\.lock)$/],
  ["infra", /(^|\/)(Dockerfile[\w.-]*|docker-compose[\w.-]*\.ya?ml|terraform|helm|k8s|kubernetes|infra|deploy)(\/|\.|$)|\.tf$/i],
  ["env", /(^|\/)\.env[\w.]*$/],
];
const API: RegExp = /(^|\/)(openapi|swagger)[\w.-]*\.(ya?ml|json)$|\.proto$|\.d\.ts$|(^|\/)(api|routes|public)\/|(^|\/)index\.(ts|js|py)$/i;
const TEST_CFG = /(^|\/)(conftest\.py|\.?pytest\.(ini|toml)|tox\.ini|jest\.config\.[\w.]+|vitest\.config\.[\w.]+)$/;
const RANK: Record<RiskTier, number> = { low: 0, medium: 1, high: 2 };
const FILES_MEDIUM = 4, FILES_HIGH = 15, LINES_MEDIUM = 100, LINES_HIGH = 500;

// Fast verify always runs targeted tests and lint of changed files; anything else in `selected` is required depth.
const RAN_ALWAYS = ["targeted tests", "lint of changed files"];
export const REVIEWER_ITEM = "one reviewer";
const PLAN: Record<RiskTier, { selected: string[] }> = {
  low: { selected: [...RAN_ALWAYS] },
  medium: { selected: [...RAN_ALWAYS, "full test command", REVIEWER_ITEM] },
  high: { selected: [...RAN_ALWAYS, "full test command", "full suite", REVIEWER_ITEM, "security scan"] }, // L003: the one pre-seal review (seal xreview); the post-PR council is gone
};
const LOW_SKIPPED = ["full test command", "reviewer", "security scan"]; // low skips these by design; they are listed so the record never implies they ran
const deferredOf = (tier: RiskTier, selected: string[], executed: string[]): string[] => (tier === "low" ? LOW_SKIPPED : selected).filter((c) => !RAN_ALWAYS.includes(c) && !executed.includes(c));

function summaryOf(a: Pick<RiskAssessment, "tier" | "computed" | "reasons" | "override" | "checks_deferred">): string {
  const why = a.tier === a.computed ? a.reasons.slice(0, 2).join("; ") : `computed ${a.computed}; override ${a.override?.from} to ${a.override?.to}: ${a.override?.reason}`;
  const def = a.checks_deferred;
  return `risk: ${a.tier} (${why}), ${def.length ? def.join(", ") : "no deeper checks"} not run`;
}

export const DEEP_ITEMS = ["full suite", "app boot", "security scan"] as const;
export const NOT_SELECTED = "not selected by risk tier: ";
export const SECURITY_SCAN = "security scan";
/** FC-SEAL-NA-AS-UNPROVEN: the deep checks a receipt lists as NOT PROVEN (the tier wanted them and they did not run) versus "not selected by risk tier" (the tier never asked). No usable risk record keeps every item NOT PROVEN (fail-safe); a full suite that verify executed is dropped. */
export function deepGaps(risk: unknown, verifyChecks: { name?: unknown; result?: unknown }[], deepChecks: { name?: unknown; result?: unknown }[] = [], reviewRan = false): { notProven: string[]; notSelected: string[] } {
  const r = risk as { tier?: unknown; checks_selected?: unknown; checks_deferred?: unknown } | null | undefined, arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const ok = !!r && (r.tier === "low" || r.tier === "medium" || r.tier === "high") && Array.isArray(r.checks_selected) && Array.isArray(r.checks_deferred);
  const executed = (cs: { name?: unknown; result?: unknown }[], i: string): boolean => cs.some((c) => String(c.name).startsWith(i) && (c.result === "pass" || c.result === "fail"));
  const sel = ok ? arr(r?.checks_selected) : [], fullRan = executed(verifyChecks, "full suite") || (sel.includes("full test command") && !arr(r?.checks_deferred).includes("full test command"));
  const verifyRan = (i: string): boolean => i === SECURITY_SCAN && verifyChecks.some((c) => c.name === i && (c.result === "pass" || c.result === "fail")); // PR-FIRST-4: verify runs the high tier's security scan before seal; only an exact-name executed check credits it, a not_run never does
  const items = DEEP_ITEMS.filter((i) => !(i === "full suite" ? fullRan : false) && !executed(deepChecks, i) && !verifyRan(i));
  if (!ok) return { notProven: [...items], notSelected: [] };
  const low = r?.tier === "low", gap = (i: string): boolean => !low && (i === "full suite" ? sel.includes("full test command") || sel.includes("full suite") : sel.includes(i));
  const notProven = items.filter(gap), notSelected = items.filter((i) => !gap(i)).map((i) => NOT_SELECTED + i);
  const reviewed = reviewRan; // FC-MEDIUM-REVIEWER-UNCREDITED: "one reviewer" is credited only by seal's cross-review verdict that really ran; never by tier alone
  for (const d of arr(r?.checks_deferred).filter((x) => !(DEEP_ITEMS as readonly string[]).includes(x) && !(x === REVIEWER_ITEM && reviewed))) (low ? notSelected : notProven).push(low ? NOT_SELECTED + d : d);
  return { notProven, notSelected };
}

/** Marks selected deeper checks that verify really executed (for example the full test command), then rebuilds deferred and summary. */
export function markExecuted(a: RiskAssessment, executed: string[]): RiskAssessment {
  const checks_deferred = deferredOf(a.tier, a.checks_selected, executed);
  return { ...a, checks_deferred, summary: summaryOf({ ...a, checks_deferred }) + (a.advisories?.length ? `; advisory: ${a.advisories.join(", ")}` : "") };
}

// A dependency manifest whose dependency set changed with no lockfile change beside it (same or ancestor dir) is a reason the risk reader gives; a changed dependency is itself high (see readLines).
const MANIFEST_LOCKS: [RegExp, RegExp][] = [
  [/(^|\/)package\.json$/, /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/],
  [/(^|\/)pyproject\.toml$/, /(^|\/)(poetry\.lock|uv\.lock|pdm\.lock|Pipfile\.lock)$/],
  [/(^|\/)go\.mod$/, /(^|\/)go\.sum$/],
];
const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const PKG_DEP_KEYS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const PYPROJECT_NONDEP = /^(name|version|description|readme|license|requires-python|python|authors|maintainers|keywords|classifiers|homepage|repository|documentation|packages|include|exclude)$/;

/** Pure: did the dependency set of this manifest change? package.json compares the four dependency maps (scripts-only edits are false); go.mod and pyproject.toml read the -U0 patch. Unparseable package.json counts as changed. */
export function manifestDepsChanged(path: string, oldText: string, newText: string, patch: string): boolean {
  if (/(^|\/)package\.json$/.test(path)) {
    try {
      const o = oldText.trim() ? JSON.parse(oldText) : {}, n = newText.trim() ? JSON.parse(newText) : {};
      return PKG_DEP_KEYS.some((k) => JSON.stringify(o?.[k] ?? {}) !== JSON.stringify(n?.[k] ?? {}));
    } catch { return true; }
  }
  const changed = patch.split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  if (/(^|\/)go\.mod$/.test(path)) return changed.some((l) => { const b = l.slice(1).trim(); return b !== "" && !b.startsWith("//") && !/^(module|go|toolchain)\b/.test(b); });
  return changed.some((l) => {
    const b = l.slice(1).trim();
    if (/^"[A-Za-z][\w.-]*(\[[\w,.-]+\])?\s*([<>=~!]|;|@|"\s*,?\s*$)/.test(b)) return true; // PEP 508 list entry
    const m = /^([A-Za-z][\w.-]*)\s*=\s*("[\^~<>=!*\d]|\{[^}]*version)/.exec(b); // poetry-style name = "^1.0"
    return !!m && !PYPROJECT_NONDEP.test(m[1]!);
  });
}

/** Pure: manifests with changed dependencies and no matching lockfile in the same or an ancestor directory of the diff. */
export function manifestsWithoutLock(files: DiffFile[]): string[] {
  return files.filter((f) => f.deps && f.status !== "deleted").flatMap((f) => {
    const pair = MANIFEST_LOCKS.find(([m]) => m.test(f.path)); if (!pair) return [];
    const d = dirOf(f.path);
    const locked = files.some((g) => pair[1].test(g.path) && (dirOf(g.path) === "" || d === dirOf(g.path) || d.startsWith(dirOf(g.path) + "/")));
    return locked ? [] : [f.path];
  });
}

// FC-CRITICAL-CLASS-GRADED-LOW: critical paths come from the repo itself (CODEOWNERS entries, .loki/config.json critical_paths) and from what the diff adds
// (a push, publish, signing or credential call), never from a list of one repo's paths. SENSITIVE above stays the generic name heuristic.
const SEM_RULES: [string, RegExp][] = [
  ["git push", /\bgit\s+(-\S+\s+)*push\b/],
  ["publish command", /\b(npm|pnpm|yarn|bun)\s+publish\b|\btwine\s+upload\b|\bcargo\s+publish\b|\bdocker\s+push\b|\bgh\s+release\s+create\b|\bgem\s+push\b/],
  ["signing call", /\bcosign\s+sign\b|\bjwt\.sign\(|\bcreateSign\(|\bcreateHmac\(|\bhmac\.new\(|\bgpg\b[^\n]*--(detach-)?sign\b|\bminisign\s+-S\b/i],
  ["credential or token", /\bAuthorization:\s*(Bearer|token)\b|\b(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*\S/i],
];
export const DOC_FILE = /\.(md|mdx|txt|rst|adoc)$/i;
/** gitignore-style glob to RegExp: a pattern with a "/" anchors at the root, one without matches any basename, trailing "/" is a directory. */
export function globToRegExp(glob: string): RegExp {
  let g = glob.trim(); const anchored = g.replace(/\/$/, "").includes("/"), dir = g.endsWith("/");
  g = g.replace(/^\//, "").replace(/\/$/, "");
  const body = g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "\u0001").replace(/\/\*\*/g, "\u0002").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0001/g, "(.*/)?").replace(/\u0002/g, "(/.*)?");
  return new RegExp(`${anchored ? "^" : "(^|/)"}${body}${dir ? "/" : "($|/)"}`);
}
/** Pure: critical globs with their source label. CODEOWNERS text: the first token of each non-comment line; the match-everything "*" is skipped (it would grade every change critical). */
export function criticalRulesFrom(codeowners: string | null, configJson: string | null): { glob: string; source: string }[] {
  const out: { glob: string; source: string }[] = [];
  for (const l of (codeowners ?? "").split("\n")) { const t = l.replace(/#.*/, "").trim().split(/\s+/)[0] ?? ""; if (t && !/^(\/?\*{1,2}|\/)$/.test(t)) out.push({ glob: t, source: `CODEOWNERS ${t}` }); }
  try { const c = (JSON.parse(configJson ?? "null") as { critical_paths?: unknown } | null)?.critical_paths; if (Array.isArray(c)) for (const g of c) if (typeof g === "string" && g.trim()) out.push({ glob: g, source: `.loki/config.json critical_paths ${g}` }); } catch { /* unreadable config: CODEOWNERS and diff rules still apply */ }
  return out;
}
const readOr = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const OWNER_FILES = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
/** Rules come from the BASE tree when baseSha is given: a diff must not be able to empty, delete or shadow the files that grade it. Without a readable base the working tree is used. */
export function criticalRules(repoDir: string, baseSha?: string): { glob: string; source: string }[] {
  const read = (p: string): string | null => {
    if (!baseSha) return readOr(join(repoDir, p));
    try { return safeGit(repoDir, ["show", `${baseSha}:${p}`]); } catch { return null; }
  };
  const co = OWNER_FILES.map(read).find((t) => t !== null) ?? null;
  return [
    ...criticalRulesFrom(co, read(".loki/config.json")),
    // editing the grading inputs is itself critical, whatever they said before
    ...OWNER_FILES.map((g) => ({ glob: `/${g}`, source: `ownership file ${g} changed` })),
    { glob: "/.loki/config.json", source: "critical-paths config .loki/config.json changed" },
  ];
}
// Generic path tokens that name a trust boundary in any repo (split on / . _ -): releasing, publishing, signing, auth, security, sealing, verifying.
const CRITICAL_TOKENS = /^(release|publish|sign|signing|signer|auth|security|seal|verif\w*)$/i;
const criticalToken = (path: string): string | undefined => path.split(/[\/._-]+/).find((t) => CRITICAL_TOKENS.test(t));
/** Pure: the rule that makes a file critical, or undefined. Path rules first, then what the file's added text does. Docs and test files are not graded by their text. */
export function criticalRuleFor(path: string, addedText: string, rules: { glob: string; source: string }[]): string | undefined {
  const hit = rules.find((r) => { try { return globToRegExp(r.glob).test(path); } catch { return false; } });
  if (hit) return hit.source;
  if (DOC_FILE.test(path) || isTestFile(path)) return undefined;
  const tok = criticalToken(path); if (tok) return `path names a trust boundary (${tok})`;
  const sem = SEM_RULES.find(([, re]) => re.test(addedText));
  return sem ? `added ${sem[0]}` : undefined;
}

// RISK READER: reads the added and removed lines of a change by kind of change, never by one repository's paths. It may only raise a tier.
type Place = { path: string; line: number | null; why: string };
interface Hit { kind: "dependency" | "check" | "data" | "money"; text: string; place: Place }
const linesOf = (t: string | undefined): string[] => (t ? t.replace(/\n$/, "").split("\n") : []);
const squash = (l: string): string => l.replace(/\s+/g, " ").trim();
const isComment = (l: string): boolean => /^\s*(\/\/|#|\*|\/\*|--\s|<!--)/.test(l);
const MANIFEST_LINE: [RegExp, (l: string) => boolean][] = [
  [/(^|\/)package\.json$/, (l) => { const m = /^\s*"([^"]+)"\s*:\s*"([^"]*)"\s*,?\s*$/.exec(l); return !!m && !/^(name|version|description|main|module|types|typings|type|license|author|homepage|repository|private|packageManager|node|npm|bun|yarn|pnpm|deno|files|bin|unpkg|jsdelivr|browser|exports|sideEffects)$/.test(m[1]!) && /^([\^~<>=*]*\d|\*$|latest$|next$|(workspace|npm|file|link|git\+?\w*|github|https?):)/.test(m[2]!); }],
  [/(^|\/)(requirements[\w.-]*\.txt|Pipfile|constraints[\w.-]*\.txt)$/, (l) => /^\s*[A-Za-z][\w.-]*(\[[\w,.-]+\])?\s*([<>=~!]=?|@|;|\s*=\s*["{*])|^\s*-e\s/.test(l)],
  [/(^|\/)(Cargo\.toml)$/, (l) => { const m = /^\s*([A-Za-z][\w.-]*)\s*=\s*("|\{)/.exec(l); return !!m && !/^(name|version|edition|description|license|authors|readme|repository|homepage|documentation|keywords|categories|rust-version|resolver|path|default-run|publish|build|members|exclude|include|crate-type)$/.test(m[1]!); }],
  [/(^|\/)Gemfile$/, (l) => /^\s*gem\s+["']/.test(l)],
  [/(^|\/)(pom\.xml|[\w.-]+\.csproj|[\w.-]+\.fsproj)$/, (l) => /<(artifactId|PackageReference|dependency)\b/.test(l)],
  [/(^|\/)build\.gradle(\.kts)?$/, (l) => /^\s*(api|implementation|compileOnly|runtimeOnly|testImplementation|classpath|kapt|annotationProcessor)\b/.test(l)],
  [/(^|\/)composer\.json$/, (l) => /^\s*"[\w.-]+\/[\w.-]+"\s*:\s*"/.test(l)],
  [/(^|\/)(pyproject\.toml|go\.mod)$/, () => false], // read by manifestDepsChanged below
];
/** Pure: did the added or removed lines of this manifest change a dependency? A manifest the reader has no rule for is not claimed. */
function depLinesChanged(f: DiffFile): number | null | false {
  const add = linesOf(f.addedText), rem = linesOf(f.removedText);
  if (/(^|\/)(pyproject\.toml|go\.mod)$/.test(f.path)) return manifestDepsChanged(f.path, "", "", [...rem.map((l) => `-${l}`), ...add.map((l) => `+${l}`)].join("\n")) ? (f.addedAt?.[0] ?? null) : false;
  const rule = MANIFEST_LINE.find(([re]) => re.test(f.path)); if (!rule) return false;
  const i = add.findIndex((l) => rule[1](l)), j = rem.findIndex((l) => rule[1](l));
  return i >= 0 ? (f.addedAt?.[i] ?? null) : j >= 0 ? (f.removedAt?.[j] ?? null) : false;
}

const CHECK_WORD = /\b(sign[_ -]?in|log[_ -]?in|logged[_ -]?in|authenticated|authenticate|authori[sz]\w*|auth|session|token|owner\w*|role\w*|permission\w*|admin|is_?staff|user_?id|tenant\w*|acl|rbac|csrf|validat\w*|sanitiz\w*|schema)\b/i;
const CHECK_FORM = /\b(if|unless|elif|assert|require\w*|ensure|guard|throw|raise|abort|deny|forbid\w*|reject\w*|validate\w*|verify\w*|check\w*|authori[sz]e\w*|authenticat\w*)\b|^\s*@\w|\b40[13]\b/i;
const words = (l: string): string => l.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " "); // isAuthenticated and is_authenticated both read as words
const isCheckLine = (l: string): boolean => !isComment(l) && CHECK_WORD.test(words(l)) && CHECK_FORM.test(words(l));
const DATA_PATH = /(^|\/)(migrations?|alembic|migrate|drizzle|prisma)\/|\.sql$|\.prisma$|(^|\/)(schema|structure)\.(rb|py|ts|js|graphql|json)$/i;
const DATA_DDL = /\b(create|alter|drop|truncate)\s+(or\s+replace\s+)?(unique\s+)?(table|index|constraint|column|type|view|schema)\b|\b(add|drop)\s+(column|constraint|primary\s+key|foreign\s+key|unique)\b|\bcreateTable\(|\bdropTable\(|\balterTable\(|\bcreateIndex\(|\bdropIndex\(/i;
const DATA_RULE = /\b(unique|not\s+null|references|primary\s+key|foreign\s+key)\b|\bnullable\s*[=:]\s*false|\.notNull\(|\.unique\(|\.references\(|\bprimaryKey\b|\bforeignKey\b/i;
const MONEY_WORDS = new Set(["price", "prices", "amount", "amounts", "total", "totals", "tax", "taxes", "fee", "fees", "discount", "discounts", "balance", "balances", "refund", "refunds", "charge", "charges", "cents", "rate", "rates"]);
const hasMoneyWord = (l: string): boolean => l.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((t) => MONEY_WORDS.has(t));
const MONEY_ACT = /[*\/%]\s*[\w(.]|\s[+-]\s*[\w(]|[+\-*\/]=|\bMath\.(round|floor|ceil|trunc)\b|\.(toFixed|round|quantize)\(|\b(round|floor|ceil|Decimal|BigDecimal)\(|\d/;
const isMoneyLine = (l: string): boolean => !isComment(l) && hasMoneyWord(l) && MONEY_ACT.test(l.replace(/\/\/.*$/, "").replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""'));

/** A plain document is not read by these rules, except a dependency list that happens to end in .txt. */
const isPlainDoc = (path: string): boolean => DOC_FILE.test(path) && !MANIFEST_LINE.some(([re]) => re.test(path));
/** Pure: what the lines of this change say, by kind. Test files and plain documents are not read for these rules. */
function readLines(files: DiffFile[]): Hit[] {
  const hits: Hit[] = [], code = files.filter((f) => !isTestFile(f.path) && !isPlainDoc(f.path)), count = (fs: DiffFile[]): Map<string, number> => { const m = new Map<string, number>(); for (const f of fs) for (const l of linesOf(f.addedText)) if (!isComment(l)) m.set(squash(l), (m.get(squash(l)) ?? 0) + 1); return m; };
  for (const f of files) {
    if (isTestFile(f.path) || isPlainDoc(f.path) || f.text !== "read") continue;
    const add = linesOf(f.addedText), rem = linesOf(f.removedText), at = (a: number[] | undefined, i: number): number | null => a?.[i] ?? null;
    const dep = f.deps ? (f.addedAt?.[0] ?? null) : depLinesChanged(f);
    if (dep !== false) hits.push({ kind: "dependency", text: `dependency added or changed: ${f.path}`, place: { path: f.path, line: dep, why: "A package this project depends on is added or changed here." } });
    // a check is back only where it still guards the same code: in this file, or, when this file went away, in the code that came for it; each new line stands for one removed line
    const back = count(f.status === "deleted" ? code : [f]), taken = (l: string): boolean => { const n = back.get(squash(l)) ?? 0; back.set(squash(l), n - 1); return n > 0; };
    const gone = rem.findIndex((l) => isCheckLine(l) && !taken(l));
    if (gone >= 0) hits.push({ kind: "check", text: `a sign-in, owner, role, permission or validation check is removed or weakened: ${f.path}`, place: { path: f.path, line: at(f.removedAt, gone), why: "A check on who may do this, or on what is accepted, is removed here and does not come back." } });
    const shape = DATA_PATH.test(f.path) ? 0 : -1, ddl = [...add.map((l, i) => [l, f.addedAt, i] as const), ...rem.map((l, i) => [l, f.removedAt, i] as const)];
    const dataAt = ddl.find(([l]) => !isComment(l) && DATA_DDL.test(l)) ?? rem.map((l, i) => [l, f.removedAt, i] as const).find(([l]) => !isComment(l) && DATA_RULE.test(l));
    if (dataAt || shape === 0) hits.push({ kind: "data", text: `the shape of stored data changes: ${f.path}`, place: { path: f.path, line: dataAt ? at(dataAt[1], dataAt[2]) : (f.addedAt?.[0] ?? f.removedAt?.[0] ?? null), why: "The tables, columns or rules that keep stored data in shape change here." } });
    const was = new Set(rem.map(squash)), money = add.findIndex((l) => isMoneyLine(l) && !was.has(squash(l)));
    if (money >= 0) hits.push({ kind: "money", text: `money arithmetic changed: ${f.path}`, place: { path: f.path, line: at(f.addedAt, money), why: "A line that works out an amount of money changes here." } });
  }
  return hits;
}


/** `gate`: the tier a run's own checks are chosen by. What the reader found in the lines is then said (reasons, reading, look) and never moves that tier, so no
 *  reading rule decides a check, a label or a receipt; everywhere else (the review queue) it raises the tier a person sees. */
export function classifyRisk(files: DiffFile[], env: NodeJS.ProcessEnv = process.env, o: { gate?: boolean } = {}): RiskAssessment {
  const lines = files.reduce((n, f) => n + f.added + f.deleted, 0);
  const sensitive = files.flatMap((f) => { const hit = SENSITIVE.find(([, re]) => re.test(f.path)); return hit && !isTestFile(f.path) ? [`${f.path} (${hit[0]})`] : []; });
  const testFiles = files.filter((f) => isTestFile(f.path));
  const testsDeleted = testFiles.filter((f) => f.status === "deleted").map((f) => f.path);
  const testsModified = [...testFiles.filter((f) => f.status !== "added" && f.status !== "deleted").map((f) => f.path), ...files.filter((f) => TEST_CFG.test(f.path)).map((f) => f.path)];
  const api = files.filter((f) => API.test(f.path) && !isTestFile(f.path)).map((f) => f.path);
  const high: string[] = [], med: string[] = [], seenHigh: string[] = o.gate ? [] : high, seenMed: string[] = o.gate ? [] : med;
  const critical = files.filter((f) => f.critical).map((f) => `${f.path} (${f.critical})`);
  const hits = readLines(files), unread = files.filter((f) => f.text === "unread"), eff = files.map((f) => (f.deps || isTestFile(f.path) || isPlainDoc(f.path) || f.text !== "read" ? f : depLinesChanged(f) === false ? f : { ...f, deps: true }));
  for (const k of ["dependency", "check", "data", "money"] as const) { const t = hits.filter((h) => h.kind === k).map((h) => h.text); if (t.length) seenHigh.push(`${t.slice(0, 3).join("; ")}${t.length > 3 ? ` (+${t.length - 3})` : ""}`); }
  const unlocked = manifestsWithoutLock(eff); if (unlocked.length) seenHigh.push(`manifest changed without its lockfile: ${unlocked.slice(0, 3).join(", ")}`);
  if (unread.length) seenMed.push(`${unread.length} file${unread.length === 1 ? "" : "s"} with a change that could not be read line by line: ${unread.slice(0, 3).map((f) => f.path).join(", ")}`);
  if (critical.length) high.push(`critical class: ${critical.slice(0, 3).join(", ")}${critical.length > 3 ? ` (+${critical.length - 3})` : ""}`);
  if (sensitive.length) high.push(`sensitive paths: ${sensitive.slice(0, 5).join(", ")}${sensitive.length > 5 ? ` (+${sensitive.length - 5})` : ""}`);
  if (testsDeleted.length) high.push(`test files deleted: ${testsDeleted.join(", ")}`);
  if (api.length) high.push(`public API surface: ${api.slice(0, 3).join(", ")}`);
  if (files.length >= FILES_HIGH) high.push(`${files.length} files >= ${FILES_HIGH}`);
  if (lines >= LINES_HIGH) high.push(`${lines} changed lines >= ${LINES_HIGH}`);
  if (testsModified.length) med.push(`existing tests or test config modified: ${testsModified.slice(0, 3).join(", ")}`);
  if (files.length >= FILES_MEDIUM) med.push(`${files.length} files >= ${FILES_MEDIUM}`);
  if (lines >= LINES_MEDIUM) med.push(`${lines} changed lines >= ${LINES_MEDIUM}`);
  const computed: RiskTier = high.length ? "high" : med.length ? "medium" : "low";
  const allRead = files.length > 0 && files.every((f) => f.text === "read"), n = `${files.length} file${files.length === 1 ? "" : "s"}`;
  const seen = o.gate ? [...seenHigh, ...seenMed] : [], person = seen.map((s) => `for a person to look at: ${s}`);
  const reasons = high.length ? [...high, ...med, ...person] : med.length ? [...med, ...person] : person.length ? person : [allRead ? `${n} read line by line; looked for added packages, removed sign-in, owner or permission checks, changes to stored data and money arithmetic, and found none` : `${n} checked by path only; the lines were not read, so nothing is known about them`];

  // A prompt or flag may RAISE the tier freely. Lowering needs an explicit recorded reason; high is never lowered silently.
  let tier = computed, override: RiskOverride | undefined, ignored: string | undefined;
  const asked = (env["LOKI_RISK_TIER"] ?? "").trim().toLowerCase() as RiskTier;
  if (asked in RANK && asked !== computed) {
    const reason = (env["LOKI_RISK_OVERRIDE_REASON"] ?? "").trim();
    if (RANK[asked] > RANK[computed]) { tier = asked; override = { from: computed, to: asked, reason: reason || "raised by LOKI_RISK_TIER" }; }
    else if (reason) { tier = asked; override = { from: computed, to: asked, reason }; }
    else ignored = `LOKI_RISK_TIER=${asked} ignored: lowering from ${computed} needs LOKI_RISK_OVERRIDE_REASON`;
  }
  const plan = PLAN[tier], checks_deferred = deferredOf(tier, plan.selected, []);
  const summary = summaryOf({ tier, computed, reasons, ...(override ? { override } : {}), checks_deferred });
  const reading: RiskAssessment["reading"] = computed === "low" && tier === "low" && allRead && seen.length === 0 ? "routine" : "look";
  const look: Place[] = [];
  const pathPlace = (f: DiffFile, why: string): Place => ({ path: f.path, line: f.addedAt?.[0] ?? f.removedAt?.[0] ?? null, why });
  for (const p of [...files.filter((f) => f.critical).map((f) => pathPlace(f, `This file is critical (${f.critical}).`)), ...hits.map((h) => h.place), ...unread.map((f) => ({ path: f.path, line: null, why: "What changed in this file could not be read line by line (its content, its name or its mode), so no one has looked at it." })), ...files.filter((f) => SENSITIVE.some(([, re]) => re.test(f.path)) && !isTestFile(f.path)).map((f) => pathPlace(f, "The path of this file marks it as sensitive."))]) {
    const same = look.find((q) => q.path === p.path && q.line === p.line); // one place is listed once, with everything there is to say about it
    if (same) { if (!same.why.includes(p.why)) same.why = `${same.why} ${p.why}`; } else if (look.length < 3) look.push({ ...p });
  }
  return {
    version: 1, tier, computed, reasons,
    stats: { files: files.length, lines, sensitive, ...(critical.length ? { critical } : {}), tests_modified: testsModified, tests_deleted: testsDeleted, api },
    checks_selected: plan.selected, checks_deferred,
    ...(override ? { override } : {}), ...(ignored ? { override_ignored: ignored } : {}), summary, reading, look,
  };
}

/** FC-WALL-LOCATION-BLIND: a loki_wall_* file in the tree that this run's Wall did not install (an earlier run left it untracked, or this run discarded it) is not a change of this run: verifying it would credit an exogenous pass for a test the receipt lists as discarded. `own` holds the paths this run installed (absolute or repo-relative). */
export const withoutStaleWall = <T extends string | { path: string }>(items: T[], own: string[], repoDir: string): T[] => { const mine = new Set(own.map((p) => (isAbsolute(p) ? relative(repoDir, p) : p))); return items.filter((it) => { const f = typeof it === "string" ? it : it.path; return !/(^|\/)loki_wall_[^/]*$/.test(f) || mine.has(f); }); };
/** J2 LOKI_COMMIT_WALL (off by default; =1 publishes): whether a VERIFIED seal adds the sealed Wall files to the delivered branch as a child commit, and whether the WIP commit of an
 *  unsealed end keeps them. On the tuning bench every published Wall file whose run passed hidden failed the judge (3 of 3); Loki's own acceptance test belongs to the proof, which
 *  the run dir (the sealed copy) and the receipt (its sha256 and the check's rerun command) keep either way. =0 also drops the copy-integrity notes, as before. */
export const commitWallEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_COMMIT_WALL"] ?? "").trim());
/** FC-VERIFIED-PR-WITHOUT-ITS-TEST: the Wall files verify ran and passed (target_checks + executed proof), as their SEALED bytes: the runDir/wall copy must hash to wall.files[].sha256, else a NOT PROVEN note and no file. LOKI_COMMIT_WALL=0: none published. clauseGap (FALSEVER-CLAUSE) is read from the same passing sealed copies whatever that switch says: the spec clauses none of them proves, empty when no task text is given or no Wall file ran. */
export function publishableWall(repoDir: string, runDir: string, o: Partial<Record<string, Record<string, unknown>>>, env: NodeJS.ProcessEnv = process.env, task?: string): { files: { rel: string; bytes: Buffer; cmd: string; runner: string }[]; notes: string[]; clauseGap: string[]; weak: string[] } {
  const out = { files: [] as { rel: string; bytes: Buffer; cmd: string; runner: string }[], notes: [] as string[], clauseGap: [] as string[], weak: [] as string[] }, arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []), tgt = new Set(Array.isArray(o.verify?.["target_checks"]) ? (o.verify["target_checks"] as unknown[]).map(String) : []);
  const listed = arr(o.wall?.["files"]);
  for (const w of listed) {
    const rel = relative(repoDir, String(w["path"])), hit = arr(o.verify?.["checks"]).find((c) => tgt.has(String(c["name"])) && String(c["name"]).slice(String(c["name"]).indexOf(":") + 1) === rel && hasExecutedProof([c]));
    if (!hit || rel.startsWith("..") || isAbsolute(rel) || rel.startsWith(".loki/") || !basename(rel).startsWith("loki_wall_")) continue; // stale, failed, not-run or outside the repo: stays dropped
    try { const bytes = readFileSync(sealedWallCopy(runDir, rel)); if (createHash("sha256").update(bytes).digest("hex") !== w["sha256"]) throw new Error("hash"); out.files.push({ rel, bytes, cmd: String(hit["cmd"]), runner: String(hit["name"]).slice(0, String(hit["name"]).indexOf(":")) }); } catch { out.notes.push(`Wall test not published: ${rel} (sealed copy missing or not the sealed bytes)`); }
  }
  if (task !== undefined && listed.length > 0) out.clauseGap = clauseGapOf(extractClauses(task), out.files.map((f) => f.bytes.toString("utf8")));
  const weak = weakAssertionNote(out.files.map((f) => ({ rel: f.rel, body: f.bytes.toString("utf8") }))); if (weak) out.weak = [weak];
  if (env["LOKI_COMMIT_WALL"] === "0") { out.files = []; out.notes = []; }
  return out;
}
/** Why a sealed Wall path cannot be written into repoDir: it leaves the repo, or it is, or sits under, a symlink or non-directory (a link committed by another unit must not redirect a write). null = safe. */
export function wallPathProblem(repoDir: string, relPath: string): string | null {
  const rel = normalize(relPath);
  if (isAbsolute(rel) || rel.split(sep).includes("..")) return `Wall path outside the repo: ${relPath}`;
  let cur = repoDir;
  for (const part of dirname(rel) === "." ? [] : dirname(rel).split(sep)) { cur = join(cur, part); try { const st = lstatSync(cur); if (st.isSymbolicLink() || !st.isDirectory()) return `Wall path crosses a symlink or non-directory: ${relPath}`; } catch (e) { return unreadWall(e, relPath); } }
  try { return lstatSync(join(repoDir, rel)).isSymbolicLink() ? `Wall path is a symlink: ${relPath}` : null; } catch (e) { return unreadWall(e, relPath); }
}
/** A path that is not there yet is safe to write; one that cannot be looked at is not. */
const unreadWall = (e: unknown, relPath: string): string | null => ((e as NodeJS.ErrnoException).code === "ENOENT" ? null : `Wall path cannot be checked (${(e as NodeJS.ErrnoException).code ?? "error"}): ${relPath}`);
export interface SealedWallFile { rel: string; bytes: Buffer; runner?: RunnerName }
/** Reads a unit's sealed Wall as the receipt recorded it: each sealed copy (sealedWallCopy) must hash to receipt.wall.files[].sha256, else a problem (the caller treats it as a failing Wall). Same sources as publishableWall and verify's wallTamperProblem. */
export function loadSealedWall(runDir: string, unitRepoDir: string): { files: SealedWallFile[]; problems: string[]; receiptMissing?: true } {
  const files: SealedWallFile[] = [], problems: string[] = [];
  let listed: unknown;
  try { listed = (JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8")) as { wall?: { files?: unknown } }).wall?.files; } catch { return { files, problems, receiptMissing: true }; } // missing or unreadable receipt: nothing was sealed to rerun, so the group is NOT_PROVEN, not FAILED
  for (const w of Array.isArray(listed) ? (listed as { path?: unknown; sha256?: unknown; runner?: unknown }[]) : []) {
    const rel = typeof w?.path === "string" ? relative(unitRepoDir, w.path) : "";
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) { problems.push(`sealed Wall path outside the repo: ${String(w?.path)}`); continue; }
    try {
      const bytes = readFileSync(sealedWallCopy(runDir, rel));
      if (createHash("sha256").update(bytes).digest("hex") !== w.sha256) throw new Error("hash");
      files.push({ rel, bytes, ...(typeof w.runner === "string" ? { runner: w.runner as RunnerName } : {}) });
    } catch { problems.push(`sealed Wall copy ${basename(rel)} missing or not the sealed bytes`); }
  }
  return { files, problems };
}

/** GAME10-06a: each integrated unit's sealed Wall, read from the harvested unit run dir. The unit worktree (where the receipt's Wall paths point) is named by the receipt itself, falling back to the backlog worktree for the branch. */
export function unitWalls(repoDir: string, gid: string, branches: Record<string, string>): Record<string, ReturnType<typeof loadSealedWall>> {
  const out: Record<string, ReturnType<typeof loadSealedWall>> = {};
  for (const [id, br] of Object.entries(branches)) {
    const runDir = join(repoDir, ".loki", "groups", gid, "group", "units", id);
    let root = `${repoDir}-backlog/${br.replace(/^loki\//, "")}`;
    try {
      const f = ((JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8")) as { wall?: { files?: { path?: unknown }[] } }).wall?.files ?? [])[0]?.path;
      const m = typeof f === "string" ? /^(.*-backlog\/unit-[^/]+-\d+)\//.exec(f) : null;
      if (m) root = m[1]!;
    } catch { /* unreadable receipt: loadSealedWall reports it */ }
    out[id] = loadSealedWall(runDir, root);
  }
  return out;
}

/** Tracked changes against baseSha, plus untracked new files (commit runs after verify). `.loki/`
 *  is filtered defensively even though intake also excludes it via .git/info/exclude. Throws if
 *  either git command fails: a broken baseSha must never read as "nothing changed" (~ALREADY_SATISFIED). */
export function changedFiles(repoDir: string, baseSha: string, skip?: (f: string) => boolean): string[] {
  const run = (args: string[]): string[] =>
    safeGit(repoDir, args)
      .split("\0").filter(Boolean); // FC-CHANGED-PATH-QUOTED: -z plus quotePath=false, so a non-ASCII path is its real name, never a quoted escape
  const tracked = run(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", baseSha]);
  const untracked = run(["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"]);
  return [...new Set([...tracked, ...untracked])].filter((f) => !f.startsWith(".loki/") && !skip?.(f)); // skip: install-owned paths (FC-DEPS-NOT-INSTALLED)
}

/** One file digest: a symlink by its target, a file over 4 MB by its size, else the sha256 of its bytes; throws when unreadable. */
export function sha256File(abs: string): string {
  const st = lstatSync(abs);
  return st.isSymbolicLink() ? `link:${readlinkSync(abs)}` : st.size > 4_000_000 ? `big:${st.size}` : createHash("sha256").update(readFileSync(abs)).digest("hex");
}
/** L025: a digest per changed path ("-" when the path is gone), recorded by each verify so the next one knows which files a fix round touched. */
export function fileHashes(repoDir: string, files: string[]): Record<string, string> {
  return Object.fromEntries(files.map((f) => { try { return [f, sha256File(join(repoDir, f))]; } catch { return [f, "-"]; } }));
}
/** L025: the paths whose content differs between two fileHashes records, including paths that left or joined the diff. */
export function changedSince(prev: Record<string, string>, now: Record<string, string>): string[] {
  return [...new Set([...Object.keys(prev), ...Object.keys(now)])].filter((f) => prev[f] !== now[f]).sort();
}

/** The skip-worktree paths that the effective sparse-checkout patterns genuinely exclude. core.sparseCheckout alone proves nothing (the
 *  implementer sets repo config), so the pattern file is evaluated by git itself: its lines are gitignore-syntax with last-match-wins, so a
 *  scratch repo takes them as info/exclude and `check-ignore --no-index` names the INCLUDED paths. Config off, file unreadable or any error
 *  yields the empty set (fail closed: the deletion is reported). Known limit: an implementer who writes a pattern file excluding the path
 *  is indistinguishable from a real sparse checkout. */
function sparseExcluded(repoDir: string, tmp: string, paths: string[]): Set<string> {
  try {
    if (safeGit(repoDir, ["config", "--type=bool", "--get", "core.sparseCheckout"]).trim() !== "true") return new Set();
    const rel = safeGit(repoDir, ["rev-parse", "--git-path", "info/sparse-checkout"]).trim(), pf = isAbsolute(rel) ? rel : join(repoDir, rel);
    const scratch = join(tmp, "sparse"); mkdirSync(scratch);
    safeGit(scratch, ["init", "-q"]); mkdirSync(join(scratch, ".git", "info"), { recursive: true });
    copyFileSync(pf, join(scratch, ".git", "info", "exclude"));
    const r = safeGitSpawn(scratch, ["-c", "core.ignorecase=false", "-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-z", "--stdin"], { input: Buffer.from(paths.map((p) => `${p}\0`).join("")) });
    if (r.error || (r.status !== 0 && r.status !== 1)) return new Set();
    const included = new Set(r.stdout.toString("utf8").split("\0").filter(Boolean));
    return new Set(paths.filter((p) => !included.has(p)));
  } catch { return new Set(); }
}

/** FC-GIT-HIDDEN-EDIT: assume-unchanged (lowercase ls-files -v tag) and skip-worktree (S) make diff, status and commit trust the index, so an
 *  edited or deleted flagged file changes what checks run while the diff, receipt and commit never carry it. Git decides content equality:
 *  a copy of the index in a run-owned dir (GIT_INDEX_FILE) has both bits cleared on the flagged paths, is refreshed (the stat cache forgives
 *  a touched file whose bytes match, CRLF conversion included), and `diff-files` names every flagged path that still differs, a deleted one
 *  and a moved submodule included. The hardened config pins core.trustctime and core.checkStat so a repo cannot hide a same-size edit. A
 *  deleted skip-worktree path is spared only when the sparse-checkout patterns exclude it (sparseExcluded). Zero flagged paths cost one ls-files. Any error is a note. */
export function hiddenEdits(repoDir: string): string[] {
  let tmp = "";
  try {
    const idxRel = safeGit(repoDir, ["rev-parse", "--git-path", "index"]).trim(), idx = isAbsolute(idxRel) ? idxRel : join(repoDir, idxRel);
    const flags = new Map<string, string>();
    for (const l of safeGit(repoDir, ["-c", "core.quotePath=false", "ls-files", "-v", "-z"], { maxBuffer: Math.max(64 << 20, statSync(idx).size * 32) }).split("\0")) {
      const m = /^([a-zS]) ([\s\S]+)$/.exec(l);
      if (m) flags.set(m[2]!, m[1]!);
    }
    if (flags.size === 0) return [];
    tmp = mkdtempSync(join(tmpdir(), "loki-hidden-")); const copy = join(tmp, "index"), env = { ...process.env, GIT_INDEX_FILE: copy };
    copyFileSync(idx, copy);
    const paths = Buffer.from([...flags.keys()].map((p) => `${p}\0`).join(""));
    for (const bit of ["--no-assume-unchanged", "--no-skip-worktree"]) safeGit(repoDir, ["update-index", bit, "-z", "--stdin"], { env, input: paths, stdio: ["pipe", "pipe", "ignore"] }); // one bit per call: update-index acts on the first only
    const rf = safeGitSpawn(repoDir, ["update-index", "-q", "--refresh"], { env, encoding: "utf8" }); // exit 1 is "needs update" (a changed or deleted path): the diff below names it
    if (rf.error || (rf.status !== 0 && rf.status !== 1)) throw rf.error ?? new Error("refresh failed");
    const out = safeGit(repoDir, ["-c", "core.quotePath=false", "diff-files", "--name-status", "-z"], { env, maxBuffer: 64 << 20 }).split("\0");
    let sparse: Set<string> | undefined; const hidden: string[] = [];
    for (let i = 0; i + 1 < out.length; i += 2) {
      const st = out[i]!, f = out[i + 1]!, tag = flags.get(f);
      if (tag === undefined) continue; // a change to an unflagged path is the ordinary diff's to report
      if (st === "D" && tag === "S") { sparse ??= sparseExcluded(repoDir, tmp, [...flags].filter(([, t]) => t === "S").map(([q]) => q)); if (sparse.has(f)) continue; } // absent by sparse checkout: the pattern file really excludes it
      hidden.push(f);
    }
    return hidden.map((p) => `tracked file edited while assume-unchanged or skip-worktree hides it from diff and commit: ${p}`);
  } catch { return ["assume-unchanged or skip-worktree check could not read the index"]; }
  finally { if (tmp) rmSync(tmp, { recursive: true, force: true }); }
}

/** FC-IGNORE-RULE-HIDES-INPUT: changedFiles lists untracked files with --exclude-standard, so a pattern the run adds to .git/info/exclude or to the
 *  effective core.excludesFile hides a planted conftest.py from the seal, receipt and PR. Intake records, per source, the path git resolves
 *  (core.excludesFile through `git config --type=path`, else the XDG default) and the sha256 of its content, "missing" for no file, "unreadable"
 *  for a file that cannot be read. Verify compares: a changed hash or a new path is a note naming the file, and the ignored files the run created
 *  are listed. Intake also hashes every ignored untracked .gitignore, pyvenv.cfg and virtual-environment interpreter or tool
 *  (exec_files); one added or changed by the run is a note naming it, and the only exemption is a pure tool cache (pureToolCache). A
 *  .gitignore in the changed files is a note naming it. A missing or malformed snapshot, or a failed listing, is a note too (fail closed). */
export type IgnoreSource = { path: string; state: string };
export type IgnoreSnapshot = { at: number; info_exclude: IgnoreSource; global_excludes: IgnoreSource; exec_files: Record<string, string> | null };
/** Ignored, untracked files that decide what verify runs or imports: a .gitignore, a pyvenv.cfg, and the interpreter and tools verify launches
 *  (python*, ruff, pytest) from the bin or Scripts directory of a virtual environment (a pyvenv.cfg directory, .venv or venv). A hidden conftest.py, site hooks and .pth files are
 *  hiddenRunnerConfigs' concern (features/runner_config.ts), which skips what a package install wrote. Path -> content hash, "link:<target>" for a symlink;
 *  null when the listing failed. */
const EXEC_NAMES = new Set([".gitignore", "pyvenv.cfg"]);
const VENV_TOOL = /^(python[0-9.]*(\.exe)?|ruff(\.exe)?|pytest(\.exe)?|py\.test)$/;
/** PR-FIRST-4: every ignored, untracked path. A repo with installed node_modules lists far past execFileSync's 1 MB default (FireLater: 6 MB, 85k paths), which threw ENOBUFS and nulled the snapshot on every run; a listing past this bound still throws (fail closed). */
const listIgnoredFiles = (repoDir: string): string[] => safeGit(repoDir, ["-c", "core.quotePath=false", "ls-files", "--others", "--ignored", "--exclude-standard", "-z"], { maxBuffer: 256 * 1024 * 1024, timeout: 60_000 }).split("\0").filter((f) => f && !f.startsWith(".loki/"));
function execFiles(repoDir: string): Record<string, string> | null {
  let all: string[];
  try { all = listIgnoredFiles(repoDir); } catch { return null; }
  const roots = new Set([".venv", "venv", ...all.filter((f) => basename(f) === "pyvenv.cfg").map((f) => dirname(f))]);
  const inVenvBin = (f: string): boolean => { for (let d = dirname(f); d !== "." && d !== "/"; d = dirname(d)) if ((basename(d) === "bin" || basename(d) === "Scripts") && roots.has(dirname(d))) return true; return false; };
  const out: Record<string, string> = {};
  for (const f of all) {
    if (!(EXEC_NAMES.has(basename(f)) || (VENV_TOOL.test(basename(f)) && inVenvBin(f)))) continue;
    const abs = join(repoDir, f);
    try { out[f] = sha256File(abs); } catch { out[f] = "unreadable"; }
  }
  return out;
}
function ignoreSource(path: string): IgnoreSource {
  try { return { path, state: existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "missing" }; } catch { return { path, state: "unreadable" }; }
}
export function ignoreSnapshot(repoDir: string): IgnoreSnapshot {
  const resolved = (args: string[], dflt: string): string => {
    try { const v = safeGit(repoDir, args).trim(); return v ? resolve(repoDir, v) : dflt; } catch { return dflt; }
  };
  const info = resolved(["rev-parse", "--git-path", "info/exclude"], join(repoDir, ".git", "info", "exclude"));
  const xdg = process.env["XDG_CONFIG_HOME"] || join(process.env["HOME"] ?? "", ".config");
  const glob = resolved(["config", "--type=path", "--get", "core.excludesFile"], join(xdg, "git", "ignore"));
  return { at: Date.now(), info_exclude: ignoreSource(info), global_excludes: ignoreSource(glob), exec_files: execFiles(repoDir) };
}
/** A path for a note: repo-relative inside the repo, `~/...` under the home directory, else the bare file name. Never absolute (notes reach receipt.json and the PR body). */
function noteLabel(repoDir: string, p: string): string {
  const home = process.env["HOME"], inside = (root: string): string | null => { const r = relative(root, p); return r && !r.startsWith("..") && !isAbsolute(r) ? r : null; };
  const rel = inside(repoDir); if (rel) return rel;
  const h = home ? inside(home) : null; if (h) return `~/${h}`;
  return basename(p);
}
/** Exact .gitignore text each tool writes into its own cache directory, captured from a real run of that tool and compared by string equality (no pattern, no bare "*").
 *  A tool is listed only when its text was captured: nox writes no cache directory, and tox's real text is a bare "*", which any planted file could imitate, so neither is exempt. */
const TOOL_CACHE_GITIGNORE: Record<string, string> = {
  ".pytest_cache": "# Created by pytest automatically.\n*\n", // pytest 9.2.0
  ".mypy_cache": "# Automatically created by mypy\n*\n", // mypy 2.4.1
  ".ruff_cache": "# Automatically created by ruff.\n*\n", // ruff 0.17.3
  ".hypothesis": "# This .gitignore file was automatically created by Hypothesis. Hypothesis gitignores\n# .hypothesis by default, because we generally recommend that .hypothesis not be checked\n# into version control.\n#\n# If you *would* like to check .hypothesis into version control, you should delete this\n# file. Hypothesis will not re-create this .gitignore unless .hypothesis is deleted (and\n# if it does, that's a bug - please report it!)\n\n*\n", // hypothesis 6.170.13
};
const CACHE_CODE_EXT = /\.(py[a-z]?|pth|so|pyd|dylib|dll|js|mjs|cjs|ts|sh|rb|pl)$/i;
/** True only when `dir` (repo-relative) is a known pure tool cache: its .gitignore is exactly that tool's own text and nothing under it is importable, executable, linked, or a virtual environment. Any doubt is false. */
export function pureToolCache(repoDir: string, dir: string): boolean {
  const text = TOOL_CACHE_GITIGNORE[basename(dir)];
  if (text === undefined) return false;
  try {
    if (readFileSync(join(repoDir, dir, ".gitignore"), "utf8") !== text) return false;
    let seen = 0;
    const walk = (rel: string): boolean => {
      for (const e of readdirSync(join(repoDir, rel), { withFileTypes: true })) {
        if (++seen > 5000 || e.isSymbolicLink()) return false;
        const r = join(rel, e.name);
        if (e.isDirectory()) { if (/^(bin|Scripts|site-packages|lib|lib64|include)$/.test(e.name) || !walk(r)) return false; continue; }
        if (!e.isFile() || CACHE_CODE_EXT.test(e.name) || ((EXEC_NAMES.has(e.name) || /^(conftest|sitecustomize|usercustomize)\./.test(e.name)) && e.name !== ".gitignore") || /^python/i.test(e.name) || (statSync(join(repoDir, r)).mode & 0o111) !== 0) return false;
      }
      return true;
    };
    return walk(dir);
  } catch { return false; }
}
export function ignoreRuleChanges(repoDir: string, snap: unknown, baseSha?: string): string[] {
  const ok = (v: unknown): v is IgnoreSource => !!v && typeof (v as IgnoreSource).path === "string" && typeof (v as IgnoreSource).state === "string";
  const s = snap as Partial<IgnoreSnapshot> | null | undefined;
  if (!s || typeof s.at !== "number" || !ok(s.info_exclude) || !ok(s.global_excludes) || s.info_exclude.state === "unreadable" || s.global_excludes.state === "unreadable") return ["ignore rules could not be compared with the intake snapshot: the file .git/info/exclude or core.excludesFile was not recorded readable"];
  try {
    const now = ignoreSnapshot(repoDir), notes: string[] = [];
    for (const [label, a, b] of [[".git/info/exclude", s.info_exclude, now.info_exclude], ["core.excludesFile", s.global_excludes, now.global_excludes]] as const) {
      if (b.state === "unreadable") notes.push(`ignore rules could not be read at verify: ${label}`);
      else if (a.path !== b.path) notes.push(`ignore rules changed while the run was in progress: ${label} now resolves to ${noteLabel(repoDir, b.path)} (was ${noteLabel(repoDir, a.path)})`);
      else if (a.state !== b.state) notes.push(`ignore rules changed while the run was in progress: ${label} was edited, so git may hide files the run created`);
    }
    // Fail closed: nothing that can hold an interpreter or import-path content is ever exempt. Only a pure tool cache is: the tool's own .gitignore,
    // byte for byte, in a directory with no importable, executable, linked or virtual-environment content.
    const prior = s.exec_files, cur = execFiles(repoDir);
    if (!prior || !cur) return ["ignore rules could not be compared with the intake snapshot: the ignored files that can change what verify runs were not recorded or could not be listed"];
    const gi = new Set(changedFiles(repoDir, baseSha ?? "HEAD").filter((f) => basename(f) === ".gitignore"));
    const hidden: string[] = [];
    for (const [f, h] of Object.entries(cur)) {
      if (prior[f] === h || lokiKeptOwns(repoDir, f)) continue; // G2: a file a Loki-chosen command created and left is Loki's, never the change's (a later change still counts)
      if (basename(f) === ".gitignore" && pureToolCache(repoDir, dirname(f))) continue;
      if (basename(f) === ".gitignore") gi.add(f); else hidden.push(f);
    }
    if (gi.size) notes.push(`ignore rules changed while the run was in progress: ${[...gi].slice(0, 20).join(", ")} was added or edited, so git may hide files the run created`);
    if (hidden.length) notes.push(`an ignored file that can change what verify runs or imports was added or changed during the run: ${hidden.slice(0, 20).join(", ")}${hidden.length > 20 ? ` (+${hidden.length - 20} more)` : ""}`);
    if (notes.length === 0) return [];
    const made = listIgnoredFiles(repoDir).filter((f) => !lokiKeptOwns(repoDir, f)).filter((f) => { try { const st = statSync(join(repoDir, f)); return Math.max(st.birthtimeMs, st.mtimeMs) >= s.at!; } catch { return false; } });
    if (made.length) notes.push(`ignored file created during the run, hidden from the diff and the receipt: ${made.slice(0, 20).join(", ")}${made.length > 20 ? ` (+${made.length - 20} more)` : ""}`);
    return notes;
  } catch { return ["ignore rules could not be compared with the intake snapshot: git failed"]; }
}

/** Pure: what a unified patch says about each file: counts, status, the added and removed lines with their line numbers, and whether it is binary (its lines cannot be read). */
interface PatchFile { path: string; status: NonNullable<DiffFile["status"]>; added: number; deleted: number; addedText: string; removedText: string; addedAt: number[]; removedAt: number[]; binary: boolean }
/** A name git put in quotes, as it is on disk: \303\251 is one byte each, and \" \\ \t \n stand for the character. */
const unquoted = (q: string): string => Buffer.concat([...q.matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gs)].map((m) => (m[1] ? Buffer.from([parseInt(m[1], 8)]) : Buffer.from(m[2] ? ({ t: "\t", n: "\n", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" } as Record<string, string>)[m[2]] ?? m[2] : m[3]!)))).toString("utf8");
/** The two names of a "diff --git" line, either of which git may have quoted; null when they cannot be told apart. */
export function namesOf(l: string): [string, string] | null {
  const plain = /^a\/(.+?) b\/(.+)$/.exec(l), m = /^(?:"a\/((?:[^"\\]|\\.)+)"|a\/(.+?)) (?:"b\/((?:[^"\\]|\\.)+)"|b\/(.+))$/.exec(l);
  return !l.includes('"') && plain ? [plain[1]!, plain[2]!] : m ? [m[1] !== undefined ? unquoted(m[1]) : m[2]!, m[3] !== undefined ? unquoted(m[3]) : m[4]!] : null;
}
function parsePatch(patch: string): PatchFile[] {
  const out: PatchFile[] = [];
  for (const chunk of patch.split(/^diff --git /m).slice(1)) {
    const lines = chunk.split("\n"), head = namesOf(lines[0] ?? "");
    if (!head) { out.push({ path: (/ "?b\/(.+?)"?$/.exec(lines[0] ?? "")?.[1] ?? lines[0] ?? "").slice(0, 300), status: "modified", added: 0, deleted: 0, addedText: "", removedText: "", addedAt: [], removedAt: [], binary: true }); continue; } // names that cannot be told apart: the change is there, and it was not read
    let status: NonNullable<DiffFile["status"]> = "modified", inHunk = false, binary = false, oldP = head[0], newP = head[1], oldN = 0, newN = 0;
    const f: PatchFile = { path: "", status, added: 0, deleted: 0, addedText: "", removedText: "", addedAt: [], removedAt: [], binary: false };
    for (const l of lines.slice(1)) {
      if (!inHunk) {
        if (l.startsWith("new file mode")) status = "added";
        else if (l.startsWith("deleted file mode")) status = "deleted";
        else if (l.startsWith("--- a/")) oldP = l.slice(6).replace(/\t.*$/, "");
        else if (l.startsWith("+++ b/")) newP = l.slice(6).replace(/\t.*$/, "");
        else if (/^Binary files .* differ$|^GIT binary patch/.test(l)) binary = true;
        else if (l.startsWith("@@")) { inHunk = true; const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l); oldN = m ? Number(m[1]) : 0; newN = m ? Number(m[2]) : 0; }
        continue;
      }
      if (l.startsWith("@@")) { const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l); oldN = m ? Number(m[1]) : 0; newN = m ? Number(m[2]) : 0; continue; }
      if (l.startsWith("+")) { f.added++; f.addedText += `${l.slice(1)}\n`; f.addedAt.push(newN++); } else if (l.startsWith("-")) { f.deleted++; f.removedText += `${l.slice(1)}\n`; f.removedAt.push(Math.max(newN, 1)); oldN++; } else if (l.startsWith(" ")) { newN++; oldN++; } // inside a hunk every +/- line is content; the +++/--- headers sit before the first @@
    }
    out.push({ ...f, path: status === "deleted" ? oldP : newP, status, binary });
  }
  return out;
}

/** The read state of one file: "read" when its lines are in addedText and removedText, "unread" when the file changed and they could not be read, or when it changed with no line
 *  to read (a new name or a new mode). */
const readState = (p: { binary: boolean; status?: DiffFile["status"]; added: number; deleted: number }): "read" | "unread" => (p.binary || (p.status === "modified" && p.added + p.deleted === 0) ? "unread" : "read");

/** Pure: DiffFiles from a unified patch (`gh pr diff`, `git diff`), for grading a diff that is not in a local checkout. Same critical rules as diffFiles; no dependency tagging (needs the old and new text), classifyRisk reads the dependency lines itself. */
export function diffFilesFromPatch(patch: string, rules: { glob: string; source: string }[]): DiffFile[] {
  return parsePatch(patch).map((p) => {
    const f: DiffFile = { path: p.path, added: p.added, deleted: p.deleted, status: p.status, addedText: p.addedText, removedText: p.removedText, addedAt: p.addedAt, removedAt: p.removedAt, text: readState(p) }, rule = criticalRuleFor(p.path, p.addedText, rules);
    if (rule) f.critical = rule;
    return f;
  });
}

/** changedFiles enriched with numstat counts and name-status; untracked files get a line count as additions. Throws on git failure. */
export function diffFiles(repoDir: string, baseSha: string, skip?: (f: string) => boolean): DiffFile[] {
  const paths = changedFiles(repoDir, baseSha, skip), stat = new Map<string, DiffFile>();
  // changedFiles hides .loki/ (runtime state), but a tracked .loki/config.json is a grading input: a change to it must stay visible to the critical rules
  try { if (safeGit(repoDir, ["diff", "--no-renames", "--name-only", baseSha, "--", ".loki/config.json"]).trim() && !paths.includes(".loki/config.json")) paths.push(".loki/config.json"); } catch { /* best effort */ }
  // -z with --no-renames: NUL-terminated simple records, so a name with a quote, backslash, tab or newline is never escaped (FC-CHANGED-PATH-QUOTED)
  for (const l of safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "--numstat", "-z", baseSha]).split("\0")) {
    const [a, d, ...p] = l.split("\t"), path = p.join("\t");
    if (path) stat.set(path, { path, added: Number(a) || 0, deleted: Number(d) || 0 });
  }
  const ns = safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-status", "-z", baseSha]).split("\0");
  for (let i = 0; i + 1 < ns.length; i += 2) {
    const f = stat.get(ns[i + 1] ?? ""), s = ns[i];
    if (f) f.status = s?.startsWith("A") ? "added" : s?.startsWith("D") ? "deleted" : "modified";
  }
  const out = paths.map((path) => {
    const f = stat.get(path);
    if (f) return f;
    let n = 0; try { const b = readFileSync(join(repoDir, path), "utf8"); n = b === "" ? 0 : b.replace(/\n$/, "").split("\n").length; } catch { /* unreadable or binary */ }
    return { path, added: n, deleted: 0, status: "added" as const };
  });
  const rules = criticalRules(repoDir, baseSha), parsed = new Map<string, PatchFile>();
  try { // FC-CRITICAL-CLASS-GRADED-LOW: the added and removed lines per file feed the diff-semantic rules and the risk reader; a read failure leaves them unread
    for (const p of parsePatch(safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "-U0", baseSha]))) parsed.set(p.path, p);
  } catch { /* best effort */ }
  for (const f of out) {
    const p = parsed.get(f.path);
    let text = p?.addedText ?? "";
    if (p) { f.addedText = p.addedText; f.removedText = p.removedText; f.addedAt = p.addedAt; f.removedAt = p.removedAt; f.text = readState(p); }
    else if (f.status === "added" || f.status === undefined) { // an untracked new file is not in the diff: its whole text is the change
      try { const body = readFileSync(join(repoDir, f.path), "utf8"); if (body.includes("\0")) throw new Error("binary"); text = body; f.addedText = body.endsWith("\n") || body === "" ? body : `${body}\n`; f.removedText = ""; f.addedAt = f.addedText === "" ? [] : f.addedText.replace(/\n$/, "").split("\n").map((_, i) => i + 1); f.removedAt = []; f.text = "read"; } catch { f.text = "unread"; }
    } else f.text = "unread"; // a tracked change the diff did not give: not read
    const rule = criticalRuleFor(f.path, text, rules); if (rule) f.critical = rule;
  }
  for (const f of out) { // TEN-GATES-18: tag manifests whose dependency set changed (advisory input; a read failure leaves it untagged)
    if (f.status === "deleted" || !MANIFEST_LOCKS.some(([m]) => m.test(f.path))) continue;
    try {
      const oldText = f.status === "added" ? "" : safeGit(repoDir, ["show", `${baseSha}:${f.path}`]);
      const newText = readFileSync(join(repoDir, f.path), "utf8");
      const patch = f.status === "added" ? newText.split("\n").map((l) => `+${l}`).join("\n") : safeGit(repoDir, ["diff", "-U0", baseSha, "--", f.path]);
      if (manifestDepsChanged(f.path, oldText, newText, patch)) f.deps = true;
    } catch { /* best effort */ }
  }
  return out;
}

/** Writes .loki/state/risk-tier.json atomically; best effort, a recording failure never fails the run. */
export function recordRisk(repoDir: string, a: RiskAssessment): string | null {
  try {
    const dir = join(repoDir, ".loki", "state"), p = join(dir, "risk-tier.json");
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${p}.tmp`, JSON.stringify(a, null, 2) + "\n"); renameSync(`${p}.tmp`, p);
    return p;
  } catch { return null; }
}

/** Words that name a failure in any tool's output; not a parser for one of them. */
const FAILURE_WORD = /panic|assert|error|fail|fatal|exception|expected|traceback|mismatch|abort|segmentation|denied|undefined|not found|cannot/i;
/** No pattern matched: the last 6 lines, plus every line naming a failure with its neighbours (1 before, 2 after), in output order, while it all fits
 *  in cap. A line that differs from an earlier one only in its numbers opens no second window. */
function unknownShape(lines: string[], cap: number): string {
  const filled = lines.map((_, i) => i).filter((i) => lines[i]!.trim()), pick = new Set(filled.slice(-6)), seen = new Set<string>();
  const size = (i: number): number => Buffer.byteLength(redactSecrets(lines[i]!), "utf8") + 1;
  let used = [...pick].reduce((n, i) => n + size(i), 0);
  for (const i of filled) {
    if (!FAILURE_WORD.test(lines[i]!)) continue;
    const key = lines[i]!.replace(/\d+/g, "0");
    if (seen.has(key)) continue;
    seen.add(key);
    const add = [i, i - 1, i + 1, i + 2].filter((k) => lines[k]?.trim() && !pick.has(k)), need = add.reduce((n, k) => n + size(k), 0);
    if (used + need > cap) continue;
    for (const k of add) pick.add(k);
    used += need;
  }
  return [...pick].sort((a, b) => a - b).map((i) => lines[i]!).join("\n");
}
/** TEN-QUALITY-01: the decisive block of a failed check's output for the fix brief. Pure: ANSI stripped, absolute repo paths made
 *  repo-relative, secrets redacted, capped at `cap` bytes. pytest "E " lines + last frame, jest/vitest Expected/Received, node/bun
 *  AssertionError, go "--- FAIL" + next lines, tsc/ruff diagnostics. Unknown shapes: unknownShape below. */
export const EXCERPT_GROUP_CAP = 1500;
export const EXCERPT_TOTAL_CAP = 6144;
/** Cut to at most cap UTF-8 bytes without leaving a partial code point (a trailing U+FFFD from the cut is stripped). */
export function truncateBytes(s: string, cap: number): string {
  const buf = Buffer.from(s, "utf8");
  return buf.length <= cap ? s : buf.subarray(0, Math.max(0, cap)).toString("utf8").replace(/\uFFFD$/, "");
}
export function failureExcerpt(out: string, repoDir = "", cap = EXCERPT_GROUP_CAP): string {
  let t = stripAnsi(out.slice(-65536)).replace(/\r/g, "");
  if (repoDir) t = t.split(repoDir.replace(/\/+$/, "") + "/").join("");
  const lines = t.split("\n").map((l) => l.replace(/\s+$/, ""));
  const pick = new Set<number>();
  const take = (i: number, n = 1): void => { for (let k = 0; k < n && i + k < lines.length; k++) if (lines[i + k]!.trim()) pick.add(i + k); };
  lines.forEach((l, i) => {
    if (/^E\s/.test(l)) take(i);
    else if (/^\s*(Expected|Received|Actual)\b/.test(l) || /^\s*expect\(.*\)\.\w+/.test(l)) take(i);
    else if (/^\s+[\w./-]+_test\.go:\d+: /.test(l) || /^\s*[-+] (?:Expected|Received)$/.test(l) || /\bAssert\.\w+\(\) Failure\b/.test(l)) take(i, /^\s*[-+] /.test(l) ? 1 : 2); // L005: go t.Errorf lines, vitest diff headers, xunit assertion messages
    else if (/^[\w./@-]+\.py:\d+: /.test(l)) take(i);
    else if (/AssertionError|^\s*(expected|actual)\b.*[:=]|^\s*(not ok|FAILED)\b/.test(l)) take(i, 3);
    else if (/^\s*--- FAIL/.test(l)) take(i, 4);
    else if (/^[\w./@-]+\.\w+(\(\d+,\d+\)|:\d+(:\d+)?)[:\s].*\b(error|TS\d+|[A-Z]{1,3}\d{3,4})\b/.test(l)) take(i);
  });
  const lastFrame = lines.map((l, i) => (/^[\w./@-]+\.py:\d+: /.test(l) ? i : -1)).filter((i) => i >= 0).pop();
  if (lastFrame !== undefined && [...pick].some((i) => /^E\s/.test(lines[i]!))) take(lastFrame);
  let body = [...pick].sort((a, b) => a - b).map((i) => lines[i]!).join("\n");
  if (!body) body = unknownShape(redactSecrets(lines.join("\n")).split("\n"), cap); // masked whole first: a picked line in the middle of a key block no longer shows its first line
  body = redactSecrets(body);
  return truncateBytes(body, cap);
}

// Wall base-run exit classification, moved from engine10/stages/wall.ts (core line budget); this module owns result classification.
// B1/B2/B3/B4 (r3, opus review of E-125): only the short-summary line names the FINAL exception -- immune to a captured stdout/stderr block forging an earlier frame (B3), or an earlier link in a chain (B4).
export function pytestCollectionIsRed(output: string, repoDir: string): boolean {
  if (/ModuleNotFoundError/.test(output)) return moduleToBeCreated(output, repoDir); // a missing module is red only when it is neither in the repo nor a declared dependency: the Wall file imports what the task creates, and after implement it must still import and pass
  const real = (p: string): string | null => { try { return realpathSync(isAbsolute(p) ? p : join(repoDir, p)); } catch { return null; } };
  const repoReal = real(repoDir); const under = (p: string): boolean => { const r = real(p); return !!repoReal && !!r && (r === repoReal || r.startsWith(`${repoReal}/`)); };
  // pytest reports an ImportError from `from x import y` via its own (short-summary-less) path; the message always carries the module's own (absolute) file, so a direct scan is unambiguous.
  const imp = /ImportError: cannot import name .* from ['"][\w.]+['"] \(([^)]+)\)/.exec(output); if (imp) return under(imp[1]!);
  // B3 (r4): captured stdout prints ABOVE the short summary, so trust only the LAST ERROR line after the final summary header, and E lines only from the first collecting block, cut at its first Captured separator. No header: fail closed.
  const hdr = [...output.matchAll(/^=+ short test summary info =+$/gm)].pop(); if (!hdr) return false;
  const cls = [...output.slice(hdr.index).matchAll(/^ERROR \S+ - (\w+Error): /gm)].pop()?.[1]; if (cls !== "AttributeError" && cls !== "NameError") return false;
  const start = output.search(/^_+ ERROR collecting /m); if (start < 0 || start > hdr.index) return false; const block = output.slice(start, hdr.index).split(/^-+ Captured .*$/m)[0]!;
  const eLines = [...block.matchAll(new RegExp(`^E {3}${cls}: (.*)$`, "gm"))]; const eLine = eLines[eLines.length - 1]; if (!eLine) return false;
  // B1 (r3): an AttributeError's frame is only where the dotted access sits, not who owns the missing attribute -- go by the message instead.
  if (cls === "AttributeError") { const m = /^module ['"]([\w.]+)['"] has no attribute/.exec(eLine[1]!); return !!m && moduleUnderRepo(repoDir, m[1]!); }
  // NameError: the raise site must be repo code, not merely an import line naming an outside module. B2 (r3): a frame path may contain a space.
  const frames = [...block.slice(0, eLine.index).matchAll(/^(.+?):\d+: in \S+\n\s*(.*)$/gm)]; const last = frames[frames.length - 1];
  return !!last && under(last[1]!) && !/^\s*(import\s|from\s\S+\s+import\b)/.test(last[2] ?? "");
}
const PY_SKIP_DIR = /^(\.|(node_modules|venv|__pycache__|dist|build|site-packages)$)/;
/** Python sources under repoDir (at most 5000); dot, vendored and build directories are never entered. Throws when repoDir itself is unreadable. */
function walkPython(repoDir: string): string[] {
  const py: string[] = [], stack = [""];
  while (stack.length && py.length < 5000) {
    const dir = stack.pop()!; let ents;
    try { ents = readdirSync(join(repoDir, dir), { withFileTypes: true }); } catch (e) { if (!dir) throw e; continue; }
    for (const e of ents) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!PY_SKIP_DIR.test(e.name)) stack.push(rel); continue; }
      if (e.name.endsWith(".py")) py.push(rel);
    }
  }
  return py;
}
/** Does the source import `name`: `import a.b`, `from a.b import x`, or for a dotted name `from a import b`. Importing a deeper module also names its parents (`import a.b.c` imports `a` and `a.b`), but importing only the parent does not name a submodule. */
function importsName(t: string, name: string): boolean {
  const q = (s: string): string => s.replace(/\./g, "\\."), dot = name.lastIndexOf(".");
  if (new RegExp(`^[ \\t]*import[ \\t]+(?:[\\w.]+(?:[ \\t]+as[ \\t]+\\w+)?[ \\t]*,[ \\t]*)*${q(name)}(?!\\w)`, "m").test(t) || new RegExp(`^[ \\t]*from[ \\t]+${q(name)}(?!\\w)`, "m").test(t)) return true;
  if (dot < 0) return false;
  const last = new RegExp(`(?<![\\w.])${name.slice(dot + 1)}(?!\\w)`);
  return [...t.matchAll(new RegExp(`^[ \\t]*from[ \\t]+${q(name.slice(0, dot))}[ \\t]+import[ \\t]+(\\([^)]*\\)|[^\\n]*)`, "gm"))].some((m) => last.test(m[1]!));
}
/** The missing module a collection error names. pytest: the first E line of the final run of E lines in the first "ERROR collecting" block, cut at its first Captured separator. Otherwise (unittest): the last line before the Ran footer. Text the test itself printed is never read. */
function missingModule(output: string): string | undefined {
  const re = /^(?:E {3})?ModuleNotFoundError: No module named '([\w.]+)'\s*$/, start = output.search(/^_+ ERROR collecting /m);
  if (start >= 0) {
    // The matched line must open the final run of E lines (the exception-type line): pytest prefixes every line of a multi-line message with E, so a raised message could otherwise carry a forged last line.
    const ls = output.slice(start).split(/^-+ Captured .*$/m)[0]!.split(/^=+ /m)[0]!.split("\n"), isE = (l: string | undefined): boolean => l !== undefined && /^E(?: {3}.*)?$/.test(l);
    let i = ls.length - 1; while (i >= 0 && !isE(ls[i])) i--;
    while (i > 0 && isE(ls[i - 1])) i--;
    return i < 0 ? undefined : re.exec(ls[i]!)?.[1];
  }
  return re.exec(output.split(/^(?:-+\n)?Ran \d+ tests? in /m)[0]!.trimEnd().split("\n").pop() ?? "")?.[1];
}
/** Red on base only for a module that is not in the repo, not declared in a dependency manifest, and not imported by any non-Wall Python file (tests included): that name is what the task creates. A dotted name is matched whole, so importing its package does not hide a new submodule. */
function moduleToBeCreated(output: string, repoDir: string): boolean {
  const name = missingModule(output); if (!name || moduleUnderRepo(repoDir, name)) return false;
  let py; try { py = walkPython(repoDir); } catch { return false; }
  if (declaresPythonDep(repoDir, name.split(".")[0]!)) return false;
  const rel = name.replace(/\./g, "/");
  return !py.some((f) => {
    if (`/${f}`.endsWith(`/${rel}.py`) || `/${f}`.endsWith(`/${rel}/__init__.py`)) return true;
    if (/(^|\/)loki_wall_/.test(f)) return false;
    try { return importsName(readFileSync(join(repoDir, f), "utf8"), name); } catch { return false; }
  });
}
function moduleUnderRepo(repoDir: string, name: string): boolean { const rel = name.replace(/\./g, "/"); return existsSync(join(repoDir, `${rel}.py`)) || existsSync(join(repoDir, rel, "__init__.py")); }
// E-125 r5: exit-1 output is red only from the real final summary, never captured text. The runner appends -rfE, so a repo's `-q` addopts (stacked to -qq, no footer) still lists FAILED lines.
function pytestExit1IsRed(output: string): boolean {
  if (/^!+ _pytest\.outcomes\.Exit\b/m.test(output)) return false; // pytest.exit(...) can print any text, incl. "1 failed"
  // ReDoS: pytest writes ", " after every count, so each earlier count must end in it; with the separator optional, \w+ and the next count's digits could split the same text many ways.
  if (/^=*\s*(\d+ \w+, )*\d+ failed\b.* in [\d.]+s/.test(output.trimEnd().split("\n").pop() ?? "")) return true;
  const hdr = [...output.matchAll(/^=+ short test summary info =+$/gm)].pop();
  return !!hdr && /^FAILED \S+/m.test(output.slice(hdr.index));
}
// B2 (r2): jest/vitest/bun red requires a parsed failed-test count above 0; unparseable output stays 0 (not_run).
function parsedFailCount(runner: RunnerName, output: string): number {
  const m = runner === "bun" ? /^\s*(\d+)\s+fail\s*$/m.exec(output)
    : runner === "jest" ? /Tests:\s*(\d+)\s+failed/i.exec(output)
    : runner === "vitest" ? /Tests\s+(\d+)\s+failed/i.exec(output) : null;
  return m ? Number(m[1]) : 0;
}
// A-103 node:test red, mirroring pytest: a missing module inside the repo or an error thrown by code under test is red; a missing bare package, or an error thrown from the Wall file itself (Jest globals), is not. A missing-module crash is not_run only when the file itself failed (no named subtest failed, spec or TAP), and any failing subtest whose error is not a Wall-file Reference/SyntaxError makes the file red, so a child process crash or printed footer cannot hide a real red. Only node's own lines count (col-0 crash text, or a failing-tests block's error line and first frame), never an assertion diff.
function nodeIsRed(f: TestRef, raw: string): boolean {
  // node 20/22 off a TTY print TAP: crash text is "# "-prefixed and a failure is a yaml block (name: 'X', stack: |-). Strip the prefix from non-counter lines so the spec-shape regexes apply.
  const o = raw.replace(/^# (?!(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms|Subtest)\b)/gm, "");
  const mod = /^Error(?: \[\w+\])?: Cannot find (?:module|package) '([^']+)'(?:(?!\u2716)[\s\S])*?\nNode\.js v/m.exec(o), top = /^(\S+):\d+\n.*\n.*\n\n?(?:ReferenceError|SyntaxError)\b/m.exec(o);
  const named = [...o.matchAll(/^(?:\u2716|\s*not ok \d+ -) (?!failing tests:)(.+?)(?: \(|$)/gm)].some((m) => !f.path.endsWith(m[1]!) && !m[1]!.endsWith(f.path)), blk = o.split("failing tests:")[1] ?? "", esm = /^SyntaxError: The requested module '([^']+)' does not provide an export named/m.exec(o), errs = [...blk.matchAll(/^ {2}(\w+Error): .*\n\s+at (?:.*\()?([^\s()]+?):\d+:\d+/gm), ...o.matchAll(/^ +name: '(\w+Error)'\n(?:.*\n)*? +stack: \|-\n\s+(?:.*\()?([^\s()]+?):\d+:\d+/gm)];
  return /^(?:#|\u2139) fail [1-9]/m.test(raw) && (/^ {2}AssertionError\b/m.test(blk) || /^ +name: 'AssertionError'/m.test(o) || (mod && !named ? /^[./]/.test(mod[1]!) : esm ? /^[./]/.test(esm[1]!) : top ? !top[1]!.endsWith(f.path) : !errs.length || errs.some((e) => !/^(?:Reference|Syntax)Error$/.test(e[1]!) || !(e[2]!.startsWith("node:") || e[2]!.endsWith(f.path))))); // ESM "cannot import name": red for a repo path, not_run for a bare package
}
// D42 (3) exit classification. B4 (r2): any "system"-interpreter result is not_run, same as verify (E-98a).
// Red: pytest exit 1/resolved 2; jest/vitest/bun a parsed failed count>0; go/cargo a readable failing test id. npm (B2, coarse): never fail.
/** FC-69: why a base run was not_run, for the receipt and console ("Wall test not executed: <file>: <reason>"). */
export function notRunReason(status: number | null, interpreter?: "project" | "system", ran?: { cmd: string; out: string }): string {
  if (interpreter === "system") return "ran under the system interpreter, not the project's, so the result proves nothing";
  if (ran?.cmd === "cargo" && status !== 0 && (spawnFailedTool(ran.out, status) === "cargo" || ((status === null || status === 127) && !checksInContainer() && !Bun.which("cargo", { PATH: process.env["PATH"] ?? "" })))) return `cargo could not start, so no test ran${installHint("cargo", ran.out)}`;
  if (status === null) return "the test runner did not start or timed out";
  if (status === 126 || status === 127) return `the test runner command was not found or not executable (exit ${status})`;
  return status === 0 ? "exit 0 but no executed test count could be confirmed" : `exit ${status} but the runner output showed no readable failing test`;
}
/** A Wall file for a feature that does not exist on base cannot build there. That is red on base only for output the BUILD TOOL itself printed with no test started: go -json build-fail/[build failed] events with no test event, cargo "could not compile" with no libtest header, javac/maven/gradle compile errors with no test summary. This is base-side evidence only: the head run must still build and pass (verify, Seal wall.passed) or the file never counts; a Wall that also fails to build on head is FAILED there. */
function buildFailedBeforeAnyTest(runner: RunnerName, raw: string): boolean {
  const out = stripAnsi(raw);
  switch (runner) {
    case "go": {
      let build = false;
      for (const x of out.split("\n")) {
        if (!x.trim() || /^go: /.test(x)) continue;
        let e: { Action?: unknown; Package?: unknown; Test?: unknown; ImportPath?: unknown; Output?: unknown };
        try { e = JSON.parse(x) as typeof e; } catch { return false; }
        if (!e || typeof e !== "object" || typeof e.Action !== "string") return false;
        if (typeof e.Test === "string" && e.Test) return false; // a test started: this is a test result, not a build failure
        if (e.Action === "build-fail" && typeof e.ImportPath === "string" && e.Package === undefined) build = true;
        if (e.Action === "output" && typeof e.Package === "string" && /^FAIL\t\S+ \[(?:build|setup) failed\]\n?$/.test(String(e.Output ?? ""))) build = true;
        if (e.Action === "pass" || e.Action === "run") return false;
      }
      return build;
    }
    case "cargo": return /^error: could not compile `[^`]+`/m.test(out) && !/^running \d+ tests?\b/m.test(out) && !/^test result: /m.test(out);
    case "javac": return /^\S+\.java:\d+: error: /m.test(out) && !/^LOKI_JAVA_TESTS: /m.test(out);
    case "maven": return /COMPILATION ERROR|Compilation failure/.test(out) && !/Tests run:/.test(out);
    case "dotnet": return dotnetBuildFailedBeforeAnyTest(out);
    case "gradle": return /Execution failed for task ':[\w:-]*compile\w*Java'/.test(out) && !/\d+ tests? completed/.test(out);
    default: return false;
  }
}
/** A jest/vitest/bun suite that never loaded because the Wall test's OWN relative import names a repo file that does not exist (the feature is absent on base) is red on base, the JS twin of nodeIsRed
 *  and pytestCollectionIsRed. Red only when the output holds at least one load-error line and EVERY such line is of that shape (importer is the test file on a path boundary, specifier starts with ./ or ../, no file,
 *  directory, extension probe, .js-to-.ts stem or index resolves for it); a bare package, another importer, or any other error stays not_run (fail-safe). */
function missingRelativeImportIsRed(f: TestRef, raw: string, repoDir: string): boolean {
  const out = stripAnsi(raw), hits: { spec: string; importer: string }[] = [];
  for (const m of out.matchAll(/Failed to load url (\S+) \(resolved id: [^)]*\) in (\S+?)\.(?: Does the file exist\?|\s|$)/g)) hits.push({ spec: m[1]!, importer: m[2]! }); // vitest
  for (const m of out.matchAll(/Cannot find module ['"]([^'"]+)['"] from ['"]([^'"]+)['"]/g)) hits.push({ spec: m[1]!, importer: m[2]! }); // jest and bun
  if (hits.length === 0) return false;
  const abs = resolve(repoDir, f.path);
  return hits.every(({ spec, importer }) => {
    if (!/^\.\.?(?:\/|$)/.test(spec) || !(abs === importer || abs.endsWith("/" + importer.replace(/^\.\//, "")) || importer.endsWith("/" + f.path) || importer === f.path)) return false;
    const target = resolve(dirname(abs), spec.replace(/[?#].*$/, ""));
    const stem = target.replace(/\.(?:jsx?|mjs|cjs)$/, ""); // a NodeNext "../src/x.js" names x.ts: a config failure, never an absent feature
    if (existsSync(target) && statSync(target).isDirectory()) return false;
    return ![target, stem].some((t) => ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json"].some((x) => existsSync(t + x) && statSync(t + x).isFile())) && !["ts", "tsx", "js", "jsx", "mjs", "cjs"].some((x) => existsSync(join(target, `index.${x}`)));
  });
}
export function classify(f: TestRef, status: number | null, output: string, repoDir: string, interpreter?: "project" | "system"): "pass" | "fail" | "not_run" {
  if (interpreter === "system") return "not_run";
  output = stripAnsi(output); // FC-69: every parser below reads plain text, whoever captured it
  if (status === null || status === 126 || status === 127) return "not_run"; if (status === 0) return f.runner !== "go" && classifyCheck({ kind: "test", ok: true, out: output, path: f.path }).result === "pass" ? "pass" : "not_run"; // go: a base pass is never uncorroborated here (corroboratePass runs where verify counts it) // FC-16: exit 0 with zero or unknown executed tests is not a pass
  if (f.runner === "unittest") return status === 1 && unittestCount(output, false) !== null ? (/unittest\.loader\._FailedTest|Failed to import test module/.test(output) ? (pytestCollectionIsRed(output, repoDir) ? "fail" : "not_run") : "fail") : "not_run"; // red only on a trusted FAILED trailer; a module that failed to import is red only when the missing name is the repo's own (pytestCollectionIsRed), else not_run, as for pytest
  if (f.runner === "pytest") return status === 1 ? (pytestExit1IsRed(output) ? "fail" : "not_run") : status === 2 ? (pytestCollectionIsRed(output, repoDir) ? "fail" : "not_run") : "not_run";
  if (f.runner === "jest" || f.runner === "vitest" || f.runner === "bun") return parsedFailCount(f.runner, output) > 0 || missingRelativeImportIsRed(f, output, repoDir) ? "fail" : "not_run";
  if (f.runner === "maven" || f.runner === "gradle" || f.runner === "javac" || f.runner === "dotnet") { const j = javaSummary(output) ?? dotnetSummary(output); return (j && j.failed > 0) || buildFailedBeforeAnyTest(f.runner, output) ? "fail" : "not_run"; } // HV1-03b: red only on a vouched summary that counts failures; a missing tool, no report or an unvouched report is not_run (verify's own exit-code path treats a compile error as fail, the safe direction)
  if (f.runner === "go" || f.runner === "cargo") return readableFailIds(f.runner, output).length > 0 || buildFailedBeforeAnyTest(f.runner, output) ? "fail" : "not_run"; // red on a readable failing test id, or on a toolchain build failure before any test started (the feature the Wall names is absent on base); a panic outside a test or unparsed output stays not_run
  return f.runner === "node" && nodeIsRed(f, output) ? "fail" : "not_run"; // npm: coarse (B2), never a per-file red
}

/** TEN-SPEED-19: LOKI_E10_BASE_JOBS, default 1 (sequential); an invalid value or one below 1 falls back to 1, capped at 16. */
export function baseJobs(): number { const n = Number(process.env.LOKI_E10_BASE_JOBS); return Number.isInteger(n) && n >= 1 ? Math.min(n, 16) : 1; }
/** PROOF-GO-PANIC (LOKI_E10_PROOF_GO_PANIC, default on, =0/off/false/no opts out): a named Go test that compiled on the base and then panicked inside the package's own
 *  non-test code (a nil dereference, an index out of range in the code the change fixes) failed by the base code's behavior, as an assertion does. cal300: 4 of the 25 merged
 *  fixes held with "test fails without the fix: yes" were held because the bug itself was the panic. All of these must hold: the test's own body in `src` asserts (t.Error,
 *  t.Fatal, t.Fail, a testify assert or require), so a bare call that only shows the old code crashed still never counts; the first stack frame of the test's package below
 *  the runtime's panic() is in a non-test file, so a panic the test raises itself (an interface assertion to a method the change invented, a nil func) never counts; and no
 *  build or setup failure, timeout, runtime fatal error or panic outside a named test (init, TestMain). */
export const proofGoPanicOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_GO_PANIC"] ?? "").trim());
const GO_TEST_ASSERTS = /\bt\.(?:Errorf?|Fatalf?|Fail|FailNow)\(|\b(?:assert|require)\.[A-Z]\w*\(/;
/** The first frame of package `pkg` (or its external `_test` package) below the last runtime panic() frame of a Go stack trace is in a non-test file. */
function goPanicInCode(trace: string, pkg: string): boolean {
  const lines = trace.split("\n"), at = lines.map((l) => /^panic\(/.test(l)).lastIndexOf(true);
  if (at < 0 || !pkg) return false;
  for (let k = at + 2; k + 1 < lines.length; k += 2) {
    const fn = lines[k]!, file = (/^\s+(\S+?\.go):\d+/.exec(lines[k + 1]!) ?? [])[1];
    if (!file) return false;
    if (fn.startsWith(`${pkg}.`) || fn.startsWith(`${pkg}_test.`)) return !file.endsWith("_test.go");
    if (file.endsWith("_test.go")) return false;
  }
  return false;
}
export function goTestPanic(out: string, src: string): boolean {
  if (!goJson(out) || !src) return false;
  const failed = new Set<string>(), trace = new Map<string, { pkg: string; test: string; text: string }>();
  for (const x of out.split("\n")) {
    if (!x.trim() || /^go: /.test(x)) continue;
    let e: { Action?: string; Package?: string; Test?: string; Output?: string }; try { e = JSON.parse(x); } catch { return false; }
    const k = `${e.Package ?? ""}::${e.Test ?? ""}`, o = e.Output ?? "";
    if (/^build-/.test(e.Action ?? "") || /\[build failed\]|\[setup failed\]|test timed out|fatal error:|^# \S|\.go:\d+:\d+: /m.test(o)) return false;
    if (e.Action === "fail" && e.Test) failed.add(k);
    if (!e.Test || e.Action !== "output") continue;
    const t = trace.get(k); if (t) t.text += o; else if (/^panic: /.test(o)) trace.set(k, { pkg: e.Package ?? "", test: e.Test, text: o });
  }
  return [...trace].some(([k, t]) => {
    if (!failed.has(k)) return false;
    const name = t.test.split("/")[0]!, m = new RegExp(`^func ${escapeRegex(name)}\\(`, "m").exec(src); if (!m) return false;
    const rest = src.slice(m.index), stop = rest.search(/\n}\s*(?:\n|$)/), body = stop < 0 ? rest : rest.slice(0, stop);
    return GO_TEST_ASSERTS.test(codeOnly(body)) && goPanicInCode(t.text, t.pkg);
  });
}
/** Go: red by assertion = the go test -json stream is whole, a test reported fail with a `file_test.go:LINE:` message (t.Error, t.Fatal, testify), and nothing else went wrong: no build failure (a test calling a function the base lacks fails that way for ANY change), no panic, no timeout, no package fail that no test explains. Anything unreadable is false (fail-closed). */
function goAssertionFailure(out: string): boolean {
  if (!goJson(out)) return false; // plain or torn output: no reading
  const failedTests = new Set<string>(), asserted = new Set<string>(); let pkgFail = false;
  for (const x of out.split("\n")) {
    if (!x.trim() || /^go: /.test(x)) continue;
    let e: { Action?: string; Package?: string; Test?: string; Output?: string }; try { e = JSON.parse(x); } catch { return false; }
    const k = `${e.Package ?? ""}::${e.Test ?? ""}`, o = e.Output ?? "";
    if (/^build-/.test(e.Action ?? "") || /\[build failed\]|\[setup failed\]|^panic[: ]|\bpanic: |test timed out|fatal error:|^# \S|\.go:\d+:\d+: /m.test(o)) return false;
    if (e.Action === "fail") { if (e.Test) failedTests.add(k); else pkgFail = true; }
    if (e.Test && e.Action === "output" && /^\s*\S+_test\.go:\d+: /.test(o)) asserted.add(k);
  }
  if (!pkgFail && failedTests.size === 0) return false;
  return failedTests.size > 0 && [...failedTests].some((k) => asserted.has(k) || [...asserted].some((a) => a.startsWith(`${k}/`)));
}
/** The errors an issue reports. observed: "Type: message" errors the issue shows as what happens now (`RuntimeError: input already opened`, also `RuntimeError('input already opened')`); an error any of whose
 *  mentions sits after should, must, expected, want, instead or the like on its line or the non-empty line above is what the issue asks for, not what it saw, and is left out. wanted: the exception types the issue asks to be raised. */
export interface ReportedErrors { observed: string[]; wanted: string[]; observedTypes?: string[]; panics?: string[] } // observedTypes, panics: REPORTED-KIND (exception types the issue shows happening, by type alone; Go panic messages it shows)
const WANTED_CUE = /\b(?:should|must|shall|expect(?:s|ed)?|want(?:s|ed)?|ought|needs? to|instead|would like|supposed to|to raise|will raise|rather)\b/i;
export function reportedErrors(task: string): ReportedErrors {
  const seen = new Map<string, boolean>(), wanted = new Set<string>();
  for (const m of task.matchAll(/(?<![\w.])([A-Z][A-Za-z0-9_]*(?:Error|Exception))(?::[ \t]*([^\n`]{3,200})|\(\s*(['"])([^'"\n]{3,200})\3\s*\))?/g)) {
    const ls = task.slice(0, m.index!).split("\n"), prev = ls.slice(0, -1).reverse().find((l) => l.trim() !== "") ?? "", before = `${prev}\n${ls[ls.length - 1]!}`, want = WANTED_CUE.test(before), msg = (m[2] ?? m[4] ?? "").trim().replace(/[\s.]+$/, ""); // before: the mention's own line and the non-empty line above ("it should raise", then the error on its own line)
    if (want) wanted.add(m[1]!);
    if (msg.length < 3) continue;
    const k = `${m[1]}: ${msg}`; seen.set(k, (seen.get(k) ?? true) && !want);
  }
  if (!reportedKindOn()) return { observed: [...seen].filter(([, ok]) => ok).map(([k]) => k), wanted: [...wanted] };
  // REPORTED-KIND: an exception shown by its qualified name (`http.client.IncompleteRead`, a traceback's last line) is observed by type even when its name
  // does not end in Error or Exception and the issue gives no exact message; a Go "panic: <message>" the issue shows is an observed panic. Neither counts after a want cue.
  const cue = (at: number): boolean => { const ls = task.slice(0, at).split("\n"), prev = ls.slice(0, -1).reverse().find((l) => l.trim() !== "") ?? ""; return WANTED_CUE.test(`${prev}\n${ls[ls.length - 1]!}`); };
  const types = new Map<string, boolean>(), panics = new Map<string, boolean>();
  for (const m of task.matchAll(/(?<![\w.])((?:[a-z_][a-z0-9_]*\.)+([A-Z][A-Za-z0-9_]*))(?::[ \t]*([^\n`]{3,200}))?(?=[`:\s(]|$)/g)) {
    const t = m[2]!, msg = (m[3] ?? "").trim().replace(/[\s.]+$/, ""), c = cue(m.index!);
    if (msg.length >= 3 && !/\.\.\.|\u2026/.test(msg)) { const k = `${t}: ${msg}`; seen.set(k, (seen.get(k) ?? true) && !c); continue; } // a quoted, non-elided message: the exact-message rule
    types.set(t, (types.get(t) ?? true) && !c);
  }
  for (const m of task.matchAll(/\bpanic: (?:runtime error: )?([^\n`\[]{8,200})/g)) { const msg = m[1]!.trim().replace(/[\s.]+$/, ""); panics.set(msg, (panics.get(msg) ?? true) && !cue(m.index!)); }
  return { observed: [...seen].filter(([, ok]) => ok).map(([k]) => k), wanted: [...wanted], observedTypes: [...types].filter(([t, ok]) => ok && !wanted.has(t) && ![...seen.keys()].some((k) => k.startsWith(`${t}: `))).map(([t]) => t), /* a type the issue quotes with an exact message keeps the exact-message rule */ panics: [...panics].filter(([, ok]) => ok).map(([p]) => p) };
}
/** REPORTED-KIND: whether assertionFailure needs the failed test file's source to judge a reported error (an exact observed error, or an observed type). */
export const reportedNeedsSource = (r: ReportedErrors): boolean => r.observed.length > 0 || (r.observedTypes?.length ?? 0) > 0;
/** REPORTED-KIND (LOKI_E10_REPORTED_KIND, default on, =0 opts out): see reportedErrors and assertionFailure. */
export const reportedKindOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_REPORTED_KIND"] ?? "").trim());
/** REPORTED-KIND, go: a test that failed on the base by panicking with a message the issue shows (panics, at least 8 characters; "runtime error: " and bracketed values
 *  ignored) and with no build or setup failure counts like an assertion. Any other panic, a build failure or a timeout still never counts. */
export function goReportedPanic(out: string, panics: readonly string[]): boolean {
  if (!panics.length || !goJson(out)) return false;
  let failedTest = false, hit = false;
  for (const x of out.split("\n")) {
    if (!x.trim() || /^go: /.test(x)) continue;
    let e: { Action?: string; Test?: string; Output?: string }; try { e = JSON.parse(x); } catch { return false; }
    const o = e.Output ?? "";
    if (/^build-/.test(e.Action ?? "") || /\[build failed\]|\[setup failed\]|test timed out|fatal error:|^# \S|\.go:\d+:\d+: (?!.*panic)/m.test(o)) return false;
    if (e.Action === "fail" && e.Test) failedTest = true;
    const pm = /\bpanic: (?:runtime error: )?([^\n]*)/.exec(o); if (pm) { const got = pm[1]!.replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim(); if (panics.some((p) => p.length >= 8 && got.includes(p.replace(/\s+/g, " ").trim()))) hit = true; }
  }
  return failedTest && hit;
}
/** pytest: the body of each test function the base run names as failed (FAILED/SUBFAILED node ids) asserts a result against a non-trivial expected value (assertEqual and kin, or `assert a == b`
 *  with two different sides and no bare None/True/False), or expects an issue-requested exception type other than the observed one (pytest.raises / assertRaises). A bare call, a re-raise,
 *  `is not None` or truthiness is not. Any failed test whose function cannot be found in `src` makes this false. */
export function assertsResult(src: string, output: string, rep: ReportedErrors): boolean {
  const names = [...new Set([...stripAnsi(output).matchAll(/^(?:SUB)?FAILED(?:\([^)\n]*\))?\s+\S*::(\w+)(?:\[[^\]\s]*\])?(?:\s|$)/gm)].map((m) => m[1]!))];
  if (names.length === 0) return false;
  const lines = src.split("\n"), observedTypes = new Set(rep.observed.map((e) => e.slice(0, e.indexOf(":"))));
  const trivial = (x: string): boolean => /^(?:None|True|False)$/.test(x.trim()) || x.trim() === "";
  const strong = (body: string): boolean => {
    const code = body.replace(/#[^\n]*/g, "");
    if (/\bself\.assert(?:Equal|ListEqual|TupleEqual|DictEqual|SetEqual|SequenceEqual|CountEqual|AlmostEqual|MultiLineEqual)\s*\(/.test(code)) return true;
    for (const m of code.matchAll(/^\s*assert\s+(.+?)\s*==\s*(.+?)\s*(?:,.*)?$/gm)) if (!trivial(m[1]!) && !trivial(m[2]!) && m[1]!.trim() !== m[2]!.trim()) return true;
    for (const m of code.matchAll(/\b(?:pytest\.raises|self\.assertRaises(?:Regex)?)\s*\(\s*(?:\w+\.)*(\w+)/g)) if (rep.wanted.includes(m[1]!) && !observedTypes.has(m[1]!)) return true;
    return false;
  };
  return names.every((n) => {
    const at = lines.findIndex((l) => new RegExp(`^(\\s*)(?:async\\s+)?def\\s+${n}\\s*\\(`).test(l)); if (at < 0) return false;
    const ind = /^(\s*)/.exec(lines[at]!)![1]!.length, body: string[] = [];
    for (const l of lines.slice(at + 1)) { if (l.trim() !== "" && /^(\s*)/.exec(l)![1]!.length <= ind) break; body.push(l); }
    return strong(body.join("\n"));
  });
}
const MISSING_API = /^(?:Import|ModuleNotFound|Attribute|Name|UnboundLocal|Syntax|Indentation)Error\b|^TypeError: .*(?:unexpected keyword argument|positional argument|required (?:positional|keyword-only) argument|is not callable|takes no arguments)/; // a call the base cannot make, even when the issue quotes it
/** The failure kinds of a pytest run (already ANSI-stripped): each FAILED/SUBFAILED summary line's " - reason", or the traceback's E lines when a narrow terminal cut a reason. null when no test failed. */
function pytestFailureKinds(out: string): string[] | null {
  const f = [...out.matchAll(/^(?:SUB)?FAILED(?:\([^)\n]*\))?\s+\S+(?:\s+-\s+(.*))?$/gm)].map((m) => (m[1] ?? "").trim()); // SUBFAILED(...): a failed unittest subTest
  if (f.length === 0) return null;
  return f.every((r) => r !== "" && !r.endsWith("...")) ? f : [...out.matchAll(proofDidNotRaiseOn() ? /^E\s+((?:assert\b|Failed: DID NOT RAISE\b|[A-Za-z_.]*(?:Error|Exception))\S*)/gm : /^E\s+((?:assert\b|[A-Za-z_.]*(?:Error|Exception))\S*)/gm)].map((m) => m[1]!); // a narrow terminal cuts the " - reason" from the summary line, or ends it in "..." ("AssertionEr..."): read the traceback's E lines instead
}
/** True only when a red test file failed on assertions: every reported failure is an assertion (vitest also counts a file whose failing cases are assertions beside absent-value errors, see PROOF-PER-CASE), and none is an import, collection, attribute, type or reference error (a test that calls code the base lacks fails that way for ANY change, so it proves nothing about the fix). Only pytest and vitest output is read; every other runner is false (fail-closed: the run reads NOT PROVEN).
 *  `reported` (pytest; reportedErrors of the issue) and `src` (the test file): a failure that is not an assertion still counts when its exception type and message are exactly an error the issue shows as observed, the failed test asserts a result (assertsResult) (more-itertools#1277: the issue quotes "RuntimeError: input already opened" and the base raises exactly that), every other failure is an assertion or a reported error, and none is a missing-API error. An exception the issue does not report stays not-proof. */
export function assertionFailure(runner: string, output: string, reported: ReportedErrors = { observed: [], wanted: [] }, src = ""): boolean {
  const out = stripAnsi(output);
  if (runner === "pytest") { // red by assertion: at least one failure is an assertion and none is a missing-API error (import, attribute, name, type, syntax). A behavioral error beside it (OverflowError, ValueError) is the bug itself, not an absent API.
    if (/^ERROR\s|errors? during collection/m.test(out)) return false;
    const kinds = pytestFailureKinds(out);
    if (kinds === null) return false;
    const asserted = pytestKindsAreAssertion(kinds) || (proofDidNotRaiseOn() && pytestDidNotRaise(kinds));
    const oTypes = reportedKindOn() ? reported.observedTypes ?? [] : [];
    if (asserted || (reported.observed.length === 0 && oTypes.length === 0) || !assertsResult(src, out, reported)) return asserted; // the reported-error path needs a test that asserts a result (review of #545: a bare call, a re-raise or `is not None` passed with a wrong fix)
    const norm = (x: string): string => x.replace(/\s+/g, " ").trim().replace(/[\s.]+$/, ""), want = new Set(reported.observed.map(norm));
    const raised = [...out.matchAll(reportedKindOn() ? /^E\s+((?:[A-Za-z_][\w]*\.)*[A-Za-z_]\w*(?:Error|Exception)|(?:[a-z_]\w*\.)+[A-Z]\w*)(?::[ \t]*(.*))?$/gm : /^E\s+((?:[A-Za-z_][\w]*\.)*[A-Za-z_]\w*(?:Error|Exception))(?::[ \t]*(.*))?$/gm)].map((m) => norm(`${m[1]!.split(".").pop()!}: ${m[2] ?? ""}`)); // REPORTED-KIND: a qualified exception name not ending in Error (http.client.IncompleteRead) is read too // E lines carry the exception and its message; a dotted module prefix is dropped
    if (raised.length > 0 && raised.some((r) => want.has(r)) && raised.every((r) => want.has(r) || /^AssertionError\b/.test(r)) && !raised.some((r) => MISSING_API.test(r)) && !kinds.some((k) => MISSING_API.test(k))) return true;
    if (!oTypes.length) return false;
    const types = [...out.matchAll(/^E\s+((?:[A-Za-z_]\w*\.)*([A-Z]\w*))(?::|\s*$)/gm)].map((m) => m[2]!), ot = new Set(oTypes); // REPORTED-KIND: by type alone, the qualified name's last segment
    return types.some((t) => ot.has(t)) && types.every((t) => ot.has(t) || t === "AssertionError") && !types.some((t) => MISSING_API.test(`${t}: `)) && !kinds.some((k) => MISSING_API.test(k) || MISSING_API.test(k.replace(/^(?:[a-z_]\w*\.)+/, "")));
  }
  if (runner === "vitest") { const c = proofPerCaseOn() ? vitestCases(out) : null, bare = proofBareErrorOn() && (c?.some((x) => x.bare) ?? false); return (vitestErrorsAreAssertion(out) && !bare) || (c !== null && casesRedByAssertion(c.map((x) => x.cls))); } // PROOF-BARE-ERROR: a failure block with no error-kind line disqualifies the file when the section parses
  if (runner === "go") return goAssertionFailure(out) || (proofGoPanicOn() && goTestPanic(out, src)) || (reportedKindOn() && goReportedPanic(out, reported.panics ?? []));
  if ((runner === "node" || runner === "jest" || runner === "mocha" || runner === "bun") && assertJsOn()) return jsAssertionFailure(out);
  if (runner === "unittest" && assertUnittestOn()) return unittestAssertionFailure(out);
  return false;
}
/** Why a test failed on the base commit (#890). assertion: it compared a value and the value was wrong. missing name: something it calls, imports or reads is not
 *  there. timeout: it did not end. crash: anything else (an error the code threw, a process that died, a build that failed). */
export type FailureClass = "assertion" | "missing name" | "crash" | "timeout";
const MISSING_NAME_RE = /\bis not a (?:function|constructor)\b|\bis not defined\b|does not provide an export named|[Ee]xport named '[^']+' not found|is not exported (?:by|from)|Cannot find (?:module|package)|Failed to resolve import|Failed to load url|cannot import name|No module named|has no attribute '|\bundefined: \w|cannot find (?:function|value|type|symbol|method)|\bundefined \(type .* has no field or method/i;
/** A call that does not fit the declaration it names, in the words of each language: what is missing is a parameter, and the first group is whose. */
export const CALL_DOES_NOT_FIT: readonly RegExp[] = [
  /\b([A-Za-z_]\w*)\(\) (?:got an unexpected keyword argument|takes (?:no|from \d+ to \d+|\d+) (?:keyword |positional )?arguments?|missing \d+ required)/g, /(?:not enough|too many) arguments in call to ([\w.]+)/g,
  /error\[E0061\](?:(?!error\[)[\s\S])*?defined here(?:(?!error\[)[\s\S])*?\bfn (\w+)/g, /\b(?:constructor|method) (\w+) in \w+ [\w.$<>,?]+ cannot be applied to given types/g,
  /'(?:[\w.]+\.)?(\w+)' does not contain a constructor that takes/g, /No overload for method '(\w+)' takes/g,
];
/** The class of one failure's text: a report's message, or a whole run whose runner is not read by assertionFailure. */
export function failureClassOf(text: string): FailureClass {
  const t = stripAnsi(text);
  if (MISSING_NAME_RE.test(t) || CALL_DOES_NOT_FIT.some((re) => t.search(re) >= 0)) return "missing name";
  if (/\btest timed out\b|exceeded timeout of|\bTimeoutError\b|^E?\s*Failed: Timeout/im.test(t)) return "timeout";
  return /\bAssertionError\b|\bERR_ASSERTION\b|^E?\s*assert\b|\bexpect(?:ed)?\b|_test\.go:\d+: |DID NOT RAISE|assertion .* failed/im.test(t) ? "assertion" : "crash";
}
/** An unchanged integration test can still take its inputs, oracle or choice of
 * assertions from changed code. Limit proof to unconditional calls on scalar
 * literals. Discovery and the normal full suite remain unrestricted. */
export function directCargoCases(src: string): string[] {
  if (!src || src.length > 200_000) return [];
  const text = blankComments(src, "test.rs").trim();
  const imports = /use\s+\w+(?:::\w+)+\s*;\s*/y, test = /#\[test\]\s*fn\s+([a-zA-Z_]\w*)\s*\(\s*\)\s*\{([^{}]*)\}\s*/y;
  const check = /(?:std::)?assert_eq!\s*\(\s*(?:\w+::)*\w+\s*\(([^()]*)\)\s*,\s*([^(),]+),?\s*\)\s*;?\s*/y;
  const literal = (x: string) => /^(?:true|false|-?\d[\d_]*(?:\.\d[\d_]*)?|"[^"\\]*")$/.test(x.trim());
  const names = new Set<string>();
  for (let at = 0; at < text.length;) {
    imports.lastIndex = test.lastIndex = at;
    if (imports.test(text)) { at = imports.lastIndex; continue; }
    const m = test.exec(text);
    if (!m || names.has(m[1]!)) return [];
    names.add(m[1]!);
    const body = m[2]!.trim();
    if (!body) return [];
    for (let pos = 0; pos < body.length;) {
      check.lastIndex = pos;
      const a = check.exec(body);
      if (!a || !literal(a[2]!) || !a[1]!.split(",").every(literal)) return [];
      pos = check.lastIndex;
    }
    at = test.lastIndex;
  }
  return [...names];
}
/** A standard libtest equality failure in a pre-existing Cargo integration test. Require the
 *  complete single-target result, the failing test and its own assert_eq! source location.
 *  A panic in the library, a helper, a compiler message, or another test is not that evidence. */
function cargoEquality(out: string, path: string, src: string): boolean {
  const text = stripAnsi(out), ids = readableFailIds("cargo", text), lines = cargoLines(text);
  const id = ids[0], segs = cargoSegs(lines), group = segs[0];
  if (ids.length !== 1 || !id || !directCargoCases(src).includes(id) || segs.length !== 1 || !group ||
      !/^tests\/[A-Za-z0-9_][A-Za-z0-9_-]*\.rs$/.test(path)) return false;
  const targets = text.split("\n").filter((l) => /^\s*Running /.test(l));
  if (targets.length !== 1 || !targets[0]!.trim().startsWith("Running " + path + " (")) return false;
  const tail = /^test result: FAILED\. (\d+) passed; 1 failed; 0 ignored; 0 measured; 0 filtered out;/.exec(group.body.at(-1) ?? "");
  if (!tail || +tail[1]! + 1 !== group.n || group.body.at(-2)?.trim() !== id || group.body.at(-3) !== "failures:" ||
      lines.filter((l) => /^---- .+ stdout ----$/.test(l)).length !== 1 || lines.filter((l) => /^test .+ \.\.\. FAILED$/.test(l)).length !== 1) return false;
  const i = lines.indexOf("---- " + id + " stdout ----"), panic = /^thread '(\w+)'(?: \(\d+\))? panicked at ([^:]+):(\d+):(\d+):$/.exec(lines[i + 1] ?? "");
  if (i < 0 || !panic || panic[1] !== id || panic[2] !== path || lines.filter((l) => l.includes("panicked at ")).length !== 1 ||
      lines[i + 2] !== "assertion `left == right` failed" ||
      !/^\s*left: \S/.test(lines[i + 3] ?? "") || !/^\s*right: \S/.test(lines[i + 4] ?? "")) return false;
  const rows = src.split(/\r?\n/), at = +panic[3]! - 1, column = +panic[4]! - 1, row = rows[at];
  if (!row || column < 0 || !/^(?:std::)?assert_eq!\s*\(/.test(row.slice(column)) || /macro_rules!|use [^;]*assert_eq\b|#\s*\[\s*path\s*=|\binclude(?:_str|_bytes)?!\s*\(/.test(src)) return false;
  const before = rows.slice(0, at).concat(row.slice(0, column)).join("\n");
  return /[;{]\s*$/.test(before) && new RegExp("(?:^|\\n)\\s*#\\[test\\]\\s*fn\\s+" + id + "\\s*\\(\\s*\\)\\s*\\{[^{}]*$").test(before);
}
/** The class of one test file's run on the base commit. `status` null: the run was stopped by its time limit or never started. */
export function baseFailureClass(runner: string, output: string, status: number | null, reported?: ReportedErrors, src = "", oldCargoPath?: string): FailureClass {
  if (status === null) return "timeout";
  if (runner === "cargo" && status === 101 && oldCargoPath && cargoEquality(output, oldCargoPath, src)) return "assertion";
  if (assertionFailure(runner, output, reported, src)) return "assertion";
  const read = failureClassOf(output);
  return read === "assertion" ? "crash" : read; // assertionFailure already said it was not red by assertion
}
/** SPAWN-NOT-RUN (LOKI_E10_SPAWN_NOT_RUN, default on, =0 opts out): the tool a failed check could not start, or null. A wrapper that could not spawn its tool
 *  (`uv run -- ruff`: "error: Failed to spawn: `ruff`"), a shell that could not find it (exit 127, "ruff: command not found"), or node's "spawn ruff ENOENT",
 *  and only when that is essentially all the output (at most 6 non-empty lines), so a test that itself spawns a missing program still reads as its own failure. */
const UV_PROGRESS = /^\s*(?:Using CPython|Creating virtual environment|Building |Built |Installed \d+ packages?|Uninstalled \d+ packages?|Resolved \d+ packages?|Prepared \d+ packages?|Audited \d+ packages?|Downloading |Downloaded )/; // printed by `uv run` before it starts the tool; a first run in a new environment prints five or more
export const spawnNotRunOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_SPAWN_NOT_RUN"] ?? "").trim());
export function spawnFailedTool(out: string, exitCode: number | null): string | null {
  if (!spawnNotRunOn() || exitCode === 0) return null;
  if (sandboxRefused(out, exitCode)) return SANDBOX_HOLD; // the command never began: never a code failure
  const t = stripAnsi(out), lines = t.split("\n").filter((l) => l.trim() !== "" && !UV_PROGRESS.test(l)); // uv's own setup lines are not the tool's output
  if (lines.length > 6) return null;
  if (/^error: (?:rustup could not choose a version of cargo|no override and no default toolchain|(?:override )?toolchain '[^'\n]+' is not installed|missing manifest in toolchain '[^'\n]+'|custom toolchain '[^\n]+' specified in override file '[^\n]+' is not installed|'cargo' is not installed for the toolchain)/m.test(t)) return "cargo"; // rustup's cargo is on PATH and has no toolchain to start
  if (/^info: syncing channel updates for /.test(lines.find((l) => !l.startsWith("warning: ")) ?? "") && lines.every((l) => /^(?:info|warning|error|help|note): /.test(l)) && /^error: (?:could not download |no release found for )/m.test(t)) return "cargo"; // rustup tried to fetch the named toolchain first and could not: cargo never ran
  const uv = /^\s*error: Failed to spawn: `([^`]+)`/m.exec(t); if (uv) return uv[1]!;
  const sh = exitCode === 127 ? /^(?:(?:\S*sh|loki-check): (?:line \d+: )?)?([\w.+-]+): (?:command )?not found\s*$/m.exec(t) ?? /^timeout: failed to run command ['\u2018]([\w.+-]+)['\u2019]: No such file or directory\s*$/m.exec(t) : null; if (sh) return sh[1]!; // loki-check and timeout: a container check whose tool is not in the image
  const en = /\bspawn ([\w./+-]+) ENOENT\b/.exec(t); return en ? en[1]! : null;
}
/** NOT-STARTED: true when `out`, printed by a tool that ran in `cwd`, names a file of the repository (`files`: its paths, relative to `repoDir`) or gives a line and column in a
 *  path that is not an installed one. A tool that says so ran and found something, so its failure is a finding. What only names a package, or a log outside the repository, does not. */
export function namesRepoFile(out: string, repoDir: string, cwd: string, files: ReadonlySet<string>): boolean {
  const roots = [...new Set([repoDir, (() => { try { return realpathSync(repoDir); } catch { return repoDir; } })()])], here = relative(repoDir, cwd);
  for (const w of stripAnsi(out).split(/[\s"'`<>\[\]{}|=;]+/)) {
    const at = /[:(]\d+[,:]\d+/.test(w), p = w.replace(/^\(+/, "").replace(/^file:\/\//, "").replace(/(?:\(\d|:\d+(?=[:),.]|$)).*$/, "").replace(/[),.:]+$/, "").replace(/^\.\//, "");
    if (p === "") continue;
    const root = roots.find((r) => p.startsWith(`${r}/`)), rel = root ? p.slice(root.length + 1) : p;
    if (files.has(rel) || (!isAbsolute(p) && files.has(join(here, p)))) return true;
    if (at && /\.\w+$/.test(p) && (root !== undefined || !isAbsolute(p)) && !/(?:^|\/)node_modules\/|^node:/.test(rel)) return true;
  }
  return false;
}
/** ASSERT-UNITTEST (LOKI_E10_ASSERT_UNITTEST, default on, =0 opts out): python -m unittest red by assertion. At least one FAIL: block, every FAIL: block ends in an
 *  AssertionError (what every TestCase.assert* raises), and no ERROR: block at all (a raised exception, including an import that failed: unittest.loader._FailedTest). */
export const assertUnittestOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_ASSERT_UNITTEST"] ?? "").trim());
export function unittestAssertionFailure(out: string): boolean {
  const t = stripAnsi(out);
  if (/^ERROR: /m.test(t) || /unittest\.loader\._FailedTest|Failed to import test module/.test(t)) return false;
  const blocks = t.split(/^={20,}\s*$/m).filter((b) => /^\s*FAIL: /.test(b));
  return blocks.length > 0 && blocks.every((b) => /^AssertionError\b/m.test(b));
}
/** ASSERT-JS (LOKI_E10_ASSERT_JS, default on, =0 opts out): node:test, jest and mocha red by assertion. At least one failure is an assertion (node:assert's
 *  AssertionError / ERR_ASSERTION, chai's AssertionError, jest's `expect(received).<matcher>` report), and none is a missing-API or load failure: a value that is
 *  not a function or constructor, a ReferenceError, a SyntaxError, a module that cannot be found, an export that does not exist, or a suite that failed to load. */
export const assertJsOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_ASSERT_JS"] ?? "").trim());
const JS_ASSERTED = /\bAssertionError\b|\bERR_ASSERTION\b|\bexpect\((?:received|value)\)\.\w+/;
const JS_MISSING_API = /\bTypeError: [^\n]*\bis not a (?:function|constructor)\b|\bReferenceError: |\bSyntaxError: |Cannot find module|ERR_MODULE_NOT_FOUND|does not provide an export named|is not exported|Test suite failed to run|failureType: '(?:hookFailed|cancelledByParent)'|test failed to load/;
export function jsAssertionFailure(out: string): boolean { const t = stripAnsi(out); return JS_ASSERTED.test(t) && !JS_MISSING_API.test(t); }
/** PROOF-DID-NOT-RAISE (LOKI_E10_PROOF_DID_NOT_RAISE, default on, =0/off/false/no opts out): pytest's `Failed: DID NOT RAISE <class X>` is the failed expectation of a
 *  `pytest.raises` block whose call ran to its end on the base: an assertion about behavior, not an absent API (that raises NameError, ImportError, AttributeError, TypeError
 *  inside the block, which pytest reports as that error). cal300: 2 of the 25 merged fixes whose own test failed on the base were held on this reading alone. */
export const proofDidNotRaiseOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_DID_NOT_RAISE"] ?? "").trim());
export const pytestDidNotRaise = (kinds: string[]): boolean => kinds.some((k) => /^Failed: DID NOT RAISE\b/.test(k)) && kinds.every((k) => /^(?:assert\b|AssertionError\b|Failed: DID NOT RAISE\b)/.test(k));
/** The one pytest red-by-assertion rule (assertionFailure per file): at least one failure kind is an assertion and none is a missing-API error. */
export const pytestKindsAreAssertion = (kinds: string[]): boolean => kinds.some((k) => /^(?:assert\b|AssertionError\b)/.test(k)) && !kinds.some((k) => /^(?:Import|ModuleNotFound|Attribute|Name|UnboundLocal|Type|Syntax|Indentation)Error\b/.test(k));
/** The one vitest red-by-assertion rule (assertionFailure per file): every reported error is an AssertionError. */
export const vitestErrorsAreAssertion = (text: string): boolean => { const e = [...stripAnsi(text).matchAll(/^\s*((?:[A-Za-z]*Error))(?:\s*\[[^\]]*\])?:/gm)].map((m) => m[1]!); return e.length > 0 && e.every((k) => k === "AssertionError"); };
/** PROOF-PER-CASE (LOKI_E10_PROOF_PER_CASE, default on, =0 opts out): the unit of a fail-then-pass proof is the failing test CASE, not the file. A red file counts as red by
 *  assertion when at least one failing case fails by assertion alone and every other failing case fails with the runtime's own absent-value error (a call or read of
 *  something the base lacks). Any other kind of error, an error with a cause, and any failure outside a case (suite load, unhandled error, logged error) still
 *  disqualifies the file. FireLater#79: one sibling "is not a function" case took the proof from every assertion case in the file. */
export const proofPerCaseOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_PER_CASE"] ?? "").trim());
export type CaseClass = "assert" | "missing" | "other";
/** Runner-agnostic: at least one case fails by assertion and no case fails for any other reason than an absent value. */
export const casesRedByAssertion = (cases: readonly CaseClass[]): boolean => cases.length > 0 && !cases.includes("other") && cases.includes("assert");
const VT_KIND = /^\s*((?:[A-Za-z]*Error))(?:\s*\[[^\]]*\])?:.*$/gm;
const VT_ABSENT = /^\s*TypeError: .*(?:\bis not a function\b|\bCannot read properties of undefined\b)/; // the two shapes measured on FireLater#79 (loki-2, loki-3); every other TypeError ("fetch failed", "Invalid URL") stays "other"
/** PROOF-BARE-ERROR (LOKI_E10_PROOF_BARE_ERROR, default on, =0 opts out; #735): a vitest failure block with no error-kind line at all (a thrown DatabaseException, HTTP404Error or a bare string, printed
 *  "Unknown Error: boom") disqualifies the file when the "Failed Tests" section parses, as a sibling named DatabaseError already does. The old whole-file reader only sees names matching [A-Za-z]*Error, so it read
 *  an assertion case beside such a block as red by assertion. =0 restores the 11.195.0 reader exactly; LOKI_E10_PROOF_PER_CASE=0 still restores 11.194.0. */
export const proofBareErrorOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_BARE_ERROR"] ?? "").trim());
export interface VitestCase { cls: CaseClass; bare: boolean }
/** vitest's default reporter, engine stream order (stdout then stderr): one record per failure block of the "Failed Tests" section, or null when the output is not that shape. asserted: a FAIL block whose error-kind lines are all AssertionError (with or without "Caused by:"); bare: no error-kind line at all; frames: its stack-frame lines. */
export function vitestCases(text: string): VitestCase[] | null {
  const lines = stripAnsi(text).split("\n"), at = lines.findIndex((l) => /^\s*\u23af+\s*Failed Tests \d+\s*\u23af+\s*$/.test(l));
  if (at < 0) return null;
  if (lines.some((l) => /^\s*\u23af+\s*(?:Failed Suites|Unhandled (?:Errors?|Rejections?)|Uncaught Exception)\b/.test(l))) return null;
  if (lines.slice(0, at).join("\n").match(VT_KIND)) return null;
  const blocks: string[][] = [[]];
  for (const l of lines.slice(at + 1)) { if (/^\s*\u23af+\[\d+\/\d+\]\u23af+\s*$/.test(l)) blocks.push([]); else blocks[blocks.length - 1]!.push(l); }
  const tail = blocks.pop()!; if (tail.join("\n").match(VT_KIND)) return null;
  return blocks.map((b) => {
    const first = b.find((l) => l.trim() !== "") ?? "", k = b.join("\n").match(VT_KIND) ?? [], fail = /^\s*FAIL\s/.test(first), allAssert = k.every((l) => /^\s*AssertionError:/.test(l));
    const cls: CaseClass = !fail || k.length === 0 || b.some((l) => /^\s*Caused by:/.test(l)) ? "other" : allAssert ? "assert" : k.every((l) => VT_ABSENT.test(l)) ? "missing" : "other";
    return { cls, bare: k.length === 0 };
  });
}
export const vitestCaseClasses = (text: string): CaseClass[] | null => vitestCases(text)?.map((c) => c.cls) ?? null;
const CASE_CHAIN = new Set(["only", "skip", "todo", "each", "for", "concurrent", "sequential", "fails", "runIf", "skipIf"]); // test.extend is NOT a case: it returns a test function
interface CaseSpan { start: number; end: number; l0: number; l1: number }
const bracketsBalance = (m: string): boolean => { let d = 0; for (const ch of m) { if (ch === "(" || ch === "[" || ch === "{") d++; else if (ch === ")" || ch === "]" || ch === "}") { d--; if (d < 0) return false; } } return d === 0; };
/** The recognized test cases of a JS/TS source (outermost it/test calls, member chain from CASE_CHAIN only), on the offset-preserving masked source `m`; null when the source does not split cleanly.
 *  #736: line numbers come from one index of the source's newline offsets (a binary search per case), not a rescan of the source from offset 0 per case. */
function caseSpans(src: string, m: string): CaseSpan[] | null {
  const spans: CaseSpan[] = [], re = /(?<![\w$.])(?:it|test)\b((?:\s*\.\s*[A-Za-z]+)*)\s*(?=[(`])/g;
  if (!bracketsBalance(m)) return null; // the masker does not know regex literals, so one holding a quote or a bracket lands here
  const nl: number[] = []; for (let k = src.indexOf("\n"); k >= 0; k = src.indexOf("\n", k + 1)) nl.push(k);
  const lineOf = (off: number): number => { let lo = 0, hi = nl.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (nl[mid]! < off) lo = mid + 1; else hi = mid; } return lo + 1; };
  for (let x = re.exec(m); x; x = re.exec(m)) {
    if (!(x[1] ?? "").split(".").map((s) => s.trim()).filter(Boolean).every((c) => CASE_CHAIN.has(c))) continue;
    let i = x.index + x[0].length, calls = 0;
    for (;;) {
      while (i < m.length && /\s/.test(m[i]!)) i++;
      if (m[i] === "`") { const j = m.indexOf("`", i + 1); if (j < 0) return null; i = j + 1; calls++; continue; }
      if (m[i] !== "(") break;
      let depth = 0, j = i; for (; j < m.length; j++) { const ch = m[j]!; if (ch === "(" || ch === "[" || ch === "{") depth++; else if (ch === ")" || ch === "]" || ch === "}") { depth--; if (depth === 0) break; } }
      if (j >= m.length) return null; i = j + 1; calls++;
    }
    if (calls === 0 || (spans.length > 0 && x.index < spans[spans.length - 1]!.end)) continue;
    spans.push({ start: x.index, end: i, l0: lineOf(x.index), l1: lineOf(i - 1) }); re.lastIndex = i;
  }
  return spans;
}
/** The first and last line of every recognized test case of a JS or TS source, in order; null for any other source and one that does not split cleanly. */
export const caseLines = (path: string, src: string): [number, number][] | null => (langOf(path) !== "ts" ? null : caseSpans(src, maskCode(src, "ts"))?.map((x): [number, number] => [x.l0, x.l1]) ?? null);
/** TEN-SPEED-18: LOKI_E10_VERIFY_JOBS, an integer 1..8; unset, invalid or below 1 means 1. */
export const verifyJobs = (): number => { const n = Number.parseInt(process.env["LOKI_E10_VERIFY_JOBS"] ?? "", 10); return Number.isFinite(n) && n >= 1 ? Math.min(n, 8) : 1; };
/** TEN-SPEED-19: map items through an async fn with at most `jobs` in flight; results keep input order. */
export async function mapPool<T, R>(items: T[], jobs: number, fn: (item: T) => Promise<R>, stop: () => boolean = () => false): Promise<R[]> { // stop() true: no new item starts; their slots stay empty
  const out: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(Math.max(1, jobs), items.length) }, async () => { while (next < items.length && !stop()) { const i = next++; out[i] = await fn(items[i]!); } }));
  return out;
}
// A SIGKILL of the owner (a worker group kill on cancel or cap) cannot run its cleanup, so a detached runner group would outlive it. This watcher
// runs in its own group, polls the owner and SIGKILLs the runner group once the owner is gone; the owner kills the watcher at a normal finish.
const WATCHDOG = `const O = __O__, G = __G__; setInterval(() => { try { process.kill(O, 0); } catch { try { process.kill(-G, "SIGKILL"); } catch {} process.exit(0); } }, 200);`;
const watchdogArgv = (): string[] => [process.execPath, ...SAFE_BUN_FLAGS, "-e", WATCHDOG];
function startWatchdog(pgid: number | undefined): ChildProcess | undefined {
  if (!pgid) return undefined;
  const [bin, ...a] = watchdogArgv(); a[a.length - 1] = WATCHDOG.replace("__O__", String(process.pid)).replace("__G__", String(pgid));
  try { const w = spawn(bin!, a, { detached: true, stdio: "ignore", env: { PATH: process.env["PATH"] ?? "" } }); w.on("error", () => {}); w.unref(); return w; } catch { return undefined; }
}
// Bun's spawnSync ignores `detached`, so the sync path cannot lead its own process group. It runs the command through this launcher (a child of the same runtime) which does lead one, kills the whole group at the timeout and prints {status, output}. The test env travels on stdin and the launcher itself gets only PATH, so the command never inherits the parent env.
const GROUP_LAUNCHER = `const { spawn } = require("node:child_process"); const fs = require("node:fs"); const [cmd, args, cwd, ms, wd, env, sil, kit, watchS, sampleS] = JSON.parse(fs.readFileSync(0, "utf8")); const MAX = 1048576; let out = "", err = "", to = false, fin = false, last = Date.now(), tot = 0, hung = null;
const c = spawn(cmd, args, { cwd: cwd || undefined, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
let w; try { const a = wd.slice(1); a[a.length - 1] = a[a.length - 1].replace("__O__", String(process.pid)).replace("__G__", String(c.pid)); w = spawn(wd[0], a, { detached: true, stdio: "ignore", env: { PATH: process.env.PATH || "" } }); w.on("error", () => {}); } catch {}
const kill = (s) => { try { process.kill(-c.pid, s); } catch { try { c.kill(s); } catch {} } };
const done = (code, sig) => { if (fin) return; fin = true; kill("SIGKILL"); try { w.kill("SIGKILL"); } catch {} const b = Buffer.from(JSON.stringify({ status: to || sig ? null : code, output: out + "\\n" + err, hung })); for (let i = 0; i < b.length;) { try { i += fs.writeSync(1, b, i); } catch (e) { if (e.code !== "EAGAIN") break; } } process.exit(0); };
const expire = () => { to = true; kill("SIGTERM"); setTimeout(() => done(null, 1), 1000); }; if (ms) setTimeout(expire, Math.min(ms, 2147483647)); if (sil) { try { eval(kit)(require).guard({ pgid: c.pid, bytes: () => tot, stretchS: watchS, sampleS, onHung: (v) => { hung = v; expire(); }, onUnsure: () => { if (Date.now() - last >= sil) expire(); } }); } catch {} }
const over = () => { if (out.length > MAX || err.length > MAX) { to = true; kill("SIGKILL"); } };
c.stdout.on("data", (d) => { last = Date.now(); tot += d.length; out += d; over(); }); c.stderr.on("data", (d) => { last = Date.now(); tot += d.length; err += d; over(); });
c.on("error", () => done(null, 1)); c.on("close", done); c.on("exit", (a, b) => setTimeout(() => done(a, b), 500)); `;
/** Sync twin of spawnCollect with the same group-kill and timeout contract (status null on spawn error, signal or timeout). */
export function spawnGroupSync(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number }): { status: number | null; output: string; hung?: HungInfo } {
  const at = checkCommand(cmd, args, { ...o, env: o.env ?? plainTestEnv() });
  const fin = Number.isFinite(o.timeoutMs); // NO-DEFAULT-BUDGET: no limit (Infinity) runs under the silence guard alone (JSON would turn Infinity into null, a 0 ms timer)
  const ended = startStep([cmd, ...args].join(" "), o.cwd);
  const r = spawnSync(process.execPath, [...SAFE_BUN_FLAGS, "-e", GROUP_LAUNCHER], { input: JSON.stringify([at.cmd, at.args, o.cwd ?? "", fin ? o.timeoutMs : 0, watchdogArgv(), at.env, fin ? 0 : cmdSilenceS() * 1000, HANG_KIT_SRC, hangWatchS(), hangSampleS()]), env: { PATH: process.env["PATH"] ?? "" }, encoding: "utf8", ...(fin ? { timeout: o.timeoutMs + 5000 } : {}), killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
  ended();
  try { const j = JSON.parse(r.stdout) as { status: number | null; output: string; hung?: HungInfo | null }; return { status: j.status, output: j.output, ...(j.hung ? { hung: j.hung } : {}) }; } catch { return { status: null, output: `${r.stdout ?? ""}\n${r.stderr ?? ""}` }; }
}
/** TEN-SPEED-19: async twin of the sync spawn used by RealBaseTestRunner: status is null on spawn error, signal or timeout; output is stdout and stderr merged by arrival. The child leads its own process group: SIGTERM at the timeout, then SIGKILL to the group 1s later, and the result resolves on exit plus a short drain grace, never waiting on a grandchild that holds the pipes. */
export function spawnCollect(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; maxBytes?: number }): Promise<{ status: number | null; output: string; hung?: HungInfo }> {
  return new Promise((resolve) => {
    let out = "", err = "", error = false, done = false; const MAX = o.maxBytes ?? 1024 * 1024; // spawnSync parity: stdin EOF, default maxBuffer, "stdout\nstderr" join
    const timers: NodeJS.Timeout[] = []; let main: { clear: () => void } | undefined, stopGuard = (): void => {}, lastByte = Date.now(), total = 0, hung: HungInfo | undefined;
    const ended = startStep([cmd, ...args].join(" "), o.cwd);
    const fin = (status: number | null) => { if (!done) { done = true; ended(); timers.forEach(clearTimeout); main?.clear(); stopGuard(); o.signal?.removeEventListener("abort", abort); killGroup(c.pid, "SIGKILL"); wd?.kill("SIGKILL"); resolve({ status: error ? null : status, output: `${out}\n${err}`, ...(hung ? { hung } : {}) }); } };
    const at = checkCommand(cmd, args, { ...(o.cwd !== undefined ? { cwd: o.cwd } : {}), ...(o.env ? { env: o.env } : {}), timeoutMs: o.timeoutMs });
    const c = spawn(at.cmd, at.args, { cwd: o.cwd, env: at.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const wd = startWatchdog(c.pid);
    const term = () => { try { process.kill(-c.pid!, "SIGTERM"); } catch { c.kill("SIGTERM"); } };
    const expire = (): void => { error = true; term(); timers.push(setTimeout(() => { killGroup(c.pid, "SIGKILL"); fin(null); }, 1000)); };
    main = armTimer(expire, o.timeoutMs); // spawn's own timeout would signal the direct child only; NO-DEFAULT-BUDGET: Infinity arms nothing and the silence guard below ends a silent command
    if (!Number.isFinite(o.timeoutMs)) stopGuard = hangGuard({ pgid: c.pid, bytes: () => total, onHung: (v) => { hung = v; expire(); }, onUnsure: () => { if (Date.now() - lastByte >= cmdSilenceS() * 1000) expire(); } }); // a command that works is never stopped; only a hung one, or an unsure one that is also silent for cmdSilenceS()
    const abort = () => { error = true; term(); timers.push(setTimeout(() => { killGroup(c.pid, "SIGKILL"); fin(null); }, 1000)); }; // an aborted stage ends the whole group like the timeout does, never only the direct child
    if (o.signal?.aborted) abort(); else o.signal?.addEventListener("abort", abort, { once: true });
    const over = () => { if (out.length > MAX || err.length > MAX) { error = true; killGroup(c.pid, "SIGKILL"); } };
    c.stdout?.on("data", (d) => { lastByte = Date.now(); total += d.length; out += d; over(); }); c.stderr?.on("data", (d) => { lastByte = Date.now(); total += d.length; err += d; over(); });
    c.on("error", () => { error = true; fin(null); }); c.on("close", (code, sig) => fin(sig ? null : code));
    c.on("exit", (code, sig) => { timers.push(setTimeout(() => fin(sig ? null : code), 500)); }); // drain grace; close normally wins
  });
}
// E-98a B2: .venv, then venv, then an in-repo (realpath under repoDir) VIRTUAL_ENV are "project";
// else <fallback> on PATH, or <lastResort> literal, is "system" -- never proven against repo sources.
type Interpreter = "project" | "system";
/** The other ways to start a Python tool the resolved command could not start, in order: `uvx <tool>` (uv's tool runner, no global install; unpinned, the newest
 *  release) and the repo's own virtualenv `python -m <tool>`. Shared by verify's linter (runLintChecks) and the commit-stage formatter (FF), so both resolve alike. */
export function toolFallbacks(repoDir: string, tool: string, env: NodeJS.ProcessEnv = process.env): [string, string[]][] {
  const out: [string, string[]][] = [];
  if (Bun.which("uvx", { PATH: env["PATH"] ?? "" })) out.push(["uvx", [tool]]);
  for (const v of [".venv", "venv"]) { const py = join(repoDir, v, "bin", "python"); if (existsSync(py)) { out.push([py, ["-m", tool]]); break; } }
  return out;
}
/** RW-01 VENV-PROBE: a project virtualenv runs `<python> -m <module>` only when it can import that module (one `-c "import <module>"` probe per interpreter
 *  and module, kept for the life of the process, which is one run's worker). hermes-agent#147745: the implement session's `uv run` created a .venv
 *  without pytest (the repo keeps it in a dependency group uv does not install by default); verify then ran every test file on that .venv because it
 *  existed, and 33 files failed in 0.06 s with "No module named pytest". With the probe red the tests run on the interpreter outside the virtualenv, as
 *  they did before the .venv appeared (`uv run` is skipped too: it runs in that same .venv), and venvSkipNotes names the interpreter and the reason. */
const importProbe = new Map<string, boolean>(), venvSkips = new Map<string, string>();
/** G2 ENV-GUARD (util/base_guard.ts guardEnv): a virtualenv a harness command created and the guard removed is forgotten here too, so neither the import
 *  probe nor the "tests ran outside the project virtualenv" note outlives it. */
export function forgetVenv(dir: string): void {
  for (const k of [...importProbe.keys()]) if (k.startsWith(`${dir}/`)) importProbe.delete(k);
  for (const k of [...venvSkips.keys()]) if (k.includes(`\0${dir}/`)) venvSkips.delete(k);
}
/** G2 ENV-GUARD registry, per repository: the informational lines guardEnv wrote ("Loki's own command changed the environment") and the paths a Loki-chosen
 *  command created that could not be moved out safely (kept), each with the time the guard finished and, for a dependency directory, its listing then.
 *  Readers that judge the environment subtract only what existed at that time: a file or directory under a kept path whose ctime or mtime is later, or a
 *  kept dependency directory whose listing changed since, still counts, so a real install into it after the guard is never hidden. Lives for the run's worker process. */
export interface LokiKept { rel: string; at: number; listing: string[] | null }
const lokiEnv = new Map<string, { notes: string[]; kept: Map<string, LokiKept> }>();
export function recordLokiEnv(repoDir: string, note: string, kept: readonly LokiKept[]): void {
  const e = lokiEnv.get(repoDir) ?? { notes: [], kept: new Map<string, LokiKept>() }; if (!e.notes.includes(note)) e.notes.push(note);
  for (const k of kept) { const rel = k.rel.replace(/\/$/, ""); if (!e.kept.has(rel)) e.kept.set(rel, { ...k, rel }); }
  lokiEnv.set(repoDir, e);
}
export const lokiEnvNotes = (repoDir: string): string[] => [...(lokiEnv.get(repoDir)?.notes ?? [])];
export const lokiEnvKept = (repoDir: string): LokiKept[] => [...(lokiEnv.get(repoDir)?.kept.values() ?? [])];
/** The kept record `rel` (repo-relative) lies in or is, if any. */
export const lokiKeptFor = (repoDir: string, rel: string): LokiKept | undefined => lokiEnvKept(repoDir).find((k) => rel === k.rel || rel.startsWith(`${k.rel}/`));
/** True only when `rel` is under a kept path AND was last changed no later than the guard that kept it (lstat: a link is judged itself). */
export function lokiKeptOwns(repoDir: string, rel: string): boolean {
  const k = lokiKeptFor(repoDir, rel); if (!k) return false;
  try { const st = lstatSync(join(repoDir, rel)); return Math.max(st.ctimeMs, st.mtimeMs) <= k.at; } catch { return false; }
}
export function canImport(py: string, module: string): boolean {
  if (!/^[A-Za-z_][\w.]*$/.test(module)) return false;
  const k = `${py}\0${module}`;
  if (!importProbe.has(k)) { let ok = false; try { ok = spawnSync(py, ["-c", `import ${module}`], { stdio: "ignore", timeout: 15000, env: plainTestEnv() }).status === 0; } catch { ok = false; } importProbe.set(k, ok); }
  return importProbe.get(k)!;
}
/** The receipt lines for the virtualenvs resolveTool skipped in `repoDir` during this run: which interpreter ran the tests, and why. */
export const venvSkipNotes = (repoDir: string): string[] => [...venvSkips].filter(([k]) => k.startsWith(`${repoDir}\0`)).map(([, v]) => v);
/** UV-ENV-OUTSIDE-CHECKOUT (LOKI_E10_UV_ENV_OUTSIDE, default on; =0/off/false/no opts out). `uv run` in a project with no .venv creates one in the
 *  checkout, even with --no-sync. closed-set-2 hm155462: verify's own lint (`uv run -- ruff check`) created the root .venv (66 runtime packages, no
 *  pytest); after that the receipt carried "tests ran on python3, outside the project virtualenv", ".venv/.gitignore was added", "an ignored file that
 *  can change what verify runs", and the full suite was "not measured on base" (the environment changed since intake). A harness-run `uv run` now
 *  keeps its environment in a directory this process owns (UV_PROJECT_ENVIRONMENT, one per repository), so the checkout stays as intake left it.
 *  Only taken when the repository has no virtualenv of its own; null (the plain `uv run`) on Windows, when the user set the variable, or with no owned dir. */
export const uvEnvOutsideOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_UV_ENV_OUTSIDE"] ?? "").trim());
export function uvEnvDir(repoDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!uvEnvOutsideOn(env) || process.platform === "win32" || env["UV_PROJECT_ENVIRONMENT"]) return null;
  const e: Record<string, string> = {}; for (const [k, v] of Object.entries(env)) if (typeof v === "string") e[k] = v;
  const root = testHomeRoot(e); if (!root) return null;
  let real = repoDir; try { real = realpathSync(repoDir); } catch { /* the path as given */ }
  return join(root, "uv-env", createHash("sha256").update(real).digest("hex").slice(0, 12));
}
export function resolveTool(repoDir: string, bin: string, fallback: string, lastResort = fallback, module?: string): [string, Interpreter, string[]] {
  const inRepo = (p: string): boolean => { try { const r = relative(realpathSync(repoDir), realpathSync(p)); return r !== "" && !r.startsWith("..") && !isAbsolute(r); } catch { return false; } };
  const venvEnv = process.env["VIRTUAL_ENV"], onPath = (b: string): string | null => Bun.which(b, { PATH: process.env["PATH"] ?? "" }); // Bun.which caches the startup PATH unless given the live one
  const project = [join(repoDir, ".venv", "bin", bin), join(repoDir, "venv", "bin", bin), ...(venvEnv && inRepo(venvEnv) ? [join(venvEnv, "bin", bin)] : [])].find(existsSync);
  if (project && module && !canImport(project, module)) { const sys = onPath(fallback) ? fallback : lastResort; venvSkips.set(`${repoDir}\0${project}\0${module}`, `tests ran on ${sys}, outside the project virtualenv: ${relative(repoDir, project)} cannot import ${module}`); return [sys, "system", []]; }
  const uvDir = project ? null : uvEnvDir(repoDir);
  if (!project && uvDir && existsSync(join(repoDir, "uv.lock")) && onPath("uv") && onPath("env")) return ["env", "project", [`UV_PROJECT_ENVIRONMENT=${uvDir}`, "uv", "run", "--", bin]]; // UV-ENV-OUTSIDE-CHECKOUT
  return project ? [project, "project", []] : existsSync(join(repoDir, "uv.lock")) && onPath("uv") ? ["uv", "project", ["run", "--", bin]] : [onPath(fallback) ? fallback : lastResort, "system", []]; // TEN-QUALITY-11: uv.lock, no venv: uv run is the project interpreter
}
/** FC-WALL-GO-FILE-RUNS-WHOLE-PACKAGE: the Test, Fuzz and Example function names of one Go file, matched by name only. Over-inclusion is harmless for -run (a name that is no test matches nothing); a signature check would drop valid tests (multi-line, unnamed or aliased *testing.T, non-ASCII names) and turn a red Wall into no run. TestMain is excluded; [] when unreadable or none. */
export function goTestNames(file: string): string[] {
  try { return [...new Set([...readFileSync(file, "utf8").matchAll(/^func\s+((?:Test|Fuzz|Example)[\p{L}\p{N}_]*)\s*\(/gmu)].map((m) => m[1]!).filter((n) => n !== "TestMain"))]; } catch { return []; }
}
/** Resolve plain npm aliases for report selection and repeatability. The gate still executes npm test itself. */
export function packageTestEntry(scripts: Record<string, unknown> = {}): { script: string; hooks: boolean } {
  let name = "test", hooks = false;
  for (let hop = 0; ; hop++) {
    hooks ||= !!scripts["pre" + name] || !!scripts["post" + name];
    const body = scripts[name], script = typeof body === "string" ? body.trim() : "";
    const next = /^npm\s+run\s+([\w:.-]+)$/.exec(script)?.[1];
    if (!next || typeof scripts[next] !== "string" || hop === 3) return { script, hooks };
    name = next;
  }
}
/** DECLARED-NODE-LAUNCHER (LOKI_E10_DECLARED_NODE_LAUNCHER, default on, =0 opts out): the repo's own package.json test script names how its node:test files
 *  run. A script that starts node's test runner through a launcher (`tsx --test tests/**\/*.test.ts`, `node --import tsx --test`) is the repo's declared
 *  command, so a "node" test file and the "node" full suite use that launcher, not a bare `node --test` (realpr 05 on 11.200.0: `node --test` could not
 *  resolve the repo's extensionless TypeScript imports, ERR_MODULE_NOT_FOUND, and four checks were filed as the change's failures while the repo's
 *  `tsx --test` passed 52 of 52). Read from the script itself, following up to three `<pm> run <name>` hops; only plain words are accepted (no shell
 *  construct), and a segment that is already a bare `node --test` keeps the default. Returns the launcher argv up to and including --test, and the
 *  segment's own path arguments (globs node expands itself), or null. */
export const declaredNodeLauncherOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_DECLARED_NODE_LAUNCHER"] ?? "").trim());
export function declaredNodeLauncher(dir: string, env: NodeJS.ProcessEnv = process.env): { launcher: string[]; paths: string[] } | null {
  if (!declaredNodeLauncherOn(env)) return null;
  let scripts: Record<string, unknown>;
  try { const j = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: unknown }; scripts = j && typeof j.scripts === "object" && j.scripts ? (j.scripts as Record<string, unknown>) : {}; } catch { return null; }
  let body = scripts["test"];
  for (let hop = 0; hop < 4 && typeof body === "string"; hop++) {
    for (const seg of body.split(/\s*(?:&&|;)\s*/)) {
      const w = seg.trim().split(/\s+/).filter(Boolean), at = w.indexOf("--test");
      if (at < 1 || w.some((x) => !/^[\w@./:=*+-]+$/.test(x)) || w.slice(0, at).some((x) => /^[A-Za-z_]\w*=/.test(x))) continue;
      const prog = w[0] === "npx" ? w.slice(1, at).filter((x) => x !== "--no-install") : w.slice(0, at), rest = w.slice(at + 1).filter((x) => x !== "--test-reporter=tap");
      if (prog.length === 0 || (prog.length === 1 && prog[0] === "node") || rest.some((x) => x.startsWith("-"))) continue;
      return { launcher: [...prog, "--test"], paths: rest };
    }
    if (body.includes("||")) return null;
    const next = /^\s*(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)\s*$/.exec(body)?.[1];
    body = next && next !== "test" ? scripts[next] : undefined;
  }
  return null;
}
const nodeArgv = (l: { launcher: string[] }, args: string[]): [string, string[]] => l.launcher[0] === "node" ? ["node", [...l.launcher.slice(1), ...args]] : ["npx", ["--no-install", ...l.launcher, ...args]];
// Command shapes exactly as ENGINE.md section 8's table names them per runner (npm/cargo are
// "coarse": no per-file selection; go runs per package dir, also coarse below that grain).
export function runnerCmd(t: TestRef, repoDir: string, declaredIn = repoDir): [string, string[], Interpreter?] {
  const own = BUILD_TOOL_RUNNERS.has(t.runner) ? repoTestCommand(declaredIn) : null; if (own) return ["bash", ["-c", own]]; // R02: the repo's committed verify.test_command
  switch (t.runner) {
    case "pytest": {
      const [cmd, interpreter, pre] = resolveTool(repoDir, "python", "python3", "python", "pytest");
      return [cmd, [...pre, "-m", "pytest", "-q", t.path], interpreter];
    }
    case "unittest": { // stdlib: a file path is converted to a module name by unittest itself
      const [cmd, interpreter, pre] = resolveTool(repoDir, "python", "python3", "python");
      return interpreter === "project" ? [cmd, [...pre, "-m", "unittest", t.path], interpreter] : [cmd, [...pre, "-m", "unittest", t.path]]; // the stdlib runner needs no project interpreter, so a system python3 is not "not_run"
    }
    case "vitest": return ["npx", ["--no-install", "vitest", "run", t.path]];
    case "jest": return ["npx", ["--no-install", "jest", t.path]];
    case "mocha": return ["npx", ["--no-install", "mocha", t.path]];
    case "ava": return ["npx", ["--no-install", "ava", t.path]];
    case "bun": return ["bun", ["test", t.path]];
    case "node": { const l = declaredNodeLauncher(repoDir); return l ? nodeArgv(l, [`./${t.path}`]) : ["node", ["--test", `./${t.path}`]]; } // DECLARED-NODE-LAUNCHER
    case "npm": return ["npm", ["test", "--silent"]];
    case "go": { const names = goTestNames(join(repoDir, t.path)); return ["go", ["test", "-json", ...(names.length ? ["-run", `^(${names.join("|")})$`] : []), `./${dirname(t.path)}`]]; } // one file: only its own Test functions
    case "maven": { const j = javaTestClass(t.path); return [wrapperOr(repoDir, "mvnw", "mvn"), ["-B", "test", `-Dtest=${j.cls.split(".").pop()}`, "-Dsurefire.failIfNoSpecifiedTests=false", "-DfailIfNoTests=false"]]; }
    case "gradle": { const j = javaTestClass(t.path); return [wrapperOr(repoDir, "gradlew", "gradle"), ["cleanTest", "test", "--tests", j.cls, "-i", "--console=plain", "-I", gradleInitScript()]]; } // R02: -I turns on per-test PASSED lines; cleanTest: an up-to-date test task would run nothing
    case "javac": { const j = javaTestClass(t.path); return ["bash", ["-c", JAVAC_WRAPPER, "loki-javac", j.root, j.cls, j.rel]]; }
    case "dotnet": return dotnetTestCmd(repoDir, t.path);
    case "cargo": return CARGO_TEST_FILE_RE.test(t.path) ? ["cargo", ["test", "--test", basename(t.path, ".rs")]] : ["cargo", ["test"]]; // a Wall-sealed tests/<name>.rs runs by itself
  }
}
/** The legacy per-runner full suite (no multi-root model), one check per detected runner: run by deep.ts, baselined via package_suite.ts fullSuiteSpecs. */
const FULL_SUITE_STATIC: Record<Exclude<RunnerName, "pytest" | "unittest">, { cmd: string; args: string[] }> = {
  vitest: { cmd: "npx", args: ["vitest", "run"] },
  jest: { cmd: "npx", args: ["jest"] },
  bun: { cmd: "bun", args: ["test"] },
  node: { cmd: "node", args: ["--test"] },
  npm: { cmd: "npm", args: ["test", "--silent"] },
  go: { cmd: "go", args: ["test", "-json", "./..."] },
  cargo: { cmd: "cargo", args: ["test"] },
  maven: { cmd: "mvn", args: ["-B", "test"] },
  gradle: { cmd: "gradle", args: ["cleanTest", "test", "-i", "--console=plain"] },
  javac: { cmd: "bash", args: ["-c", JAVAC_WRAPPER, "loki-javac", ".", "-"] },
  dotnet: { cmd: "dotnet", args: ["test"] }, // the real target comes from fullSuiteCmd (dotnetFullCmd)
  mocha: { cmd: "npx", args: ["mocha"] }, // never a detected runner (R5 makes mocha refs only), listed for the exhaustive table
  ava: { cmd: "npx", args: ["ava"] }, // never a detected runner (AVA makes ava refs only), listed for the exhaustive table
};
const BUILD_TOOL_RUNNERS: ReadonlySet<RunnerName> = new Set(["maven", "gradle", "javac", "dotnet"]);
/** FC-FULL-SUITE-IGNORES-PROJECT-INTERPRETER: the one full-suite command per runner. pytest resolves its interpreter exactly as a per-test run does (resolveTool: project .venv, else python3), never a bare `python` that python3-only hosts lack. */
export function fullSuiteCmd(runner: RunnerName, repoDir: string): { cmd: string; args: string[]; interpreter?: Interpreter } {
  const own = BUILD_TOOL_RUNNERS.has(runner) ? repoTestCommand(repoDir) : null; if (own) return { cmd: "bash", args: ["-c", own] };
  if (!BUILD_TOOL_RUNNERS.has(runner)) { const doc = guideSuite(repoDir, [runner], genericSuiteLine(runner, repoDir), repoDir); if (doc) return { cmd: doc.argv[0]!, args: doc.argv.slice(1) }; } // REPO-GUIDES: the package command the repository's own guide documents
  return discoveredSuiteCmd(runner, repoDir);
}
const genericSuiteLine = (runner: RunnerName, repoDir: string): string => { const f = discoveredSuiteCmd(runner, repoDir); return [f.cmd, ...f.args].join(" "); };
function discoveredSuiteCmd(runner: RunnerName, repoDir: string): { cmd: string; args: string[]; interpreter?: Interpreter } {
  if (runner === "maven" || runner === "gradle") { const s = FULL_SUITE_STATIC[runner]; return { ...s, cmd: wrapperOr(repoDir, runner === "maven" ? "mvnw" : "gradlew", s.cmd), ...(runner === "gradle" ? { args: [...s.args, "-I", gradleInitScript()] } : {}) }; }
  if (runner === "dotnet") return dotnetFullCmd(repoDir);
  if (runner === "node") { const l = declaredNodeLauncher(repoDir); if (l) { const [cmd, args] = nodeArgv(l, l.paths); return { cmd, args }; } } // DECLARED-NODE-LAUNCHER: the script's own launcher and paths
  if (runner !== "pytest" && runner !== "unittest") return FULL_SUITE_STATIC[runner];
  const [cmd, interpreter, pre] = resolveTool(repoDir, "python", "python3", "python", runner === "pytest" ? "pytest" : undefined);
  return { cmd, args: [...pre, ...(runner === "unittest" ? UNITTEST_DISCOVER_ARGS : ["-m", "pytest", "-q"])], ...(runner === "unittest" && interpreter === "system" ? {} : { interpreter }) };
}
/** FC-01: the one resolver for a test invocation: a package-owned file runs in its package dir with a package-relative path, else exactly runnerCmd at the root. */
/** A vitest file with no Project Model owner runs from the nearest directory below the repo root that has its own package.json and a vitest config or a vite config with a test block, as that package's own script does; from the root its jsdom/happy-dom environment is lost ("document is not defined"). null: keep the root. */
function ownVitestSite(repoDir: string, path: string): PackageSiteLike | null {
  const cfg = /^vite(st)?\.config\.(?:[cm]?[jt]s|mts)$/;
  for (let d = dirname(path); d !== "." && d !== "" && d !== "/" && !d.startsWith(".."); d = dirname(d)) {
    try {
      const abs = join(repoDir, d);
      if (!existsSync(join(abs, "package.json"))) continue;
      const conf = readdirSync(abs).find((n) => cfg.test(n)); if (!conf) continue;
      if (/^vitest/.test(conf) || /\btest\s*:/.test(readFileSync(join(abs, conf), "utf8").slice(0, 200_000))) return { cwd: abs, root: d, file: relative(d, path) };
    } catch { /* keep the root */ }
  }
  return null;
}
type PackageSiteLike = { cwd: string; root: string; file: string };
const VITEST_CFG = /^vite(st)?\.config\.(?:[cm]?[jt]s|mts)$/;
/** A package vitest config that merges the repo root's config while the root config sets `projects`: the root's globs resolve against the package directory and match nothing
 *  ("No projects were found"), so a run started there never starts (zod: `cd packages/zod && npx vitest run ...`, which drove the implementer to edit vitest.config.ts). The root, whose projects
 *  include this package, runs the same file correctly. */
function rootProjectsBreakSite(repoDir: string, site: PackageSiteLike): boolean {
  try {
    if (site.cwd === repoDir) return false;
    const read = (dir: string): string | null => { const n = readdirSync(dir).find((x) => VITEST_CFG.test(x)); return n ? readFileSync(join(dir, n), "utf8").slice(0, 200_000) : null; };
    const root = read(repoDir), own = read(site.cwd);
    return root !== null && own !== null && /\bprojects\s*:/.test(root) && /from\s+["'](?:\.\.\/)+vite(?:st)?\.config/.test(own);
  } catch { return false; }
}
/** Repeat only an unchanged test selection. A different launcher, configuration, or setup
 *  can change what an old assertion means even when its file was never edited. */
export function diffTestConfig(root: string, baseSha: string, changed: string[], runner?: string, tests: readonly TestRef[] = []): { vitestConfig?: string; globals: ReadonlySet<string> } {
  const globals = new Set<string>(), empty = { globals };
  if (!runner) return empty;
  const unavailable = (): never => { throw new Error("Single-file comparison needs the same test runner, selection, configuration and setup as the project suite."); };
  if (runner === "npm-test") return unavailable();
  const stable = (file: string): string => {
    if (!/^[\w-][\w./-]*$/.test(file) || file.split("/").some((s) => !s || s === "." || s === "..")) return unavailable();
    const absolute = join(root, file);
    if (realpathSync(absolute) !== absolute || !lstatSync(absolute).isFile() || statSync(absolute).size > 200_000) return unavailable();
    const now = readFileSync(absolute, "utf8");
    return now === safeGit(root, ["show", baseSha + ":" + file]) ? now : unavailable();
  };
  const checkSetup = (s: unknown) => {
    if (typeof s !== "string" || !/\.[cm]?[jt]s$/.test(s)) return unavailable();
    for (const line of stable(s.replace(/^\.\//, "")).split(";").filter((l) => l.trim())) {
      // A computed value, import, or call can depend on the change.
      const assignment = /^\s*((?:globalThis|process\.env)\.[A-Za-z_$][\w$]*)\s*=\s*(.+?)\s*$/.exec(line);
      if (!assignment || !["string", "number", "boolean"].includes(typeof Bun.JSON5.parse(assignment[2]!))) return unavailable();
      globals.add(assignment[1]!);
    }
  };
  const entry = existsSync(join(root, "package.json"));
  if (!/^(node-test|bun-test|vitest|jest|mocha)$/.test(runner)) {
    // npm can also dispatch a Python command. A selector or wrapper is not a direct pytest run.
    if (runner === "pytest" && entry) {
      const { script, hooks } = packageTestEntry(JSON.parse(stable("package.json")).scripts);
      if (script && !script.includes("no test specified") && (hooks || script !== "pytest")) return unavailable();
    }
    return empty;
  }
  if (changed.some((p) => /(?:^|\/)(?:package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|bunfig\.toml|\.npmrc|\.env(?:\..*)?|(?:vite(?:st)?|jest)\.config\..+|\.mocharc.*)$/.test(p))) return unavailable();
  try {
    const pkg = entry ? JSON.parse(stable("package.json")) : {};
    const { script, hooks } = packageTestEntry(pkg.scripts);
    if (hooks || tests.some((t) => t.runner !== runner.replace(/-test$/, ""))) return unavailable();
    if (runner === "bun-test") {
      if (script !== "bun test" || existsSync(join(root, "bunfig.toml"))) return unavailable();
      return empty;
    }
    // The suite uses its own file list. The independent comparison may run
    // another existing test directly, with the same launcher and setup.
    const fileArgument = (arg: string) => /^(?:\.\/)?[\w*][\w./*-]*\.[cm]?[jt]sx?$/.test(arg) && !arg.split("/").includes("..");
    if (runner === "node-test") {
      if (!script || script.includes("no test specified")) return empty;
      const declared = /^node\s+(?:(?:--import|--require|-r)(?:\s+|=)(\.\/[\w./-]+)\s+)?--test(?:\s+--test-reporter=tap)?((?:\s+\S+)*)$/.exec(script);
      if (!declared || !declared[2]!.split(/\s+/).filter(Boolean).every(fileArgument)) return unavailable();
      if (declared[1]) {
        if (!declaredNodeLauncher(root)) return unavailable();
        checkSetup(declared[1]);
      }
      return empty;
    }
    const names = readdirSync(root);
    if (runner === "jest" || runner === "mocha") {
      if (pkg[runner] || names.some((n) => /^jest\.config\.|^\.mocharc/.test(n))) return unavailable();
      if (runner === "jest" ? !/^jest(?:\s+--runInBand)?$/.test(script) :
          script !== "mocha" || tests.some((t) => !/^test\/[^/]+\.[cm]?js$/.test(t.path))) return unavailable();
      return empty;
    }
    const args = script.split(/\s+/);
    if (args.shift() !== "vitest") return unavailable();
    let file: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (/^(?:run|--run|--maxWorkers=[1-9]\d*%?)$/.test(arg) || fileArgument(arg)) continue;
      const opt = arg === "--config" || arg === "-c" ? args[++i] : /^--config=(.+)$/.exec(arg)?.[1];
      if (file || !opt || !/\.[cm]?[jt]s$/.test(opt)) return unavailable();
      file = opt.replace(/^\.\//, "");
    }
    if (!file) {
      const auto = names.filter((n) => VITEST_CFG.test(n));
      if (auto.length > 1) return unavailable();
      file = auto[0];
    }
    if (!file) return empty;
    const raw = stable(file).trim().replace(/;\s*$/, "");
    const value = /^(?:export\s+default\s+|module\.exports\s*=\s*)(\{[\s\S]*\})$/.exec(raw)?.[1] ??
      /^import\s*\{\s*defineConfig\s*\}\s*from\s*["']vitest\/config["']\s*;?\s*export\s+default\s+defineConfig\(\s*(\{[\s\S]*\})\s*\)$/.exec(raw)?.[1];
    if (!value) return unavailable();
    const obj = Bun.JSON5.parse(value) as { test?: Record<string, unknown> }, test = obj.test;
    if (Object.keys(obj).length !== 1 || !test || typeof test !== "object" || Array.isArray(test) || (test.environment && test.environment !== "node") ||
        Object.keys(test).some((k) => !["globals", "include", "exclude", "isolate", "setupFiles", "environment", "testTimeout", "hookTimeout", "maxWorkers", "passWithNoTests"].includes(k))) return unavailable();
    const setup = test.setupFiles === undefined ? [] : Array.isArray(test.setupFiles) ? test.setupFiles : [test.setupFiles];
    if (setup.length > 8) return unavailable();
    setup.forEach(checkSetup);
    return { vitestConfig: file, globals };
  } catch { return unavailable(); }
}
const ROOT_BUILD_FILES: Partial<Record<RunnerName, readonly string[]>> = { maven: ["pom.xml"], gradle: ["settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts"], dotnet: [] };
/** True when the root's Maven or Gradle build runs this package: its own command names it in the root reactor or build. A module the root does not list runs
 *  in its own folder, or a same-named class elsewhere could pass in its place. */
function rootRuns(runner: RunnerName, site: ReturnType<typeof siteFor>): boolean {
  if (!site) return true;
  const cmd = site.pkg.commands.test?.cmd ?? "";
  if (runner !== "maven") return cmd.includes(`:${site.root.replaceAll("/", ":")}:`);
  const pom = / -f (\S+) -pl /.exec(cmd)?.[1];
  return !!pom && join(site.root, pom) === "pom.xml";
}
export function commandFor(t: TestRef, repoDir: string, api?: ProjectApi | null, vitestConfig?: string): { cwd: string; cmd: string; args: string[]; argv: string[]; interpreter?: Interpreter; pkgRoot: string } {
  const rootBuild = !!ROOT_BUILD_FILES[t.runner] && (t.runner === "dotnet" || // `dotnet test` takes the project's path, so it runs from the root
    (ROOT_BUILD_FILES[t.runner]!.some((f) => existsSync(join(repoDir, f))) && rootRuns(t.runner, siteFor(api, repoDir, t.path)))); // else the root build resolves sibling modules and the committed wrapper
  const found = rootBuild ? null : siteFor(api, repoDir, t.path) ?? (t.runner === "vitest" ? ownVitestSite(repoDir, t.path) : null), site = found && t.runner === "vitest" && rootProjectsBreakSite(repoDir, found) ? null : found;
  const base = site?.cwd ?? repoDir, rel = site?.file ?? t.path, mod = t.runner === "go" ? goModDir(base, rel) : base; // go resolves the module from the cwd: a go.mod below the base needs the run to start there
  const [cmd, args, interpreter] = runnerCmd(mod === base ? (site ? { runner: t.runner, path: site.file } : t) : { runner: t.runner, path: relative(mod, join(base, rel)) }, BUILD_TOOL_RUNNERS.has(t.runner) || t.runner === "go" ? mod : repoDir, repoDir); // a build tool and go read the files of the folder they run in; the root still says what was committed or declared
  // A module run from the root stays scoped to that module: a same-named test class elsewhere must not stand in for it, nor a sibling with no match fail it.
  const listed = rootBuild && t.runner !== "dotnet" && cmd !== "bash" ? siteFor(api, repoDir, t.path) : null;
  if (listed && t.runner === "maven") args.push("-pl", listed.root, "-am");
  if (listed && t.runner === "gradle") args.splice(0, 2, `:${listed.root.replaceAll("/", ":")}:cleanTest`, `:${listed.root.replaceAll("/", ":")}:test`);
  // REPO-GUIDES: the way this package's own guide says to run one test file (project_model/guides.ts); a build-tool stack keeps its committed verify.test_command.
  const generic = [cmd, ...args].join(" "), guided = mod === base && !BUILD_TOOL_RUNNERS.has(t.runner);
  const doc = guided ? guideFile(base, t.runner, rel, generic, repoDir) : null;
  if (t.runner === "vitest" && vitestConfig) {
    if (base !== repoDir || doc) throw new Error("A nested package or project guide selects a different Vitest command.");
    args.splice(args.length - 1, 0, "--config", vitestConfig);
  }
  if (doc) return { cwd: base, cmd: doc.argv[0]!, args: doc.argv.slice(1), argv: doc.argv, pkgRoot: site?.root ?? "." };
  // A package below the root with no documented command of its own: a root guide that forbids the discovered form still holds (run from the root, repo-relative path).
  const rootDoc = guided && site && base !== repoDir ? guideFile(repoDir, t.runner, relative(repoDir, join(base, rel)), generic, repoDir, true) : null;
  if (rootDoc) return { cwd: repoDir, cmd: rootDoc.argv[0]!, args: rootDoc.argv.slice(1), argv: rootDoc.argv, pkgRoot: "." };
  return { cwd: mod === base ? base : mod, cmd, args, argv: [cmd, ...args], ...(interpreter ? { interpreter } : {}), pkgRoot: mod === base ? site?.root ?? "." : relative(repoDir, mod) || "." };
}
/** The directory of the nearest go.mod at or above the test file, never above `base`; `base` itself when none is found below it (a root go.mod keeps the legacy run from the root). */
function goModDir(base: string, rel: string): string {
  let d = dirname(join(base, rel));
  while (d !== base && relative(base, d) !== "" && !relative(base, d).startsWith("..")) { if (existsSync(join(d, "go.mod"))) return d; d = dirname(d); }
  return base;
}
export function firstError(out: string): string { // the line naming the failing test, minus what varies between identical failures (A-113 stall signature)
  const goOut = (l: string): string => { try { const e = JSON.parse(l) as { Action?: string; Output?: string }; return typeof e.Action === "string" ? (e.Action === "output" || e.Action === "build-output" ? (e.Output ?? "") : "") : l; } catch { return l; } }; // Go json event stream: the failing line is inside the event's Output
  const lines = stripAnsi(out.slice(-65536)).split("\n").map((l) => (l.startsWith("{") ? goOut(l) : l).trim()).filter(Boolean), l =lines.find((x) => /^(FAILED\s|\u25cf\s.*\u203a|not ok\s|_{3,}\s.+\s_{3,}$|FAIL\s+\S.*\s>\s|\[ERROR\] (?!Tests run)\S+ .*<<< (?:FAILURE|ERROR)!)/.test(x)) /* L005: vitest "FAIL file > test" and surefire per-test lines are test-level */ ?? lines.find((x) => /^[\w./-]+\.go:\d+:\d+: \S/.test(x)) /* go compiler line, before "FAIL pkg [build failed]" */ ?? lines.find((x) => /fail|error/i.test(x) && !/^(=|\u2713|ok\b|PASS)/.test(x)) ?? "";
  return l.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "").replace(/(^|\s)\/(?:[\w.@-]+\/)*[\w.@-]+/g, "$1<path>").replace(/:\d+(?::\d+)?/g, "").replace(/\[?\b\d+(?:\.\d+)? ?(?:ms|s)\b\]?/g, "").replace(/\[?\d+(?:\.\d+)?m?s\]?/g, "").replace(/\s+/g, " ").slice(0, 160);
}

/** AWE-2 proof card: the base run's own failing output, at most `max` raw lines (ANSI and control characters stripped, secrets redacted, every `roots` prefix removed and any other
 *  absolute path cut to its file name, so a temp worktree or home path never reaches a receipt or PR). [] when no failing line is found: the card then says "not recorded", never a paraphrase. */
export function proofExcerpt(out: string, roots: string[] = [], max = 2): string[] {
  let text = stripAnsi(out.slice(-65536));
  for (const r of [...new Set(roots.filter((x) => x.length > 1))].sort((a, b) => b.length - a.length)) text = text.split(`${r}/`).join("").split(r).join(".");
  const goOut = (l: string): string => { if (!l.startsWith("{")) return l; try { const e = JSON.parse(l) as { Action?: string; Output?: string }; return typeof e.Action === "string" ? (e.Action === "output" ? (e.Output ?? "") : "") : l; } catch { return l; } };
  const lines = text.split("\n").map((l) => goOut(l.trim()).replace(UNSAFE_TERMINAL_CHARS_RE, " ").replace(/(^|[\s("'=])\/(?:[^\s/"')]+\/)+([^\s/"')]+)/g, "$1$2").replace(/\s+/g, " ").trim()).filter(Boolean);
  const failing = /\b(?:\w*Error|\w*Exception|assert\w*|Assert\w*|expected|Expected|panic|FAIL|FAILED|not ok)\b/;
  const picked: string[] = []; for (const l of lines) { if (picked.length >= max) break; if (failing.test(l) && !picked.includes(l)) picked.push(l); }
  return picked.map((l) => redactSecrets(l).slice(0, 200));
}
/** L005: the stall and brief signature of one failing check: its name, its first failing line, and for a suite check (one name, many tests) the failing ids,
 *  so two different failing sets inside one suite never read as the same stall. Ids are sorted; a long list keeps 3 plus a digest of the whole set. */
export function failureSignature(c: { name: string; first_error?: string; ids?: string[] }, suite = false): string {
  const ids = suite ? [...new Set(c.ids ?? [])].sort() : [];
  const set = ids.length > 3 ? `${ids.slice(0, 3).join(", ")} (+${ids.length - 3} more, set ${createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 8)})` : ids.join(", ");
  return [c.name, c.first_error, set ? `[${set}]` : ""].filter(Boolean).join(" ");
}
/** A group signature minus what varies between identical failures: the "(+N more, set <digest>)" tail of a long id list and, for a "full suite: <pkg>" group, the first line (a broken suite's
 *  first line is build or lint chatter that changes run to run). A full-suite group keeps its failing ids: all listed -> the exact id set; truncated -> the listed head ids plus " #<total count>",
 *  which `stallSame` compares within 2 percent. Used only to compare two verify runs for a stall; the brief keeps the full signature. */
export function stallSignature(sig: string): string {
  const more = /\(\+(\d+) more, set [0-9a-f]+\)/.exec(sig), s = sig.replace(/\s*\(\+\d+ more, set [0-9a-f]+\)/, "");
  if (!/^full suite: /.test(s)) return s;
  const name = /^full suite: \S+/.exec(s)?.[0] ?? s, listed = (/\[([^\]]*)\]/.exec(s)?.[1] ?? "").split(", ").filter(Boolean);
  return more ? `${name} [${listed.join(", ")}] #${listed.length + Number(more[1])}` : `${name} [${[...listed].sort().join(", ")}]`;
}
/** True when two consecutive verify signatures (JSON arrays of stallSignature strings) describe the same failing set: exact, except a truncated full-suite entry (" #<count>") whose head ids match
 *  and whose count differs by at most 2 percent. A round that fixed a real share of the ids is progress, never a stall. */
export function stallSame(a: string, b: string): boolean {
  if (a === b) return true;
  let x: unknown, y: unknown;
  try { x = JSON.parse(a); y = JSON.parse(b); } catch { return false; }
  if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
  return x.every((e, i) => {
    const f = y[i]; if (e === f) return true;
    const m = /^(.*) #(\d+)$/s.exec(String(e)), n = /^(.*) #(\d+)$/s.exec(String(f));
    return !!m && !!n && m[1] === n[1] && Math.abs(Number(m[2]) - Number(n[2])) <= Math.ceil(0.02 * Math.max(Number(m[2]), Number(n[2])));
  });
}
/** L005: one fix-brief group: the signature, and a sample that starts with the command that reruns the check, then its redacted excerpt. */
export function failureGroup(c: { name: string; cmd: string; first_error?: string; ids?: string[] }, excerpt: string, suite = false): FailureGroup {
  return { signature: failureSignature(c, suite), count: 1, sample: excerpt ? `${c.cmd}\n${excerpt}` : c.cmd };
}
/** L005/L025: verify's fix-brief groups and blocking check names. An excerpt already shown (a suite repeating a per-file failure) is referenced, not
 *  repeated; excerpts share `cap` bytes. `quick` (set when this verify stopped quick: the previous output and every check name this one ran) carries the previous
 *  blocking checks this one did not rerun (the full suite), so the brief still shows them; marked carried, they never enter the stall comparison. */
export function briefGroups<C extends { name: string; cmd: string; first_error?: string; ids?: string[] }>(blocking: C[], excerptOf: (c: C) => string, isSuite: (c: C) => boolean, cap: number, quick?: { prev?: Record<string, unknown>; ran: ReadonlySet<string> }): { groups: FailureGroup[]; names: string[] } {
  const seen = new Map<string, number>(), names = blocking.map((c) => c.name);
  const groups = blocking.map((c, i) => {
    const e = excerptOf(c), dup = e ? seen.get(e) : undefined; if (e && dup === undefined) seen.set(e, i + 1);
    const x = dup !== undefined ? `(same output as failure ${dup})` : truncateBytes(e, Math.max(0, cap));
    cap -= dup !== undefined ? 0 : Buffer.byteLength(x);
    return failureGroup(c, x, isSuite(c));
  });
  const prevNames = (quick?.prev?.blocking_checks as string[] | undefined) ?? [], prevGroups = (quick?.prev?.failures_grouped as FailureGroup[] | undefined) ?? [];
  // by name, never by position: a filtered list of groups no longer lines up with the names (failureSignature puts the name first; the longest name wins); a signature that names no check (a withheld group's first word) keeps its place
  const owner = (sig: string): string | undefined => prevNames.filter((n) => sig === n || sig.startsWith(`${n} `)).sort((a, b) => b.length - a.length)[0];
  prevNames.forEach((n, i) => { const at = prevGroups[i], g = prevGroups.find((x) => owner(x.signature) === n) ?? (at && owner(at.signature) === undefined ? at : undefined); if (g && quick && !quick.ran.has(n)) { names.push(n); groups.push({ ...g, carried: true, sample: `${g.sample.split("\n")[0]}\n(not rerun since the fix; it runs again once the checks above pass)` }); } });
  return { groups, names };
}
/** WALL-FAILOUT: the run-dir file holding the last Wall run's failing output (verify.ts writeWallFailureTail; a failed Wall-only delivery puts it back). */
export const WALL_FAILURE_TAIL_FILE = "wall-failure-tail.txt"; // among the run's withheld files (util/withheld.ts)
/** FC-PR-BODY-PUBLIC-HYGIENE: the one wording for a check that also fails on the base tree (verify's pre_red_checks). */
export const ALREADY_FAILING_ON_BASE = "already failing on base, not caused by this change";
/** "fail" stays "fail" unless the check is base-red, then it carries the one shared label; every other result is unchanged. */
/** FC-REPO-SKIPPED-TEST-DOWNGRADES: the one wording for an unchanged test the repo itself skips (zero tests on base and head); the check stays not_run in the receipt, never counted against the verdict. */
export const SKIPPED_BY_REPO = "skipped by the repo on base and head";
export const checkResultLabel = (result: string, preRed: boolean, repoSkipped = false): string => (result === "fail" && preRed ? `fail (${ALREADY_FAILING_ON_BASE})` : result === "not_run" && repoSkipped ? `not_run (${SKIPPED_BY_REPO})` : result);

type G = (args: string[]) => Promise<{ out: string; code: number }>;
/** FC-VERIFIED-PR-WITHOUT-ITS-TEST: HEAD is this run's Wall child only when its trailer line names this run, it touches exactly paths of this run's wall.files, and each blob hashes to the sealed sha256. A forged trailer is not enough. */
export async function wallChild(git: G, runId: string, repoDir: string, wallFiles: unknown): Promise<boolean> {
  if (!(await git(["log", "-1", "--format=%B", "HEAD"])).out.split("\n").includes(`Loki-Wall-Publish: ${runId}`)) return false;
  const want = new Map((Array.isArray(wallFiles) ? (wallFiles as { path: string; sha256: string }[]) : []).map((w) => [relative(repoDir, w.path), w.sha256] as const));
  const names = (await git(["diff", "--name-only", "--no-renames", "-z", "HEAD^", "HEAD"])).out.split("\0").filter(Boolean);
  if (names.length === 0) return false;
  for (const n of names) { const h = want.get(n); if (h === undefined || createHash("sha256").update((await git(["cat-file", "blob", `HEAD:${n}`])).out).digest("hex") !== h) return false; }
  return true;
}

/** FC-VERIFIED-PR-WITHOUT-ITS-TEST: one child commit of the SEALED Wall bytes on top of the product head, run with NO hooks and NO signing (git() default), so nothing but the named paths can enter it.
 *  Every committed blob must equal the sealed bytes and the commit must touch exactly the published paths; otherwise the child is rolled back (update-ref + read-tree, index and HEAD only) and nothing is published. A re-seal (done) commits nothing. */
const blobSha = (b: Buffer, hex: number): string => createHash(hex === 64 ? "sha256" : "sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");
export async function publishWall(git: G, runId: string, repoDir: string, files: { rel: string; bytes: Buffer }[], done: boolean): Promise<boolean> {
  const rels = files.map((f) => f.rel), pre = (await git(["rev-parse", "HEAD"])).out.trim();
  const sound = async (): Promise<boolean> => {
    const names = (await git(["diff", "--name-only", "--no-renames", "-z", "HEAD^", "HEAD"])).out.split("\0").filter(Boolean).sort();
    if (names.join("\0") !== [...rels].sort().join("\0")) return false;
    for (const f of files) { const got = (await git(["rev-parse", `HEAD:${f.rel}`])).out.trim(); if (got === "" || got !== blobSha(f.bytes, got.length)) return false; } // the SEALED bytes, never the worktree file
    return true;
  };
  if (done) return sound();
  for (const f of files) { const abs = join(repoDir, f.rel); try { if (!realpathSync(dirname(abs)).startsWith(realpathSync(repoDir))) return false; } catch { /* dir not created yet */ } rmSync(abs, { force: true }); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, f.bytes); } // rmSync first: an agent-planted symlink is replaced, never written through
  if ((await git(["--literal-pathspecs", "add", "--", ...rels])).code !== 0 || (await git(["--literal-pathspecs", "commit", "-q", "-m", "test: loki acceptance checks (Wall)", "-m", `Loki-Wall-Publish: ${runId}\nLoki-Run: ${runId}`, "--", ...rels])).code !== 0) return false;
  if (await sound()) return true;
  await git(["update-ref", "HEAD", pre]); await git(["read-tree", "HEAD"]); // drop the bad child; the product head and index are as sealed
  return false;
}


/** The council file:line anchor grammar (src/a.ts:42, a.ts:L42, a.ts#L42, a.ts (line 42)); one owner, shared by the council finding schema and the failing-check anchor. */
export const URL_RE = /\b[a-z][a-z0-9+.-]{0,63}:\/\/\S+/gi; // bounded scheme: linear (TEN-SECURITY-26)
export const ANCHOR_RE = /(?<![\w./@-])([\w./@-]{1,512})[`'"]?(?::L?|#L|\s*\(line\s+)([1-9]\d*)(?!\d)/g;
export const EXTENSIONLESS = /^(?:.*\/)?(?:Makefile|GNUmakefile|Dockerfile|Jenkinsfile|Rakefile|Gemfile|Procfile|Vagrantfile)$/;
/** The first file:line anchor in a text, normalized to file:line; null when none. */
export function firstFileLineAnchor(desc: string): string | null {
  for (const m of desc.replace(URL_RE, " ").matchAll(ANCHOR_RE)) {
    const tok = m[1] as string;
    if (/\.[A-Za-z][A-Za-z0-9]*$/.test(tok) || tok.includes("/") || EXTENSIONLESS.test(tok)) return `${tok}:${m[2]}`;
  }
  return null;
}

// ---------- one result per check, per tree ----------
/** What a check result belongs to. tree: util/safe_git.ts resultTree. cwd: relative to the repository, "." for its root. command: the line with its leading
 *  VAR=value words taken out. vars: the NAMES of the variables set for it, sorted, never a value.
 *  A test file's record carries its path as `name`: the proof runs it with another command than verify would, on the same tree (proof_rerun.ts testFileResult). */
export interface CheckKey { tree: string; cwd: string; command: string; vars: string[] }
export interface CheckRecord extends CheckKey { argv?: string[]; v: 1; name: string; by: "proof" | "verify" | "seal"; result: "pass" | "fail" | "not_run"; n: number | null; seconds: number | null /* measured for this check alone, else null */; reason?: string; migrated?: string /* the repository's command that made the tables of the database Loki started for it */; at: string }
const INLINE_VAR = /^([A-Za-z_]\w*)=(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\])*\s+/;
/** The key of a command line on a tree: `env A=1 B=2 npm test` and `npm test` with vars A and B are one key. */
export function checkKey(tree: string, command: string, cwd = ".", vars: readonly string[] = []): CheckKey {
  const names = new Set(vars); let c = command.trim().replace(/^env\s+(?=[A-Za-z_]\w*=)/, "");
  for (let m = INLINE_VAR.exec(c); m; m = INLINE_VAR.exec(c)) { names.add(m[1]!); c = c.slice(m[0].length); }
  return { tree, cwd: normalize(cwd || ".").replace(/\/+$/, "") || ".", command: redactSecrets(c), vars: [...names].sort() };
}
export const CHECK_RECORDS_FILE = "check-records.jsonl";
/** One line in the run folder; throws when it cannot be written, so a caller never believes a result was kept that was not. */
export const saveCheck = (runDir: string, r: CheckRecord): void => appendFileSync(join(runDir, CHECK_RECORDS_FILE), `${JSON.stringify(r)}\n`, { mode: 0o600 });
export function readChecks(runDir: string): CheckRecord[] {
  let text = ""; try { text = readFileSync(join(runDir, CHECK_RECORDS_FILE), "utf8"); } catch { return []; }
  return text.split("\n").flatMap((l) => { try { const r = JSON.parse(l) as CheckRecord; return r && r.v === 1 && typeof r.tree === "string" && r.tree !== "" && typeof r.command === "string" && typeof r.cwd === "string" && Array.isArray(r.vars) && ["pass", "fail", "not_run"].includes(r.result) ? [r] : []; } catch { return []; } });
}
/** THE lookup: did this command run on this tree, and what came out. null: no record for that tree. With k.vars, only a run under exactly those names
 *  answers. Without it every set of names counts, each by its latest record: one that ran beats one that did not, then a fail beats a pass. */
export function findCheck(runDir: string, k: Omit<CheckKey, "vars"> & { vars?: readonly string[] }): CheckRecord | null {
  const want = checkKey(k.tree, k.command, k.cwd, k.vars ?? []), latest = new Map<string, CheckRecord>();
  for (const r of readChecks(runDir)) if (k.tree !== "" && r.tree === k.tree && r.command === want.command && r.cwd === want.cwd && (!k.vars || r.vars.join() === want.vars.join())) latest.set(r.vars.join(), r);
  const rank = { fail: 2, pass: 1, not_run: 0 };
  return [...latest.values()].sort((a, b) => rank[b.result] - rank[a.result])[0] ?? null;
}
