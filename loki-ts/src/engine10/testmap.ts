// engine10/testmap.ts -- runner detection and the impacted-test map (E-05). Runners come from real files only (ENGINE.md section 8). Each changed file maps to tests that import/reference it, unioned with a same-stem floor so Go or import-free tests never drop to zero (under-selecting is unsafe). Pure read. EngineTestMap extends types.ts TestMap without editing it.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"; import { spawnSync } from "node:child_process";
import { basename, dirname, extname, join, sep } from "node:path";
import { kindOf } from "../estate/cobol.ts";
import { listProjectFiles } from "../util/safe_git.ts";
import { loadProjectApi } from "../project_model/resolve.ts"; import { languageBytes } from "../project_model/linguist.ts"; 
import { attachScope, scopeRefs } from "../project_model/scope.ts";
import { importTargets } from "../features/dependents.ts"; import { readJsResolve } from "../util/js_resolve.ts";
import { CS_TEST_RE, DOTNET_MANIFEST_RE, JAVA_TEST_RE, missingStackTool, pascalWords, repoTestCommand, stackRunner, toolOk } from "../util/stack_tools.ts"; export { missingStackTool };
import { projectInterpreter, pytestPython } from "../util/python.ts"; export { projectInterpreter };
import type { RunnerName, TestMap, TestMapProvider, TestRef } from "./types.ts";
import type { kindsIn } from "./kind_checks.ts";
import { FOREIGN_SOURCE_RE, GO_TEST_RE, JS_SPEC_RE, JS_TEST_RE, PY_TEST_RE, PY_FROM_RE, PY_IMPORT_RE, pySpecToBasename, STDLIB_RUNNERS, coveredStem, detectFromPackageJson, importedRunners, PYTEST_IMPORT_RE, referencedBasenames, scopeRunnersByPackage, COMMANDS, RUNNER_ORDER, type CommandSpec, jsSpecToBasename } from "../util/test_file_text.ts";
export { isTestFile, COMMANDS, REPORT_RUNNERS, CARGO_TEST_FILE_RE, guessRunner, type CommandSpec } from "../util/test_file_text.ts"; // tables and guessRunner live in util/test_file_text.ts (core line budget)
/** Extra fields beyond E-01's TestMap. `sourceRefs` is read back by `impacted()` and is not meant for callers outside this file. */
export interface EngineTestMap extends TestMap {
  /** Repo-relative file that proved each detected runner. */
  evidence: Partial<Record<RunnerName, string>>;
  commands: Partial<Record<RunnerName, CommandSpec>>;
  /** source basename -> repo-relative test paths that import/reference it. */
  readonly sourceRefs: Record<string, string[]>;
  /** PY-RESOLVE: per Python test, the repo files its imports resolve to (`files`) and the stems of the imports that resolve to no repo file or are relative (`open`). */
  readonly pyImports?: Record<string, { files: string[]; open: string[] }>;
  /** JS-RESOLVE: per JavaScript or TypeScript test, the repo files its imports resolve to (`files`) and the basenames of the imports that resolve to no repo file (`open`). */
  readonly jsImports?: Record<string, { files: string[]; open: string[] }>;
  /** Package ownership and locally declared runners for each discovered test package. */
  readonly testPackages: Record<string, string>;
  readonly packageRunners: Record<string, RunnerName[]>;
}
/** Detected runner first; the language holding most runnable sources picks its stdlib runner, else Loki's own bun runs the Wall's bun:test file (docs, plugins, config, JS/TS). Off with LOKI_WALL_HARNESS_RUNNER=0 or no bun on PATH, then the repo's own toolchain (RX-1); `focus` (changed or sealed files) picks the toolchain in a polyglot repo. */
export const harnessRunners = (runners: RunnerName[], files: readonly string[] = [], env: NodeJS.ProcessEnv = process.env, root?: string, focus: readonly string[] = []): RunnerName[] => pickHarnessRunners(runners, files, env, root, focus).filter((r) => toolOk(r, env, root)); // HV1-03b: a Java or .NET build tool that is not installed is never a runner (the Wall then skips with the tool named, see missingStackTool) instead of a base run that cannot start
/** A Salesforce metadata file, by the type before "-meta.xml": a web project's feed-meta.xml is not one. */
export const SALESFORCE_META = /\.(?:cls|trigger|page|component|object|field|permissionset|permissionsetgroup|profile|flow|layout|tab|app|labels|js|resource|workflow|validationRule|listView|recordType|flexipage|customPermission|namedCredential|remoteSite|connectedApp|md|testSuite|email|quickAction|globalValueSet|cmp|evt|design)-meta\.xml$/i;
/** ESTATE-UNCHECKED: the files of a SAP, Salesforce or mainframe estate that no check of Loki's runs and no other file's test stands for, as one line per kind; [] when
 *  there are none. A .cls is Apex only beside its -meta.xml or in a Salesforce project (LaTeX has .cls too). COBOL is left alone where a compiler (cobc) is installed, since a
 *  project's own tests may build it. */
export function estateUnchecked(files: readonly string[], root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const sf = existsSync(join(root, "sfdx-project.json")), apex = (f: string): boolean => /\.trigger$/i.test(f) || (/\.cls$/i.test(f) && (sf || existsSync(join(root, `${f}-meta.xml`))));
  const cobc = !!Bun.which("cobc", { PATH: env.PATH ?? "" });
  // a library member has no ending: the reader's own rule, by the folder it is in
  const member = (f: string, ...kinds: string[]): boolean => !extname(f) && !/^(?:README|LICEN[CS]E|NOTICE|CHANGELOG|Makefile|Dockerfile)$/i.test(basename(f)) && kinds.includes(kindOf(f) ?? "");
  return ([["Apex", apex], ["Salesforce metadata", (f) => SALESFORCE_META.test(f)], ["ABAP", (f) => /\.(?:abap|asddls|asdcls|asddlxs|asbdef|srvdsrv)$/i.test(f)], ["COBOL", (f) => !cobc && (/\.(?:cbl|cob|cobol|ccp|pco|sqb|cpy|copybook|cpb)$/i.test(f) || member(f, "program", "copybook"))], ["JCL", (f) => /\.(?:jcl|prc)$/i.test(f) || member(f, "jcl")]] as [string, (f: string) => boolean][])
    .flatMap(([kind, is]) => { const hit = files.filter(is); return hit.length ? [`not checked: Loki runs no ${kind} here, and no other file's test stands for it: ${hit.slice(0, 5).join(", ")}${hit.length > 5 ? ` and ${hit.length - 5} more` : ""}`] : []; });
}
/** FR05: one plain reason no test can run in this repo on this machine, or null when one can. Same decision as the Wall (harnessRunners): no runnable detected runner, no Wall harness runner, and no committed verify.test_command of a build-tool stack (only those run it). Intake prints it before any session. */
export function untestableReason(runners: RunnerName[], files: readonly string[], env: NodeJS.ProcessEnv = process.env, root?: string, kinds?: ReturnType<typeof kindsIn>): string | null {
  if ((root && stackRunner(files) !== null && repoTestCommand(root)) || harnessRunners(runners, files, env, root).length > 0) return null;
  const miss = missingStackTool(files, env, root);
  const estate = root ? estateUnchecked(files, root, env).map((l) => `. ${l[0]!.toUpperCase()}${l.slice(1)}`).join("") : "";
  return miss ? `${miss.tool} is not installed (${miss.install})` : `no test runner Loki can use was found (Loki runs ${[...RUNNER_ORDER, "unittest"].join(", ")} tests)${kinds ? kindWords(kinds) : ""}${estate}`;
}
/** How to get a check in a repository whose test runner Loki does not know. */
export const NO_RUNNER_SETUP = 'To have your own tests run, add a package.json whose "test" script calls them; Loki then runs them with npm test';
/** What Loki does check in a repository with no test runner it can use; "" when it holds none of those kinds of file. */
function kindWords({ checked, tool_missing, no_check }: ReturnType<typeof kindsIn>): string {
  const not = tool_missing.map((m) => `${m.kind}: ${m.tool} is not installed`);
  if (checked.length) return [`. On changed files Loki runs its checks for ${checked.join(", ")}`, ...not.map((n) => `not for ${n}`)].join("; ");
  if (not.length) return `. On changed files Loki runs no check for ${not.join("; nor for ")}`;
  return no_check.length ? `. Loki has no check for ${no_check.join(", ")}` : "";
}
const pickHarnessRunners = (runners: RunnerName[], files: readonly string[], env: NodeJS.ProcessEnv, root: string | undefined, focus: readonly string[]): RunnerName[] => {
  const onPath = (tool: string): boolean => !!Bun.which(tool, { PATH: env.PATH ?? "" }), w = languageBytes(root, files, (f) => STDLIB_RUNNERS.find((r) => r.ext.test(f))?.runner ?? (/\.[cm]?[jt]sx?$/i.test(f) ? "js" : FOREIGN_SOURCE_RE.test(f) ? "other" : null)), at = (k: string): number => w.get(k) ?? 0, js = at("js"), top = STDLIB_RUNNERS.reduce((a, r) => (at(r.runner) > at(a.runner) ? r : a)), bun: RunnerName[] = env.LOKI_WALL_HARNESS_RUNNER !== "0" && onPath("bun") ? ["bun"] : toolchainRunner(files, focus); // RX-1: no bun either: the repo's own toolchain runs the Wall instead of skipping it
  const t = at(top.runner), o = at("other");
  return runners.length > 0 ? runners : js >= t && js >= o ? (js === 0 && w.size > 0 ? [] : bun) : t > o ? (onPath(top.tool) ? [top.runner] : toolchainRunner(files, focus)) : []; // the language holding the most source BYTES wins after linguist's vendored/generated/documentation rules and .gitattributes; a tie with JS goes to bun, a stdlib language whose tool is not on PATH falls to the repo's own manifest toolchain (RX-1; [] without a manifest, so NOT PROVEN), a tie between a stdlib language and an unsupported one yields [] (NOT PROVEN), and bun never runs a repo whose largest language is not JS/TS; one runner, so the Wall brief and verify agree
};
/** RX-1: manifest -> the runner its own language toolchain ships (COMMANDS holds the command), plus that language's source extension. A manifest only makes a toolchain eligible; in a polyglot repo the focus files (changed or sealed) choose among the eligible ones by language, else the first eligible wins. */
const TOOLCHAINS: readonly (readonly [RegExp, RunnerName, RegExp])[] = [[/(?:^|\/)package\.json$/, "node", /\.[cm]?[jt]sx?$/], [/(?:^|\/)go\.mod$/, "go", /\.go$/], [/(?:^|\/)Cargo\.toml$/, "cargo", /\.rs$/], [/(?:^|\/)pom\.xml$/, "maven", /\.java$/], [DOTNET_MANIFEST_RE, "dotnet", /\.cs$/], [/(?:^|\/)(?:build|settings)\.gradle(?:\.kts)?$|(?:^|\/)gradlew$/, "gradle", /\.java$/], [/(?:^|\/)(?:pyproject\.toml|setup\.py|setup\.cfg|requirements(?:[-_.][\w.-]+)?\.txt|tox\.ini|pytest\.ini)$/, "pytest", /\.py$/]];
const toolchainRunner = (files: readonly string[], focus: readonly string[] = []): RunnerName[] => { const el = TOOLCHAINS.filter(([m]) => files.some((f) => m.test(f))), votes = (t: (typeof TOOLCHAINS)[number]): number => focus.filter((f) => t[2].test(f)).length; return el.length ? [el.reduce((b, t) => (votes(t) > votes(b) ? t : b))[1]] : []; };
/** "a/b/c.py" -> ["a/", "a/b/"]: the package directories above a file (PY-RESOLVE namespace packages). */
const ancestors = (f: string): string[] => { const parts = f.split("/").slice(0, -1); return parts.map((_, k) => `${parts.slice(0, k + 1).join("/")}/`); };
const readText = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const normalizeRel = (raw: string): string => raw.split(sep).join("/").replace(/^\.\//, "");
/** EVIDENCE-PER-PACKAGE (LOKI_E10_EVIDENCE_PER_PACKAGE, default on, =0 opts out): package scoping reads every file that proves a runner, not only the first one listed. */
/** PY-RESOLVE (LOKI_E10_PY_IMPORT_RESOLVE, default on, =0 opts out; hermes-agent issue 155462, 11.158.0): a test is mapped to a changed Python source by its
 *  basename alone, so hermes_cli/gateway.py matched 772 tests (590 import the top-level `gateway` package, 94 TypeScript tests import '@/store/gateway', 57 import
 *  hermes_cli.gateway) and verify ran out of time on file 253. With it on, a changed .py file keeps a test matched through an import only when that test's imports
 *  resolve to the file itself (dotted modules from the repo root or the test's directory, `from pkg import mod`, the same resolver as RX-3 dependents, or a dotted
 *  string such as monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", ...)), or when the
 *  import that named the stem resolves to no repo file or is relative (unknown, kept as before). A JavaScript or TypeScript test never maps to a .py file, by
 *  import or by name (apps/desktop/src/store/gateway.test.ts). The test_<stem>.py name floor is unchanged. */
export const pyImportResolveOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PY_IMPORT_RESOLVE"] ?? "").trim());
/** PY-RESOLVE: module files a dotted string names, as in monkeypatch.setattr("pkg.mod.attr", ...) or mock.patch("pkg.mod.attr"): each prefix of two or more parts. */
function dottedTargets(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/["']([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)["']/g)) { const parts = m[1]!.split("."); for (let k = 2; k <= parts.length; k++) { const b = parts.slice(0, k).join("/"); out.push(`${b}.py`, `${b}/__init__.py`); } }
  return out;
}
/** PY-RESOLVE: the stems of a Python file's imports that resolve to no repo module (a src layout, an installed package) or are relative. */
function openPyStems(rel: string, text: string, has: (p: string) => boolean): string[] {
  const out = new Set<string>(), dir = dirname(rel), mod = (b: string): boolean => has(`${b}.py`) || has(`${b}/__init__.py`) || has(`${b}/`); // a package directory with no __init__.py (namespace package) resolves too
  for (const m of [...text.matchAll(PY_FROM_RE), ...text.matchAll(PY_IMPORT_RE)]) {
    const spec = m[1] ?? "", stem = pySpecToBasename(spec);
    if (spec.startsWith(".")) { out.add(stem); continue; }
    const path = spec.split(".").filter(Boolean).join("/");
    if (path && ![".", dir].some((r) => mod(r === "." ? path : `${r}/${path}`))) out.add(stem);
  }
  return [...out];
}
/** JS-RESOLVE (LOKI_E10_JS_IMPORT_RESOLVE, default on, =0 opts out): a test is mapped to a changed JavaScript or TypeScript source by the last path segment of its
 *  imports, so a change to web/store/gateway.ts matched every test importing any other ".../gateway" module (the Python form of this cost hermes-agent issue 155462
 *  its verify). With it on, a changed JS/TS file keeps a test matched through an import only when that import resolves to the file (relative paths and the root
 *  tsconfig/jsconfig baseUrl and paths aliases, the same resolver as RX-3 dependents, with index files and a .js spec for a .ts file), or when the import resolves to
 *  no repo file (a package, an alias from a nested config: unknown, kept as before). A test that is not JS/TS never maps to a JS/TS file. The <stem>.test.ts name
 *  floor is unchanged. */
export const jsImportResolveOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_JS_IMPORT_RESOLVE"] ?? "").trim());
const JS_SRC_RE = /\.[cm]?[jt]sx?$/;
export const evidencePerPackageOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_EVIDENCE_PER_PACKAGE"] ?? "").trim());
/** PYTEST-FALLBACK (LOKI_E10_PYTEST_FALLBACK, default on, =0 opts out): Python tests that only test_*.py file names marked as pytest (no pytest config, no test
 *  file importing pytest) run under the stdlib unittest when the repo's own virtualenv cannot import pytest. A system interpreter is never probed (that case keeps pytest). */
export const pytestFallbackOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PYTEST_FALLBACK"] ?? "").trim());
export function pytestImportable(root: string): boolean {
  const py = pytestPython(root); if (py === "python") return true;
  try { return spawnSync(py, ["-c", "import pytest"], { cwd: root, timeout: 15_000, stdio: "ignore" }).status === 0; } catch { return true; }
}
const cargoIntegration = /^tests\/[A-Za-z0-9_][A-Za-z0-9_-]*\.rs$/;
export const cargoSourceOnly = (paths: readonly string[]): boolean => paths.length > 0 && paths.every((f) => /^src\/.*\.rs$/.test(f));
/** Source changes may also add ordinary integration targets. Verify checks
 * the worktree against base, then seal checks the exact committed objects. */
export const CARGO_TARGET_LIMIT = 8;
export function cargoTargets(paths: readonly string[]): string[] | null {
  const tests = paths.filter((f) => cargoIntegration.test(f));
  return tests.length <= CARGO_TARGET_LIMIT && cargoSourceOnly(paths.filter((f) => !cargoIntegration.test(f))) ? tests : null;
}
/** A display name alone cannot distinguish a filtered invocation. */
export function rootCargoPassed(c: { name?: unknown; result?: unknown; cwd?: unknown; argv?: unknown; sk?: unknown }, target?: string): boolean {
  const argv = c.argv;
  if (c.result !== "pass" || c.cwd !== "." || !Array.isArray(argv) || argv[0] !== "cargo" || argv[1] !== "test") return false;
  if (!target) return c.name === "full suite: cargo" && argv.length === 2;
  return cargoIntegration.test(target) && c.name === "cargo:" + target &&
    c.sk === 0 && argv.length === 4 && argv[2] === "--test" && argv[3] === basename(target, ".rs");
}
/** An ordinary single crate can compare an integration test by exact target
 *  name. Custom targets, workspaces and nested packages need an explicit target-to-file map. */
function rootCargoTests(root: string, files: readonly string[]): boolean {
  if (!files.includes("Cargo.toml") || files.some((f) => f.endsWith("/Cargo.toml")) || ["build.rs", ".cargo/config", ".cargo/config.toml"].some((p) => existsSync(join(root, p)))) return false;
  try {
    const c = Bun.TOML.parse(readText(join(root, "Cargo.toml"))) as { package?: { name?: string; autotests?: boolean; workspace?: unknown; build?: unknown }; test?: unknown; workspace?: unknown };
    return !!c.package?.name && c.package.autotests !== false && !c.package.build && c.package.workspace === undefined && c.workspace === undefined && c.test === undefined;
  } catch { return false; }
}
/** Synchronous core: scans `root`, returns the full detected map. `detect()` on TestMapProviderImpl just wraps this in a Promise per the interface. */
export function buildTestMap(root: string, options: { cargoProof?: boolean } = {}): EngineTestMap {
  const files = listProjectFiles(root);
  // Compare individual targets only after the full test gate. Do not displace the engine's full-suite fallback.
  const cargoProof = options.cargoProof && rootCargoTests(root, files);
  const evidence: Partial<Record<RunnerName, string>> = {};
  const marks: [RunnerName, string][] = []; // every proving file, per runner: package scoping reads all of them (EVIDENCE-PER-PACKAGE)
  const mark = (r: RunnerName, file: string): void => { marks.push([r, file]); if (!(r in evidence)) evidence[r] = file; };
  const jsText = new Map<string, string>();
  const api = loadProjectApi(root);
  let pyCfg = false; // PYTEST-FALLBACK: pytest declared by config, or imported by a test file (not only inferred from test_*.py names)
  for (const rel of files) {
    const name = basename(rel);
    const full = join(root, rel);
    if (JS_TEST_RE.test(name)) {
      const text = readText(full); jsText.set(rel, text);
      for (const r of importedRunners(text)) mark(r, rel);
    } else if (name === "package.json") detectFromPackageJson(readText(full), rel, mark);
    else if (name === "bunfig.toml") mark("bun", rel);
    else if (name === "pytest.ini" || name === "conftest.py") { mark("pytest", rel); pyCfg = true; }
    else if (name === "pyproject.toml" && /\[tool\.pytest/.test(readText(full))) { mark("pytest", rel); pyCfg = true; }
    else if (name === "setup.cfg" && /\[tool:pytest]/.test(readText(full))) { mark("pytest", rel); pyCfg = true; }
    else if (name === "tox.ini" && /\[pytest]/.test(readText(full))) { mark("pytest", rel); pyCfg = true; }
    else if (PY_TEST_RE.test(name)) { mark("pytest", rel); if (PYTEST_IMPORT_RE.test(readText(full))) pyCfg = true; }
    else if (/^vitest\.config\.[cm]?[jt]s$/.test(name)) mark("vitest", rel);
    else if (/^jest\.config\.[cm]?[jt]s(on)?$/.test(name)) mark("jest", rel);
    else if (name === "go.mod" || GO_TEST_RE.test(name)) mark("go", rel);
    else if (name === "Cargo.toml") mark("cargo", rel);
    else if (name === "pom.xml") mark("maven", rel);
    else if (DOTNET_MANIFEST_RE.test(name)) mark("dotnet", rel);
    else if (/^(?:build|settings)\.gradle(?:\.kts)?$/.test(name) || name === "gradlew") mark("gradle", rel);
  }
  // javac: Java tests under src/test/java with a main of their own and no build tool, which is what the plain javac runner can run.
  if (!files.some((f) => /(?:^|\/)(?:pom\.xml|build\.xml|build\.sbt|BUILD(?:\.bazel)?|(?:build|settings)\.gradle(?:\.kts)?|gradlew)$/.test(f))) {
    for (const rel of files) if (/(?:^|\/)src\/test\/java\/.*Test\.java$/.test(rel)) { const t = readText(join(root, rel)); if (/\bstatic\s+void\s+main\s*\(/.test(t) && !/\borg\.(?:junit|testng)\b/.test(t)) mark("javac", rel); }
  }
  const pyUnittest = "pytest" in evidence && !pyCfg && pytestFallbackOn() && !pytestImportable(root); // PYTEST-FALLBACK
  if (pyUnittest) { delete evidence.pytest; for (let k = marks.length - 1; k >= 0; k--) if (marks[k]![0] === "pytest") marks.splice(k, 1); }
  const { ownerRoot, packageRunners } = scopeRunnersByPackage(files, evidence, jsText, api, RUNNER_ORDER, (rel) => readText(join(root, rel)), evidencePerPackageOn() ? marks : undefined); // #233: runners per owning package
  const tests: TestRef[] = [];
  const testPackages: Record<string, string> = Object.create(null);
  for (const rel of files) {
    const name = basename(rel), pkgRoot = ownerRoot(rel);
    const scope = packageRunners.get(pkgRoot) ?? packageRunners.get(".") ?? [];
    let jr: RunnerName | undefined; const jsRunner = JS_TEST_RE.test(name) ? (importedRunners(jsText.get(rel) ?? "")[0] ?? (["vitest", "jest", "bun", "node"] as const).find((r) => scope.includes(r))) : undefined;
    if (jsRunner) { tests.push({ runner: jsRunner, path: rel }); testPackages[rel] = pkgRoot; }
    else if (pyUnittest && PY_TEST_RE.test(name)) { tests.push({ runner: "unittest", path: rel }); testPackages[rel] = pkgRoot; } // PYTEST-FALLBACK: the stdlib runner the repo's own tests use
    else if (PY_TEST_RE.test(name) && (scope.includes("pytest") || PYTEST_IMPORT_RE.test(readText(join(root, rel))))) { tests.push({ runner: "pytest", path: rel }); testPackages[rel] = pkgRoot; }
    else if (cargoProof && pkgRoot === "." && scope.includes("cargo") && cargoIntegration.test(rel)) { tests.push({ runner: "cargo", path: rel }); testPackages[rel] = pkgRoot; }
    else if (GO_TEST_RE.test(name) && scope.includes("go")) { tests.push({ runner: "go", path: rel }); testPackages[rel] = pkgRoot; }
    else if ((JAVA_TEST_RE.test(rel) || CS_TEST_RE.test(rel)) && (jr = (rel.endsWith(".cs") ? (["dotnet"] as const) : (["maven", "gradle", "javac"] as const)).find((r) => scope.includes(r)))) { tests.push({ runner: jr, path: rel }); testPackages[rel] = pkgRoot; } // R02: JUnit under the repo's build tool, C# under `dotnet test`
  }
  // Object.create(null): keys come from grep'd file content, so a source named e.g. "constructor" must not collide with Object.prototype.
  const sourceRefs: Record<string, string[]> = Object.create(null);
  const goMods = files.filter((f) => basename(f) === "go.mod").map((f) => ({ dir: dirname(f), path: /^module\s+(\S+)/m.exec(readText(join(root, f)))?.[1] })).filter((m): m is { dir: string; path: string } => !!m.path).sort((a, b) => b.path.length - a.path.length);
  const goImportDir = (imp: string): string | null => { const m = goMods.find((x) => imp === x.path || imp.startsWith(`${x.path}/`)); if (!m) return null; const rel = join(m.dir, imp.slice(m.path.length + 1)); return rel === "" ? "." : rel; };
  const specs: Record<string, string[]> = Object.create(null);
  const pyOn = pyImportResolveOn(), pyImports: Record<string, { files: string[]; open: string[] }> = Object.create(null);
  const known = pyOn ? new Set(files.flatMap((f) => (f.endsWith(".py") ? [f, ...ancestors(f)] : []))) : new Set<string>(), has = (p: string): boolean => known.has(p);
  const jsOn = jsImportResolveOn(), jsImports: Record<string, { files: string[]; open: string[] }> = Object.create(null), jsCfg = jsOn ? readJsResolve(root) : null, all = jsOn ? new Set(files) : new Set<string>();
  for (const t of tests) {
    if (t.runner === "cargo") continue; // crate-scoped below, never a JS or Go file with the same stem
    const text = jsText.get(t.path) ?? readText(join(root, t.path));
    if (pyOn && t.path.endsWith(".py")) pyImports[t.path] = { files: [...new Set([...importTargets(t.path, text), ...dottedTargets(text)].filter(has))], open: openPyStems(t.path, text, has) };
    specs[t.path] = [...text.matchAll(JS_SPEC_RE)].map((m) => m[1] ?? "");
    if (jsOn && JS_SRC_RE.test(t.path)) { // JS-RESOLVE: one spec at a time, so an import that resolves to nothing in the repo is known by its basename
      const r = { files: [] as string[], open: [] as string[] };
      for (const sp of specs[t.path]!) { const hit = importTargets(t.path, `from '${sp}'`, jsCfg).filter((p) => all.has(p)); if (hit.length) r.files.push(...hit); else r.open.push(jsSpecToBasename(sp)); }
      jsImports[t.path] = { files: [...new Set(r.files)], open: [...new Set(r.open)] };
    }
    const names = referencedBasenames(text);
    names.add(coveredStem(t.path));
    if (/\.(?:java|cs)$/.test(t.path)) for (const w of pascalWords(text)) names.add(w); // R02: a Java or C# test names the classes it exercises
    if (t.runner === "go") for (const m of text.matchAll(/"([\w.\-~]+(?:\/[\w.\-~]+)*)"/g)) { const d = goImportDir(m[1]!); if (d !== null) names.add(`godir:${d}`); } // a Go test exercises the module packages it imports: keyed by the imported package's repo directory, resolved through the repo's go.mod module paths (never by the last path segment, so internal/json is not encoding/json)
    for (const n of names) { (sourceRefs[n] ??= []).push(t.path); }
  }
  const runners: RunnerName[] = [...RUNNER_ORDER.filter((r) => r in evidence), ...(pyUnittest ? ["unittest" as const] : [])];
  const commands: Partial<Record<RunnerName, CommandSpec>> = {};
  for (const r of runners) commands[r] = r === "pytest" ? { ...COMMANDS.pytest, cmd: `${pytestPython(root)} -m pytest -q <files>` } : COMMANDS[r];
  const map: EngineTestMap = { runners, tests, evidence, commands, sourceRefs, testPackages, packageRunners: Object.fromEntries(packageRunners), ...(pyOn ? { pyImports } : {}), ...(jsOn ? { jsImports } : {}) };
  attachScope(map, api, specs);
  return map;
}
/** Test refs impacted by `changedFiles`: a changed test maps to itself; a changed source maps  to every test that imports/references its basename (built by `buildTestMap`'s grep, read back from `map.sourceRefs`). */
export function impactedRefs(map: TestMap, changedFiles: readonly string[]): TestRef[] {
  // `map` is always what buildTestMap/detect() returned; sourceRefs is this file's own addition to the shared TestMap contract (see EngineTestMap).
  const sourceRefs = (map as EngineTestMap).sourceRefs ?? {};
  const out: TestRef[] = [];
  const seen = new Set<string>();
  const add = (ref: TestRef | undefined): void => {
    if (ref && !seen.has(ref.path)) {
      seen.add(ref.path);
      out.push(ref);
    }
  };
  for (const raw of changedFiles) {
    const rel = normalizeRel(raw);
    const self = map.tests.find((t) => t.path === rel);
    if (self) {
      add(self);
      continue;
    }
    const stem = basename(rel, extname(rel));
    // Directory entry files (index.ts, __init__.py, Rust mod.rs) are also imported by their directory name.
    const stems = [stem];
    const entry = stem === "index" || stem === "__init__" || (stem === "mod" && extname(rel) === ".rs");
    if (entry && dirname(rel) !== ".") stems.push(basename(dirname(rel)));
    const py = rel.endsWith(".py") ? (map as EngineTestMap).pyImports : undefined; // PY-RESOLVE: present only when buildTestMap ran with it on
    const viaImport = (p: string, s: string): boolean => { if (!py) return true; if (!p.endsWith(".py")) return false; if (coveredStem(p) === s) return true; const r = py[p]; return !!r && (r.files.includes(rel) || r.open.includes(s)); };
    const js = JS_SRC_RE.test(rel) ? (map as EngineTestMap).jsImports : undefined; // JS-RESOLVE: present only when buildTestMap ran with it on
    const viaJs = (p: string, s: string): boolean => { if (!js) return true; if (!JS_SRC_RE.test(p)) return false; if (coveredStem(p) === s) return true; const r = js[p]; return !!r && (r.files.includes(rel) || r.open.includes(s)); };
    for (const s of stems) for (const p of sourceRefs[s] ?? []) if (viaImport(p, s) && viaJs(p, s)) add(map.tests.find((t) => t.path === p));
    if (/^src\/.*\.rs$/.test(rel)) for (const t of map.tests) if (t.runner === "cargo") add(t);
    if (extname(rel) === ".go") { // Go is package-scoped: the package's own tests (same directory) and every test importing its directory
      for (const t of map.tests) if (t.runner === "go" && dirname(t.path) === dirname(rel)) add(t);
      for (const p of sourceRefs[`godir:${dirname(rel)}`] ?? []) add(map.tests.find((t) => t.path === p));
    }
  }
  return scopeRefs(map, changedFiles.map(normalizeRel), out);
}
/** R5 LOKI_E10_MOCHA_TARGETED (default on, =0 opts out): verify's fallback when its selection is empty. A changed JS/TS file whose nearest package.json declares mocha
 *  (a dependency, a script, a "mocha" key, or a .mocharc file beside it) maps to its own test file: itself when it sits under the package's test/, tests/ or spec/ directory
 *  (fixtures excluded), else the file at the same path under one of those directories (with or without the source's first directory). Mocha test files carry no .test or
 *  .spec suffix, so the map above never lists them and such a repo verified with no test at all. At most 8 refs; each runs `npx --no-install mocha <file>`. */
export const mochaTargetedEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_MOCHA_TARGETED"] ?? "").trim());
const MOCHA_TEST_DIRS = ["test", "tests", "spec"], MOCHA_MAX = 8, MOCHA_EXT = /\.[cm]?[jt]sx?$/;
const mochaDeclared = (dir: string): boolean => {
  if (readdirSafe(dir).some((f) => /^\.mocharc(?:\.(?:js|cjs|mjs|json|jsonc|ya?ml))?$/.test(f))) return true;
  try { const p = JSON.parse(readText(join(dir, "package.json"))) as { scripts?: Record<string, unknown>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; mocha?: unknown }; return "mocha" in { ...(p.dependencies ?? {}), ...(p.devDependencies ?? {}) } || p.mocha !== undefined || Object.values(p.scripts ?? {}).some((s) => typeof s === "string" && /\bmocha\b/.test(s)); } catch { return false; }
};
const readdirSafe = (d: string): string[] => { try { return readdirSync(d); } catch { return []; } };
const isFile = (p: string): boolean => { try { return lstatSync(p).isFile(); } catch { return false; } };
export function mochaTargets(root: string, changed: readonly string[], env: NodeJS.ProcessEnv = process.env): TestRef[] {
  if (!mochaTargetedEnabled(env)) return [];
  const out: string[] = [];
  for (const raw of changed) {
    const rel = normalizeRel(raw);
    if (!MOCHA_EXT.test(rel) || rel.split("/").some((s) => s === "node_modules" || s === "fixtures")) continue;
    let dir = dirname(rel); while (dir !== "." && !existsSync(join(root, dir, "package.json"))) dir = dirname(dir); // the nearest package.json at or above the file
    if (!existsSync(join(root, dir, "package.json")) || !mochaDeclared(join(root, dir))) continue;
    const inPkg = dir === "." ? rel : rel.slice(dir.length + 1), segs = inPkg.split("/"), at = (p: string): string => (dir === "." ? p : `${dir}/${p}`);
    const cands = MOCHA_TEST_DIRS.includes(segs[0]!) ? [inPkg] : MOCHA_TEST_DIRS.flatMap((d) => [`${d}/${inPkg}`, ...(segs.length > 1 ? [`${d}/${segs.slice(1).join("/")}`] : [])]);
    for (const c of cands) if (isFile(join(root, at(c))) && !out.includes(at(c))) out.push(at(c));
  }
  return out.slice(0, MOCHA_MAX).map((path) => ({ runner: "mocha" as const, path }));
}
/** AVA LOKI_E10_AVA_TARGETED (default on, =0 opts out; util/check_result.ts avaTargetedOn): verify's fallback beside R5. A changed JS/TS file whose nearest package.json declares
 *  ava (a dependency or an "ava" key, or an ava.config file beside it) maps to its own ava test: itself when it sits under the package's test/ or tests/ directory (helpers and
 *  fixtures excluded), else the file with the same stem there (any JS/TS extension). At most 8 refs. */
const AVA_TEST_DIRS = ["test", "tests"], AVA_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const avaDeclared = (dir: string): boolean => {
  if (readdirSafe(dir).some((f) => /^ava\.config\.(?:js|cjs|mjs)$/.test(f))) return true;
  try { const p = JSON.parse(readText(join(dir, "package.json"))) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; ava?: unknown }; return "ava" in { ...(p.dependencies ?? {}), ...(p.devDependencies ?? {}) } || p.ava !== undefined; } catch { return false; }
};
export function avaTargets(root: string, changed: readonly string[], env: NodeJS.ProcessEnv = process.env): TestRef[] {
  if (/^(0|off|false|no)$/i.test((env["LOKI_E10_AVA_TARGETED"] ?? "").trim())) return []; // on by default since 11.141.3, =0 opts out
  const out: string[] = [];
  for (const raw of changed) {
    const rel = normalizeRel(raw);
    if (!MOCHA_EXT.test(rel) || rel.split("/").some((s) => s === "node_modules" || s === "fixtures" || s === "helpers")) continue;
    let dir = dirname(rel); while (dir !== "." && !existsSync(join(root, dir, "package.json"))) dir = dirname(dir);
    if (!existsSync(join(root, dir, "package.json")) || !avaDeclared(join(root, dir))) continue;
    const inPkg = dir === "." ? rel : rel.slice(dir.length + 1), at = (p: string): string => (dir === "." ? p : `${dir}/${p}`);
    const stem = basename(inPkg).replace(/\.[^.]+$/, "").replace(/\.(?:test|spec)$/, "");
    const cands = AVA_TEST_DIRS.includes(inPkg.split("/")[0]!) ? [inPkg] : AVA_TEST_DIRS.flatMap((d) => AVA_EXT.map((e) => `${d}/${stem}${e}`));
    for (const c of cands) if (isFile(join(root, at(c))) && !out.includes(at(c))) out.push(at(c));
  }
  return out.slice(0, MOCHA_MAX).map((path) => ({ runner: "ava" as const, path }));
}
/** Implements the E-01 contract so RunContext can inject this as `tests`. */
export class RealTestMapProvider implements TestMapProvider {
  async detect(repoDir: string): Promise<TestMap> { return buildTestMap(repoDir); }
  impacted(map: TestMap, changedFiles: string[]): TestRef[] { return impactedRefs(map, changedFiles); }
}
