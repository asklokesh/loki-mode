// loki-ts/src/project_model/package_suite.ts -- FC-01: the deep full suite for a multi-root Project Model.
// Each package that declares a test command runs it in its own directory. Returns false when the model is
// absent or single-root, so the caller keeps its legacy per-runner path unchanged.
// FC-BASELINE-PER-PACKAGE: fullSuiteSpecs is the one list of full-suite commands; verify runs it and the intake baseline records it.
import { cmdSilenceS } from "../engine10/types.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, posix, relative } from "node:path";
import { harnessLoad } from "../runner/load_owner.ts"; import { hangReason } from "../runner/worker_proc.ts";
import { changedForLines, failListOf, jsWorkspace, suiteEmptyOnBase, type WorkspaceMember } from "../runner/repo_profile.ts";
import { vitestCount } from "../util/test_report.ts"; import { invocation, classifyCheck, corroboratePass, failureExcerpt, failureShape, suiteFacts, firstError, fullSuiteCmd, goRunner, exitCodedId, isExitCodedScript, NO_TESTS_REASON, plainTestEnv, stripAnsi, suiteTails, UNMEASURED_REASON, unmeasuredTail } from "../util/check_result.ts";
import { run, shellWord } from "../util/shell.ts";
import { maskValues } from "../ship/secrets.ts";
import type { Given, ProfileCommand } from "../runner/repo_profile.ts"; // type-only: no import cycle
import { STACK_TOOLS, gradleInitScript, repoScopeAll, repoTestCommand, toolOk } from "../util/stack_tools.ts";
import { changeLines, errorsById, failedCount, failIds, lineNamesChange, unhandledBlock } from "../engine10/failures.ts";
import type { RunnerName } from "../engine10/types.ts";
import type { ProjectApi } from "./api.ts";
import { isMultiRoot, loadProjectApi } from "./resolve.ts";
import { cmdRunners, guideSuite } from "./guides.ts";

interface SuiteCheck {
  cwd?: string; argv?: string[];
  name: string; cmd: string; result: "pass" | "fail" | "not_run"; duration_s: number; reason?: string; exit?: number | null; shape?: string; ids?: string[]; errors?: Record<string, string[]>; unhandled?: string[]; first_error?: string; excerpt?: string; count?: string;
  load_external?: string[]; // UNRUNNABLE-EXTERNAL: deep.ts DeepCheck's field of the same name
  load_note?: string; // UNRUNNABLE-EXTERNAL: deep.ts DeepCheck's field of the same name
  reused?: boolean; // FULL-SUITE-REUSE: deep.ts DeepCheck's field of the same name
  reused_key?: string; // FULL-SUITE-REUSE: deep.ts DeepCheck's field of the same name
}

/** One full-suite command: `name` and `cmd` are the check's own fields, `run` is what executes in the repo-relative `cwd`. */
export interface SuiteSpec { name: string; cmd: string; cwd: string; run: string; go?: string } // go: the plain `go test -json <pkgs>` a Go full suite is read and corroborated as (goMakeSuite)

/** One spec per multi-root package with a test command; null when the model is absent, single-root or defines none. With `repoDir`, a Go package whose test command is a plain `go test`, or a Makefile target that only runs one, runs as `go test -json` (goMakeSuite). */
/** NTF: for each changed file the deepest package suite whose cwd holds it (the root "." only when no deeper package does). */
export function ownedSuites<T extends { cwd: string }>(specs: T[], changed: readonly string[]): T[] {
  const out = new Set<T>();
  for (const f of changed) {
    const own = specs.filter((s) => s.cwd === "." || f === s.cwd || f.startsWith(`${s.cwd.replace(/\/$/, "")}/`)).sort((a, b) => b.cwd.length - a.cwd.length)[0];
    if (own) out.add(own);
  }
  return specs.filter((s) => out.has(s));
}
/** RW-01 SCOPE (verify only): the package suites a change is checked by, and the ones left out. In scope: the suite of each package that owns a changed
 *  file (ownedSuites: the deepest package dir holding it, the root package for a file no deeper package holds) and of every package whose manifest depends
 *  on one of those, directly or through another (`dependsOn`: package dir to the dirs it depends on, ProjectApi.dependsOn). A changed file at workspace
 *  level that every package reads (a manifest, lockfile or compiler, linter or runner config outside every package below the root) puts every suite in
 *  scope. Suites are told apart by their directory, never by name (opencode has two packages named "opencode"). opencode#63152: verify tried 36 package
 *  suites for a change to one package and ran out of time on the fourth. */
const WORKSPACE_WIDE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|bunfig\.toml|turbo\.json|nx\.json|lerna\.json|tsconfig[^/]*\.json|jsconfig\.json|\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|babel\.config\.[cm]?[jt]s|\.babelrc|(?:vitest|vite|jest)\.(?:config|workspace)\.[cm]?[jt]s|pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|uv\.lock|poetry\.lock|tox\.ini|pytest\.ini|conftest\.py|go\.mod|go\.sum|go\.work|Cargo\.toml|Cargo\.lock|Makefile|\.npmrc|\.nvmrc|\.python-version|\.tool-versions)$/;
/** The first changed non-doc file no package holds (possible only with no root package): any suite may read it, so none is left out. */
const unownedSource = (changed: readonly string[], dirs: readonly string[]): string | undefined => (dirs.includes(".") ? undefined : changed.find((f) => !DOC_FILE.test(f) && !dirs.some((d) => f === d || f.startsWith(`${d}/`))));
export function scopedSuites<T extends { cwd: string }>(specs: T[], changed: readonly string[], dependsOn: (root: string) => readonly string[], roots: readonly string[] = []): { run: T[]; skipped: T[] } {
  const clean = (d: string): string => d.replace(/\/+$/, "") || ".", dirs = [...new Set([...specs.map((s) => clean(s.cwd)), ...roots.map(clean)])], below = dirs.filter((d) => d !== "."); // `roots`: every package dir, so a package with no test command still owns its files and seeds its dependents
  const inPkg = (f: string): boolean => below.some((d) => f === d || f.startsWith(`${d}/`));
  const wide = changed.some((f) => f.startsWith('"') || (!inPkg(f) && WORKSPACE_WIDE.test(f))) || unownedSource(changed, dirs) !== undefined; // a quoted (unreadable) path is unknown: everything runs
  if (wide) return { run: [...specs], skipped: [] };
  const ownerOf = (f: string): string | undefined => dirs.filter((d) => d === "." || f === d || f.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0];
  const owned = new Set(changed.map(ownerOf).filter((d): d is string => d !== undefined)), inScope = new Set(owned);
  for (let grew = true; grew;) { grew = false; for (const d of dirs) if (!inScope.has(d) && dependsOn(d).some((x) => inScope.has(clean(x)))) { inScope.add(d); grew = true; } } // through a package with no test command too (a library between a test project and what it tests)
  const run = specs.filter((s) => inScope.has(clean(s.cwd)));
  return { run: [...run.filter((s) => owned.has(clean(s.cwd))), ...run.filter((s) => !owned.has(clean(s.cwd)))], skipped: specs.filter((s) => !inScope.has(clean(s.cwd))) }; // the owners' suites first: a verify that runs out of time has run the tests of the package the change is in
}
/** RELEASE D3: the changed files that put every suite in scope by themselves (workspace-level manifests, lockfiles and configs outside every package),
 *  and whether that is the only reason (no quoted, unreadable path among the changes). Pure. */
export function workspaceWideFiles(specs: readonly { cwd: string }[], changed: readonly string[], roots: readonly string[] = []): { files: string[]; judgeable: boolean } {
  const clean = (d: string): string => d.replace(/\/+$/, "") || ".", below = [...new Set([...specs.map((s) => clean(s.cwd)), ...roots.map(clean)])].filter((d) => d !== ".");
  const inPkg = (f: string): boolean => below.some((d) => f === d || f.startsWith(`${d}/`));
  return { files: changed.filter((f) => !f.startsWith('"') && !inPkg(f) && WORKSPACE_WIDE.test(f)), judgeable: !changed.some((f) => f.startsWith('"')) };
}
/** RELEASE D3: why the suites in scope are in scope, one receipt line: how many of all, the packages the changed files own, those added as dependents,
 *  and the file that put every suite in scope (a workspace-wide file, or an unreadable path) when that is the reason. Lets a run that checked the whole
 *  workspace say why. Pure. */
export function scopeLine(all: readonly { cwd: string }[], run: readonly { cwd: string }[], changed: readonly string[], roots: readonly string[] = []): string {
  const clean = (d: string): string => d.replace(/\/+$/, "") || ".", dirs = [...new Set([...all.map((s) => clean(s.cwd)), ...roots.map(clean)])];
  const ww = workspaceWideFiles(all, changed, roots), quoted = changed.find((f) => f.startsWith('"'));
  const ownerOf = (f: string): string | undefined => dirs.filter((d) => d === "." || f === d || f.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0];
  const owned = [...new Set(changed.map(ownerOf).filter((d): d is string => d !== undefined))].sort(), inRun = [...new Set(run.map((s) => clean(s.cwd)))], deps = inRun.filter((d) => !owned.includes(d)).sort();
  const loose = unownedSource(changed, dirs);
  const why = quoted ? `every suite: an unreadable changed path (${quoted.slice(0, 80)})` : loose !== undefined && run.length === all.length && !ww.files.length ? `every suite: a file in no package (${loose.slice(0, 80)})` : ww.files.length && run.length === all.length ? `every suite: workspace-wide file ${ww.files.slice(0, 3).join(", ")}` : `owned: ${owned.slice(0, 8).join(", ") || "none"}${deps.length ? `; dependents of those: ${deps.length} (${deps.slice(0, 5).join(", ")}${deps.length > 5 ? ", ..." : ""})` : ""}`;
  return `${NA_PREFIX}verify scope: ${run.length} of ${all.length} package suites checked; ${why}`;
}
/** #805 WHOLE-WORKSPACE SUITES. A JS workspace whose root test script fans out over every package (turbo, nx, lerna, pnpm -r, npm --workspaces) names no one
 *  package's suite, so verify ran one root command that tests every package: on the first blind task about 712 seconds of it for packages the change never
 *  touched. The same command is now told which packages to run: the ones the change is in and the ones that depend on them. The tool itself still runs them,
 *  so what it builds first is unchanged. Every doubt keeps the whole command, and the receipt says which packages were left out, or why none was. */
const DOC_FILE = /(?:^|\/)(?:docs|\.changeset)\/|\.(?:md|mdx|rst|txt)$|(?:^|\/)(?:LICENSE|CODEOWNERS|\.gitignore)$/;
const SHELL_CHARS = /[;&|<>`$()\n\\]/;
const closure = (members: readonly WorkspaceMember[], touched: readonly string[]): Set<string> => {
  const inScope = new Set(touched);
  for (let grew = true; grew;) {
    grew = false;
    for (const m of members) if (!inScope.has(m.dir) && m.dependsOn.some((d) => inScope.has(d))) { inScope.add(m.dir); grew = true; }
  }
  return inScope;
};
/** The fan-out line told to run only `scope`, in the tool's own words; null when the line is not one plain command, already picks packages, or a name it needs is missing. */
export function narrowFanOut(line: string, members: readonly WorkspaceMember[], touched: readonly string[], scope: ReadonlySet<string>): string | null {
  const m = /^((?:[A-Za-z_][A-Za-z0-9_]*=[^\s"']+\s+)*)(.+)$/.exec(line.trim());
  const body = m?.[2] ?? "";
  if (!body || SHELL_CHARS.test(body) || /\s--(?:\s|$)/.test(body)) return null;
  const picked = members.filter((x) => scope.has(x.dir)), owners = members.filter((x) => touched.includes(x.dir));
  const plain = (names: readonly string[]): boolean => names.length > 0 && names.every((n) => /^[@A-Za-z0-9._/-]+$/.test(n));
  const env = m?.[1] ?? "";
  if (/^turbo\s/.test(body) && !/\s--(?:filter|affected|scope|since)\b/.test(body) && !/\s-F\b/.test(body) && plain(owners.map((x) => x.name))) return `${env}${body} ${owners.map((x) => `--filter=...${x.name}`).join(" ")}`;
  if (/^nx\s+run-many\s/.test(body) && !/\s(?:-p|--projects?|--exclude)\b/.test(body) && plain(picked.map((x) => x.project))) return `${env}${body.replace(/\s--all\b/, "")} --projects=${picked.map((x) => x.project).join(",")}`;
  if (/^lerna\s+run\s/.test(body) && !/\s--(?:scope|since|ignore|no-private)\b/.test(body) && plain(owners.map((x) => x.name))) return `${env}${body} ${owners.map((x) => `--scope=${x.name}`).join(" ")} --include-dependents`;
  if (/^pnpm\s/.test(body) && /\s(?:-r|--recursive)(?=\s)/.test(body) && !/\s(?:--filter|-F|--filter-prod)\b/.test(body) && plain(owners.map((x) => x.name))) return `${env}${body.replace(/\s(?:-r|--recursive)(?=\s)/, "").replace(/^pnpm/, `pnpm ${owners.map((x) => `--filter=...${x.name}`).join(" ")}`)}`;
  if (/^npm\s/.test(body) && /\s(?:--workspaces|-ws)(?=\s|$)/.test(body) && !/\s(?:-w|--workspace)\b/.test(body) && plain(picked.map((x) => x.dir))) return `${env}${body.replace(/\s(?:--workspaces|-ws)(?=\s|$)/, "").replace(/^npm/, `npm ${picked.map((x) => `--workspace=${x.dir}`).join(" ")}`)}`;
  return null;
}
export interface RootNarrowing { /** The command to run instead, with the text the receipt shows; absent when the whole command runs. */ spec?: SuiteSpec; /** The receipt line. */ note: string }
/** What the root full suite of `runner` becomes for this change; null when the repository is no JS workspace, so nothing is said. `tests`: every test file of the repository. */
export function narrowRootSuite(repoDir: string, runner: RunnerName, changed: readonly string[] | undefined, tests: readonly string[]): RootNarrowing | null {
  if (runner !== "npm" && runner !== "vitest" && runner !== "jest" && runner !== "bun") return null;
  const ws = jsWorkspace(repoDir);
  if (!ws || (runner === "npm" && ws.fanOut === null)) return null;
  const whole = (why: string): RootNarrowing => ({ note: `${NA_PREFIX}verify scope: all ${ws.members.length} packages checked by one command; ${why}` });
  if (repoScopeAll(repoDir)) return whole("the repository's loki.yaml says verify.scope: all");
  const full = fullSuiteCmd(runner, repoDir), generic = runner === "npm" ? "npm test --silent" : runner === "bun" ? "bun test" : runner === "jest" ? "npx jest" : "npx vitest run";
  if ([full.cmd, ...full.args].join(" ") !== generic) return whole("the repository documents its own test command");
  if (!changed || changed.length === 0 || changed.some((f) => f.startsWith('"'))) return whole("the list of changed files is not known");
  if (runner === "npm" && ws.hooked) return whole("its test script has a pre or post script, which the packages may need");
  const mapped = ["tsconfig.base.json", "tsconfig.json"].find((f) => { try { return /"paths"\s*:/.test(readFileSync(join(repoDir, f), "utf8")); } catch { return false; } });
  if (mapped) return whole(`${mapped} maps imports to folders, so a package can use another without its manifest saying so`);
  const ownerOf = (f: string): string | undefined => ws.members.filter((m) => f.startsWith(`${m.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0]?.dir;
  const loose = changed.find((f) => ownerOf(f) === undefined && !DOC_FILE.test(f));
  if (loose !== undefined) return whole(`${loose} is in no package, so it may reach all of them`);
  const outside = runner === "npm" ? undefined : tests.find((t) => ownerOf(t) === undefined);
  if (outside !== undefined) return whole(`${outside} is a test in no package, so it may test any of them`);
  const touched = [...new Set(changed.map(ownerOf).filter((d): d is string => d !== undefined))];
  if (touched.length === 0) return whole("no changed file is in a package");
  const scope = closure(ws.members, touched), left = ws.members.filter((m) => !scope.has(m.dir)).map((m) => m.dir);
  if (left.length === 0) return whole("the change is in, or reaches, every one");
  const holds = [...scope].filter((d) => tests.some((t) => t.startsWith(`${d}/`)));
  if (holds.length === 0) return whole("the packages it reaches have no test file of their own");
  const line = runner === "npm" ? narrowFanOut(ws.fanOut!, ws.members, touched, scope) : `${generic} ${holds.sort().map((d) => shellWord(`${d}/`)).join(" ")}`;
  if (line === null) return whole(`its test script (${ws.fanOut!.slice(0, 80)}) could not be told to run fewer`);
  const dependents = [...scope].filter((d) => !touched.includes(d)).sort();
  return {
    spec: { name: `full suite: ${runner}`, cmd: line, cwd: ".", run: runner === "npm" ? `PATH="$PWD/node_modules/.bin:$PATH" ${line}` : line },
    note: `${NA_PREFIX}verify scope: ${scope.size} of ${ws.members.length} packages checked; the change is in ${touched.sort().join(", ")}${dependents.length ? `; they are used by ${dependents.join(", ")}` : ""}. Not run, because the change is not in them and their manifests do not depend on it: ${left.join(", ")}`,
  };
}
/** RELEASE D3 dependents: the in-scope suites split into the packages that own a changed file (always run in full) and those in scope only as dependents,
 *  each with the in-scope packages it depends on (its edge). Pure. */
export interface DependentSuite { cwd: string; name: string; cmd: string; edge: string[] }
export function splitDependents(run: readonly { cwd: string; name: string; cmd: string }[], changed: readonly string[], roots: readonly string[], dependsOn: (root: string) => readonly string[]): { owned: string[]; dependents: DependentSuite[] } {
  const clean = (d: string): string => d.replace(/\/+$/, "") || ".", dirs = [...new Set([...run.map((s) => clean(s.cwd)), ...roots.map(clean)])];
  const ownerOf = (f: string): string | undefined => dirs.filter((d) => d === "." || f === d || f.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0];
  const owned = [...new Set(changed.map(ownerOf).filter((d): d is string => d !== undefined))], inRun = new Set(run.map((s) => clean(s.cwd)));
  return { owned, dependents: run.filter((s) => !owned.includes(clean(s.cwd))).map((s) => ({ cwd: clean(s.cwd), name: s.name, cmd: s.cmd, edge: [...new Set(dependsOn(clean(s.cwd)).map(clean))].filter((d) => inRun.has(d) && d !== clean(s.cwd)) })) };
}
/** What runs for each dependent: "full" (its whole suite) or "skip" with why (its tests that reach the change already ran per file, or a model reading the
 *  change said none of its tests can be affected). A dependent with no entry runs in full. */
export type DependentPlan = Map<string, { action: "full" | "skip"; why: string }>;
/** The suites that run after a dependent plan: a dependent the plan marks skip leaves the run (with its reason); an owned suite never does, and a dependent
 *  with no entry or "full" stays. Pure. */
export function applyDependentPlan<T extends { cwd: string; name: string; cmd: string }>(run: readonly T[], dependents: readonly DependentSuite[], plan: DependentPlan | null): { run: T[]; skipped: { name: string; cmd: string; why: string }[] } {
  if (!plan) return { run: [...run], skipped: [] };
  const skip = new Map(dependents.filter((d) => plan.get(d.cwd)?.action === "skip").map((d) => [d.cwd, plan.get(d.cwd)!.why] as const));
  const keyOf = (s: { cwd: string }): string => s.cwd.replace(/\/+$/, "") || ".";
  return { run: run.filter((s) => !skip.has(keyOf(s))), skipped: run.filter((s) => skip.has(keyOf(s))).map((s) => ({ name: s.name, cmd: s.cmd, why: skip.get(keyOf(s))! })) };
}
export const dependentSkipNote = (d: { name: string; cmd: string }, why: string): string => `${NA_PREFIX}${d.name} (\`${d.cmd}\`) not run: in scope only as a dependent; ${why}`;
/** RELEASE D3: a model's reading of workspace-wide changes: whether every package must be checked, and if not which packages (by dir) they can affect. */
export interface ScopeJudgment { full: boolean; packages: string[]; reason: string }
export function scopeJudgmentOf(v: unknown, dirs: readonly string[]): ScopeJudgment | null {
  const o = v as { full?: unknown; packages?: unknown; reason?: unknown } | null;
  if (typeof o?.full !== "boolean" || typeof o.reason !== "string" || !o.reason.trim()) return null;
  const pk = Array.isArray(o.packages) ? o.packages.map(String).map((d) => d.replace(/\/+$/, "") || ".").filter((d) => dirs.includes(d)) : [];
  return { full: o.full, packages: [...new Set(pk)], reason: o.reason.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 300) };
}
/** The receipt line for a suite scopedSuites left out: an n/a note (disclosed under "not applicable", never a cap), naming the package, its command and why. */
export const scopedOutNote = (s: { name: string; cmd: string }): string => `n/a: ${s.name} (\`${s.cmd}\`) not run: no changed file is in this package and its manifest does not depend on a package the change touched`;
/** The check name of a package's suite. Two packages may share a name; their directory then tells the checks apart. No space or bracket: readers cut there. */
export const suiteName = (packages: readonly { name: string; root: string }[], p: { name: string; root: string }): string => `full suite: ${packages.some((o) => o.root !== p.root && o.name === p.name) ? `${p.name}@${p.root}` : p.name}`;
/** The suite check name of the package that holds `path`, the name its base record is stored under; undefined with no package test command. */
export const suiteOfPath = (api: ProjectApi | null | undefined, path: string): string | undefined => { const p = api?.packageOf(path); return p?.commands.test ? suiteName(api!.packages(), p) : undefined; };
/** A stored model names the Gradle init script where it was when the model was made: the temporary folder may have been cleared, or be another one. */
const withInitScript = (cmd: string): string => (cmd.includes("test-logging.init.gradle") ? cmd.replace(/(-I )(?:'[^']*test-logging\.init\.gradle'|[^\s']*test-logging\.init\.gradle)/g, (_m, flag: string) => flag + shellWord(gradleInitScript())) : cmd);
export function packageSuiteSpecs(api: ProjectApi | null | undefined, repoDir?: string): SuiteSpec[] | null {
  if (!isMultiRoot(api)) return null;
  const specs = api.packages().filter((p) => p.commands.test).map((p): SuiteSpec => { const tc = { ...p.commands.test!, cmd: withInitScript(p.commands.test!.cmd) }, doc = repoDir !== undefined ? guideSuite(join(repoDir, tc.cwd), cmdRunners(tc.cmd), tc.cmd, repoDir) : null /* REPO-GUIDES: a stored model may still hold the discovered command */, g = repoDir !== undefined && !doc ? goMakeSuite(repoDir, tc.cwd, tc.cmd) : null, line = doc?.line ?? g?.run ?? tc.cmd; return { name: suiteName(api.packages(), p), cmd: `(cd ${tc.cwd} && ${line})`, cwd: tc.cwd, run: line, ...(g ? { go: g.go } : {}) }; });
  return specs.length ? specs : null;
}
/** A Go module's (go.mod in `cwd`) full-suite command made countable WITHOUT changing what runs: plain go test output is never counted (GO_EXIT0_REASON), so a model command that is a plain
 *  `go test ...` (what the model infers from go.mod) or `make <target>` over one plain `go test` recipe line (lefthook: `go test -cpu 24 -race -count=1 -timeout=30s ./...`) read not_run
 *  on every run. A plain go test gets `-json` after `go test`, every flag kept. A make target still runs through make (exports, .ONESHELL, the recipe's own flags all apply), silent, with
 *  GOFLAGS=-json appended to the caller's GOFLAGS, so go test emits its event stream. `go` is the plain `go test -json <pkgs>` the stream is read and corroborated as. null (the command
 *  is kept, never counted) when make might run something else or the injection might change it: a GNUmakefile or lowercase makefile, an include, override, MAKEFLAGS, SHELL or any
 *  GOFLAGS in the Makefile, a second rule or a prerequisite for the target, a recipe of more than one line, a shell operator or variable in it, or a recipe line that is not go test.
 *  A red make stays red; a repeated -count or multi-value -cpu repeats run events, which read as doubt (not_run), never a pass. Review of #543 (C1-C3): the earlier rewrite dropped -race
 *  and the Makefile's exports and read a red suite green. */
export function goMakeSuite(repoDir: string, cwd: string, cmd: string): { run: string; go: string } | null {
  const dir = join(repoDir, cwd); if (!existsSync(join(dir, "go.mod"))) return null;
  const goLine = (line: string): string[] | null => { if (/[;&|`$()<>\\"'\n]/.test(line)) return null; const t = line.trim().split(/\s+/); return t[0] === "go" && t[1] === "test" ? t : null; };
  const pkgsOf = (toks: string[]): string[] => { const out: string[] = []; for (let k = 2; k < toks.length; k++) { const t = toks[k]!; if (!t.startsWith("-")) { if (!/^-/.test(toks[k - 1] ?? "") || toks[k - 1]!.includes("=") || !GO_VALUED.has(toks[k - 1]!.replace(/^--?/, ""))) out.push(t); } } return out; };
  const m = /^\s*make\s+([A-Za-z0-9_.-]+)\s*$/.exec(cmd);
  if (!m) { const t = goLine(cmd); if (!t) return null; const p = pkgsOf(t); return { run: ["go", "test", ...(t.includes("-json") ? [] : ["-json"]), ...t.slice(2)].join(" "), go: ["go", "test", "-json", ...p].join(" ") }; }
  let names: string[]; try { names = readdirSync(dir); } catch { return null; }
  if (!names.includes("Makefile") || names.includes("GNUmakefile") || names.includes("makefile")) return null;
  let text: string; try { text = readFileSync(join(dir, "Makefile"), "utf8"); } catch { return null; }
  if (/^\s*(?:-?include|sinclude|override)\b|GOFLAGS|MAKEFLAGS|^\s*SHELL\s*[:?+!]?=|^\s*MAKEFILES\b/m.test(text)) return null;
  const lines = text.split("\n"), target = m[1]!.replace(/[.]/g, "\\."), rule = new RegExp(`^(?:[^:#=\\s]+\\s+)*${target}(?:\\s+[^:#=\\s]+)*\\s*::?(?!=)(.*)$`);
  const rules = lines.flatMap((l, i) => (rule.test(l) ? [i] : []));
  if (rules.length !== 1 || /^[^:]*::/.test(lines[rules[0]!]!)) return null;
  const at = rules[0]!; if ((rule.exec(lines[at]!)![1] ?? "").replace(/#.*/, "").trim() !== "") return null;
  const recipe: string[] = [];
  for (const l of lines.slice(at + 1)) { if (!l.startsWith("\t")) { if (l.trim() === "" || /^\s*#/.test(l)) continue; break; } const r = l.trim().replace(/^[@+-]+/, ""); if (r !== "" && !r.startsWith("#")) recipe.push(r); }
  const t = recipe.length === 1 ? goLine(recipe[0]!) : null; if (!t) return null;
  return { run: `make -s ${m[1]} GOFLAGS="\${GOFLAGS:+\$GOFLAGS }-json"`, go: ["go", "test", "-json", ...pkgsOf(t)].join(" ") };
}
const GO_VALUED = new Set(["cpu", "count", "timeout", "parallel", "p", "shuffle", "run", "skip", "tags", "exec", "o", "coverprofile", "covermode", "coverpkg", "bench", "benchtime", "list", "vet", "mod", "modfile", "overlay", "pkgdir", "asmflags", "gcflags", "ldflags", "toolexec", "trimpath", "fuzz", "fuzztime", "outputdir", "memprofile", "cpuprofile", "blockprofile", "mutexprofile", "trace"]); // go test flags that take the next token as their value

/** The full-suite commands verify will run: per package from the model, else per detected runner. */
export function fullSuiteSpecs(repoDir: string, runners: RunnerName[]): SuiteSpec[] {
  return packageSuiteSpecs(loadProjectApi(repoDir), repoDir) ?? runners.map((r) => { const f = fullSuiteCmd(r, repoDir), c = [f.cmd, ...f.args].join(" "); return { name: `full suite: ${r}`, cmd: c, cwd: ".", run: [f.cmd, ...f.args].map(shellWord).join(" ") }; }); // run goes through bash -c: an absolute .venv interpreter under a spaced path must stay one word
}

/** FR05: the full-suite commands verify will run (fullSuiteSpecs, the one list) as repo-profile rows, for readiness and `loki doctor --repo` when the manifests name no test command. Never executed and never persisted, so the baseline, attribution and implementer brief are unchanged. A build tool that is not installed (no wrapper, no committed verify.test_command) is validated:false and names the tool. */
export function verifyCommandRows(repoDir: string, tm: { runners: RunnerName[]; evidence?: Partial<Record<RunnerName, string>> }, env: NodeJS.ProcessEnv = process.env): ProfileCommand[] {
  try {
    const multi = packageSuiteSpecs(loadProjectApi(repoDir), repoDir) !== null, own = repoTestCommand(repoDir) !== null;
    return fullSuiteSpecs(repoDir, tm.runners).map((s, i) => {
      const r = multi ? undefined : tm.runners[i], t = r && !own && !toolOk(r, env, repoDir) ? STACK_TOOLS[r] : undefined;
      return { kind: "test", cmd: s.cmd, source: multi ? ".loki/project.json" : (r && tm.evidence?.[r]) || "test map", validated: t ? false : null, exit_code: null, duration_s: null, failing_ids: [], note: t ? `${t.tool} is not installed` : "verify runs this as the full suite", ...(t ? { fix: t.install } : {}) } as ProfileCommand;
    });
  } catch { return []; }
}

/** L026: the full-suite command lines of this repo, handed to an implement or fix session so its stream parser can count in-session full-suite runs. */
export function suiteCmdsOpt(repoDir: string, testmap: unknown): { suiteCmds?: string[] } {
  try { const runners = (testmap as { runners?: RunnerName[] } | undefined)?.runners ?? [], cmds = fullSuiteSpecs(repoDir, runners).map((s) => s.run); return cmds.length ? { suiteCmds: cmds } : {}; } catch { return {}; }
}
/** FC-FULLSUITE-ANSI-IDS: the plain child env (FC-69) for a full-suite run, with the caller's PATH override when present. Test values go under the plain env, so a value never replaces one of its names. */
export function suiteEnv(path?: string, values?: Record<string, string>): Record<string, string> { return { ...(values ?? {}), ...plainTestEnv(), ...(path ? { PATH: path } : {}) }; }

/** The run's test values for every run of a package suite: head, its rerun, base, the merge and the last check read the same, so none of them differs for want of a
 *  value. Undefined with no values. */
export function suiteGiven(repoDir: string, values: Record<string, string>): Given | undefined {
  const names = Object.keys(values).sort();
  if (!names.length) return undefined;
  return { names: names.join(","), values, mask: (s) => maskValues(s, values) };
}
/** The line that says which values the suites got, one wording for every side; null with no values. */
export const valuesNote = (values: Record<string, string>): string | null => { const n = Object.keys(values).sort(); return n.length ? `${NA_PREFIX}test values: ${n.length} given to the test suites by name (${n.join(", ")}); their values are masked in everything kept` : null; };

/** FC-SEAL-NA-AS-UNPROVEN: a note that is informational, not a gap, travels in the same Set with this prefix; consumers split it with naNote/naText. */
export const NA_PREFIX = "n/a: ";
export const naNote = (n: string): boolean => n.startsWith(NA_PREFIX) || n.startsWith("full suite (no test runner");
export const naText = (n: string): string => (n.startsWith(NA_PREFIX) ? n.slice(NA_PREFIX.length) : n);
/** FC-WALL-PROOF-PACKAGE-BLIND: the Wall was red on base (a real failure, never missing or all not_run). */
export const wallRedOnBaseOf = (baseRun: unknown): boolean => { const f = (baseRun as { fail?: unknown } | null | undefined)?.fail; return typeof f === "number" && f > 0; };
/** Execution evidence, not text: a Wall red on base and green on head (proofFiles non-empty) proves a diff confined to one package (own Wall files excluded; unknown, empty or quoted diff never counts). */
function execProves(repoDir: string, o: { changed?: string[] | undefined; proofFiles?: string[] | undefined; wallBaseRed?: boolean | undefined }, owned: (f: string) => boolean): boolean {
  const proofs = o.proofFiles ?? [], rel = (f: string): string => (isAbsolute(f) ? relative(repoDir, f) : f);
  if (!o.wallBaseRed || !proofs.length || !o.changed) return false;
  const wall = new Set(proofs.map(rel)), rest = o.changed.filter((f) => !wall.has(rel(f)));
  return rest.length > 0 && !o.changed.some((f) => f.startsWith('"')) && rest.every(owned);
}
/** Test files of the Wall and holdout checks, only when at least one ran and every one passed (fail-safe: none ran, or any not pass, is no proof). A package without tests is proven only by a file inside it. */
export const wallProofOf = (checks: { name: string; result: string }[], wall: { name: string; path: string }[]): string[] => { const n = new Set(wall.map((w) => w.name)), w = checks.filter((c) => n.has(c.name) || c.name.startsWith("holdout")); return w.length > 0 && w.every((c) => c.result === "pass") ? wall.map((x) => x.path) : []; };

/** EMPTY-SUBSUITE-NA (LOKI_E10_EMPTY_SUBSUITE_NA, default on, =0 opts out): a package suite below the repo root that ran 0 tests on base and on head (exit 0, empty
 *  discovery, no skips on either side; suiteEmptyOnBase) is not applicable even when no Wall or task-named check passed. The root suite keeps that requirement. */
export const emptySubsuiteNaOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_EMPTY_SUBSUITE_NA"] ?? "").trim());
/** SUITE-TIMEOUT (LOKI_E10_SUITE_TIMEOUT_NOT_RUN, default on, =0 opts out): a full suite stopped by its own timeout is not_run "timed out after N s", never a
 *  failed check (dev2 ink s1: exit 143 after 390 s against a 300 s limit read as FAILED; pipx s2 likewise at 302 s). Its whole process group is stopped, so
 *  the limit is the limit. */
export const suiteTimeoutOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_SUITE_TIMEOUT_NOT_RUN"] ?? "").trim());
/** SUITE-NOTICES (engine10/proof_rerun.ts suiteNotices): a suite that exits 0 with no count Loki can read counts as passed when it fails on a copy with a changed function a little off; else a note says
 *  why not, and the check's reason keeps its words (pr_lessons.ts targetOnly reads them). Null for every other result: a count that was read, a refused one (cargo, go) and a failure stay as they are. */
export async function suiteMeasured(cls: { result: string; reason?: string }, exit: number | null, o: Omit<Parameters<typeof import("../engine10/proof_rerun.ts").suiteNotices>[0], "baseSha"> & { baseSha: string | undefined }): Promise<{ cls: { result: "pass"; count: string } } | { why: string } | null> {
  if (exit !== 0 || cls.result !== "not_run" || cls.reason !== UNMEASURED_REASON || !o.baseSha || o.signal?.aborted) return null;
  const r = await (await import("../engine10/proof_rerun.ts")).suiteNotices({ ...o, baseSha: o.baseSha }); // lazy: that module reads this one
  return "noticed" in r ? { cls: { result: "pass", count: r.noticed } } : r;
}
/** The folders the .NET projects in `root` reference, read from the project files themselves. A dependency that no project file carries is not one, and
 *  neither is a reference under a condition or one that does not build its target. */
function projectReferences(repoDir: string, root: string): string[] {
  const tag = `(?:[^>"']|"[^"]*"|'[^']*')*?`;
  const unsure = new RegExp(`<!--[\\s\\S]*?-->|<Choose\\b[\\s\\S]*?</Choose>|<ItemGroup\\b${tag}\\bCondition\\s*=${tag}>[\\s\\S]*?</ItemGroup>`, "g");
  const ref = new RegExp(`<ProjectReference\\b${tag}(?:/>|>[\\s\\S]*?</ProjectReference>)`, "g");
  try {
    return readdirSync(join(repoDir, root)).filter((f) => /\.(?:cs|fs|vb)proj$/.test(f))
      .flatMap((f) => readFileSync(join(repoDir, root, f), "utf8").replace(unsure, "").match(ref) ?? [])
      .flatMap((m) => { const to = /\bInclude\s*=\s*"([^"]+)"/.exec(m)?.[1]; return to && !/\bCondition\s*=|ReferenceOutputAssembly/.test(m) ? [posix.dirname(posix.join(root, to.replaceAll("\\", "/")))] : []; });
  } catch { return []; }
}
/** A .NET library with no tests of its own that a .NET project with tests references: that project's tests compile the library's source, so they are its
 *  tests (one solution run covered it before the projects were listed apart). Followed through other libraries. A library at the root would take every
 *  file no other package owns, so it is never counted. */
export function testsThroughDependents(api: ProjectApi, repoDir: string, lib: string): { name: string; root: string }[] {
  if (lib === "." || !api.packages().find((p) => p.root === lib)?.cite.some((c) => /\.(?:cs|fs|vb)proj$/.test(c))) return [];
  const reaches = (from: string, seen: Set<string>): boolean => projectReferences(repoDir, from).some((d) => d === lib || (!seen.has(d) && reaches(d, seen.add(d))));
  return api.packages().filter((p) => p.root !== lib && /(?:^|[\s/])dotnet\s/.test(p.commands.test?.cmd ?? "") && reaches(p.root, new Set()));
}
export async function runPackageSuites(
  repoDir: string,
  signal: AbortSignal,
  opts: { path?: string | undefined; timeoutMs: number | (() => number); dependentPlan?: ((dependents: DependentSuite[], owned: string[]) => Promise<DependentPlan | null>) | undefined; scopeJudge?: ((wide: string[], packages: string[]) => Promise<ScopeJudgment | null>) | undefined; baseSha?: string; skip?: (f: string) => boolean; changed?: string[] | undefined; symbols?: readonly string[] | undefined; proofFiles?: string[] | undefined; wallBaseRed?: boolean | undefined; targetPassed?: boolean | undefined; ownedOnly?: boolean; scope?: boolean; ensureBase?: (spec: SuiteSpec) => Promise<void>; reuse?: (s: { name: string; cmd: string; cwd: string }) => SuiteCheck | null; values?: Record<string, string> | undefined }, // values: the run's test values (prove.ts valuesOf), given to the suites and masked in everything kept; RW-01: timeoutMs as a function is asked before each suite (the time left of the stage; 0: the suite is not started); scope: scopedSuites; ensureBase: measure this suite on base now (the base record is no longer taken at intake)
  checks: SuiteCheck[],
  notProven: Set<string>,
): Promise<boolean> {
  const api = loadProjectApi(repoDir), all = packageSuiteSpecs(api, repoDir);
  if (!api || !all) return false;
  const everyPackage = opts.scope === true && repoScopeAll(repoDir); // #805: the repository's own rule
  const edges = (root: string): readonly string[] => api.dependsOn(root) ?? api.packages().map((p) => p.root); // unknown edges: it may depend on any package, so it is never left out
  let sc = opts.scope && opts.changed && !everyPackage ? scopedSuites(all, opts.changed, edges, api.packages().map((p) => p.root)) : null; // RW-01 SCOPE: the suites of the packages the change touched and of those that depend on them
  // RELEASE D3: every suite is in scope only because workspace-wide files changed (a lockfile, a root manifest, a shared config): a model reads those hunks
  // once and says whether every package must be checked. "Not every package" scopes to the packages the other changes own, the packages it names, and their
  // dependents; full, no answer, or an empty scope keeps every suite (fail safe). The judgment and what was left out are recorded on the receipt.
  const loose = opts.changed ? unownedSource(opts.changed.filter((f) => !WORKSPACE_WIDE.test(f)), api.packages().map((p) => p.root.replace(/\/+$/, "") || ".")) : undefined; // a source file in no package: nothing narrows
  if (sc && !sc.skipped.length && opts.changed && opts.scopeJudge && loose === undefined) {
    const roots = api.packages().map((p) => p.root), ww = workspaceWideFiles(all, opts.changed, roots);
    if (ww.judgeable && ww.files.length) {
      const j = await opts.scopeJudge(ww.files, [...new Set(all.map((x) => x.cwd.replace(/\/+$/, "") || "."))]).catch(() => null);
      const rest = opts.changed.filter((f) => !ww.files.includes(f)), narrow = j && !j.full ? scopedSuites(all, [...rest, ...j.packages.map((d) => (d === "." ? "." : `${d}/.loki-scope`))], edges, roots) : null;
      if (j) notProven.add(`${NA_PREFIX}verify scope: ${j.full ? "every package checked" : narrow?.run.length ? "only the packages the change can reach checked" : "every package checked (nothing narrower was named)"}; Loki's judge on ${ww.files.slice(0, 5).join(", ")}: ${j.reason}`);
      if (narrow && narrow.run.length) sc = narrow;
    }
  }
  // RELEASE D3 dependents: a package in scope only because it depends on a touched one does not run its whole suite by default. The caller's plan says, per
  // dependent, whether its tests that reach the change already ran per file, or (one judge call) whether any of its tests can be affected; no plan, no
  // answer or cannot tell runs it in full (fail safe). Owned packages always run in full. Each skip is recorded on the receipt with its reason.
  const depSkipped: { name: string; cmd: string; why: string }[] = [];
  if (sc && opts.changed && opts.dependentPlan && loose === undefined) {
    const roots = api.packages().map((p) => p.root), sp = splitDependents(sc.run, opts.changed, roots, edges);
    const asTests = new Set(api.packages().filter((p) => !p.commands.test && sp.owned.includes(p.root)).flatMap((p) => testsThroughDependents(api, repoDir, p.root).map((q) => q.root))), skippable = sp.dependents.filter((d) => !asTests.has(d.cwd)); // a changed library's only tests are never left out
    const plan = skippable.length ? await opts.dependentPlan(skippable, sp.owned).catch(() => null) : null;
    const ap = applyDependentPlan(sc.run, skippable, plan); depSkipped.push(...ap.skipped); if (ap.skipped.length) sc = { run: ap.run, skipped: sc.skipped };
  }
  const specs = sc ? sc.run : opts.ownedOnly ? ownedSuites(all, opts.changed ?? []) : all; // NTF: the suites of the packages that own the changed files, never the whole workspace
  if (!specs.length && !sc) return false;
  for (const s of sc?.skipped ?? []) notProven.add(scopedOutNote(s));
  for (const d of depSkipped) notProven.add(dependentSkipNote(d, d.why));
  notProven.add(sc && opts.changed ? `${scopeLine(all, sc.run, opts.changed, api.packages().map((p) => p.root))}${depSkipped.length ? `; dependents not run: ${depSkipped.length} (each line says why)` : ""}` : `${NA_PREFIX}verify scope: ${specs.length} of ${all.length} package suites checked; ${opts.ownedOnly ? "the packages that own the changed files" : everyPackage ? "the repository's loki.yaml says verify.scope: all" : "scoping off (LOKI_E10_BASE_ON_DEMAND=0, or no changed-file list)"}`); // RELEASE D3: say why
  const values = opts.values ?? {}, names = Object.keys(values).sort(), env = suiteEnv(opts.path, values), m = (s: string): string => (names.length ? maskValues(s, values) : s);
  const vn = valuesNote(values); if (vn) notProven.add(vn);
  for (const spec of specs) {
    const { name, cmd, cwd, run: line, go } = spec, timeoutMs = typeof opts.timeoutMs === "function" ? opts.timeoutMs() : opts.timeoutMs;
    const reused = opts.reuse?.({ name, cmd, cwd }) ?? null;
    if (reused) { checks.push({ ...reused, cwd }); continue; } // FULL-SUITE-REUSE (verify.ts reusableRun): the previous verify's result on the same key, marked reused on the check, never in notProven
    if (timeoutMs <= 0 && !signal.aborted) { checks.push({ name, cmd, cwd, result: "not_run", duration_s: 0, reason: "no time left before the verify limit" }); notProven.add(`not run: ${name} (no time left before the verify limit)`); continue; }
    const started = Date.now(), start = (l: string): ReturnType<typeof run> => run(["bash", "-c", l], { check: true, cwd: join(repoDir, cwd), timeoutMs, env, ...(suiteTimeoutOn() ? { group: true, signal } : {}) }); // SUITE-TIMEOUT: the whole process tree stops at the limit, and at an abort (its own group is outside the worker's, so an abort must reach it here)
    const r = await start(line);
    const duration_s = (Date.now() - started) / 1000;
    if (signal.aborted) { checks.push({ name, cmd, cwd, result: "not_run", duration_s }); notProven.add(`not run: ${name} (aborted)`); continue; }
    if (r.timedOut && suiteTimeoutOn()) { const why = r.hung ? hangReason(r.hung) : r.silent ? `stopped after ${cmdSilenceS()}s with no output` : `timed out after ${Math.round(timeoutMs / 1000)}s`; /* NO-DEFAULT-BUDGET: a silent suite is named as silent */ checks.push({ name, cmd, cwd, result: "not_run", duration_s, reason: m(why) }); notProven.add(`not run: ${name} (${m(why)})`); continue; } // SUITE-TIMEOUT: a suite killed at its limit says nothing about the change: not_run (caps below VERIFIED), never FAILED
    // FC-16 C1 / FC-02: the same parser and load-error ownership as the legacy per-runner path, per package.
    const raw = stripAnsi(`${r.stdout}\n${r.stderr}`), out = go ? raw.replace(/^make(?:\[\d+\])?: .*$/gm, "") : raw; // FC-FULLSUITE-ANSI-IDS; a make-wrapped Go suite (goMakeSuite) drops make's own lines so the go test -json stream reads whole
    const hl = r.exitCode === 0 || !opts.baseSha ? undefined : await harnessLoad({ repoDir, baseSha: opts.baseSha, ...(opts.skip ? { skip: opts.skip } : {}), out, cmd: "bash", args: ["-c", line], signal, cwd: join(repoDir, cwd), env }), lr = hl?.reason;
    if (lr) { const note = `${m(lr)} (${name}; harness-owned)`; checks.push({ name, cmd, cwd, result: "not_run", duration_s, ...(hl!.external.length ? { load_external: hl!.external.map(m), load_note: note } : {}) }); notProven.add(note); continue; } // UNRUNNABLE-EXTERNAL: deep.ts runFullSuite's fields
    let cls = await corroboratePass(classifyCheck({ kind: "test", ok: r.exitCode === 0, out, streams: { stdout: stripAnsi(r.stdout), stderr: stripAnsi(r.stderr) }, ...(go ? { runner: "go" as const } : goRunner(line)), exitCoded: !go && isExitCodedScript(line) }), out, go ?? line, undefined, { cwd: join(repoDir, cwd), env, signal }); // FC-FULL-SUITE-EXIT-CODED-SCRIPT; streams: a summary on stdout is read although hundreds of lines of warnings follow on stderr
    if (r.exitCode === 0 && cls.reason === UNMEASURED_REASON) { const n = await vitestCount(join(repoDir, cwd), line, start); if (n !== null) cls = { result: "pass", n }; } // VITEST-JSON
    const uncounted = await suiteMeasured(cls, r.exitCode, { repoDir, baseSha: opts.baseSha, line, cwd, env, timeoutMs, tookS: duration_s, signal, skip: opts.skip }); if (uncounted && "cls" in uncounted) cls = uncounted.cls; else if (uncounted) notProven.add(`${NA_PREFIX}${name} stays not run: ${uncounted.why}`);
    const kept = m(out); // the decision reads the raw output; every stored string reads this
    if (cls.result === "not_run" && r.exitCode === 0 && (opts.targetPassed === true || (cwd !== "." && emptySubsuiteNaOn())) && opts.ensureBase) await opts.ensureBase(spec); // RW-01: the base record suiteEmptyOnBase reads is measured now
    if (cls.result === "not_run" && r.exitCode === 0 && (opts.targetPassed === true || (cwd !== "." && emptySubsuiteNaOn())) && suiteEmptyOnBase(repoDir, opts.baseSha, line, cmd, cls, out, cwd)) { notProven.add(`${NA_PREFIX}${name} (ran 0 tests on base and head; ${opts.targetPassed === true ? "the Wall or a task-named check passed with executed tests" : "a sub-module package with no tests on either side"})`); continue; } // EMPTY-SUBSUITE-NA: a package below the root that executes exactly 0 tests on base and head is not applicable without a target check // a full suite that discovers nothing is a disclosed note, not a gate, once a target check proved the change
    checks.push({ name, cmd, ...invocation(repoDir, join(repoDir, cwd), ["bash", "-c", line], m), result: cls.result, duration_s, ...(cls.result === "not_run" ? { reason: m(cls.reason ?? NO_TESTS_REASON) } : {}), ...(cls.count ? { count: m(cls.count) } : {}), ...(cls.result === "fail" ? { exit: r.exitCode, ...(cls.count || failIds(kept).length ? {} : { shape: failureShape(kept) }), ids: cls.count ? [exitCodedId(line, kept, repoDir) ?? []].flat() as string[] : failIds(kept), errors: Object.fromEntries(errorsById(kept)), ...failListOf(kept), ...(unhandledBlock(kept).length ? { unhandled: unhandledBlock(kept) } : {}), first_error: firstError(kept), excerpt: failureExcerpt(kept, repoDir), ...suiteFacts(kept), names_changed: stripAnsi(kept).split("\n").some(lineNamesChange(opts.changed ?? [])), change_lines: changeLines(kept, changedForLines(repoDir, opts.baseSha, opts.changed ?? []), opts.symbols ?? []), failed: failedCount(kept) } : {}) }); // SILENT-IDS facts: the lines naming the change and the printed failed count
    suiteTails.set(checks.at(-1)!, unmeasuredTail(cls, kept));
    if (cls.result === "not_run") notProven.add(`not run: ${name} (${m(cls.reason ?? NO_TESTS_REASON)})`);
  }
  // FC-SEAL-NA-AS-UNPROVEN: a package with no test command is N/A only beside a suite that really ran; changed files it owns with no Wall proof (or an unknown diff) stay NOT PROVEN.
  const ran = checks.some((c) => c.result === "pass" || c.result === "fail"), rel = (f: string): string => (isAbsolute(f) ? relative(repoDir, f) : f), wallOwn = new Set((opts.proofFiles ?? []).map(rel));
  const product = opts.changed?.filter((f) => !wallOwn.has(rel(f))); // FC-WALL-FILE-OWNS-EVERY-PACKAGE: this run's passing Wall files are proof, not product, so an unowned root Wall file never makes every test-less package own the diff; unknown or Wall-only diff stays owned (fail-safe)
  // FC-UNOWNED-FILE-OWNED-BY-TESTLESS-PACKAGE: a file with no owning package belongs to the repo-root package only; elsewhere the run's passing Wall exec must prove it or it is named NOT PROVEN.
  const testless = api.packages().filter((p) => !p.commands.test), isRoot = (p: { root: string }): boolean => p.root === "." || p.root === "";
  const unowned = (product ?? []).filter((f) => !f.startsWith('"') && !api.packageOf(f)), unprovenFiles = execProves(repoDir, opts, (f) => !api.packageOf(f)) ? [] : unowned; // exec proof only when the whole product diff is unowned
  if (testless.length) for (const f of unprovenFiles) notProven.add(`changed file ${f} belongs to no package and no passing check exercised it`);
  for (const pkg of testless) {
    const note = `full suite: package ${pkg.name} defines no test command`, owns = !product || product.length === 0 || product.some((f) => { const o = api.packageOf(f); return f.startsWith('"') || (o ? o.root === pkg.root : isRoot(pkg)); });
    const via = testsThroughDependents(api, repoDir, pkg.root).map((q) => suiteName(api.packages(), q)), tested = via.length > 0 && via.every((n) => checks.some((c) => c.name === n && c.result === "pass"));
    const proven = tested || (opts.proofFiles ?? []).some((f) => api.packageOf(f)?.root === pkg.root) || execProves(repoDir, opts, (c) => api.packageOf(c)?.root === pkg.root);
    notProven.add(ran && !(owns && !proven) ? NA_PREFIX + note + (tested ? `; the tests of the packages that depend on it passed (${via.join(", ")})` : "") : note);
  }
  return true;
}
