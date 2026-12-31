// The checks `loki verify` runs over a change: build, tests, syntax, made-up data, secrets, dependencies, the running app (boot_gate.ts) and the spec
// lock. Each one adds a row that says what it ran and how it ended, and a finding for what it found. New file: it replaces the gates of
// the shell verifier. The engine's own check stage (engine10/stages/verify.ts) works on a run's plan and sandbox; this works on any checkout.
import { estateUnchecked } from "../engine10/testmap.ts";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_SECRET_SCAN_SH } from "../engine10/stages/deep.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { classifyCheck, fullSuiteCmd, javaSummary, packageTestEntry } from "../util/check_result.ts";
import { dotnetSummary } from "../util/dotnet_test.ts";
import { buildTestMap, NO_RUNNER_SETUP } from "../engine10/testmap.ts";
import { dependencyNote, installHint, missingDependency, missingStackTool, repoTestCommand, stackRunner } from "../util/stack_tools.ts";
import { findIsolatedPython3 } from "../util/python.ts";
import { gateTimeoutS, lastLines, onPath, runGate, type GateRun } from "./gate_run.ts";
import { holeProof } from "../supply/hole_proof.ts";
import { mockScanGate } from "./mock_scan.ts";
import { hasScript } from "./boot_gate.ts";
import type { GateRow } from "./record.ts";

export type Severity = "Critical" | "High" | "Medium" | "Low" | "Info";
export type GateStatus = "pass" | "fail" | "inconclusive" | "skipped";
export interface Finding {
  severity: Severity;
  category: string;
  source: string;
  file: string | null;
  line: number | null;
  message: string;
}

export class Findings {
  readonly rows: GateRow[] = [];
  readonly found: Finding[] = [];

  gate(gate: string, status: GateStatus, runner: string, summary: string): void {
    const by = gate === "secret_scan" || gate === "dependency_audit" ? "scanner" : "runner";
    this.rows.push({ gate, status, reproducible: true, ...(runner ? { [by]: runner } : {}), ...(summary ? { summary } : {}) });
  }

  finding(severity: Severity, category: string, source: string, file: string, message: string, line: number | null = null): void {
    this.found.push({ severity, category, source, file: file || null, line, message });
  }
}

/** The change under check, as resolved against its base. */
export interface Change {
  /** The folder the command was typed in: its build, tests and dependencies are the ones checked. */
  tree: string;
  /** The top of the repository, which git's names start from: from a folder further down they would name nothing, and a gate would pass unread.
   *  Relative (`../..`), because the secret matcher skips a path with a tests or fixtures folder in it. */
  top: string;
  mergeBase: string;
  names: readonly string[];
}

const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  }
  catch {
    return "";
  }
};
const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  }
  catch {
    return false;
  }
};
/** A changed file as an argument: with a folder in front, so a name that starts with a dash is a file and not an option. */
const at = (dir: string, rel: string): string => `${dir}/${rel}`;
const quiet = (cmd: string, args: readonly string[], cwd?: string): boolean => spawnSync(cmd, args, { cwd, stdio: "ignore" }).status === 0;

const notFound = (out: string): string => { const name = missingDependency(out); return name ? `; ${dependencyNote(name)}` : ""; };

// ---- build ----
export async function buildGate(c: Change, f: Findings): Promise<void> {
  const has = (n: string): boolean => existsSync(join(c.tree, n));
  const builds: { when: boolean; runner: string; argv: string[]; said: string; short: string; file: string }[] = [
    { when: hasScript(read(join(c.tree, "package.json")), "build"), runner: "npm", argv: ["npm", "run", "build"], said: "npm run build", short: "npm run build", file: "package.json" },
    { when: has("go.mod") && onPath("go") !== null, runner: "go", argv: ["go", "build", "./..."], said: "go build ./...", short: "go build", file: "go.mod" },
    { when: has("Cargo.toml") && onPath("cargo") !== null, runner: "cargo", argv: ["cargo", "build"], said: "cargo build", short: "cargo build", file: "Cargo.toml" },
  ];
  const b = builds.find((x) => x.when);
  if (!b) return f.gate("build", "skipped", "", "no detectable build command");
  const r = await runGate(b.argv, c.tree, gateTimeoutS());
  if (r.code === 0) return f.gate("build", "pass", b.runner, `${b.said} succeeded`);
  // a build stopped by the time limit still holds the change, but it is not called a failed build
  const how = r.timedOut ? `Build did not finish: ${b.short} ran past ${gateTimeoutS()}s` : `Build failed: ${b.short} exited ${r.code}`;
  f.gate("build", "fail", b.runner, r.timedOut ? `${b.said} did not finish (timed out)` : `${b.said} failed (rc=${r.code})${notFound(r.out)}`);
  f.finding("Critical", "build", `deterministic:${b.runner}-build`, b.file, `${how}. ${lastLines(r.out)}`);
}

// ---- tests ----
/** The lines a runner counts its tests in. A skipped, ignored or planned test is not one that ran. */
const COUNTED: Readonly<Record<string, RegExp>> = {
  "node-test": /^(?:#|\u2139) (?:pass|fail|cancelled) [0-9]+$/gm,
  jest: /^Tests: .*$/gm,
  vitest: /^\s*Tests  .*$/gm,
  pytest: /^(?:=+ )?[0-9]+ [a-z]+\b.* in [0-9.]+s.*$/gm,
  "cargo-test": /^test result: .*$/gm,
};
const ONE_RAN = /\b[1-9][0-9]* (?:passed|failed|errors?|xfailed|xpassed)\b|(?:pass|fail|cancelled) [1-9]/;

/** A runner that ended well without running one test. Only positive zero counts apply here. The gate separately checks for a measured pass. */
export function ranNoTests(runner: string, out: string, tree: string): boolean {
  const said = out.replace(/\x1b\[[0-9;]*m/g, ""), has = (re: RegExp): boolean => re.test(said);
  const counts = COUNTED[runner] ? said.match(COUNTED[runner]) ?? [] : [];
  if (counts.length > 0 && !counts.some((l) => ONE_RAN.test(l))) return true;
  switch (runner) {
    case "node-test": { // node reports a file with no test in it as one passing test named after the file, in TAP and, from node 23 on, in its own list
      const named = [...said.matchAll(/^(?:ok|not ok) [0-9]+ - (.*)$/gm), ...said.matchAll(/^\s*[\u2714\u2716\ufe63\u26a0] (.*) \([0-9.]+ms\)/gm)];
      return named.every((m) => isFile(resolve(tree, m[1]!))) && /TAP version|^(?:#|\u2139) tests /m.test(said);
    }
    case "vitest": return has(/^\s*No test files found\b/im);
    case "jest": return has(/no tests found/i) && !has(/^Tests:/m);
    case "go-test": return has(/\[no test(?: files|s to run)\]/) && !has(/^(?:ok(?!.*\[no tests to run\])|FAIL|--- FAIL)/m);
    case "mocha": return has(/^\s*0 passing/m) && !has(/^\s*([1-9][0-9]* passing|[0-9]+ failing)/m);
    case "unittest": return has(/^Ran 0 tests/m) || has(/^NO TESTS RAN$/m) || /^OK \(skipped=([0-9]+)\)$/m.exec(said)?.[1] === (/^Ran ([0-9]+) tests?/m.exec(said)?.[1] ?? "none");
    default: return false;
  }
}

/** scripts.test of package.json. An unreadable file gives none, never a guess. */
function testScript(tree: string): string {
  try {
    const scripts = (JSON.parse(read(join(tree, "package.json"))) as { scripts?: Record<string, unknown> }).scripts;
    return typeof scripts?.test === "string" ? packageTestEntry(scripts).script || scripts.test : "";
  }
  catch {
    return "";
  }
}

/** Files under `dir`, at most `depth` folders deep (1: its own files), whose name matches. */
function filesNamed(dir: string, depth: number, name: RegExp, skip: ReadonlySet<string> = new Set()): string[] {
  if (depth === 0) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  }
  catch {
    return [];
  }
  return entries.flatMap((e) => {
    if (e.isDirectory()) return skip.has(e.name) ? [] : filesNamed(join(dir, e.name), depth - 1, name, skip);
    return e.isFile() && name.test(e.name) ? [join(dir, e.name)] : [];
  });
}

const NOT_SOURCE: ReadonlySet<string> = new Set([".loki", ".git", "node_modules", ".venv", "venv"]);
const NODE_TEST = /\.test\.(js|mjs|cjs)$/;

function hasPythonTests(tree: string): boolean {
  if (["setup.py", "pyproject.toml", "setup.cfg", "pytest.ini", "conftest.py"].some((n) => existsSync(join(tree, n)))) return true;
  return filesNamed(join(tree, "tests"), 3, /^test_.*\.py$|_test\.py$|^conftest\.py$/).length > 0 || filesNamed(tree, 2, /^test_.*\.py$|_test\.py$/, NOT_SOURCE).length > 0;
}

interface Suite {
  runner: string;
  argv?: string[];
  /** Why it cannot be run. */
  missing?: string;
}

/** The project's own test command first: what `npm test` runs decides, never what happens to be installed. */
function suiteOf(tree: string): Suite | null {
  const script = testScript(tree);
  if (script && !script.includes("no test specified")) {
    // Identify the report parser without dropping the project's setup, config flags or test selection.
    const tool = /(?:^|[\s/&|;:])(vitest|jest|mocha)(?=$|[\s&|;])/.exec(script)?.[1];
    const runner = tool ?? (/\b(?:node|tsx)\s+(?:[^;&|]*\s)?--test(?:\s|$)|node:test/.test(script) ? "node-test" : /^bun\s+test(?:\s|$)/.test(script) ? "bun-test" : script.includes("pytest") ? "pytest" : "npm-test");
    return { runner, argv: ["npm", "test"] };
  }
  if (hasPythonTests(tree)) {
    if (onPath("pytest")) return { runner: "pytest", argv: ["pytest", "--tb=short"] };
    if (onPath("python3")) return { runner: "unittest", argv: ["python3", "-m", "unittest", "discover", "-p", "test_*.py"] };
    return { runner: "pytest", missing: "python project detected but no pytest/python3 on PATH" };
  }
  if (existsSync(join(tree, "go.mod"))) return onPath("go") ? { runner: "go-test", argv: ["go", "test", "./..."] } : { runner: "go-test", missing: "go project detected but go not on PATH" };
  if (existsSync(join(tree, "Cargo.toml"))) return onPath("cargo") ? { runner: "cargo-test", argv: ["cargo", "test"] } : { runner: "cargo-test", missing: `rust project detected but cargo not on PATH${installHint("cargo")}` };
  const files = [...filesNamed(tree, 1, NODE_TEST), ...["test", "tests"].flatMap((d) => filesNamed(join(tree, d), 3, NODE_TEST, NOT_SOURCE))];
  if (files.length > 0 && onPath("node")) return { runner: "node-test", argv: ["node", "--test", "--test-reporter=tap", ...files] };
  // Java and .NET: the engine's own full-suite command for the stack. javac only for the layout its runner can run (testmap.ts).
  const names = readdirSync(tree), named = stackRunner(names);
  const stack = named && named !== "javac" ? named : existsSync(join(tree, "src/test/java")) && buildTestMap(tree).runners.includes("javac") ? "javac" as const : null;
  if (stack) {
    const miss = missingStackTool(names.length && named ? names : ["T.java"], process.env, tree);
    if (miss) return { runner: stack, missing: `${miss.tool} is not installed (${miss.install})` };
    const c = fullSuiteCmd(stack, tree);
    return { runner: stack, argv: [c.cmd, ...c.args] };
  }
  return null;
}

export async function testsGate(c: Change, f: Findings): Promise<void> {
  const s = suiteOf(c.tree);
  if (!s) return f.gate("tests", "skipped", "", `no test framework detected: loki verify runs npm test, pytest, unittest, go, cargo, node --test, maven, gradle, dotnet and javac tests. ${NO_RUNNER_SETUP}`);
  if (!s.argv) return f.gate("tests", "inconclusive", s.runner, s.missing ?? "");
  const jvm = ["maven", "gradle", "javac", "dotnet"].includes(s.runner);
  // A change may not hand in the command that judges it.
  if (jvm && repoTestCommand(c.tree) && c.names.some((n) => /(?:^|\/)loki\.ya?ml$/.test(n))) return f.gate("tests", "inconclusive", s.runner, "this change edits loki.yaml, which names the test command");
  const limitS = gateTimeoutS();
  const r: GateRun = await runGate(s.argv, c.tree, limitS);
  if (r.timedOut || r.code === 124) return f.gate("tests", "inconclusive", s.runner, `test run timed out after ${limitS}s`);
  const none = ranNoTests(s.runner, r.out, c.tree);
  if (none && r.code === 0) return f.gate("tests", "inconclusive", s.runner, "runner ran but executed zero tests (source_without_runnable_tests)");
  if (none && r.code === 5 && s.runner === "unittest") return f.gate("tests", "inconclusive", s.runner, "runner ran but discovered zero tests (source_without_runnable_tests)");
  // pytest exits 5 when it collects no test. Under npm that code is pytest's only when the script is that one command and pytest says so.
  if (r.code === 5 && s.runner === "pytest" && (s.argv[0] === "pytest" || (/^(?:python3? -m )?pytest(?:\s[^;&|<>$`()\n]*)?$/.test(testScript(c.tree)) && (none || /no tests ran/.test(r.out)))))
    return f.gate("tests", "inconclusive", s.runner, "runner ran but collected zero tests (source_without_runnable_tests)");
  if (r.code === 0 && (s.argv[0] === "npm" || s.runner === "node-test")) {
    const measured = classifyCheck({ kind: "test", ok: true, out: r.out });
    if (measured.result !== "pass") return f.gate("tests", "inconclusive", s.runner, measured.reason ?? "No passing test result could be confirmed");
  }
  if (r.code === 0 && jvm) {
    const counted = javaSummary(r.out) ?? dotnetSummary(r.out);
    if (!counted || counted.executed === 0 || counted.failed > 0) return f.gate("tests", "inconclusive", s.runner, "No passing test result could be confirmed");
  }
  if (r.code === 0) return f.gate("tests", "pass", s.runner, "tests passed");
  // 126 and 127 are the shell's words for a command it could not start: no test ran, and the change stays held
  const unstarted = r.code === 126 || r.code === 127;
  f.gate("tests", "fail", s.runner, unstarted ? `a command of the test run could not be started (rc=${r.code})` : `tests failed (rc=${r.code})${notFound(r.out)}`);
  f.finding("High", "tests", `deterministic:${s.runner}`, "", `${unstarted ? `A command of the test run under ${s.runner} could not be started` : `Tests failed under ${s.runner}`} (exit ${r.code}). ${lastLines(r.out)}`);
}

// ---- syntax of the changed files ----
export async function staticGate(c: Change, f: Findings): Promise<void> {
  if (c.names.length === 0) return f.gate("static_analysis", "skipped", "", "no changed files in diff");
  const estate = estateUnchecked(c.names, c.top); // a SAP, Salesforce or mainframe file is never covered by another file's passing test
  if (estate.length) f.gate("estate", "inconclusive", "", estate.map((l) => l.replace(/^not checked: /, "")).join("; "));
  const typescript = onPath("tsc") ? "tsc" : "bun";
  // `bun build` reads the module and never runs it (nor its macros); the options keep the project's own bunfig and .env out.
  const parses = (rel: string): boolean => quiet(process.execPath, ["--no-env-file", "--config=/dev/null", "--no-macros", "build", at(".", rel), "--target=bun", "--external=*", "--outfile", "/dev/null"], c.top);
  // tsc 6 refuses named files beside a tsconfig.json (TS5112) and checks nothing, so bun reads the syntax then
  // a file that parses, and whose errors hold no TS1xxx (tsc's syntax codes), failed on types or imports without its project's tsconfig
  const untyped = new Set<string>();
  const tsc = (rel: string): boolean => {
    const r = spawnSync("tsc", ["--noEmit", "--allowJs", "--jsx", "preserve", "--target", "esnext", at(".", rel)], { cwd: c.top, encoding: "utf8" });
    const out = r.stdout ?? "";
    if (r.status === 0 || (/\bTS5112\b/.test(out) && parses(rel))) return true;
    // TS7026 says only that no JSX types are loaded, which without the project's tsconfig is every JSX file (tsc 6 is strict by default)
    const codes = out.match(/\berror TS\d+/g) ?? [];
    if (codes.length > 0 && codes.every((c) => c === "error TS7026") && parses(rel)) return true;
    if (/\berror TS\d+/.test(out) && !/\berror TS1\d{3}\b/.test(out) && parses(rel)) untyped.add(rel);
    return false;
  };
  const python = await findIsolatedPython3();
  const kinds: { files: RegExp; ready: boolean; language: string; source: string; said: string; ok: (rel: string) => boolean }[] = [
    { files: /\.js$/, ready: onPath("node") !== null, language: "JavaScript", source: "node-check", said: "(node --check failed)", ok: (rel) => quiet("node", ["--check", at(c.top, rel)]) },
    { files: /\.jsx$/, ready: true, language: "JavaScript", source: "bun", said: "(bun syntax check failed)", ok: parses },
    { files: /\.tsx?$/, ready: true, language: "TypeScript", source: typescript, said: `(${typescript} syntax check failed)`, ok: typescript === "tsc" ? tsc : parses },
    { files: /\.py$/, ready: python !== null, language: "Python", source: "py_compile", said: "(py_compile failed)", ok: (rel) => quiet(python!, ["-I", "-S", "-c", "import sys; compile(open(sys.argv[1],'rb').read(), sys.argv[1], 'exec', dont_inherit=True)", at(c.top, rel)]) },
    { files: /\.(sh|bash)$/, ready: true, language: "Shell", source: "bash-n", said: "(bash -n failed)", ok: (rel) => quiet("bash", ["-n", at(c.top, rel)]) },
  ];
  let checked = 0;
  const bad: string[] = [];
  for (const k of kinds.filter((x) => x.ready))
    for (const rel of c.names.filter((n) => k.files.test(n) && isFile(join(c.top, n)))) {
      checked++;
      if (k.ok(rel)) continue;
      const what = untyped.has(rel) ? "type error" : "syntax error";
      bad.push(`${k.language} ${what}: ${rel}.`);
      f.finding("Medium", "lint", `deterministic:${k.source}`, rel, `${k.language} ${what} in ${rel}${untyped.has(rel) ? ", read without its project's tsconfig" : ""} ${k.said}.`);
    }
  if (checked === 0) f.gate("static_analysis", "skipped", "", "no lint-capable changed files");
  else if (bad.length === 0) f.gate("static_analysis", "pass", "syntax", `${checked} file(s) checked, no syntax errors`);
  else f.gate("static_analysis", "fail", "syntax", `${bad.length} issue(s) in ${checked} checked file(s): ${bad.join(" ")}`);
}

// ---- made-up data shown as real ----
export function mockDataGate(c: Change, f: Findings): void {
  if (process.env["LOKI_PROOF_NOMOCK"] === "0") return f.gate("nomock", "skipped", "", "nomock gate disabled (LOKI_PROOF_NOMOCK=0)");
  if (c.names.length === 0) return f.gate("nomock", "skipped", "", "no changed files in diff");
  let r: ReturnType<typeof mockScanGate>;
  try {
    r = mockScanGate(c.names, c.top, join(".loki", "verification", "nomock-scan.json"), c.mergeBase);
  }
  catch (e) {
    return f.gate("nomock", "inconclusive", "", `scanner error: ${(e as Error).message}`);
  }
  if (r.hit) {
    const at = `${r.hit.file}:${r.hit.line}:${r.hit.snippet}:${r.hit.reason}`;
    f.gate("nomock", "fail", "static-scan", `rendered operational collection resolves to inline, faker, or placeholder-backed data: ${at}`);
    f.finding("High", "functionality", "deterministic:nomock-scan", r.hit.file,
      `Mock-backed data render: a list, table, or dashboard in ${r.hit.file} resolves to an inline mock array, faker value, or placeholder literal. Wire the rendered collection to a real data source. (${at})`);
  }
  else if (r.scanned === 0) f.gate("nomock", "skipped", "", "no scannable UI/data-render files in diff");
  else f.gate("nomock", "pass", "static-scan", `${r.scanned} UI module(s) scanned, no high-confidence rendered operational mock detected`);
}

// ---- secrets in the changed files ----
/** A file whose name says it is an example or a test holds made-up keys on purpose. */
const MADE_UP_KEYS = /\.(example|sample|template)(\.|$)|\.dist$|(^|\/)(fixtures|__fixtures__|tests|test)\/|test-.*\.sh$|\.test\.|_test\./;

/** The matcher the push gate uses (autonomy/lib/secret-scan.sh), so one list of key formats answers for both. */
function secretFiles(top: string, names: readonly string[]): string[] | null {
  const script = `. "$1" || exit 3; shift; for f in "$@"; do LC_ALL=C grep -Iq . "$f" 2>/dev/null || continue; if _commit_scan_secret_file "$f"; then printf '%s\\0' "$f"; fi; done`;
  const out: string[] = [];
  for (let i = 0; i < names.length; i += 500) {
    const r = spawnSync("bash", ["-c", script, "secret-scan", DEFAULT_SECRET_SCAN_SH, ...names.slice(i, i + 500).map((n) => at(top, n))], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    if (r.status !== 0) return null;
    out.push(...r.stdout.split("\0").filter(Boolean));
  }
  const hit = new Set(out);
  return names.filter((n) => hit.has(at(top, n)));
}

export function secretGate(c: Change, f: Findings): void {
  const files = c.names.filter((n) => isFile(join(c.top, n)));
  if (onPath("gitleaks")) {
    // --exit-code tells a found secret from a scan that broke; both hold the change, and each is called what it is
    const ran = files.map((n) => ({ n, status: spawnSync("gitleaks", ["detect", "--no-banner", "--redact", "--no-git", "--exit-code", "42", "--source", at(c.top, n)], { stdio: "ignore" }).status })).filter((x) => x.status !== 0);
    const hits = ran.map((x) => x.n);
    for (const x of ran) f.finding("Critical", "security", "deterministic:gitleaks", x.n, x.status === 42 ? `gitleaks detected a secret in ${x.n}.` : `gitleaks could not scan ${x.n} (exit ${x.status ?? "none"}), so it is held as if it held a secret.`);
    if (hits.length === 0) f.gate("secret_scan", "pass", "gitleaks", "no secrets in changed files");
    else f.gate("secret_scan", "fail", "gitleaks", `${hits.length} changed file(s) with secrets or not scanned: ${hits.join(" ")}`);
    return;
  }
  const hits = secretFiles(c.top, files.filter((n) => !MADE_UP_KEYS.test(n)));
  if (hits === null) return f.gate("secret_scan", "inconclusive", "regex-fallback", "the secret matcher could not be loaded");
  for (const n of hits) f.finding("Critical", "security", "deterministic:regex-secret-scan", n, `Potential hardcoded secret detected in ${n} (matched a high-confidence credential pattern).`);
  if (hits.length === 0) f.gate("secret_scan", "pass", "regex-fallback", "no secrets matched");
  else f.gate("secret_scan", "fail", "regex-fallback", `${hits.length} file(s) with potential secrets: ${hits.join(" ")}`);
}

// ---- known holes in the dependencies ----
/** The same proof a run's seal uses (supply/hole_proof.ts), asked with the merge base: which holes the change takes away, leaves and brings. It reads dependency
 *  files only. A change that touches none has nothing to say about holes, so an old hole never fails a change to a README. */
export async function dependencyGate(c: Change, f: Findings): Promise<void> {
  const row = (status: GateStatus, summary: string): void => f.gate("dependency_audit", status, "known-holes", summary);
  let hp: Awaited<ReturnType<typeof holeProof>>;
  try { hp = await holeProof({ repoDir: c.tree, base: c.mergeBase, task: null, changed: c.names, install: { needed: false, fresh: true, ok: true }, rule: null, env: process.env }); }
  catch (e) { return row("inconclusive", `the scan for known holes could not run: ${String((e as Error).message).slice(0, 160)}`); }
  if (hp === null) return row("skipped", "no dependency file changed");
  if (hp.scanner === "none") return row("skipped", "the check for known holes is turned off");
  // a scan that did not answer has nothing to compare: never a pass
  if (hp.scanner === "" || /no hole was judged/.test(hp.why)) return row("inconclusive", hp.why);
  const unread = [...hp.reads.base, ...hp.reads.head].filter((r) => r.state !== "read" || r.withheld > 0);
  const tail = ` (${hp.gone.length} go, ${hp.stays.length} stay, ${hp.came.length} come${unread.length ? `; ${new Set(unread.map((r) => r.path)).size} file(s) not read in full` : ""})`;
  for (const k of hp.came) { const [group = "", eco = "", name = "", file = ""] = k.split("|"); f.finding("High", "dependencies", "deterministic:known-holes", file, `${group} in ${eco} ${name} is new with this change.`); }
  if (hp.came.length > 0) return row("fail", `${hp.came.length} known hole(s) come with this change${tail}`);
  // a changed file that failed to read may be the one that brings the hole; a kind Loki never reads says nothing new here
  const failed = hp.reads.head.filter((r) => r.state === "unread" && c.names.includes(r.path) && /could not be (read|parsed)|marks of a merge/.test(r.why));
  if (failed.length > 0) return row("inconclusive", `${failed.map((r) => `${r.path} ${r.why}`).join("; ")}${tail}`);
  row("pass", `no new known hole${tail}`);
}

// ---- the spec against its lock ----
const specDir = (tree: string): string => join(tree, ".loki", "spec");
const specCmd = (tree: string, mode: "binding" | "check") => spawnSync("bash", ["-c",
  '. "$1" >/dev/null 2>&1 || exit 3; if [ "$3" = binding ]; then _spec_reference "$2/$SPEC_LOCK_NAME" binding; else spec_verify_hook "$2"; fi',
  "spec", join(REPO_ROOT, "autonomy", "spec.sh"), specDir(tree), mode],
  { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30000, killSignal: "SIGKILL" });

/** The lock and source often live in ignored files. Sample them before any
 * project command, at the decision and when reusing evidence. */
export function specBinding(tree: string): string | null {
  try {
    const lock = lstatSync(join(specDir(tree), "spec.lock"), { throwIfNoEntry: false });
    if (!lock) return "absent";
    if (!lock.isFile()) return null;
    const r = specCmd(tree, "binding");
    return r.status === 0 && /^[a-f0-9]{64}\n$/.test(r.stdout) ? r.stdout.trim() : null;
  }
  catch { return null; }
}

export function specGate(tree: string, f: Findings, before: string | null): void {
  const row = (status: GateStatus, summary: string): void => f.gate("spec_drift", status, "loki-spec", summary);
  if (before === "absent" && specBinding(tree) === before)
    return row("skipped", "no spec lock (.loki/spec/spec.lock); run 'loki spec lock' to enable");
  const r = specCmd(tree, "check");
  if (r.status !== 0) return row("inconclusive", "Could not compare the locked spec. Check the lock, source and report with 'loki spec status'.");
  if (before && r.stdout === before + "\n") return row("pass", "spec is in sync with its lock");
  const match = /^High\tspec_drift\tdeterministic:loki-spec\t([^\t\n]+)\tnull\t([^\t\n]+)\n$/.exec(r.stdout);
  if (!match) return row("inconclusive", "The locked spec changed or no comparison could be confirmed.");
  f.finding("High", "spec_drift", "deterministic:loki-spec", match[1]!, match[2]!);
  row("fail", "spec has drifted from its lock (see SPEC_DRIFT finding)");
}
