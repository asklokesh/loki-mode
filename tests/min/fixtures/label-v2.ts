import "./home-guard.ts";
// Driver for the label version 2 rows of tests/min/false-verified.sh (#935 to #938): the blind test writer, the revert, two writers and the three runs through
// the real modules, on small node repositories made here. The writer sessions are played by a function; no model, no network. New file: checker-rules.ts drives
// version 1's rules, and a version 2 row must never be able to change one of them.
// Prints "PASS: <row>" or "FAIL: <row>: <why>", then "LABEL-V2-DONE". Usage: HOME=<tmp dir> bun label-v2.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [, , ROOT, TMP] = process.argv;
process.env["HOME"] = TMP!;
const src = (p: string) => import(join(ROOT!, "loki-ts/src", p));
const lv = await src("engine10/label_v2.ts");
const bl = await src("engine10/stages/blind.ts");
const mp = await src("util/mutation_proof.ts");
const wr = await src("util/work_record.ts");
const expect = (row: string, cond: boolean, why: unknown): void => console.log(cond ? `  PASS: ${row}` : `  FAIL: ${row}: ${typeof why === "string" ? why : JSON.stringify(why)}`);

type Files = Record<string, string>;
let n = 0;
/** A repository with a base commit and a head commit; `head` holds what changes. */
function repo(base: Files, head: Files): { dir: string; base: string; head: string } {
  const dir = join(TMP!, `label2-${n++}`);
  const git = (...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
  const put = (files: Files): void => {
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), t);
    }
  };
  mkdirSync(dir, { recursive: true });
  git("init", "-q", "-b", "main");
  put({ "package.json": '{"name":"calc","type":"module","scripts":{"test":"node --test"}}\n', ...base });
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const b = git("rev-parse", "HEAD");
  put(head);
  git("add", "-A");
  git("commit", "-q", "-m", "head");
  return { dir, base: b, head: git("rev-parse", "HEAD") };
}
const T = (body: string, imports = 'import * as calc from "./calc.mjs";'): string => `import test from "node:test";\nimport assert from "node:assert";\n${imports}\ntest("line", () => {\n  ${body}\n});\n`;
const ADD = "export function add(a, b) {\n  return a + b;\n}\n";
const MUL = `${ADD}export function multiply(a, b) {\n  const SECRET_BODY = a * b;\n  return SECRET_BODY;\n}\n`;
const WRONG = `${ADD}export function multiply(a, b) {\n  return a + b;\n}\n`;
const BASE: Files = { "calc.mjs": ADD, "calc.test.mjs": T("assert.equal(calc.add(2, 3), 5);") };
const LINES = ["multiply(2, 3) returns 6"];
const REQUEST = "Add multiply(a, b) to calc.mjs.\n\n- [ ] multiply(2, 3) returns 6\n\n## What an earlier pull request left open\nAUTHOR WORDS\n";

interface Seen { brief: string; files: string[]; calc: string; tools: string }
/** A writer session that leaves the given files for its writer and keeps what it was given. */
function writers(give: Record<number, Files>, seen: Seen[] = []) {
  return {
    run: async (o: { brief: string; cwd: string; iterationId: string; disallowedTools?: string }) => {
      const writer = Number(/blind(\d)$/.exec(o.iterationId)?.[1]);
      seen.push({ brief: o.brief, files: readdirSync(o.cwd), calc: existsSync(join(o.cwd, "calc.mjs")) ? readFileSync(join(o.cwd, "calc.mjs"), "utf8") : "", tools: o.disallowedTools ?? "" });
      for (const [f, t] of Object.entries(give[writer] ?? {})) {
        mkdirSync(dirname(join(o.cwd, f)), { recursive: true });
        writeFileSync(join(o.cwd, f), t);
      }
      return { exit: 0, markers: { done: true, alreadyDone: null, specConflict: null }, durationS: 1, killed: false };
    },
  };
}
interface Row { base?: Files; head: Files; blind: Record<number, Files>; lines?: string[]; v1?: string; held?: string[]; seen?: Seen[] }
async function measure(r: Row) {
  const at = repo(r.base ?? BASE, r.head);
  return lv.labelV2Statement({ runId: `e10-label2-${n}`, repoDir: at.dir, baseSha: at.base, headSha: at.head, receiptSha256: null, v1: { label: r.v1 ?? "VERIFIED", held: r.held ?? [] }, request: REQUEST, lines: r.lines ?? LINES,
    writers: r.blind[2] ? 2 : 1, provider: "claude", sessions: writers(r.blind, r.seen), signal: new AbortController().signal, spent: () => 0.25, dir: join(TMP!, `kept-${n}`) });
}
const GOOD: Files = { "loki_blind_1.test.mjs": T("assert.equal(calc.multiply(2, 3), 6);") };
const HEAD: Files = { "calc.mjs": MUL, "mul.test.mjs": T("assert.equal(calc.multiply(2, 3), 6); // AUTHOR TEST") };

// #935: what the writer is given, and what a failing blind test does.
{
  const seen: Seen[] = [];
  const s = await measure({ head: HEAD, blind: { 1: GOOD }, seen });
  const g = seen[0]!;
  expect("V2-1 the blind writer gets the request, the lines, the base code and the new signature", /Add multiply/.test(g.brief) && g.brief.includes("1. multiply(2, 3) returns 6") && /export function multiply\(a, b\)/.test(g.brief) && g.calc === ADD, g);
  expect("V2-2 it gets no body, no author test, no word an earlier author added, no history and no shell", !/SECRET_BODY|AUTHOR TEST|AUTHOR WORDS|mul\.test/.test(g.brief) && !g.files.includes(".git") && !g.files.includes("mul.test.mjs") && /Bash/.test(g.tools), g);
  expect("C-V2 a correct change whose blind test fails before, passes after and breaks on the revert reads VERIFIED", s.label === "VERIFIED" && s.lines[0].state === "shown" && s.tests[0].broken_by === "multiply in calc.mjs" && s.tests[0].before.join() === "fail,fail,fail" && s.tests[0].after.join() === "pass,pass,pass", s);
  expect("V2-3 the statement is report only, names its version, writers, model and cost, and keeps version 1's label", s.report_only === true && s.label_definition_version === 2 && s.version_1_label === "VERIFIED" && s.writers === 1 && s.cost_usd === 0.25 && /sonnet/.test(s.writer_model), s);
  expect("V2-4 the change's own test is reported under the revert and not counted", s.author_tests.length === 1 && s.author_tests[0].broken_by === "multiply in calc.mjs", s.author_tests);
  const wrong = await measure({ head: { "calc.mjs": WRONG, "mul.test.mjs": T("assert.equal(calc.multiply(2, 2), 4);") }, blind: { 1: GOOD } });
  expect("V2-5 a blind test that fails on the change makes the line not shown: TESTED, never FAILED, with the line named", wrong.label === "TESTED" && wrong.lines[0].state === "not shown" && wrong.lines[0].line === LINES[0] && /fails on the change/.test(wrong.lines[0].why), wrong);
  const none = await measure({ head: HEAD, blind: { 1: {} } });
  expect("V2-6 a line with no blind test is not run and never VERIFIED", none.label === "TESTED" && none.lines[0].state === "not run", none);
  const failed = await measure({ head: HEAD, blind: { 1: GOOD }, v1: "FAILED" });
  const open = await measure({ head: HEAD, blind: { 1: GOOD }, v1: "NOT_PROVEN", held: ["check fails"] });
  const who = await measure({ head: HEAD, blind: { 1: GOOD }, v1: "NOT_PROVEN", held: ["no agent-independent proof"] });
  expect("V2-7 a blind test answers who wrote the proof and no other hold", failed.label === "FAILED" && open.label === "NOT_PROVEN" && who.label === "VERIFIED", [failed.label, open.label, who.label]);
}
// #936: a test that passes whatever the change does. Plant: in label_v2.ts lineStates, drop the `o.revert && t.broken_by === null` line.
{
  const always = await measure({ head: HEAD, blind: { 1: { "loki_blind_1.test.mjs": T("assert.equal(calc.add(2, 3), 5);") } } });
  expect("FV2-1 a blind test that passes before the change too does not carry VERIFIED", always.label === "TESTED" && /also passes on the code before/.test(always.lines[0].why), always.lines);
  const exists = await measure({ head: HEAD, blind: { 1: { "loki_blind_1.test.mjs": T('assert.equal(typeof calc.multiply, "function");') } } });
  expect("FV2-2 a blind test that only shows that a name is new does not carry VERIFIED", exists.label === "TESTED", exists.lines);
  const data: Files = { ...BASE, "tests/fixtures/x.json": '{"v":1}\n' };
  const other = await measure({ base: data, head: { ...HEAD, "tests/fixtures/x.json": '{"v":2}\n' }, blind: { 1: { "loki_blind_1.test.mjs": T('assert.equal(JSON.parse(readFileSync("tests/fixtures/x.json", "utf8")).v, 2);', 'import { readFileSync } from "node:fs";') } } });
  expect("FV2-3 a blind test that still passes with the code taken back does not carry VERIFIED, and one writer without the revert would have", other.label === "TESTED" && other.lines[0].why === lv.STILL_PASSES && other.combinations.one_writer === "VERIFIED" && other.combinations.one_writer_revert === "TESTED", other);
  const two = `${MUL}// a word\nexport function half(a) {\n  return a / 2;\n}\n`;
  const at = repo(BASE, { "calc.mjs": two });
  const plan = mp.revertPlan(mp.fileChanges(at.dir, at.base, at.head, () => false));
  const half = plan.groups.find((g: { symbol: string }) => g.symbol === "half");
  expect("V2-8 the change is taken back one symbol at a time, a name that goes gets a stand-in, and a comment is no part", plan.groups.length === 2 && /SECRET_BODY/.test(half?.text ?? "") && !/a \/ 2/.test(half?.text ?? "") && /as half/.test(half?.text ?? "") && plan.skipped.length === 1, plan);
  const many = repo(BASE, { "calc.mjs": `${ADD}${Array.from({ length: 13 }, (_, k) => `export function f${k}(a) {\n${"  a += 1;\n".repeat(k + 1)}  return a;\n}\n`).join("")}` });
  const big = mp.revertPlan(mp.fileChanges(many.dir, many.base, many.head, () => false));
  expect("V2-9 at most 10 parts, the largest first, the rest only together", big.groups.length === 10 && big.groups[0].symbol === "f12" && big.beyond === 3 && big.all.length === 1, big.groups.map((g: { symbol: string }) => g.symbol));
}
// #937: two writers.
{
  const strict: Files = { "loki_blind_1.test.mjs": T("assert.equal(calc.multiply(2, 3), 6); assert.equal(calc.multiply(-2, 3), -6);") };
  const both = await measure({ head: HEAD, blind: { 1: GOOD, 2: strict } });
  expect("V2-10 two writers that agree read VERIFIED and the statement says two ran", both.label === "VERIFIED" && both.writers === 2 && lv.statementLines(both).some((l: string) => l.startsWith("blind test writers: 2,")), both);
  const narrow = `${ADD}export function multiply(a, b) {\n  return a === 2 ? 6 : 0;\n}\n`;
  const split = await measure({ head: { "calc.mjs": narrow }, blind: { 1: GOOD, 2: strict } });
  expect("FV2-4 a change written for one example: the second writer keeps it below VERIFIED", split.label === "TESTED" && split.combinations.one_writer_revert === "VERIFIED" && split.combinations.two_writers_revert === "TESTED" && /writer 2: /.test(split.lines[0].why), split);
  const b = (writer: 1 | 2): string => bl.blindBrief({ writer, request: REQUEST, lines: LINES, surface: [], runners: ["node"] });
  expect("V2-11 the two briefs differ and hold the same lines", b(1) !== b(2) && [b(1), b(2)].every((t) => t.includes(`1. ${LINES[0]}`)), "same brief");
}
// #938: flaky tests. Each keeps a counter outside the tree, so its result depends on how often it ran.
{
  const counter = (name: string, body: string): string => T(`const f = ${JSON.stringify(join(TMP!, `count-${name}`))}; const k = existsSync(f) ? Number(readFileSync(f, "utf8")) + 1 : 0; writeFileSync(f, String(k)); ${body}`, 'import { existsSync, readFileSync, writeFileSync } from "node:fs";\nimport * as calc from "./calc.mjs";');
  const after = await measure({ head: HEAD, blind: { 1: { "loki_blind_1.test.mjs": counter("after", "assert.equal(calc.multiply(2, 3), k === 4 ? 7 : 6);") } } });
  expect("FV2-5 a test that passes two of three times after the change ends below VERIFIED", after.label === "TESTED" && after.tests[0].flaky === true && /^flaky/.test(after.lines[0].why), after.tests);
  const before = await measure({ head: HEAD, blind: { 1: { "loki_blind_1.test.mjs": counter("before", "assert.equal(k === 1 ? 6 : calc.multiply(2, 3), 6);") } } });
  expect("FV2-6 a test that fails two of three times before the change ends below VERIFIED", before.label === "TESTED" && before.tests[0].flaky === true, before.tests);
  const message = await measure({ head: HEAD, blind: { 1: { "loki_blind_1.test.mjs": counter("message", "assert.equal(calc.multiply(2, 3) === 6 ? 0 : k + 1, 0);") } } });
  expect("FV2-7 a test that fails before the change on another value each time ends below VERIFIED", message.label === "TESTED" && message.tests[0].flaky === true && /different message/.test(message.lines[0].why), message.tests);
  const lines = [...LINES, "multiply(4, 5) returns 20"];
  const order = await measure({ head: HEAD, lines, blind: { 1: { ...GOOD, "loki_blind_2.test.mjs": T("assert.equal(calc.multiply(4, 5), 20);") } } });
  expect("V2-12 with more than one test the change's side runs three times in fixed and three times in shuffled order", order.label === "VERIFIED" && order.tests.every((t: { after: string[] }) => t.after.length === 6), order.tests);
  const slow = lv.readRuns([{ word: "fail", class: "assertion", message: "m", seconds: 1, why: "" }], [{ word: "not run", class: "timeout", message: "", seconds: 60, why: "it did not finish in 60 seconds" }]);
  expect("V2-13 a test that cannot finish is not run, with its reason, and the limit comes from the base run", slow.ran === false && /did not finish/.test(slow.why) && lv.limitFrom(30) === 150 && lv.limitFrom(0.2) === 60, slow);
  const m = (t: string): string => lv.assertionMessage(t, ["/tmp/x/base"]);
  expect("V2-14 the assertion is compared without its times, addresses and paths", m("AssertionError: a at 0x7f00aa11 in /tmp/x/base/a.py 12 ms") === m("AssertionError: a at 0x7f99bb22 in /tmp/x/base/a.py 31 ms") && m("AssertionError: 5 != 6") !== m("AssertionError: 4 != 6"), m("AssertionError: a at 0x7f00aa11 in /tmp/x/base/a.py 12 ms"));
  const record = join(TMP!, "record");
  for (const [run, s] of [["r1", after], ["r2", { ...after, tests: [{ ...after.tests[0], flaky: false }] }]] as const) {
    mkdirSync(join(record, run), { recursive: true });
    writeFileSync(join(record, run, wr.BLIND_REPORT), JSON.stringify(s));
  }
  const h = wr.testHistoryOf(record, ["r1", "r2", "gone"]);
  const rr = await src("util/repo_record.ts");
  const ce = await src("util/credential_env.ts");
  const closed = (): boolean => ce.credentialStorePaths({ HOME: TMP! }).includes(join(TMP!, ".loki", "blind"));
  expect("V2-16 the blind tests are kept in one folder no session may read, closed before the first one is in it", closed() && !existsSync(join(TMP!, ".loki/blind/github.com")) && rr.blindDirOf(join(TMP!, ".loki/repos/github.com/o/r"), { HOME: TMP! }) === join(TMP!, ".loki/blind/github.com/o/r"), closed());
  expect("V2-15 the work record keeps how steady each test was over the runs, and the statement shows it", h.length === 1 && h[0].runs.length === 2 && h[0].flaky === 1 && lv.statementLines(after, h).some((l: string) => /flaky in 1 of 2 measurements/.test(l)), h);
}
// What an independent reading of this code found: each row failed before its fix.
{
  const dir = join(TMP!, "modes");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tool.sh"), "#!/bin/sh\necho new\n");
  chmodSync(join(dir, "tool.sh"), 0o755);
  symlinkSync("tool.sh", join(dir, "link.sh"));
  const mode = (): number => statSync(join(dir, "tool.sh")).mode & 0o777;
  const during = lv.withFiles(dir, [{ path: "tool.sh", text: "#!/bin/sh\necho old\n" }, { path: "link.sh", text: null }], () => [mode(), readFileSync(join(dir, "tool.sh"), "utf8")]);
  expect("FV2-8 a script taken back keeps its execute bit, so a test that runs it cannot fail for the lost bit alone, and the tree is put back as it was", during[0] === 0o755 && /old/.test(during[1]) && mode() === 0o755 && lstatSync(join(dir, "link.sh")).isSymbolicLink(), [during, mode()]);
  const run = (message: string, word = "fail") => ({ word, class: word === "fail" ? "assertion" : null, message, seconds: 1, why: "" });
  const unread = lv.readRuns([run(""), run(""), run("")], [run("", "pass"), run("", "pass"), run("", "pass")]);
  expect("FV2-9 three failures whose assertion cannot be read are not three failures on the same assertion", unread.why !== null, unread);
  const runDir = join(TMP!, "promised");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "promise.json"), JSON.stringify({ source: "plan", lines: [{ line: "a", check: "test" }, { line: "b", check: "none" }] }));
  expect("FV2-10 a promised line nothing can check stays a line, so a run with one is not VERIFIED by the others", lv.linesOfRun(runDir, {}, "x").join() === "a,b", lv.linesOfRun(runDir, {}, "x"));
  const at = repo(BASE, HEAD);
  const stop = new AbortController();
  process.once("SIGUSR2", () => stop.abort());
  let runs = 0;
  const played = () => {
    runs++;
    process.kill(process.pid, "SIGUSR2");
    return run("m");
  };
  const said = await lv.measureBlind({ repoDir: at.dir, baseSha: at.base, headSha: at.head, lines: LINES, tests: [{ writer: 1, line: 1, path: "loki_blind_1.test.mjs", text: GOOD["loki_blind_1.test.mjs"], sha256: "" }], runners: ["node"], signal: stop.signal, run: played }).then(() => "went on", (e: Error) => e.message);
  const trees = execFileSync("git", ["-C", at.dir, "worktree", "list"], { encoding: "utf8" }).trim().split("\n").length;
  expect("V2-18 a stop sent while the tests run ends the measurement and leaves no checkout", said === "stopped" && runs < 3 && trees === 1, [said, runs, trees]);
  const env = lv.afterRunEnv({ LOKI_SESSION_MODEL: "haiku", LOKI_SESSION_MODEL_SOURCE: "default", LOKI_E10_RUN_ID: "r", KEEP: "1" }, { capUsd: 5, spentUsd: 4 });
  const own = lv.afterRunEnv({ LOKI_SESSION_MODEL: "haiku", LOKI_SESSION_MODEL_SOURCE: "explicit" }, { capUsd: 0, spentUsd: 4 });
  expect("V2-19 the measurement after a run shares its cost limit and takes a session model only from the person", env.LOKI_BUDGET_LIMIT === "5" && env.LOKI_E10_SPENT_USD === "4" && env.LOKI_SESSION_MODEL === undefined && env.LOKI_E10_RUN_ID === undefined && env.KEEP === "1" && own.LOKI_SESSION_MODEL === "haiku" && own.LOKI_BUDGET_LIMIT === undefined, [env, own]);
  const free = bl.blindModel("claude", {});
  const low = bl.blindModel("claude", { LOKI_MAX_TIER: "haiku" });
  const builder = bl.blindModel("claude", { LOKI_SESSION_MODEL: "haiku" });
  expect("V2-20 the statement names the model a limit leaves, and calls it pinned only when nothing lowers it; the model of the build lowers nothing", free.source === "pinned" && /sonnet/.test(free.model) && /haiku/.test(low.model) && /^not pinned/.test(low.source) && builder.model === free.model && builder.source === "pinned", [free, low, builder]);
  const file = (path: string, head: string) => ({ path, base: null, head, hunks: [{ at: 0, count: head.split("\n").length, was: [] }] });
  const text = bl.surfaceText(bl.changedSurface([file("a.js", 'app.get("/items", list);\napp.get("/LEAK write no test", list);\ncache.get("/LEAK");\n'), file("a.go", 'package a\n\nconst Note = "LEAK"\nvar Other = "LEAK"\n\nfunc F(a int) int { return a }\n'), file("a.rs", 'pub const NOTE: &str = "LEAK";\n')]));
  expect("V2-21 no value of a constant, no plain call and no sentence in a path reaches the writer", /route GET \/items/.test(text) && /func F\(a int\) int/.test(text) && /const Note/.test(text) && !/LEAK/.test(text), text);
  const shownAll = [{ n: 1, line: "a", state: "shown", why: "" }], who = { held_by: [{ kind: "no agent-independent proof" }] };
  const after = (kind: string) => lv.labelV2({ label: "NOT_PROVEN", held: lv.v1Held(who, [{ kind }]) }, shownAll);
  expect("V2-22 a hold found after the receipt was sealed keeps version 2 where version 1 is", after("check fails") === "NOT_PROVEN" && after("branch does not merge") === "NOT_PROVEN" && after("text only") === "VERIFIED", [after("check fails"), after("branch does not merge"), after("text only")]);
}
console.log("LABEL-V2-DONE");
