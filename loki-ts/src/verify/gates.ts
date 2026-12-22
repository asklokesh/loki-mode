// The checks `loki verify` runs over a change: build, tests, syntax, made-up data, secrets, dependencies, the running app (boot_gate.ts) and the spec
// lock. Each one adds a row that says what it ran and how it ended, and a finding for what it found. New file: it replaces the gates of
// the shell verifier. The engine's own check stage (engine10/stages/verify.ts) works on a run's plan and sandbox; this works on any checkout.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_SECRET_SCAN_SH } from "../engine10/stages/deep.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { findIsolatedPython3 } from "../util/python.ts";
import { gateTimeoutS, lastLines, onPath, runGate, type GateRun } from "./gate_run.ts";
import { mockScanGate } from "./mock_scan.ts";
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

// ---- build ----
export async function buildGate(c: Change, f: Findings): Promise<void> {
  const has = (n: string): boolean => existsSync(join(c.tree, n));
  const builds: { when: boolean; runner: string; argv: string[]; said: string; short: string; file: string }[] = [
    { when: /"build"\s*:/.test(read(join(c.tree, "package.json"))), runner: "npm", argv: ["npm", "run", "build"], said: "npm run build", short: "npm run build", file: "package.json" },
    { when: has("go.mod") && onPath("go") !== null, runner: "go", argv: ["go", "build", "./..."], said: "go build ./...", short: "go build", file: "go.mod" },
    { when: has("Cargo.toml") && onPath("cargo") !== null, runner: "cargo", argv: ["cargo", "build"], said: "cargo build", short: "cargo build", file: "Cargo.toml" },
  ];
  const b = builds.find((x) => x.when);
  if (!b) return f.gate("build", "skipped", "", "no detectable build command");
  const r = await runGate(b.argv, c.tree, gateTimeoutS());
  if (r.code === 0) return f.gate("build", "pass", b.runner, `${b.said} succeeded`);
  f.gate("build", "fail", b.runner, `${b.said} failed (rc=${r.code})`);
  f.finding("Critical", "build", `deterministic:${b.runner}-build`, b.file, `Build failed: ${b.short} exited ${r.code}. ${lastLines(r.out)}`);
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

/** A runner that ended well without running one test. Only an output that says so counts: a shape nobody knows stays a pass. */
export function ranNoTests(runner: string, out: string, tree: string): boolean {
  const said = out.replace(/\x1b\[[0-9;]*m/g, ""), has = (re: RegExp): boolean => re.test(said);
  const counts = COUNTED[runner] ? said.match(COUNTED[runner]) ?? [] : [];
  if (counts.length > 0 && !counts.some((l) => ONE_RAN.test(l))) return true;
  switch (runner) {
    case "node-test": { // node reports a file with no test in it as one passing test named after the file, in TAP and, from node 23 on, in its own list
      const named = [...said.matchAll(/^(?:ok|not ok) [0-9]+ - (.*)$/gm), ...said.matchAll(/^\s*[\u2714\u2716\ufe63\u26a0] (.*) \([0-9.]+ms\)/gm)];
      return named.every((m) => isFile(resolve(tree, m[1]!))) && /TAP version|^(?:#|\u2139) tests /m.test(said);
    }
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
    const s = (JSON.parse(read(join(tree, "package.json"))) as { scripts?: { test?: unknown } }).scripts?.test;
    return typeof s === "string" ? s : "";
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
  if (script.includes("vitest")) return { runner: "vitest", argv: ["npx", "vitest", "run"] };
  if (script.includes("jest")) return { runner: "jest", argv: ["npx", "jest", "--passWithNoTests", "--forceExit"] };
  if (script.includes("mocha")) return { runner: "mocha", argv: ["npx", "mocha"] };
  if (script && !script.includes("no test specified")) return { runner: /node --test|node:test/.test(script) ? "node-test" : script.includes("pytest") ? "pytest" : "npm-test", argv: ["npm", "test"] };
  if (hasPythonTests(tree)) {
    if (onPath("pytest")) return { runner: "pytest", argv: ["pytest", "--tb=short"] };
    if (onPath("python3")) return { runner: "unittest", argv: ["python3", "-m", "unittest", "discover", "-p", "test_*.py"] };
    return { runner: "pytest", missing: "python project detected but no pytest/python3 on PATH" };
  }
  if (existsSync(join(tree, "go.mod"))) return onPath("go") ? { runner: "go-test", argv: ["go", "test", "./..."] } : { runner: "go-test", missing: "go project detected but go not on PATH" };
  if (existsSync(join(tree, "Cargo.toml"))) return onPath("cargo") ? { runner: "cargo-test", argv: ["cargo", "test"] } : { runner: "cargo-test", missing: "rust project detected but cargo not on PATH" };
  const files = [...filesNamed(tree, 1, NODE_TEST), ...["test", "tests"].flatMap((d) => filesNamed(join(tree, d), 3, NODE_TEST, NOT_SOURCE))];
  return files.length > 0 && onPath("node") ? { runner: "node-test", argv: ["node", "--test", "--test-reporter=tap", ...files] } : null;
}

export async function testsGate(c: Change, f: Findings): Promise<void> {
  const s = suiteOf(c.tree);
  if (!s) return f.gate("tests", "skipped", "", "no test framework detected");
  if (!s.argv) return f.gate("tests", "inconclusive", s.runner, s.missing ?? "");
  const limitS = gateTimeoutS();
  const r: GateRun = await runGate(s.argv, c.tree, limitS);
  if (r.timedOut || r.code === 124) return f.gate("tests", "inconclusive", s.runner, `test run timed out after ${limitS}s`);
  const none = ranNoTests(s.runner, r.out, c.tree);
  if (none && r.code === 0) return f.gate("tests", "inconclusive", s.runner, "runner ran but executed zero tests (source_without_runnable_tests)");
  if (none && r.code === 5 && s.runner === "unittest") return f.gate("tests", "inconclusive", s.runner, "runner ran but discovered zero tests (source_without_runnable_tests)");
  if (r.code === 0) return f.gate("tests", "pass", s.runner, "tests passed");
  f.gate("tests", "fail", s.runner, `tests failed (rc=${r.code})`);
  f.finding("High", "tests", `deterministic:${s.runner}`, "", `Tests failed under ${s.runner} (exit ${r.code}). ${lastLines(r.out)}`);
}

// ---- syntax of the changed files ----
export async function staticGate(c: Change, f: Findings): Promise<void> {
  if (c.names.length === 0) return f.gate("static_analysis", "skipped", "", "no changed files in diff");
  const typescript = onPath("tsc") ? "tsc" : "bun";
  const python = await findIsolatedPython3();
  const kinds: { files: RegExp; ready: boolean; language: string; source: string; said: string; ok: (rel: string) => boolean }[] = [
    { files: /\.jsx?$/, ready: onPath("node") !== null, language: "JavaScript", source: "node-check", said: "(node --check failed)", ok: (rel) => quiet("node", ["--check", at(c.top, rel)]) },
    { files: /\.tsx?$/, ready: true, language: "TypeScript", source: typescript, said: `(${typescript} syntax check failed)`, ok: (rel) => typescript === "tsc"
      ? quiet("tsc", ["--noEmit", "--allowJs", "--jsx", "preserve", "--target", "esnext", at(".", rel)], c.top)
      // `bun build` reads the module and never runs it; the two options keep the project's own bunfig and .env out.
      : quiet(process.execPath, ["--no-env-file", "--config=/dev/null", "build", at(".", rel), "--target=bun", "--external=*", "--outfile", "/dev/null"], c.top) },
    { files: /\.py$/, ready: python !== null, language: "Python", source: "py_compile", said: "(py_compile failed)", ok: (rel) => quiet(python!, ["-I", "-S", "-c", "import sys; compile(open(sys.argv[1],'rb').read(), sys.argv[1], 'exec', dont_inherit=True)", at(c.top, rel)]) },
    { files: /\.(sh|bash)$/, ready: true, language: "Shell", source: "bash-n", said: "(bash -n failed)", ok: (rel) => quiet("bash", ["-n", at(c.top, rel)]) },
  ];
  let checked = 0;
  const bad: string[] = [];
  for (const k of kinds.filter((x) => x.ready))
    for (const rel of c.names.filter((n) => k.files.test(n) && isFile(join(c.top, n)))) {
      checked++;
      if (k.ok(rel)) continue;
      bad.push(`${k.language} syntax error: ${rel}.`);
      f.finding("Medium", "lint", `deterministic:${k.source}`, rel, `${k.language} syntax error in ${rel} ${k.said}.`);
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
    const hits = files.filter((n) => !quiet("gitleaks", ["detect", "--no-banner", "--redact", "--no-git", "--source", at(c.top, n)]));
    for (const n of hits) f.finding("Critical", "security", "deterministic:gitleaks", n, `gitleaks detected a secret in ${n}.`);
    if (hits.length === 0) f.gate("secret_scan", "pass", "gitleaks", "no secrets in changed files");
    else f.gate("secret_scan", "fail", "gitleaks", `${hits.length} changed file(s) with secrets: ${hits.join(" ")}`);
    return;
  }
  const hits = secretFiles(c.top, files.filter((n) => !MADE_UP_KEYS.test(n)));
  if (hits === null) return f.gate("secret_scan", "inconclusive", "regex-fallback", "the secret matcher could not be loaded");
  for (const n of hits) f.finding("Critical", "security", "deterministic:regex-secret-scan", n, `Potential hardcoded secret detected in ${n} (matched a high-confidence credential pattern).`);
  if (hits.length === 0) f.gate("secret_scan", "pass", "regex-fallback", "no secrets matched");
  else f.gate("secret_scan", "fail", "regex-fallback", `${hits.length} file(s) with potential secrets: ${hits.join(" ")}`);
}

// ---- known holes in the dependencies ----
/** The JSON a scanner printed, whatever its exit code: both of them exit nonzero when they find something. Null when it printed none. */
function scannerJson(cmd: string, args: readonly string[], cwd: string): Record<string, unknown> | null {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const v: unknown = JSON.parse(r.stdout ?? "");
    return v && typeof v === "object" ? v as Record<string, unknown> : null;
  }
  catch {
    return null;
  }
}
type Counts = { critical: number; high: number; moderate: number; low: number };
function npmCounts(tree: string, args: readonly string[]): Counts | null {
  const doc = scannerJson("npm", ["audit", ...args, "--json"], tree);
  const v = (doc?.["metadata"] as { vulnerabilities?: Record<string, unknown> } | undefined)?.vulnerabilities;
  if (!v || typeof v !== "object") return null; // npm says "no network" in JSON too, and an audit that counted nothing found nothing out
  const n = (k: string): number => Number(v[k] ?? 0) || 0;
  return { critical: n("critical"), high: n("high"), moderate: n("moderate"), low: n("low") };
}

function npmAudit(tree: string, f: Findings): void {
  const row = (status: GateStatus, summary: string): void => f.gate("dependency_audit", status, "npm-audit", summary);
  if (!onPath("npm")) return row("inconclusive", "package-lock.json present but npm not on PATH");
  const all = npmCounts(tree, []);
  if (!all) return row("inconclusive", "npm audit could not complete (offline or registry error)");
  if (all.critical > 0 || all.high > 0) {
    const shipped = npmCounts(tree, ["--omit=dev"]); // counted by its own run: what a user installs is another set of packages
    const count = shipped ? shipped.critical + shipped.high : null;
    const where = count === null ? "" : count === 0
      ? " All are in devDependencies; `npm audit --omit=dev` reports 0 high/critical, so nothing in the shipped dependency tree is affected."
      : ` ${count} of these are in the SHIPPED (non-dev) dependency tree.`;
    row("fail", `${all.critical} critical, ${all.high} high CVEs (shipped high/critical: ${count ?? "unmeasured"})`);
    f.finding("High", "dependencies", "deterministic:npm-audit", "package-lock.json", `npm audit found ${all.critical} critical and ${all.high} high severity vulnerabilities.${where}`);
  }
  else if (all.moderate > 0) {
    row("fail", `${all.moderate} moderate CVEs`);
    f.finding("Medium", "dependencies", "deterministic:npm-audit", "package-lock.json", `npm audit found ${all.moderate} moderate severity vulnerabilities.`);
  }
  else row("pass", `no high/critical CVEs (${all.low} low)`);
}

function pipAudit(tree: string, f: Findings): void {
  const row = (status: GateStatus, summary: string): void => f.gate("dependency_audit", status, "pip-audit", summary);
  if (!onPath("pip-audit")) return row("inconclusive", "python lockfile present but pip-audit not on PATH");
  const doc = scannerJson("pip-audit", ["--format", "json"], tree);
  if (!doc) return row("inconclusive", "pip-audit could not complete (offline or index error)");
  const deps: unknown = Array.isArray(doc) ? doc : doc["dependencies"];
  if (!Array.isArray(deps)) return row("inconclusive", "could not parse pip-audit output");
  const count = deps.reduce((n: number, d: { vulns?: unknown[] }) => n + (d?.vulns?.length ?? 0), 0);
  if (count === 0) return row("pass", "no known vulnerabilities");
  row("fail", `${count} known vulnerabilities`);
  f.finding("High", "dependencies", "deterministic:pip-audit", "requirements.txt", `pip-audit found ${count} known vulnerabilities in Python dependencies.`);
}

export function dependencyGate(c: Change, f: Findings): void {
  const has = (...names: string[]): boolean => names.some((n) => existsSync(join(c.tree, n)));
  const npm = has("package-lock.json", "npm-shrinkwrap.json");
  const pip = has("requirements.txt", "Pipfile.lock", "poetry.lock");
  if (npm) npmAudit(c.tree, f);
  if (pip) pipAudit(c.tree, f);
  if (!npm && !pip) f.gate("dependency_audit", "skipped", "", "no dependency lockfile found");
}

// ---- the spec against its lock ----
/** `loki spec` owns the lock (autonomy/spec.sh); its hook prints one finding when the spec moved, and nothing when it did not. */
export function specGate(tree: string, f: Findings): void {
  const row = (status: GateStatus, summary: string): void => f.gate("spec_drift", status, "loki-spec", summary);
  const dir = join(tree, ".loki", "spec");
  if (!existsSync(join(dir, "spec.lock"))) return row("skipped", "no spec lock (.loki/spec/spec.lock); run 'loki spec lock' to enable");
  const spec = join(REPO_ROOT, "autonomy", "spec.sh");
  if (!existsSync(spec)) return row("inconclusive", "spec lock present but spec module not found");
  const r = spawnSync("bash", ["-c", `. "$1" >/dev/null 2>&1 || exit 3; spec_verify_hook "$2" 2>/dev/null || true`, "spec", spec, dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (r.status !== 0) return row("inconclusive", "could not load spec module");
  const lines = r.stdout.split("\n").filter(Boolean);
  for (const l of lines) {
    const [severity, category, source, file, , ...message] = l.split("\t");
    f.finding((severity || "High") as Severity, category ?? "spec_drift", source ?? "deterministic:loki-spec", file ?? "", message.join(" "));
  }
  if (lines.length > 0) row("fail", "spec has drifted from its lock (see SPEC_DRIFT finding)");
  else row("pass", "spec is in sync with its lock");
}
