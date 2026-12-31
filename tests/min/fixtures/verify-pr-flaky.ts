import "./home-guard.ts";
// Driver for tests/min/verify-pr.sh: the unsteady-test history, the Jest second order and the test values of a one-suite repository. New file:
// verify-pr.ts is the fixture of the verify-pr rules and is owned elsewhere. Usage: bun verify-pr-flaky.ts <repo root> <tmp dir>
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const vh = await import(join(ROOT!, "loki-ts/src/commands/verify_pr_history.ts"));
const ps = await import(join(ROOT!, "loki-ts/src/project_model/package_suite.ts"));

const expect = (leg: string, cond: boolean, why: string) => console.log(cond ? `  PASS: ${leg}` : `  FAIL: ${leg}: ${why}`);
mkdirSync(TMP!, { recursive: true });

const row = (head: string) => ({ test: "a", base: "b1", head, kind: "run", pr: 1, at: "2026-01-01T00:00:00Z" });
vh.flakeAdd(TMP!, "Own/Repo", [row("h1")]);
vh.flakeAdd(TMP!, "Own/Repo", [row("h1")]);
vh.flakeAdd(TMP!, "Own/Repo", [row("h2")]);
const seen = () => vh.flakeSeen(TMP!, "Own/Repo", ["a"]).get("a");
expect("same code counts once", seen() === 2, `got ${seen()}`);
const file = vh.flakeFile(TMP!, "Own/Repo");
expect("history path", file.endsWith(".loki/verify-pr/flaky/own__repo.jsonl"), file);
appendFileSync(file, 'junk\n{"test":"a","base":"b');
expect("junk and cut lines are skipped", seen() === 2, `got ${seen()}`);

expect("no history, no line", vh.flakeLine(new Map()) === null, "a line for nothing");
const one = vh.flakeLine(new Map([["tests/a.test.ts > saves", 3]]));
expect("line for one", one === "1 test(s) here changed result on the same code before: tests/a.test.ts > saves (3 times)", String(one));
const four = vh.flakeLine(new Map([["a", 3], ["b", 2], ["c", 1], ["d", 1]]));
expect("line for four", four === "4 test(s) here changed result on the same code before: a (3 times), b (2 times), c (1 time), and 1 more", String(four));
expect("escape sequences are not printed", !vh.flakeLine(new Map([["x\x1b[31m", 1]])).includes("\x1b"), "escape printed");

const files = ["c.test.js", "a'q.jest.test.js", "b.test.js"];
const cmd = vh.jestOtherOrder(`cd 'web' && PATH="$PWD/node_modules/.bin:$PATH" jest --config 'jest.config.js' 'x'`, files);
expect("jest keeps cd and config, adds the order", cmd.startsWith("cd 'web' && printf '%s' '") && cmd.includes(`PATH="$PWD/node_modules/.bin:$PATH" jest --config 'jest.config.js' --runInBand --testSequencer=/tmp/loki-order.cjs `), cmd);
expect("a quoted name survives the shell", cmd.endsWith(`'c.test.js' 'a'\\''q.jest.test.js' 'b.test.js'`), cmd);
expect("other calls are refused", vh.jestOtherOrder(`PATH="x" vitest run 'a'`, files) === "" && vh.jestOtherOrder("npm test", files) === "", "reordered");
const source = /^cd 'web' && printf '%s' '(.*?)' > \/tmp/s.exec(cmd)![1]!.replaceAll("'\\''", "'");
const mod: { exports: any } = { exports: null };
new Function("module", source)(mod);
const got = new mod.exports().sort(["/r/a'q.jest.test.js", "/r/b.test.js", "/r/c.test.js"].map((path) => ({ path }))).map((t: { path: string }) => t.path.slice(3));
expect("the sequencer sorts into the given order", got.join() === files.join(), got.join());

const given = ps.suiteGiven(TMP!, { A: "s3cret" });
expect("a one-suite repository gets the values", given?.names === "A" && !given.mask("x s3cret").includes("s3cret"), JSON.stringify(given?.names));
expect("no values, nothing given", ps.suiteGiven(TMP!, {}) === undefined, "given");
const note = ps.valuesNote({ DB_URL: "1", API_URL: "2" });
expect("the values sentence", note === `${ps.NA_PREFIX}test values: 2 given to the test suites by name (API_URL, DB_URL); their values are masked in everything kept` && ps.valuesNote({}) === null, String(note));

const hist = readFileSync(join(ROOT!, "loki-ts/src/commands/verify_pr_history.ts"), "utf8");
const block = hist.slice(hist.indexOf("// Unsteady tests of one repository"));
expect("the history gives no label", !/VERIFIED|TESTED|label\(/.test(block), "a label in the history block");
expect("the old sentence is gone", !readFileSync(join(ROOT!, "loki-ts/src/project_model/package_suite.ts"), "utf8").includes("given to the package suites"), "still there");
