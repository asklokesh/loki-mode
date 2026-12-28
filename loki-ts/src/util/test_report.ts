// util/check_result.ts parses a runner's printed text; this module reads the machine-readable report file a runner writes when asked. util/python.ts already reads pytest's JUnit report (scanJunitCases, used here for every testcase) and contrib/verify_pr_f2p.ts reportShowsPass reads JUnit and jest JSON totals; new here are the report arguments per runner and the per-assertion failed ids from jest JSON.
// VERIFY-PLAN V5 (LOKI_E10_STRUCTURED_RESULTS, off by default; observe compares the report with the text parse, enforce is accepted and behaves as observe).
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { ruleMode } from "../engine10/closure.ts";
import { scanJunitCases } from "./python.ts";
import { directCargoCases } from "./check_result.ts";
import { shellWord } from "./shell.ts";

export interface TestReport { source: "junit" | "jest-json"; run: number; failed: number; skipped: number; failedIds: string[] }
export const structuredResultsMode = (env: NodeJS.ProcessEnv = process.env) => ruleMode("LOKI_E10_STRUCTURED_RESULTS", "off", env);

// A green file does not say which individual test ran. For existing tests in a
// local diff, bind each failed case to its own passing result in the same file.
// Keep this detail private to the comparison, never part of a signed receipt.
type CaseRow = { id: string; at: string; status: string; title?: string };
export type CaseBook = Map<string, CaseRow[][]>;
export const reportsCases = (runner: string): boolean => /^(node|vitest|jest|bun|pytest|unittest|go|cargo)$/.test(runner);
export function casePassed(before: CaseBook, after: CaseBook, path: string, name: string, stub: boolean, rerun: boolean): boolean {
  const runs = before.get(path), heads = after.get(path);
  if (!name || !runs?.length || heads?.length !== 1 || runs.length !== 1 + Number(stub) + Number(rerun)) return false;
  const old = runs[0]!.find((row) => row.id === name);
  if (!old) return false;
  const same = (rows: CaseRow[], status: string) => {
    const matches = rows.filter((c) => c.id === name || (c.title ?? c.id) === (old.title ?? old.id));
    return matches.length === 1 && matches[0]!.id === name && matches[0]!.at === old.at && matches[0]!.status === status;
  };
  const expected = ["failed", ...(stub ? ["failed"] : []), ...(rerun ? ["passed"] : [])];
  return same(heads[0]!, "passed") && expected.every((status, i) => same(runs[i]!, status));
}

// Node's JUnit reporter omits source locations. Consume the test runner's
// events directly, including skip and todo on events of type test:pass.
const nodeReporter = "data:text/javascript," + encodeURIComponent(
  'export default async function* report(events) { for await (const {type,data} of events) {' +
  'if ((type==="test:pass"||type==="test:fail") && data.details?.type!=="suite") {' +
  'const {name,file,line,column,skip,todo}=data; yield JSON.stringify({name,file,line,column,status:skip||todo?"skipped":type==="test:pass"?"passed":"failed"})+"\\n"' +
  '}}yield "done\\n"}');

function readCases(runner: string, path: string, cwd: string, target: string, file: string, output: string): CaseRow[] {
  const rows: CaseRow[] = [];
  const belongs = (f: string) => realpathSync(resolve(cwd, f)) === realpathSync(target);
  if (runner === "go") {
    for (const line of output.split("\n")) {
      if (!line.trim() || line.startsWith("go: ")) continue;
      const e = JSON.parse(line);
      if (e.Test && ["pass", "fail", "skip"].includes(e.Action)) rows.push({ id: e.Test, at: e.Package, status: e.Action === "pass" ? "passed" : e.Action === "fail" ? "failed" : "skipped" });
    }
    return rows;
  }
  if (runner === "unittest") {
    for (const [, id, status] of output.matchAll(/^(test\S* \([^\n]+\)) \.\.\. (ok|FAIL|ERROR|skipped .*)$/gm))
      rows.push({ id: id!, at: path, status: status === "ok" ? "passed" : status === "FAIL" ? "failed" : "skipped" });
    return rows;
  }
  if (runner === "cargo") {
    // Stable libtest has no structured reporter. The existing equality reader
    // separately requires the exact single target, panic location and counts.
    for (const [, id, status] of output.matchAll(/^test (\w+) \.\.\. (ok|FAILED|ignored)$/gm))
      rows.push({ id: id!, at: path, status: status === "ok" ? "passed" : status === "FAILED" ? "failed" : "skipped" });
    const ids = directCargoCases(readFileSync(target, "utf8")), found = new Set(rows.map((r) => r.id));
    const targets = output.split("\n").filter((l) => /^\s*Running /.test(l));
    return targets.length === 1 && targets[0]!.trim().startsWith("Running " + path + " (") &&
      rows.length === ids.length && ids.every((id) => found.has(id)) ? rows : [];
  }
  const text = readFileSync(file, "utf8").trim();
  if (runner === "node") {
    const events = text.split("\n");
    if (events.pop() !== "done") return [];
    for (const line of events) {
      const e = JSON.parse(line);
      if (e.file && belongs(e.file) && Number.isSafeInteger(e.line) && Number.isSafeInteger(e.column))
        rows.push({ id: e.name, at: [e.line, e.column].join(":"), status: e.status });
    }
  } else if (runner === "vitest" || runner === "jest") {
    const suites = JSON.parse(text).testResults;
    if (!Array.isArray(suites) || suites.length !== 1) return [];
    for (const test of suites) {
      if (!belongs(test.name)) return []; // a fuzzy file filter ran a different file
      for (const a of test.assertionResults) {
        const id = runner === "vitest" ? [relative(cwd, target) + ":" + a.location?.line, ...a.ancestorTitles, a.title].join(" > ") : [...a.ancestorTitles, a.title].join(" \u203a ");
        if (!Number.isSafeInteger(a.location?.line) || !Number.isSafeInteger(a.location?.column)) return [];
        rows.push({ id, title: JSON.stringify([a.ancestorTitles, a.title]), at: [a.location.line, a.location.column].join(":"), status: a.status });
      }
    }
  } else if (/<\/testsuites?>$/.test(text)) {
    for (const { attrs, outcome } of scanJunitCases(text)) {
      if (!attrs.file || !belongs(attrs.file) || !/^\d+$/.test(attrs.line ?? "")) return [];
      const cls = attrs.classname ?? "", mod = (attrs.file ?? "").replace(/\.py$/, "").replaceAll("/", ".");
      // Bun lists containing suites from the innermost one, with escaped separators.
      const id = runner === "pytest" ? [...(cls.startsWith(mod) ? cls.slice(mod.length) : cls).split(".").filter(Boolean), attrs.name].join("::") :
        [...cls.split(" &gt; ").reverse().filter(Boolean), attrs.name].join(" > ");
      rows.push({ id, at: [cls, attrs.line].join(":"), status: outcome });
    }
  }
  return rows;
}

/** Use the original per-file launch, with a second reporter on runners that
 * support it. Capture the base, stand-in and changed rerun separately. */
export function withCaseReport<T extends { output: string }>(book: CaseBook | undefined, test: { runner: string; path: string },
  repo: string, cwd: string, cmd: string, args: string[], run: (args: string[]) => T): T {
  const { runner, path } = test;
  if (!book || !reportsCases(runner)) return run(args);
  const records = book.get(path) ?? [];
  book.set(path, records);
  const dir = mkdtempSync(join(tmpdir(), "loki-cases-")), file = join(dir, "results");
  try {
    let launch = args;
    if (runner === "node" && args.includes("--test")) {
      const i = args.indexOf("--test") + 1;
      launch = [...args.slice(0, i), "--test-reporter=tap", "--test-reporter-destination=stdout", "--test-reporter=" + nodeReporter, "--test-reporter-destination=" + file, ...args.slice(i)];
    } else if (runner === "vitest") launch = [...args, "--reporter=default", "--reporter=json", "--outputFile.json=" + file, "--includeTaskLocation"];
    else if (runner === "jest") launch = [...args, "--testLocationInResults", ...(reportArgs(cmd, args, file) ?? [])];
    else if (runner === "unittest") launch = [...args, "-v"];
    else if (runner === "bun" || runner === "pytest") launch = [...args, ...(reportArgs(cmd, args, file) ?? [])];
    const result = run(launch);
    try { records.push(readCases(runner, path, cwd, join(repo, path), file, result.output)); }
    catch { records.push([]); } // no readable identities, no case credit
    return result;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const isPytest = (args: readonly string[]): boolean => args.some((a, i) => a === "-m" && args[i + 1] === "pytest");
const isBun = (cmd: string, args: readonly string[]): boolean => basename(cmd) === "bun" && args[0] === "test";
const isVitest = (cmd: string, args: readonly string[]): boolean => basename(cmd) === "npx" && args.includes("vitest") && args.includes("run");
const isJest = (cmd: string, args: readonly string[]): boolean => basename(cmd) === "npx" && args.includes("jest");

/** Which report this per-file command can write, or null when Loki knows none for it (the shapes runnerCmd builds, check_result.ts). */
export const reportSource = (cmd: string, args: readonly string[]): TestReport["source"] | null =>
  isPytest(args) || isBun(cmd, args) || isVitest(cmd, args) ? "junit" : isJest(cmd, args) ? "jest-json" : null;

/** The extra arguments that make this per-file command write its report to `file`, or null when Loki knows no report for it. */
export function reportArgs(cmd: string, args: readonly string[], file: string): string[] | null {
  if (isPytest(args)) return ["--junitxml=" + file, "-o", "junit_family=xunit1"];
  if (isBun(cmd, args)) return ["--reporter=junit", "--reporter-outfile=" + file];
  if (isVitest(cmd, args)) return ["--reporter=default", "--reporter=junit", "--outputFile.junit=" + file];
  if (isJest(cmd, args)) return ["--json", "--outputFile=" + file];
  return null; // go already streams -json; unittest, node, mocha, ava, cargo, maven, gradle, javac, dotnet and a repo command through bash -c have none
}

function readJunit(text: string): TestReport | null {
  if (!/<testsuites?\b/.test(text) || !/<\/testsuites?>\s*$/.test(text.trim() + "\n")) return null; // a truncated file has no closing tag
  let run = 0, failed = 0, skipped = 0; const failedIds: string[] = [];
  for (const { attrs, outcome } of scanJunitCases(text)) {
    if (outcome === "skipped" || outcome === "xfailed") { skipped++; continue; }
    run++;
    if (outcome !== "failed" && outcome !== "error") continue;
    failed++;
    const name = attrs.name ?? "", cls = attrs.classname ?? "", file = attrs.file;
    if (file) {
      const mod = file.replace(/\.[^./]+$/, "").replace(/\//g, ".");
      const rest = (cls.startsWith(mod) ? cls.slice(mod.length) : cls).split(".").filter(Boolean);
      failedIds.push([file, ...rest, name].join("::"));
    } else failedIds.push([cls, name].join(" > "));
  }
  return { source: "junit", run, failed, skipped, failedIds };
}

function readJestJson(text: string): TestReport | null {
  const d = JSON.parse(text) as { testResults?: { assertionResults?: { status?: string; fullName?: string }[] }[] };
  if (!d || !Array.isArray(d.testResults)) return null;
  let run = 0, failed = 0, skipped = 0; const failedIds: string[] = [];
  for (const f of d.testResults) for (const a of Array.isArray(f.assertionResults) ? f.assertionResults : []) {
    if (a.status === "failed") { run++; failed++; failedIds.push(String(a.fullName ?? "")); }
    else if (a.status === "passed") run++;
    else if (a.status === "pending" || a.status === "skipped" || a.status === "todo") skipped++;
  }
  return { source: "jest-json", run, failed, skipped, failedIds };
}

/** Reads the report Loki asked for; null when the file is missing, empty or not the expected format. */
export function readReport(file: string, source: TestReport["source"]): TestReport | null {
  try {
    const text = readFileSync(file, "utf8");
    if (!text.trim()) return null;
    return source === "junit" ? readJunit(text) : readJestJson(text);
  } catch { return null; }
}

/** A plain Vitest command: nothing the shell would read, no watch mode, and no report file of its own. */
const VITEST_LINE = /^(?:(?:npx|bunx)\s+(?:--no-install\s+|--no\s+)?|(?:pnpm|yarn)\s+(?:exec\s+)?)?vitest(?:\s+(?!--(?:watch|ui|outputFile)\b|-w\b|watch\b|dev\b|bench\b)[^\s;&|<>`$()#\\]+)*$/;
/** A suite's command line made to write Vitest's own JSON report to `file` as well, or null when the line does not end in a plain Vitest command: the line itself, or
 *  the script of `dir`'s package.json it runs (the arguments given to a script reach its last command only). */
export function vitestReportLine(dir: string, line: string, file: string): string | null {
  const extra = `--reporter=json --outputFile=${shellWord(file)}`, plain = line.trim();
  if (VITEST_LINE.test(plain)) return `${plain} ${extra}`;
  const m = /^(npm|pnpm|yarn|bun)\s+(run\s+)?([\w:.-]+)$/.exec(plain); if (!m || (m[1] === "bun" && !m[2])) return null; // `bun test` is bun's own runner
  let script: unknown; try { script = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts?.[m[3]!]; } catch { return null; }
  if (typeof script !== "string" || !VITEST_LINE.test(script.split("&&").pop()!.trim().replace(/^(?:cross-env\s+)?(?:[A-Za-z_]\w*=[^\s;&|<>`$()#\\]*\s+)+/, ""))) return null;
  return `${plain} ${m[1] === "npm" ? "-- " : ""}${extra}`;
}
/** VITEST-JSON: the tests a green Vitest suite ran when its printed summary cannot be read (other output buries it, or the repository's reporter prints none): the same
 *  suite once more, writing Vitest's JSON report to a new file only this call knows. Null, so the suite stays unmeasured, when the command is not Vitest's, that run is
 *  not green, or the report is missing, names a failure or holds no test that ran. */
export async function vitestCount(dir: string, line: string, again: (line: string) => Promise<{ exitCode: number; timedOut?: boolean }>): Promise<number | null> {
  const at = mkdtempSync(join(tmpdir(), "loki-report-"));
  try {
    const file = join(at, "report.json"), cmd = vitestReportLine(dir, line, file); if (!cmd) return null;
    const r = await again(cmd); if (r.exitCode !== 0 || r.timedOut) return null;
    const t = readReport(file, "jest-json"); return t && t.failed === 0 && t.run > 0 ? t.run : null;
  } catch { return null; } finally { rmSync(at, { recursive: true, force: true }); }
}
