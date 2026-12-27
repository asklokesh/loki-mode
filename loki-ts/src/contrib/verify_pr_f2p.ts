// VPR-2: the fail-to-pass (F2P) check for `loki verify-pr`. A check derived from the LINKED ISSUE must FAIL on the PR
// base and PASS on the PR head. Pure decision logic plus check extraction; execution is injected (the VPR-1 sandbox).
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { REPORT_RUNNERS } from "../engine10/testmap.ts";
import { isTestSidePath } from "../util/test_file_text.ts";
import { scanJunitCases } from "../util/python.ts";
import { failureClassOf, type FailureClass } from "../util/check_result.ts";
import type { Candidate } from "../util/label_gate.ts";

export interface SandboxResult { status: "COMPLETED" | "TIMEOUT" | "ERROR" | "BLOCKED"; exit_code: number | null; detail?: string; output?: string; /** `output` is only the start of what the run printed. */ truncated?: boolean; report?: string; hits?: string }
export type F2pOutcome =
  | { ok: true }
  | { ok: false; blocked: boolean; reason: string; onlyNew?: true };

const MAX_CHECKS = 5;
export const MAX_CMD = 500;

/** One fenced block of an issue body, read as GitHub renders it: it closes on a line with at least as many of the same mark (so a longer fence can hold ``` lines), and the fence's own indentation is taken off its lines. `closed` is false when the body ends first. */
interface Fence { info: string; lines: string[]; closed: boolean }
function* markdownParts(text: string): Generator<string | Fence> {
  let cur: Fence | null = null, mark = "", indent = 0;
  for (const ln of text.split(/\r?\n/)) {
    if (cur) {
      const c = /^(\s*)(`{3,}|~{3,})\s*$/.exec(ln);
      if (c && c[1]!.length <= indent + 3 && c[2]![0] === mark[0] && c[2]!.length >= mark.length) { cur.closed = true; yield cur; cur = null; }
      else cur.lines.push(ln.slice(Math.min(indent, /^\s*/.exec(ln)![0].length)));
      continue;
    }
    const f = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(ln);
    if (f && !(f[2]![0] === "`" && f[3]!.includes("`"))) { indent = f[1]!.length; mark = f[2]!; cur = { info: f[3]!.trim(), lines: [], closed: false }; }
    else yield ln;
  }
  if (cur) yield cur;
}

/** Runnable checks the issue author wrote: `Check: \`cmd\`` lines and ```loki-check fences. Only the issue is read, never the PR body. */
export function extractChecks(issueBody: string): string[] {
  const out: string[] = [];
  const add = (c: string): void => { const t = c.trim(); if (t && t.length <= MAX_CMD && !out.includes(t) && out.length < MAX_CHECKS) out.push(t); };
  for (const p of markdownParts(issueBody)) {
    if (typeof p !== "string") { if (/^loki-check(?:\s|$)/.test(p.info)) p.lines.forEach(add); continue; }
    const m = /^\s*(?:[-*+]\s+)?check:\s*`([^`]+)`/i.exec(p);
    if (m) add(m[1]!);
  }
  return out;
}

/** A test file the issue author supplies: a ```loki-test path=<repo path> fence. `problem` says why a fence cannot be read; it is reported, never skipped. No cap here: the caller refuses too many or too large ones with the reason, never a silent cut. */
export interface TestFence { path: string; body: string; problem?: string }
export function extractTestFences(issueBody: string): TestFence[] {
  const out: TestFence[] = [];
  for (const p of markdownParts(issueBody)) {
    if (typeof p === "string" || !/^loki-test(?:\s|$)/.test(p.info)) continue;
    const path = /^loki-test\s+path=(\S+)$/.exec(p.info)?.[1] ?? "";
    out.push({ path, body: p.lines.map((l) => `${l}\n`).join(""), ...(path === "" ? { problem: "a fence must say where its test goes, on its first line: loki-test path=<repository path without spaces>" } : p.closed ? {} : { problem: `the fence for ${path} is never closed` }) });
  }
  return out;
}

export const parents = (d: string): string[] => { const out: string[] = []; for (let x = d; ; x = dirname(x)) { out.push(x === "" ? "." : x); if (x === "." || x === "/" || x === "") return out; } };
export const lstatOr = (p: string): ReturnType<typeof lstatSync> | null => { try { return lstatSync(p); } catch { return null; } };
/** The first folder above `f` in `root` that is a symlink or a file there, or null: writing or deleting `f` would then reach another path. */
export function blockedParent(root: string, f: string): string | null {
  for (const d of parents(dirname(f)).reverse()) { if (d === ".") continue; const st = lstatOr(join(root, d)); if (!st) return null; if (!st.isDirectory()) return d; }
  return null;
}
/** Caps for loki-test fences, sized to GitHub's 65,536-character issue body. */
const FENCE_MAX = 5;
export const FENCE_FILE_BYTES = 32 * 1024, FENCE_TOTAL_BYTES = 48 * 1024;
/** Why the trusted issue's loki-test fences cannot be used, or null. Each path must be relative, inside the repository, test-side (isTestSidePath) and reach no symlink, file or folder in the way in any tree. */
export function fenceProblem(fences: readonly TestFence[], trees: readonly string[]): string | null {
  if (fences.length > FENCE_MAX) return `loki-test: the linked issue has ${fences.length} fences and at most 5 are read; none is dropped silently, so the issue needs fewer`;
  let total = 0;
  const seen = new Set<string>();
  for (const f of fences) {
    if (f.problem) return `loki-test: ${f.problem}`;
    const n = Buffer.byteLength(f.body), p = posix.normalize(f.path), parts = p.split("/");
    total += n;
    if (n > FENCE_FILE_BYTES) return `loki-test: ${f.path} holds ${Math.ceil(n / 1024)} KiB and a fence may hold at most 32 KiB`;
    if (p.startsWith("/") || parts[0] === ".." || p !== f.path.replace(/^\.\//, "") || p.length > 300 || /[\x00-\x1f\\]/.test(p) || parts.some((x) => x.length > 200 || /^(?:\.git|node_modules)$/i.test(x)) || !isTestSidePath(p)) return `loki-test: ${f.path.slice(0, 200)} is not a relative test-side path inside the repository (a test file, or a file under tests/, __tests__/, testdata/ or __snapshots__/)`;
    if (seen.has(p.toLowerCase())) return `loki-test: ${p} appears in two fences`;
    seen.add(p.toLowerCase());
    for (const root of trees) {
      const up = blockedParent(root, p), at = up === null ? lstatOr(join(root, p)) : null;
      if (up !== null || at?.isSymbolicLink()) return `loki-test: ${p} goes through a symlink or a file (${up ?? p}), which could lead away from the test files`;
      if (at && !at.isFile()) return `loki-test: ${p} is a folder in the repository`;
    }
  }
  return total > FENCE_TOTAL_BYTES ? `loki-test: the fences hold ${Math.ceil(total / 1024)} KiB together and at most 48 KiB are read` : null;
}
/** The files at `repoDir` whose bytes are those of a test the request writes in a loki-test fence, which `loki start` counts as written by the request (engine10/stages/seal.ts oldTests). None when the fences cannot be used,
 *  and none when one of them is missing or holds other bytes: the request asks for all of its tests, and the one that was left out or edited may be the one that shows the change is wrong. */
export function taskTests(task: string, repoDir: string): string[] {
  const fences = extractTestFences(task);
  if (fences.length === 0 || fenceProblem(fences, [repoDir]) !== null) return [];
  const held = fences.map((f) => ({ path: posix.normalize(f.path), body: f.body })).filter((f) => { try { return readFileSync(join(repoDir, f.path)).equals(Buffer.from(f.body)); } catch { return false; } }).map((f) => f.path);
  return held.length === fences.length ? held : [];
}

// WHO WROTE THE LINE (#891). A Check line or a loki-test fence is the owner's test only when a person other than the change's author and committers wrote it,
// before the change's first commit. An agent that can write to the tracker could otherwise bring its own test back as the owner's.
/** One version of an issue's or a comment's text: who saved it and when. `author` null: the account cannot be read. */
export interface TextVersion { at: string | null; author: string | null; bot: boolean; text: string }
/** Who wrote the change: every account of its author and committers, and the time of its first commit. Null when that could not be read. */
export interface ChangeAuthors { logins: string[]; firstCommitAt: string }
/** The version in which `holds` first became true and stayed true to the newest one, or null when the newest text does not hold it. `versions`: oldest first. */
export function firstVersionWith(versions: readonly TextVersion[], holds: (text: string) => boolean): TextVersion | null {
  let found: TextVersion | null = null;
  for (let k = versions.length - 1; k >= 0 && holds(versions[k]!.text); k--) found = versions[k]!;
  return found;
}
/** Why a line from this version does not count, or null when it does. */
export function ignoredLine(v: TextVersion, change: ChangeAuthors | null): string | null {
  if (change === null) return "who wrote the change, and when, could not be read";
  if (v.author === null || v.at === null || Number.isNaN(Date.parse(v.at))) return "who wrote it, and when, could not be read";
  if (v.bot || v.author.toLowerCase().endsWith("[bot]")) return `${v.author} is a bot`;
  if (change.logins.some((l) => l.toLowerCase() === v.author!.toLowerCase())) return `the same author: ${v.author} also wrote the change`;
  return Date.parse(v.at) < Date.parse(change.firstCommitAt) ? null : `it was written after the change's first commit (${v.at}, the commit ${change.firstCommitAt})`;
}
/** One line or fence of a trusted issue, and whether it counts. */
export interface CheckSource { ref: string; line: string; author: string | null; at: string | null; used: boolean; reason?: string }
/** The checks and test files a text gives, each with the version that brought it in. Only those that count come back in `checks` and `fences`. */
export function usableLines(ref: string, versions: readonly TextVersion[], change: ChangeAuthors | null): { checks: string[]; fences: TestFence[]; sources: CheckSource[] } {
  const out: { checks: string[]; fences: TestFence[]; sources: CheckSource[] } = { checks: [], fences: [], sources: [] };
  const now = versions.at(-1)?.text ?? "";
  const judge = (line: string, holds: (t: string) => boolean): boolean => {
    const v = firstVersionWith(versions, holds) ?? { at: null, author: null, bot: false, text: now };
    const reason = ignoredLine(v, change);
    out.sources.push({ ref, line, author: v.author, at: v.at, used: reason === null, ...(reason === null ? {} : { reason }) });
    return reason === null;
  };
  for (const c of extractChecks(now)) if (judge(`Check: ${c}`, (t) => extractChecks(t).includes(c))) out.checks.push(c);
  for (const f of extractTestFences(now)) if (judge(`loki-test ${f.path || "(no path)"}`, (t) => extractTestFences(t).some((x) => x.path === f.path && x.body === f.body))) out.fences.push(f);
  return out;
}

/** True when a check command names the file `f`, whatever folder the command changes into first (`cd pkg && ...`), with a pytest node id, a line number or a --flag=value around it, or as a dotted Python module. Case is ignored: two spellings are one file on some hosts. Over-matching is the safe side: a named file is taken from the base commit. */
export function checkNamesFile(cmd: string, f: string): boolean {
  const low = `/${f.toLowerCase()}`, dotted = low.endsWith(".py") ? low.slice(1, -3).replace(/\//g, ".") : "";
  return cmd.toLowerCase().split(/[\s"'`=,;&|()<>]+/).map((t) => t.replace(/::.*$/, "").replace(/:\d+$/, "").replace(/^(?:\.{0,2}\/)+/, "")).some((t) => /[./]/.test(t) && (low.endsWith(`/${t}`) || `/${t}`.endsWith(low) || t === dotted));
}

/** The test files a runner report says it ran: jest's `testResults[].name`, the `file` attribute where the runner writes one (bun), else junit class and suite names (vitest: the file path; pytest: the dotted module, with its test classes taken off). */
export function reportedFiles(report: string | undefined): string[] {
  const r = (report ?? "").trim(), out = new Set<string>();
  if (r.startsWith("{")) {
    try { for (const t of (JSON.parse(r) as { testResults?: { name?: unknown }[] }).testResults ?? []) if (typeof t.name === "string") out.add(t.name); } catch { /* reportShowsPass refuses it */ }
  } else {
    const tags = [...r.matchAll(/<(testcase|testsuite)\b((?:[^>"]|"[^"]*")*)>/g)], attr = (t: RegExpMatchArray, n: string): string => unxml(new RegExp(`\\s${n}="([^"]*)"`).exec(t[2]!)?.[1] ?? "");
    const files = tags.map((t) => attr(t, "file"));
    for (const v of files.some(Boolean) ? files : tags.map((t) => attr(t, t[1] === "testcase" ? "classname" : "name"))) out.add(v);
  }
  return [...out].filter(Boolean);
}
/** True when one of those names is the repository file `f` (the runner may have run in a subfolder, or report absolute paths). */
export function reportNamesFile(names: readonly string[], f: string): boolean {
  const py = f.endsWith(".py") ? `.${f.slice(0, -3).replace(/\//g, ".")}` : null;
  return names.some((v) => v === f || `/${f}`.endsWith(`/${v}`) || v.endsWith(`/${f}`) || (py !== null && !v.includes("/") && py.endsWith(`.${v.replace(/(?:\.[A-Z_]\w*)+$/, "")}`)));
}

/** Repo-relative file paths a check command names that exist in `dir`. Used to detect a check whose test the PR deleted. */
export function referencedFiles(cmd: string, dir: string): string[] {
  return cmd.split(/\s+/).map((t) => t.replace(/^["']|["']$/g, "")).filter((t) => t !== "" && !t.startsWith("-") && !t.startsWith("/") && !t.includes("..") && existsSync(join(dir, t)));
}

/** Placeholder the sandbox adapter swaps for the run's unpredictable report path inside the sandbox. */
export const REPORT_TOKEN = "__LOKI_REPORT__";
export const RECOGNISED_RUNNERS = REPORT_RUNNERS.map((r) => r.runner).join(", ");

/** Rewrites the first recognised runner in `check` so it writes a machine report to REPORT_TOKEN. The report is read back from the file, never from printed output the PR's tests could forge. Runners with no stable report file and unrecognised commands are returned as a reason, never trusted on exit code or printed totals. */
export function reportedCheck(check: string): { cmd: string; runner: string; boot?: (cmd: string) => string } | { reason: string } {
  for (const r of REPORT_RUNNERS) {
    const m = new RegExp(String.raw`(?<![\w./-])${r.find.source}`).exec(check);
    if (m) return { cmd: `${check.slice(0, m.index)}${m[0]} ${r.flags.replace("<report>", REPORT_TOKEN)}${check.slice(m.index + m[0].length)}`, runner: r.runner, boot: r.boot };
  }
  const why = "no recognised test runner in the check (runners with no stable report file, such as go and cargo, are not accepted)";
  return { reason: `check cannot be proven: ${why}. A Check must run one of ${RECOGNISED_RUNNERS}, which write a pass/fail report file that is read back; an exit code or printed totals alone is not proof: ${check}` };
}

/** True only when the runner-written report (junit xml or json) records at least one passing test and no failure or error. A missing or unparseable report is not a pass. */
export function reportShowsPass(report: string | undefined): boolean {
  const r = (report ?? "").trim();
  if (r === "") return false;
  if (r.startsWith("{")) {
    try {
      const j = JSON.parse(r) as { success?: unknown; numTotalTests?: unknown; numPassedTests?: unknown; numFailedTests?: unknown };
      return j.success === true && j.numFailedTests === 0 && typeof j.numPassedTests === "number" && j.numPassedTests > 0;
    } catch { return false; }
  }
  if (!/<testsuites?[\s>]/.test(r)) return false;
  const cases = (r.match(/<testcase\b/g) ?? []).length;
  const skipped = (r.match(/<skipped\b/g) ?? []).length;
  const bad = (r.match(/<(?:failure|error)\b/g) ?? []).length;
  const counted = [...r.matchAll(/\b(?:failures|errors)="(\d+)"/g)].reduce((n, m) => n + Number(m[1]), 0);
  return cases - skipped > 0 && bad === 0 && counted === 0;
}

/** The files a check names that exist in `dir` (a test id after `::` is dropped, a folder stands for a file in it), and the folder it runs in when it names none, as paths from the repository root: what decides which dependencies and which version the check needs. */
export function checkFiles(check: string, dir: string): string[] {
  const at = (/(?:^|&&|;)\s*cd\s+["']?([^"'&;|\s]+)/.exec(check)?.[1] ?? ".").replace(/^\.\//, "").replace(/\/+$/, "") || ".", from = at.startsWith("/") || at.split("/").includes("..") ? "." : at;
  const root = from === "." ? dir : join(dir, from), run = REPORT_RUNNERS.map((r) => new RegExp(String.raw`(?<![\w./-])${r.find.source}`).exec(check)).find((m) => m !== null);
  const isDir = (f: string): boolean => { try { return statSync(join(root, f)).isDirectory(); } catch { return false; } };
  // Only what follows the runner names tests: a folder called "python" is not what `python -m pytest` runs.
  const named = referencedFiles(check.slice(run ? run.index + run[0].length : 0).replace(/::[^\s"']*/g, "").replace(/^\s*run\b/, ""), root).map((f) => f.replace(/^\.\//, "").replace(/\/+$/, "")).map((f) => (f === "." || f === "" ? "x.py" : isDir(f) ? `${f}/x.py` : f));
  return (named.length ? named : ["x.py"]).map((f) => (from === "." ? f : `${from}/${f}`));
}

/** One base failure read for what it proves (#890): why the test failed there and, when the change adds names it uses, what it did with stand-ins for them. */
export interface BaseFailure { test: string; class: FailureClass; with_stubs?: FailureClass | "passes" | "did not run"; counted: boolean }
/** Every test that fails on the base commit and passes on the pull request, with the class of its failure. `stub` is the same command on the base commit with a
 *  stand-in for each name the pull request adds (util/base_stubs.ts), or null when no stub run was needed. A missing added name counts only when the test then
 *  fails on an assertion; any other failure counts unless the stand-ins make the test pass (it asked only whether a name exists). */
export function baseFailures(base: SandboxResult, head: SandboxResult, stub: SandboxResult | null, added: Added): BaseFailure[] {
  const b = parseReport(base.report);
  const h = parseReport(head.report);
  if (!b || !h) return [];
  const passesOnHead = (id: string): boolean => h.passed.has(id);
  const fileRuns = (f: ReportFailure): boolean => f.load && f.id.split(" > ").filter((x) => x !== "" && x !== "(file)").some((x) => [...h.passed].some((p) => p.startsWith(`${x} > `) || p.startsWith(`${x}.`)));
  const textOf = (f: ReportFailure, r: SandboxResult): string => (f.message.trim() === "" ? r.output ?? "" : f.message); // bun's report has no text for a failure
  const s = stub === null ? null : parseReport(stub.report);
  const ran = stub !== null && stub.status === "COMPLETED" && s !== null;
  const out: BaseFailure[] = [];
  for (const f of b.failures) {
    if (!passesOnHead(f.id) && !fileRuns(f)) continue;
    const names = addedNamesIn(textOf(f, base), added);
    const cls: FailureClass = names.length > 0 ? "missing name" : f.load ? "crash" : failureClassOf(textOf(f, base));
    const row: BaseFailure = { test: testName(f.id), class: cls, counted: names.length === 0 };
    if (stub !== null) {
      const again = (s?.failures ?? []).filter((x) => !x.load && passesOnHead(x.id) && (f.load || x.id === f.id));
      const classes = again.map((x) => (addedNamesIn(textOf(x, stub), added).length > 0 ? "missing name" : failureClassOf(textOf(x, stub))));
      row.with_stubs = !ran ? "did not run" : classes.length === 0 ? "passes" : classes.includes("assertion") ? "assertion" : classes[0]!;
      row.counted = cls === "missing name" ? row.with_stubs === "assertion" : f.load || (ran && classes.length > 0);
    }
    out.push(row);
  }
  return out;
}
/** The two facts of util/label_gate.ts about what a check leaves out. Always both: a missing one would read as fine. */
export type Gaps = Required<Pick<Candidate, "beyond" | "unentered">> & Pick<Candidate, "unread">;
export const NOT_MEASURED: Gaps = { beyond: "not known", unentered: null };
/** What the last rule reads of those tests (util/label_gate.ts): the issue's own check, so a test counts when it failed on an assertion there, with a stand-in for each added name where it uses one. A crash, a load error and a missing name are no. `gaps`: what the check leaves out (gapsOf in commands/verify_pr.ts), measured last; a caller that measured nothing hands NOT_MEASURED. */
export const taskChecks = (check: string, rows: readonly BaseFailure[], gaps: (test: string) => Gaps): Candidate[] => rows.map((r) => ({
  ...gaps(r.test),
  id: `${check} > ${r.test}`, reading: "task-check", author: "task", before: r.with_stubs === "assertion" && r.class !== "timeout" ? "assertion" : r.class,
  standin: r.with_stubs === undefined ? "not needed" : r.with_stubs === "assertion" || r.with_stubs === "passes" ? r.with_stubs : "did not run", after: "pass", statement: null, rests_on: null, kept_lines_ran: null,
}));
/** Decides one check. On `base` its runner-written report must show a test that fails there and passes on `head` (or a test file that cannot load there and whose tests pass on head): a run that only crashed, or never started a test, says nothing about the behaviour. `head` must exit zero AND its report must show a pass (a bare exit 0 is not proof); any sandbox non-completion is NOT PROVEN, never a pass or a fail. `onlyNew`: the only base failures are names the pull request adds. */
export function judgeF2p(check: string, base: SandboxResult, head: SandboxResult, added: Added = { symbols: new Set(), modules: new Set() }, stub: SandboxResult | null = null): F2pOutcome {
  for (const [side, r] of [["base", base], ["head", head]] as const) {
    if (r.status === "BLOCKED") return { ok: false, blocked: true, reason: `sandbox blocked on ${side}: ${r.detail ?? "unavailable"}` };
    if (r.status !== "COMPLETED" || r.exit_code === null) return { ok: false, blocked: false, reason: `check did not complete on ${side} (${r.status}): ${check}` };
  }
  if (base.exit_code === 0) return { ok: false, blocked: false, reason: `check does not discriminate (passes on base): ${check}` };
  if (head.exit_code !== 0) return { ok: false, blocked: false, reason: `check still fails on head (exit ${head.exit_code}): ${check}` };
  if (!reportShowsPass(head.report)) return { ok: false, blocked: false, reason: `exit 0 without a runner report showing a passing test on head, so not proof: ${check}` };
  if (!parseReport(base.report) || !parseReport(head.report)) return { ok: false, blocked: false, reason: `the check failed on the base commit (exit ${base.exit_code}) without a readable runner report, so why it failed cannot be told: ${check}` };
  const rows = baseFailures(base, head, stub, added);
  if (rows.length === 0) return { ok: false, blocked: false, reason: `no test that fails on the base commit passes on the pull request: ${check}` };
  if (!rows.some((r) => r.counted)) return { ok: false, blocked: false, onlyNew: true, reason: `the check fails on the base commit only because a name the pull request adds is missing there${stub === null ? "" : `, and with a stand-in for it ${rows.every((r) => r.with_stubs === "passes") ? "it passes" : "it fails for another reason than a wrong value"}`}, so it does not show what the change does: ${check}` };
  return { ok: true };
}

/** One test a runner report records as failed. `load` marks a failure that is not one test's own: a whole file that could not be loaded (vitest names the case after the file), a jest suite that never ran, or a pytest `<error>` (collection or fixture setup). */
export interface ReportFailure { id: string; message: string; load: boolean }
export interface ParsedReport { run: number; passed: Set<string>; failures: ReportFailure[] }

const unxml = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

/** Every test in a junit xml or jest json report: the ids that passed and each failure with its text. Null when the report is missing, empty, cut short or of neither format. */
export function parseReport(report: string | undefined): ParsedReport | null {
  const r = (report ?? "").trim();
  if (r === "") return null;
  const out: ParsedReport = { run: 0, passed: new Set(), failures: [] };
  if (r.startsWith("{")) {
    type J = { testResults?: { name?: string; message?: string; status?: string; assertionResults?: { status?: string; fullName?: string; failureMessages?: string[] }[] }[] };
    let j: J;
    try { j = JSON.parse(r) as J; } catch { return null; }
    if (!Array.isArray(j.testResults)) return null;
    for (const f of j.testResults) {
      const as = Array.isArray(f.assertionResults) ? f.assertionResults : [];
      if (as.length === 0 && f.status === "failed") { out.run++; out.failures.push({ id: `${f.name ?? ""} > (file)`, message: String(f.message ?? ""), load: true }); continue; }
      for (const a of as) {
        const id = `${f.name ?? ""} > ${a.fullName ?? ""}`;
        if (a.status === "passed") { out.run++; out.passed.add(id); }
        else if (a.status === "failed") { out.run++; out.failures.push({ id, message: (a.failureMessages ?? []).join("\n"), load: false }); }
      }
    }
    return out;
  }
  if (!/<testsuites?[\s>]/.test(r) || !/<\/testsuites?>$/.test(r)) return null;
  for (const { attrs, body, outcome } of scanJunitCases(r)) {
    if (outcome === "skipped" || outcome === "xfailed") continue;
    const cls = attrs.classname ?? "", name = attrs.name ?? "", id = `${cls} > ${name}`;
    out.run++;
    if (outcome === "passed") { out.passed.add(id); continue; }
    const m = /<(?:failure|error)\b[^>]*?message="([^"]*)"/.exec(body);
    out.failures.push({ id, message: unxml(`${m?.[1] ?? ""}\n${body.replace(/<[^>]+>/g, " ")}`), load: outcome === "error" || name === cls || name === "" });
  }
  return out;
}

/** What the pull request adds: identifiers its changed source files have on head and not on base, and source files new on head (by path and by basename without extension). */
export interface Added { symbols: Set<string>; modules: Set<string> }
const IDENT = /[A-Za-z_$][\w$]*/g;
export function addedByPr(baseDir: string, headDir: string, changed: readonly string[], isTest: (f: string) => boolean): Added {
  const symbols = new Set<string>(), modules = new Set<string>();
  const read = (d: string, f: string): string | null => { try { return readFileSync(join(d, f), "utf8"); } catch { return null; } };
  for (const f of changed) {
    if (isTest(f)) continue;
    const h = read(headDir, f);
    if (h === null) continue;
    const b = read(baseDir, f);
    if (b === null) { modules.add(f); modules.add(f.replace(/^.*\//, "").replace(/\.[^.]+$/, "")); }
    const had = new Set(b?.match(IDENT) ?? []);
    for (const w of h.match(IDENT) ?? []) if (!had.has(w)) symbols.add(w);
  }
  return { symbols, modules };
}

/** Failure texts that mean "this does not exist here": a missing function, export, name or attribute, or a module that cannot be found. */
const MISSING_SYMBOL = [/([A-Za-z_$][\w$]*)\)? is not a (?:function|constructor)/g, /\b([A-Za-z_$][\w$]*) is not defined/g, /does not provide an export named '([\w$]+)'/g, /"([\w$]+)" is not exported/g,
  /name '(\w+)' is not defined/g, /cannot import name '(\w+)'/g, /has no attribute '(\w+)'/g, /\(reading '([\w$]+)'\)/g];
const NO_MODULE = [/Cannot find module '([^']+)'/g, /Failed to resolve import "([^"]+)"/g, /Failed to load url (\S+)/g, /No module named '([\w.]+)'/g, /Cannot find package '([^']+)'/g];
const MISSING_MODULE = [...NO_MODULE, /(?:No such file or directory|ENOENT)[^'"\n]*['"]([^'"\n]+)['"]/g];

/** The names the pull request adds that a failure text says are missing; empty when the failure is about something else. */
export function addedNamesIn(message: string, added: Added): string[] {
  const hit = new Set<string>();
  for (const re of MISSING_SYMBOL) for (const m of message.matchAll(re)) if (added.symbols.has(m[1]!)) hit.add(m[1]!);
  for (const re of MISSING_MODULE) for (const m of message.matchAll(re)) {
    const spec = m[1]!.replace(/[?#].*$/, ""), last = spec.split(/[/.]/).filter(Boolean).pop() ?? "", stem = spec.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
    if (added.modules.has(stem) || added.modules.has(last) || [...added.modules].some((p) => p.includes("/") && spec.replace(/^\.\//, "").endsWith(p.replace(/\.[^.]+$/, "")))) hit.add(spec);
  }
  return [...hit];
}

/** One line of a run's own text, made safe to show: no escape sequences, control or invisible characters and no backticks, at most 200 characters. Repeated until nothing changes, so a line read back from a saved result is the same line. */
export function cleanLine(text: string): string {
  for (let s = text; ; ) {
    const t = s.replace(/(?:\x1b|#x1B)\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "").replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}\p{Cs}`]/gu, "").replace(/ +/g, " ").trim().slice(0, 200).replace(/\p{Cs}/gu, "").trim();
    if (t === s) return t;
    s = t;
  }
}
const textLines = (text: string): string[] => text.split(/[\r\n\u0085\u2028\u2029]+/).map(cleanLine).filter((l) => l !== "");
/** A line that names an error, as Python, Node, bun and pytest (after its "E" mark) print one, a program that puts its own name first, tsc, or a shell's "not found". */
const ERROR_LINE = /^(?:E )?(?:Uncaught )?[\w.]*(?:Error|Exception|error|ERROR)(?: \[\w+\])?: \S|^[\w./:-]+(?: [\w./-]+)*: error: \S|\berror TS\d+: \S|: (?:command )?not found$/;
/** The first line of a failed expect() in jest, bun or Playwright: only the name of the matcher. What was expected and what came is on the lines after it. */
const MATCHER = /^((?:\w*[Ee]rror: )?expect\(.*?\)\.[\w.]+\(.*?\))(?: failed)?(?: \/\/ .*)?$/;
const namesError = (l: string): boolean => ERROR_LINE.test(l) || MATCHER.test(l);
/** Lines that name no cause: a usage banner, and what npm, yarn, pnpm and bun print after a script that failed. */
const NO_CAUSE = /^(?:(?:ERROR: )?usage: |npm (?:ERR!|error)(?! Missing script: )|npm (?:WARN|warn|notice)\b|info Visit https:\/\/yarnpkg\.com\/|error Command failed(?: with exit code \d+)?\.$|yarn run v\d|Done in [\d.]+m?s\.?$|\[?(?:ELIFECYCLE|ERR_PNPM_RECURSIVE_\w+|WARN)\]? |Exit status \d+$|\/\S+:$|error: script "[^"]*" exited with code \d+)/;
/** What a runner writes first when a whole file could not load: it names no error, the lines after it do. */
const NO_ERROR_NAMED = /^(?:collection failure|(?:\u25cf )?Test suite failed to run)$/;
/** A bare matcher with the expected and the received value after it: the lines that name them, else the first changed line of the diff. */
function withValues(l: readonly string[]): string {
  const sig = MATCHER.exec(l[0] ?? "")?.[1], end = l.findIndex((x) => x.startsWith("at "));
  if (!sig) return l[0] ?? "";
  const body = l.slice(1, end < 0 ? undefined : end), diff = (sign: string): string | undefined => body.find((x) => x.startsWith(`${sign} `) && !/^[-+] (?:Expected|Received|Snapshot)(?: [-+] \d+)?$/.test(x))?.slice(2);
  const want = body.find((x) => /^(?:Expected\b|Snapshot:)/.test(x)) ?? diff("-")?.replace(/^/, "Expected: "), got = body.find((x) => /^Received\b/.test(x)) ?? diff("+")?.replace(/^/, "Received: ");
  return cleanLine([sig, ...[want, got].filter((x) => x !== undefined).map((x) => (x.length > 64 ? `${x.slice(0, 61)}...` : x))].join("; "));
}
/** The first line of one failure's text, with the values when that line is only a matcher's name; when it only says that a file did not load, the line that says why (a Python syntax error with the place pytest prints above it). */
export function failureLine(message: string): string {
  const l = textLines(message);
  if (!NO_ERROR_NAMED.test(l[0] ?? "")) return withValues(l);
  const e = l.filter((x) => x.startsWith("E ")), why = (e.find((x) => ERROR_LINE.test(x)) ?? e[0])?.slice(2), place = /^E File "([^"]+)", line (\d+)/.exec(e[0] ?? "");
  if (why !== undefined) return cleanLine(place && why !== e[0]!.slice(2) ? `${why} (${place[1]}, line ${place[2]})` : why);
  return (l[1] === "Jest encountered an unexpected token" ? l.find((x) => ERROR_LINE.test(x)) : undefined) ?? l[1] ?? "";
}
/** A test id from a report as a name to show: cleaned, without the empty or repeated parts a whole file's failure has. */
export function testName(id: string): string {
  const p = id.replace(/^ > /, "").replace(/ > (?:\(file\))?$/, ""), half = (p.length - 3) / 2;
  return cleanLine(p.slice(half) === ` > ${p.slice(0, half)}` ? p.slice(0, half) : p) || "a test without a name";
}
/** The same name as Markdown code, so nothing in it is a link, a mention or markup. */
export const testCode = (id: string): string => `\`${testName(id)}\``;
/** `test`: the failing test the line belongs to. Without it no runner report says which error came first, and the line is from the end of the output. */
export interface FirstError { line: string; test?: string }
/** The first error of a run that failed on the pull request: the own line of `cause` (a failure's id in the runner's report), else of the first failing test. bun's report has no text for a failure, so there it is the error bun printed right above that test's "(fail)" line. With no failing test in a report, the last line of the output that names an error, else its last line. Null for a run that did not fail, and when the line would be a guess: the output was cut, or bun's "(fail)" line is not in it. It is the pull request's own text: shown, never read for a verdict. */
export function firstErrorOf(r: SandboxResult, cause?: string): FirstError | null {
  if (r.status !== "COMPLETED" || r.exit_code === null || r.exit_code === 0) return null;
  const failures = parseReport(r.report)?.failures ?? [], first = failures.find((f) => f.id === cause) ?? failures[0], out = textLines(r.output ?? "");
  if (first) {
    const own = failureLine(first.message);
    if (own !== "") return { line: own, test: testName(first.id) };
    const name = (l: string): string | undefined => /^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/.exec(l)?.[1], id = first.id.replace(/\s+/g, " ");
    const fail = out.findIndex((l) => { const n = name(l); return n !== undefined && id.endsWith(` > ${n.split(" > ").pop()!}`); }), own0 = out.slice(0, Math.max(fail, 0)), from = own0.findLastIndex((l) => /^\((?:pass|fail|skip|todo)\) /.test(l)) + 1, at = own0.findLastIndex(namesError);
    return at < from ? null : { line: failureLine(own0.slice(at).join("\n")), test: name(out[fail]!)! };
  }
  if (r.truncated) return null;
  const told = out.filter((l) => !NO_CAUSE.test(l)), at = told.findLastIndex(namesError), line = at < 0 ? told.at(-1) : failureLine(told.slice(at).join("\n")).replace(/^E /, "");
  return line ? { line } : null;
}
/** The package or command a first error says is missing, or null. Only a bare name at the start of the error counts: a path, an alias or a part of a package says nothing about what was installed, and a test may quote such a sentence. */
export function missingName(line: string, exit: number | null): string | null {
  const text = line.replace(/^(?:[\w.]*(?:Error|error)(?: \[\w+\])?: )+/, "");
  for (const re of NO_MODULE) for (const m of text.matchAll(re)) if (m.index === 0 && /^(?:@[a-z0-9][\w.-]*\/)?\w[\w.-]*$/i.test(m[1]!) && !(m[0].startsWith("No module named") && m[1]!.includes("."))) return m[1]!;
  return exit === 127 ? /(?:^|[:\s])([\w.@+-]+): (?:command )?not found$/.exec(line)?.[1] ?? null : null;
}

export type OwnOutcome = { ok: true; counted: string[] } | { ok: false; blocked: boolean; reason: string; onlyNew?: true };
/** Decides the pull request's own tests (TESTED, never VERIFIED): with the head test files laid over base they must fail, on head they must pass with a runner report showing a passing test. A base failure counts only when it is one test's own failure (not a file that could not load), the same test passes on head, and its text does not say a name or module the pull request adds is missing: such a failure shows the new code exists, not that it is right. */
export function judgeOwnTests(cmd: string, base: SandboxResult, head: SandboxResult, added: Added, stub: SandboxResult | null = null): OwnOutcome {
  for (const [side, r] of [["base", base], ["head", head]] as const) {
    if (r.status === "BLOCKED") return { ok: false, blocked: true, reason: `sandbox blocked on ${side}: ${r.detail ?? "unavailable"}` };
    if (r.status !== "COMPLETED" || r.exit_code === null) return { ok: false, blocked: false, reason: `the pull request's tests did not complete on ${side} (${r.status}${r.detail ? `: ${r.detail}` : ""}): ${cmd}` };
  }
  if (head.exit_code !== 0) return { ok: false, blocked: false, reason: `the pull request's tests fail in Loki's container (exit ${head.exit_code}), which has no network beyond the services Loki started, so Loki cannot tell whether the change or the container is the cause: ${cmd}` };
  if (!reportShowsPass(head.report)) return { ok: false, blocked: false, reason: `exit 0 without a runner report showing a passing test on head, so not proof: ${cmd}` };
  if (base.exit_code === 0) return { ok: false, blocked: false, reason: `the pull request's tests also pass on the base commit, so they do not show what the change does: ${cmd}` };
  const b = parseReport(base.report), h = parseReport(head.report);
  if (!b || !h) return { ok: false, blocked: false, reason: `the tests failed on the base commit (exit ${base.exit_code}) without a readable runner report, so why they failed cannot be told: ${cmd}` };
  const rows = baseFailures(base, head, stub, added);
  const own = b.failures.filter((f) => !f.load && h.passed.has(f.id));
  const counted = own.filter((f) => rows.some((r) => r.counted && r.test === testName(f.id))).map((f) => f.id);
  const loaded = stub === null ? [] : rows.filter((r) => r.counted && r.class === "missing name" && !counted.some((id) => testName(id) === r.test)).map((r) => r.test);
  if (counted.length + loaded.length > 0) return { ok: true, counted: [...counted, ...loaded] };
  const addedHits = new Set(b.failures.flatMap((f) => addedNamesIn(f.message, added)));
  if (addedHits.size > 0) return { ok: false, blocked: false, onlyNew: true, reason: `the pull request's tests pass here and fail on the base commit only because ${[...addedHits].slice(0, 5).map(testCode).join(", ")} ${addedHits.size > 1 ? "are" : "is"} new there. This shows the tests pass with the new code, not that they would catch it being wrong${rows.some((r) => r.with_stubs === "passes") ? " (they also pass with a stand-in for it)" : ""}: ${cmd}` };
  if (rows.some((r) => r.with_stubs === "passes")) return { ok: false, blocked: false, onlyNew: true, reason: `the pull request's tests also pass on the base commit with a stand-in for each name the pull request adds, so they show that a name is new, not what it does: ${cmd}` };
  if (b.failures.some((f) => f.load)) return { ok: false, blocked: false, reason: `the pull request's tests fail on the base commit only because a test file could not load there, not because a test found wrong behaviour: ${cmd}` };
  return { ok: false, blocked: false, reason: `no test that fails on the base commit passes on the pull request: ${cmd}` };
}

/** Two runs of one suite that say the same nothing: both ran out of time, or both ended with the same error code and no report with a test in it. A report with tests on either side is judged by its test names instead. */
export function sameSilence(a: SandboxResult, b: SandboxResult): boolean {
  if ([a, b].some((r) => (parseReport(r.report)?.run ?? 0) > 0)) return false;
  return (a.status === "TIMEOUT" && b.status === "TIMEOUT") || (a.status === "COMPLETED" && b.status === "COMPLETED" && a.exit_code !== null && a.exit_code !== 0 && a.exit_code === b.exit_code);
}

/** A package suite red on head still passes (for TESTED and for VERIFIED) when both sides wrote a readable runner report with tests in it and every test failing on head already fails on base. `already` lists those failures for the notes. */
export function suiteAlreadyFailing(head: SandboxResult, base: SandboxResult): { ok: true; already: ReportFailure[] } | { ok: false; reason: string; failed?: true; /** Every regression is a file that could not load, which a dependency missing here also explains. */ load?: boolean; /** The failure to show: the first regression, else the first failure that is not on base. */ cause?: string; /** No test in it passes on both commits. */ silent?: true } {
  if (base.status !== "COMPLETED") return { ok: false, reason: `the suite did not complete on the base commit (${base.status}${base.detail ? `: ${base.detail}` : ""}), so its failures on head cannot be compared` };
  const h = parseReport(head.report), b = parseReport(base.report);
  if (!h || !b || h.run === 0 || b.run === 0) return { ok: false, reason: "the suite left no readable runner report with tests in it on both sides, so its failures on head cannot be compared" };
  if (h.failures.length === 0) return { ok: false, reason: `the suite exited ${head.exit_code} on head with no failing test in its report` };
  const old = new Set(b.failures.map((f) => f.id)), fresh = h.failures.filter((f) => !old.has(f.id));
  // Red only for a regression: a test that passed on base fails on head, or a test file that passed tests on base cannot load on head. A new test that fails on head is not one.
  const brokeFile = (f: ReportFailure): boolean => (f.load ? [...b.passed].some((p) => p.startsWith(`${f.id.split(" > ")[0]} > `)) : b.passed.has(f.id));
  if (fresh.length === 0 && ![...h.passed].some((id) => b.passed.has(id))) return { ok: false, silent: true, reason: "no test of the suite passes on both commits, so the suite cannot show whether the change breaks one" };
  if (fresh.length > 0) return { ok: false, cause: (fresh.find(brokeFile) ?? fresh[0]!).id, ...(fresh.some(brokeFile) ? { failed: true as const, load: fresh.filter(brokeFile).every((f) => f.load) } : {}), reason: `${fresh.length} test(s) fail on the pull request and not on the base commit: ${fresh.slice(0, 5).map((f) => testCode(f.id)).join("; ")}` };
  return { ok: true, already: h.failures };
}
