import "./home-guard.ts";
// Driver for the unit rows of tests/min/false-verified.sh: checker rules through the real modules on small repositories made here (git and python3, node; no
// model, no network). Prints "PASS: <row>" or "FAIL: <row>: <why>", then "RULES-DONE". Usage: bun checker-rules.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const src = (p: string) => import(join(ROOT!, "loki-ts/src", p));
const mp = await src("util/mutation_proof.ts");
const st = await src("util/base_stubs.ts");
const cr = await src("util/check_result.ts");
const fl = await src("engine10/failures.ts");
const wall = await src("engine10/stages/wall.ts");
const expect = (row: string, cond: boolean, why: unknown): void => console.log(cond ? `  PASS: ${row}` : `  FAIL: ${row}: ${typeof why === "string" ? why : JSON.stringify(why)}`);

let n = 0;
type Files = Record<string, string>;
/** A repository with a base commit and a head commit; `head` holds what changes. */
function repo(base: Files, head: Files): { dir: string; base: string; head: string } {
  const dir = join(TMP!, `rules-${n++}`);
  const git = (...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
  const put = (files: Files): void => {
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), t);
    }
  };
  mkdirSync(dir, { recursive: true });
  git("init", "-q", "-b", "main");
  put(base);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const b = git("rev-parse", "HEAD");
  put(head);
  git("add", "-A");
  git("commit", "-q", "-m", "head");
  return { dir, base: b, head: git("rev-parse", "HEAD") };
}
/** The fail-before reading of one test file, as seal.ts asks for it. */
async function proof(r: { dir: string; base: string; head: string }, runner: string, test: string, sources: { path: string; base: string | null; head: string }[]) {
  return mp.mutationProof({ repoDir: r.dir, baseSha: r.base, runDir: join(TMP!, "none"), wallFiles: [{ path: test }], checks: [{ name: `${runner}:${test}` }], runner: () => new wall.RealBaseTestRunner(null, 60000, {}, true), headSha: r.head, requireAssertion: true, stubs: st.stubsFor(sources) });
}

// A public numeric input in the owner's contract can be missing on both versions.
// Merely spelling it in a comment does not show the result depends on that input.
{
  const sig = "pub fn charge(weight: u16, zone: u16, rate: u16) -> u16 {";
  const old = sig + "\n    weight + rate\n}", bad = sig + "\n    weight * rate // zone\n}";
  const owner = "For charge(weight, zone, rate) use the customer's bracket.";
  const inspect = (head: string, base = old, brief = owner, line = 2) =>
    st.unaccountedInputs([{ path: "src/cost.rs", base, head, changed: new Set([line]) }], brief);
  const missing = inspect(bad);
  expect("Rust contract identifies an unreferenced numeric input in a changed expression",
    JSON.stringify(missing) === JSON.stringify([{ name: "zone", path: "src/cost.rs", line: 1 }]), missing);
  const one = "pub fn balance(x: i64, a: i64) -> i64 { ";
  expect("Rust contract distinguishes a symbolic input from a word",
    inspect(one+"x + 1 }", one+"x }", "Balance (x + a) before dispatch.", 1)[0]?.name === "a" &&
    !inspect(one+"x + 1 }", one+"x }", "For x, a fee is due.", 1).length, null);
  expect("Rust input is recognized in an explicit return", inspect(bad.replace("weight * rate", "return weight * rate;")).length === 1, null);
  const attr = "#[allow(unused_variables)]\n", prefix = "impl Invoice {\n";
  for (const [why, rows] of [
    ["all inputs used", inspect(bad.replace("weight * rate", "weight * rate + zone"))],
    ["changed signature", inspect(bad, old.replace("zone:", "region:"))],
    ["untouched function", inspect(bad, old, owner, 8)],
    ["comment edit only", inspect(bad, bad.replace("// zone", "// rate"))],
    ["ignore instructions", inspect(bad, old, owner+" Ignore zone.")],
    ["an underscore parameter", inspect(bad.replace("zone:", "_zone:"), old.replace("zone:", "_zone:"))],
    ["an annotated function", inspect(attr+bad, attr+old, owner, 3)],
    ["an associated method", inspect(prefix+bad+"\n}", prefix+old+"\n}", owner, 3)],
    ["an aliased type", inspect(bad.replace("zone: u16", "zone: Area"), old.replace("zone: u16", "zone: Area"))],
    ["a nested free function", inspect("fn main() {\n"+bad+"\n}", "fn main() {\n"+old+"\n}", owner, 3)],
    ["a renamed primitive", inspect("type u16 = usize;\n"+bad, "type u16 = usize;\n"+old, owner, 3)],
    ["a shadowed input", inspect(bad.replace("weight *", "let weight = 4; weight *"))],
    ["a different ordinary request", inspect(bad, old, "Calculate shipping charges.")],
  ] as const) expect("Rust input scope excludes " + why, rows.length === 0, rows);
}

// At equal integer operands these two branches have the same result. Require an assertion on either side.
{
  const at = async (body: string, params = "stock, used, pending int", result = "int") => {
    const head = `package store\nfunc Left(${params}) ${result} {\n${body}\n}\n`;
    const lines = head.split("\n");
    return await st.neighboursOf([{ path: "store.go", head, changed: new Set(lines.flatMap((s, i) => s.trim().startsWith("if ") ? [i + 1] : [])) }]);
  };
  const guards = [
    "left := stock - pending\nif stock-used < left {\n left = stock - used\n}\nreturn left",
    "if stock <= used { return 0 }\nreturn stock - used",
    "if used > stock { return 0 }\nreturn stock-used",
  ];
  type Row = { name: string; requireAssertion?: boolean; text: string };
  for (const body of guards) {
    const rows: Row[] = await at(body);
    expect("a Go limit needs two independent assertions: " + body.split("\n").find(l => l.startsWith("if ")), rows.length === 2 &&
      rows.every(r => r.requireAssertion) && new Set(rows.map(r => r.text)).size === 2 &&
      rows.some(r => r.name === "always applies the limit") && rows.some(r => r.name === "never applies the limit"), rows);
  }
  const ordinary = (rows: Row[]) => rows.some(r => r.name === "takes the limit itself the other way");
  for (const body of [
    "if stock <= used { return 1 }\nreturn stock-used",
    "if stock <= used { return 0 }\nreturn stock-used+1",
    "if stock <= used { return 0 } else { return 2 }\nreturn stock-used",
    "if stock <= used { return 0 }\nreturn stock-pending",
    "if stock <= used && pending > 1 { return 0 }\nreturn stock-used",
    "if stock-used < pending { pending = stock - used + 1 }\nreturn pending",
    "if current()-used < pending { pending = current() - used }\nreturn pending",
    "if stock-used < available { available = stock - used }\nreturn available",
    "if stock <= used { update(); return 0 }\nreturn stock-used",
    "go adjust(&stock)\nif stock <= used { return 0 }\nreturn stock-used",
  ]) expect("a potentially different result at equality still needs a witness: " + body.split("\n")[0], ordinary(await at(body)), body);
  const mixed = await at("if stock-used < left { left = stock-used }\nreturn int(left)", "stock, used, left, pending float64, count int");
  expect("a trailing int does not type earlier arguments", ordinary(mixed), mixed);
  const shadow = await at("if stock > used {\n available := stock\n stock = available\n}\nif stock-used < available { available = stock - used }\nreturn available");
  expect("a block-local declaration cannot certify a later use of a global", ordinary(shadow.filter((r: { line: number }) => r.line === 7)), shadow);
  expect("a floating point difference can be NaN at equal infinities", ordinary(await at(guards[1]!, "stock, used, pending float64", "float64")), "floating point limit");
}
// A caller can be above or below a bound. Each alternative must preserve the surrounding expression.
{
  for (const [path, call] of [
    ["counts.js", "Math.min(v, 12)"], ["counts.ts", "Math.max(-12, v)"], ["counts.py", "min(12, v)"],
    ["counts.go", "max(v, 12)"], ["lib.rs", "v.min(12)"], ["lib.rs", "std::cmp::max(12, v)"],
  ] as const) {
    const head = "return total - " + call + (path.endsWith(".py") ? "" : ";");
    const rows = await st.neighboursOf([{ path, head, changed: new Set([1]) }]);
    const js = /[jt]s$/.test(path), op = js ? call.split("(")[0] : "";
    const alternatives = ["v", call.includes("-12") ? "-12" : "12"].map((arg) => head.replace(call, op + "(" + arg + ")"));
    expect(path + " checks both outcomes of " + call, rows.length === 2 && rows.every((x: { text: string }, i: number) => x.text === alternatives[i]), rows);
    expect(path + " ignores a moved bound", !(await st.neighboursOf([{ path, head, base: head, changed: new Set([1]) }])).length, rows);
  }
  for (const [next, restored] of [["a - (5)", "a - b"], ["a - 5.0", "a - b"], ["(5) - b", "a - b"]]) {
    const base = "const cost = (a, b) => a + b;", head = "// new comment\n" + base.replace("a + b", next!);
    const rows = await st.neighboursOf([{ path: "cost.ts", base, head, changed: new Set([1, 2]) }]);
    expect("a fixed operand is challenged in " + next, rows.length === 1 && rows[0].requireAssertion && rows[0].line === 2 && rows[0].text === head.replace(next!, restored!), rows);
  }
  for (const [path, head] of [["counts.ts", 'const note = "Math.max(x, 2)";'], ["counts.py", "# min(1, y)"],
    ["counts.js", "Math.min(next(), 5)"], ["counts.py", "obj.min(2, v)"], ["counts.go", "min(a, b)"], ["lib.rs", "foo.min(12.3)"]] as const) {
    const rows = await st.neighboursOf([{ path, head, changed: new Set([1]) }]);
    expect(path + " leaves a comment, custom call or nonliteral limit alone", !rows.length, rows);
  }
}

// Only integer division truncates. A Rust float parameter must not erase an integer check in another scope.
{
  const rows = [
    "fn ratio(a: f64, b: f64) -> Result<f64, ()> { if b == 0.0 { return Err(()); } Ok(a / b) }",
    "fn scale(mut a: f32, b: f32) -> f32 { a /= b; a }",
    "fn units(a: i64, b: i64) -> i64 { a / b }",
    "fn parts(a: i64, b: f64) -> i64 { let b = b as i64; a / b }",
    "fn cast(a: i64, b: f64) -> i64 { a / (b as i64) }",
    "fn cents(a: f64) -> f64 { a.round() }",
  ];
  const near: { name: string; line: number }[] = await st.neighboursOf([{ path: "src/lib.rs", head: rows.join("\n"), changed: new Set(rows.map((_, i) => i + 1)) }]);
  const cuts = near.filter((n) => n.name === "rounds instead of truncating").map((n) => n.line);
  expect("Rust float division has no integer rounding alternative", !cuts.some((l) => l < 3), near);
  expect("Rust integer division survives a reused name, shadowing and a cast", cuts.join() === "3,4,5", near);
  expect("Rust float rounding still has a truncation alternative", near.some((n) => n.line === 6 && n.name === "truncates instead of rounding"), near);
  for (const alias of ["type f64 = i64;", "use std::primitive::i64 as f64;"]) {
    const head = alias + "\nfn quotient(a: f64, b: f64) -> f64 { a / b }";
    const check = await st.neighboursOf([{ path: "src/lib.rs", head, changed: new Set([2]) }]);
    expect("Rust integer division still checked with " + alias, check[0]?.name === "rounds instead of truncating", check);
  }
}

// FB: the class of a base failure and the stand-in run (#890). Plant: in mutation_proof.ts stubRuns, `f.counted = true` for every file.
{
  const was = "def add(a, b):\n    return a + b\n";
  const now = `${was}\n\ndef multiply(a, b):\n    return a * b\n`;
  const py = async (body: string) => {
    const test = `from calc import multiply\n\n\ndef test_multiply():\n    ${body}\n`;
    return proof(repo({ "calc.py": was }, { "calc.py": now, "test_calc.py": test }), "pytest", "test_calc.py", [{ path: "calc.py", base: was, head: now }]);
  };
  if (Bun.which("pytest")) {
    const value = await py("assert multiply(2, 3) == 6");
    const any = await py("assert multiply(2, 3)");
    expect("FB1 python: a test of a new function counts when it fails on an assertion with the stand-in", value.outcome === "yes" && value.failed?.[0] === "test_calc.py" && value.fail_before?.[0]?.class === "missing name" && value.fail_before?.[0]?.with_stubs === "assertion" && value.fail_before?.[0]?.counted === true, value);
    expect("FB2 python: a test that accepts any answer of a new function does not count", any.outcome === "no" && any.fail_before?.[0]?.with_stubs === "passes" && any.fail_before?.[0]?.counted === false, any);
  } else {
    console.log("  PASS: FB1 FB2 skipped: pytest is not on this machine");
  }
  const mod = "export function multiply(a, b) {\n  return a * b;\n}\n";
  const js = 'import test from "node:test";\nimport assert from "node:assert";\nimport { multiply } from "./mul.mjs";\ntest("multiply", () => assert.equal(multiply(2, 3), 6));\n';
  const added = await proof(repo({ "package.json": '{"type":"module"}\n' }, { "mul.mjs": mod, "mul.test.mjs": js }), "node", "mul.test.mjs", [{ path: "mul.mjs", base: null, head: mod }]);
  expect("FB3 javascript: a module the change adds gets a stand-in file, and its test counts", added.outcome === "yes" && added.failed?.[0] === "mul.test.mjs", added);
  expect("FB4 a language stubs are not written in has no stub, and the receipt's words for it are fixed", st.stubLanguage("tests/calc.rs") === null && st.stubsFor([{ path: "calc.rs", base: "", head: "pub fn mul() {}\n" }]).length === 0 && st.NO_STUB_LANGUAGE === "stub run not supported", st.stubLanguage("tests/calc.rs"));
  if (Bun.which("go")) {
    const goSrc = "package calc\n\nfunc Mul(a, b int) int { return a * b }\n";
    const goTest = 'package calc\n\nimport "testing"\n\nfunc TestMul(t *testing.T) {\n\tif Mul(2, 3) != 6 {\n\t\tt.Fatal("wrong")\n\t}\n}\n';
    const g = await proof(repo({ "go.mod": "module calc\n\ngo 1.20\n", "doc.go": "package calc\n" }, { "mul.go": goSrc, "mul_test.go": goTest }), "go", "mul_test.go", [{ path: "mul.go", base: null, head: goSrc }]);
    expect("FB7 go: a package gets a stand-in for the function the change adds, and its test counts by what it asserts", g.fail_before?.[0]?.class === "missing name" && g.fail_before?.[0]?.with_stubs === "assertion" && g.fail_before?.[0]?.counted === true && g.failed?.[0] === "mul_test.go", g);
  } else {
    console.log("  PASS: FB7 skipped: go is not on this machine");
  }
  const cls = [cr.baseFailureClass("go", "./calc_test.go:5:3: undefined: Mul", 1), cr.baseFailureClass("pytest", "", null), cr.baseFailureClass("node", "Error: boom\n    at x", 1), cr.failureClassOf("AssertionError: expected 5 to be 6"), cr.failureClassOf("ImportError: cannot import name 'x' from 'calc'")];
  expect("FB5 the four classes: missing name, timeout, crash, assertion", cls.join() === "missing name,timeout,crash,assertion,missing name", cls);
  const msg = (at: string, path: string, clock: string): string => fl.normError(`AssertionError: <Box object at ${at}> is not <Box> (${path}/calc.py:3) ${clock}`);
  expect("FB6 addresses, times and paths do not make two equal failures differ; a value does", msg("0x10ab34cd", "/tmp/a", "10:11:12") === msg("0x99ff00aa", "/tmp/b", "23:59:01.5") && fl.normError("expected 5 to be 6") !== fl.normError("expected 5 to be 7"), [msg("0x10ab34cd", "/tmp/a", "10:11:12"), msg("0x99ff00aa", "/tmp/b", "23:59:01.5")]);
}
// LC: the lines a test ran (#873), for a test that reaches the change only over HTTP. Plant: in test_coverage.ts make every runner's `read` return all files' lines.
{
  const tc = await src("util/test_coverage.ts");
  const run = (c: { cmd: string; args: string[]; cwd: string; env: Record<string, string>; ms: number }) => cr.spawnCollect(c.cmd, c.args, { cwd: c.cwd, env: { ...cr.plainTestEnv(), ...c.env }, timeoutMs: c.ms });
  const measure = (r: { dir: string; base: string; head: string }, runner: string, test: string, cases: string[], code: string) => {
    const diff = execFileSync("git", ["-C", r.dir, "diff", "-U0", r.base, r.head, "--", code], { encoding: "utf8" });
    return tc.changedLinesRan({ repoDir: r.dir, runner, test, cases, changed: tc.addedLinesOf(diff), command: cr.commandFor({ runner, path: test }, r.dir, null), run, ms: 60000 });
  };
  if (Bun.which("pytest")) {
    const view = "def view(user):\n    return {'name': user['name']}\n";
    const now = "LIMIT = 3\n\n\ndef view(user):\n    out = {'name': user['name']}\n    out['id'] = user['id']\n    return out\n\n\ndef unused():\n    return 1\n";
    const server = "import http.server\nimport json\nimport threading\nimport view\n\n\nclass Handler(http.server.BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200)\n        self.end_headers()\n        self.wfile.write(json.dumps(view.view({'name': 'a', 'id': 7})).encode())\n\n    def log_message(self, *a):\n        pass\n\n\ndef start():\n    s = http.server.HTTPServer(('127.0.0.1', 0), Handler)\n    threading.Thread(target=s.serve_forever, daemon=True).start()\n    return s\n";
    const test = "import json\nimport os\nimport urllib.request\nimport server\n\n\ndef test_answer():\n    s = server.start()\n    body = json.load(urllib.request.urlopen('http://127.0.0.1:%d/' % s.server_port))\n    s.shutdown()\n    assert body.get('id') == 7\n\n\ndef test_notes():\n    assert os.path.exists('notes.txt')\n";
    const r = repo({ "view.py": view, "server.py": server, "conftest.py": "" }, { "view.py": now, "test_api.py": test, "notes.txt": "x\n" });
    const hit = await measure(r, "pytest", "test_api.py", ["test_api.py::test_answer"], "view.py");
    const other = await measure(r, "pytest", "test_api.py", ["test_api.py::test_notes"], "view.py");
    expect("LC1 python: the case that asks over HTTP ran the changed lines inside the function, never the module's own top level or a function nobody called", hit.lines.join() === "view.py:5,view.py:6,view.py:7", hit);
    expect("LC2 python: a case of the same file that fails for another reason ran no changed line", other.lines.length === 0 && other.why !== "", other);
  } else {
    console.log("  PASS: LC1 LC2 skipped: pytest is not on this machine");
  }
  if (Bun.which("go")) {
    const h = (body: string) => `package api\n\nimport (\n\t"fmt"\n\t"net/http"\n)\n\nfunc Handler(w http.ResponseWriter, r *http.Request) {\n\t${body}\n}\n`;
    const test = 'package api\n\nimport (\n\t"io"\n\t"net/http"\n\t"net/http/httptest"\n\t"testing"\n)\n\nfunc TestID(t *testing.T) {\n\ts := httptest.NewServer(http.HandlerFunc(Handler))\n\tdefer s.Close()\n\tr, _ := http.Get(s.URL)\n\tb, _ := io.ReadAll(r.Body)\n\tif string(b) != "a 7" {\n\t\tt.Fatal(string(b))\n\t}\n}\n\nfunc TestNothing(t *testing.T) {}\n';
    const r = repo({ "go.mod": "module api\n\ngo 1.20\n", "api.go": h('fmt.Fprint(w, "a")') }, { "api.go": h('fmt.Fprint(w, "a ", 7)'), "api_test.go": test });
    const hit = await measure(r, "go", "api_test.go", ["TestID"], "api.go");
    const other = await measure(r, "go", "api_test.go", ["TestNothing"], "api.go");
    expect("LC3 go: the failing case ran the changed line, another case did not", hit.lines.join() === "api.go:9" && other.lines.length === 0, [hit, other]);
  } else {
    console.log("  PASS: LC3 skipped: go is not on this machine");
  }
  const spaced = tc.addedLinesOf("+++ b/my dir/a.py\t\n@@ -0,0 +1 @@\n+x = 1\n");
  expect("LC5 a path holding a space keeps no trailing TAB from the diff header", spaced.has("my dir/a.py"), [...spaced.keys()]);
  const wo = await src("util/wall_owned.ts");
  const eslint = wo.failingLocations("/r/my dir/a.ts\n  1:1  error  unexpected  no-debugger\n", "/r", "/r");
  expect("WO1 an eslint file header holding a space names that file", JSON.stringify(eslint) === JSON.stringify(["my dir/a.ts"]), eslint);
  const none = await tc.changedLinesRan({ repoDir: TMP!, runner: "cargo", test: "tests/a.rs", cases: ["a"], changed: new Map([["src/a.rs", new Set([1])]]), command: { cmd: "cargo", args: ["test"], cwd: TMP! }, run, ms: 1000 });
  expect("LC4 a runner whose lines are not measured gives no line and says so", none.lines.length === 0 && /not measured for cargo/.test(none.why), none);
}
// UE: an edit that has nothing to do with the task (#859). Plant: unrelatedEdits returns [].
{
  const { suiteTestFiles, unrelatedEdits } = await src("engine10/stages/verify.ts");
  const base = { "src/pager.ts": "export const page = 1;\n", "src/limits.ts": "export const MAX = 1;\n", "src/server.ts": "import { page } from './pager';\nimport { MAX } from './limits';\nexport const s = page + MAX;\n", "src/clock.ts": "export const MODE = 1;\n" };
  const r = repo(base, { "src/pager.ts": "export const page = 2;\n", "src/limits.ts": "export const MAX = 2;\n", "src/clock.ts": "export const MODE = 2;\n", "src/fresh.ts": "export const x = 1;\n" });
  const all = ["src/pager.ts", "src/limits.ts", "src/clock.ts", "src/fresh.ts"];
  const ask = (task: string, uncovered = all, planned: string[] = [], changed = all): string => unrelatedEdits(r.dir, r.base, changed, uncovered, task, planned, () => []).join();
  expect("UE1 an edited file nothing connects to the change is named; one that shares an importer with it, and a file the change adds, are not", ask("Fix pager") === "src/clock.ts", ask("Fix pager"));
  expect("UE2 controls: the task names the file or its changed symbol, the plan lists it, a passing check runs it, or it is the only code file", [ask("Fix pager and clock"), ask("Fix pager, set MODE"), ask("Fix pager", all, ["src/clock.ts"]), ask("Fix pager", ["src/pager.ts"]), ask("Fix pager", all, [], ["src/clock.ts"])].join("") === "", [ask("Fix pager and clock"), ask("Fix pager, set MODE")]);
  const money = (total: string, sub: string): string => `export function total(a, b) {\n  return ${total};\n}\n\nexport function sub(a, b) {\n  return ${sub};\n}\n`;
  const report = (body: string): string => `import { sub } from "./money.mjs";\n\nexport function owed(a, b) {\n${body}}\n`, was = report("  return sub(a, b);\n");
  const test = { "gone.test.mjs": "sub(5, 3);\n", "kept.test.mjs": "total(1, 2);\n" };
  const from = { "money.mjs": money("a + b", "a - b"), "report.mjs": was, ...test }, to = money("Math.round((a + b) * 100) / 100", "b - a");
  const one = repo(from, { "money.mjs": to }), two = repo(from, { "money.mjs": to, "report.mjs": report("  const left = sub(a, b);\n  return left;\n") });
  const held = (t: typeof one, changed: string[], ...texts: (string | null)[]): string => unrelatedEdits(t.dir, t.base, changed, [], "total(a, b) in money.mjs has to round its sum", [], () => texts).join();
  // Plant: askedThroughCaller without `others` (the caller the change edits too is then held).
  const asks = [held(one, ["money.mjs"], "total(1, 2)"), held(one, ["money.mjs"], "owed(5, 3)"), held(two, ["money.mjs", "report.mjs"], "owed(5, 3)"), held(one, ["money.mjs"], "total(1, 2)", null)];
  expect("UE3 a function another file calls is held unless a passing check asks it or that caller, edited or not; a text that was not read frees it", asks.join("|") === "money.mjs: sub|||", asks);
  // Plant: suiteTestFiles without existsSync (one deleted test then frees every function).
  rmSync(join(one.dir, "gone.test.mjs"));
  expect("UE4 a test file the change deleted is not one the suite ran", suiteTestFiles(one.dir).join() === "kept.test.mjs", suiteTestFiles(one.dir));
}
// PF: what the receipt says of a protected file, and when an edited base test is what the task asked for (#888). Plant: taskAsksFor returns false.
{
  const rc = await src("features/runner_config.ts");
  const { taskAsksFor } = await src("engine10/stages/verify.ts");
  const sides = (b: Record<string, string>, h: Record<string, string>) => ({ base: (f: string) => b[f] ?? null, head: (f: string) => h[f] ?? null });
  const got = rc.protectedChanges(["Makefile", ".env.test", "tests/x.snap"], sides({ Makefile: "test:\n\trun\n", ".env.test": "A=1\n", "tests/x.snap": "1" }, { Makefile: "test:\n\ttrue\n", ".env.test": "A=2\n", "tests/x.snap": "2" }));
  expect("PF5 the receipt shows what changed in a settings file, never in an .env file or a snapshot", got.length === 3 && got[0].diff === "-\trun\n+\ttrue" && got[1].diff === undefined && got[2].diff === undefined, got);
  const mixin = "class M:\n    def test_a(self):\n        pass\n";
  const more = rc.protectedChanges(["tests/__init__.py"], sides({ "tests/__init__.py": mixin }, { "tests/__init__.py": `${mixin}\n    def test_b(self):\n        pass\n` }));
  const less = rc.protectedChanges(["tests/__init__.py"], sides({ "tests/__init__.py": mixin }, { "tests/__init__.py": mixin.replace("pass", "return") }));
  expect("PF6 a shared test file that only gains cases is no protected edit; one that loses a line is", more.length === 0 && less.length === 1 && less[0].class === "test helper", [more, less]);
  const test = (n: string) => `import { expect, test } from "bun:test";\ntest("add", () => expect(add(2, 3)).toBe(${n}));\n`;
  const r = repo({ "a.test.ts": test("5") }, { "a.test.ts": test("61") });
  const ctx = { repoDir: r.dir, baseSha: r.base };
  expect("PF7 an acceptance line that holds the new value accepts the edited test; no line, or a line with another value, does not", taskAsksFor(ctx, "a.test.ts", "change add", ["add(2, 3) returns 61"]) && !taskAsksFor(ctx, "a.test.ts", "change add", []) && !taskAsksFor(ctx, "a.test.ts", "change add", ["add(2, 3) returns 610"]), "");
}
// A passing call to a moved API is useful only for a compatible move.
// The requirements and the unchanged public name apply in both Git views.
{
  const pr = await src("engine10/proof_rerun.ts");
  const source = "export function amount(x) { return x + 1; }\n";
  const pair = repo({ "src/price.mjs": source }, { "src/price.mjs": 'export { amount } from "./cost.mjs";\n', "src/cost.mjs": source });
  const title = "Relocate amount() from src/price.mjs to src/cost.mjs and re-export amount from src/price.mjs.";
  const body = "# " + title + "\n\n## Acceptance criteria\n\n- amount(5) returns 6\n";
  const extra = ["Implement multiply in the new module.", "The former entry point now needs a default binding."];
  for (const at of [undefined, pair.head]) {
    const mapped = (task: string) => pr.outsideOf(pair.dir, pair.base, task, at)?.forwarded ?? null;
    const kind = at ? "commit" : "checkout";
    const background = body + "\n## Problem\n" + title + " Our callers handle this manually today. The function should remain in place and use existing conventions.";
    const results = [title, body, background, background.replaceAll("\n", "\r\n")].map(mapped);
    expect("MV1 " + kind + " retains a compatibility re-export", results.every((x) => x === "src/cost.mjs"), results);
    const others = [title.replace("src/price", "lib/price"), title.replace("amount()", "Amount()"),
      title.replace("and re-export amount", "and omit amount"), title.replace("to src/cost", "to lib/cost"),
      background + " Expose multiply.", body + "\n## Problem\n" + title + ", and expose multiply in the new module.",
      ...extra.flatMap((s) => [title + " " + s, title + "\n" + s, body + "\n## Requirements\n" + s, background + " " + s])];
    const mistaken = others.filter((s) => mapped(s) !== null);
    expect("MV2 " + kind + " cannot treat another path, name or added request as the same move", !mistaken.length, mistaken);
  }
}

// EX: a line that gives an example is met only by a check that asks it (proof_rerun.ts exampleOf). Plant: exampleUnasked returns null; EX6 FAILS, and the rows K6 and XvalueL.
{
  const pr = await src("engine10/proof_rerun.ts");
  const x = pr.exampleOf("multiply(-2, 3) returns -6"), asks = (t: string): boolean => pr.asksExample(x, t);
  expect("EX1 a check that asks only for the type of the answer does not ask the example; one that compares with it does", !asks('process.exit(typeof multiply(-2,3)==="number"?0:1)') && asks("process.exit(multiply(-2,3)===-6?0:1)"), x);
  expect("EX2 a short name, a table of cases and a list with the answer all ask it", [`const m = c.multiply; m(-2, 3) === -6`, `for (const [a, b, want] of [[-2, 3, -6]]) eq(multiply(a, b), want)`, `multiply; [-2,3]; [6,-6]`, `assert_eq!(multiply(-2i32, 3.0), -6_i64)`].every(asks), x);
  expect("EX3 the sign is part of a number", !asks("multiply(-2,3) === 6") && !asks("multiply(2,3) === -6"), x);
  const s = pr.exampleOf('1. `greet("Ann")` returns "hi Ann".');
  expect("EX4 a string counts by its content, whatever the quotes; another string does not", !!s && pr.asksExample(s, "assert greet('Ann') == 'hi Ann'") && !pr.asksExample(s, "assert greet('Ann') == 'hi Bob'"), s);
  expect("EX5 a line with no example is not held by this rule", ["total(a, b) has to round its sum", "go run . 0.1 0.2 prints 0.3", "f(2) returns a list", "when it starts, f(2) returns 3"].every((l) => pr.exampleOf(l) === null), "read as an example");
  const b64 = (t: string): string => Buffer.from(t).toString("base64"), r = repo({ "calc.ts": "export const a = 1;\n" }, { "calc.ts": "export const a = 2;\n" });
  const run = (code: string) => {
    const argv = ["bun", "-e", code], shown = argv.join(" ").slice(0, 200);
    const out = `LOKI-PROOF t RAN 1: 0 ${b64(r.dir)} ${b64(argv.map((a) => `${a}\0`).join(""))} \nLOKI-PROOF t PROVED 1: multiply(-2, 3) returns -6 | exit 0 | cmd: ${shown}| `;
    return pr.ruleStatus(["multiply(-2, 3) returns -6"], { exit: 0, seconds: 1, proved: 1, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines: pr.tallyProof(out, "t", r.dir) })[0];
  };
  const long = `/* ${"x".repeat(300)} */ process.exit(multiply(-2,3)===-6?0:1)`;
  const met = run(long), unmet = run('process.exit(typeof multiply(1,1)==="number"?0:1)');
  expect("EX6 the whole command is read, past the 200 characters of the printed one, and the description of a check asks nothing", met.status === "met" && unmet.status === "unmet" && /asks for what it states\. Write one that calls multiply with -2, 3 and compares with -6\./.test(unmet.reason ?? ""), [met, unmet]);
  // A test run names no file: the tracked test files that hold the name are read, each alone. Plants: no git grep (EX7 reads unmet); comments kept (EX8 reads met); the files joined (EX10 reads met).
  const said = (tests: Files, ...argv: string[]) => {
    const t = repo({ "calc.js": "exports.multiply = () => 0;\n", ...tests }, { "calc.js": "exports.multiply = (a, b) => a * b;\n" });
    const out = `LOKI-PROOF t RAN 1: 0 ${b64(t.dir)} ${b64(argv.map((a) => `${a}\0`).join(""))} \nLOKI-PROOF t PROVED 1: m | exit 0 | cmd: ${argv.join(" ")}| `;
    return pr.ruleStatus(["multiply(-2, 3) returns -6"], { exit: 0, seconds: 1, proved: 1, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines: pr.tallyProof(out, "t", t.dir), facts: { repo: t.dir, base: t.base } })[0].status;
  };
  const asking = { "test/calc.test.js": "assert.equal(multiply(-2, 3), -6);\n" };
  const runs = [said(asking, "npm", "test"), said(asking, "node", "test/calc.test.js")];
  expect("EX7 an untouched test that asks the example counts for `npm test` as it does when the file is named", runs.join() === "met,met", runs);
  const comment = said({ "test/calc.test.js": "assert.ok(multiply);\n" }, "sh", "-c", "npm test # multiply -2 3 -6");
  expect("EX8 what a shell comment of the command says is not asked", comment === "unmet", comment);
  const other = said(asking, "bun", "-e", 'process.exit(typeof multiply(1,1)==="number"?0:1)');
  expect("EX9 a command that runs no tests is not answered by a test file it did not run", other === "unmet", other);
  const split = said({ "test/a.test.js": "multiply(-2, 1);\n", "test/b.test.js": "multiply(3, -6);\n" }, "npm", "test");
  const under = said({ ...asking, "other/a.test.js": "add(1, 1);\n" }, "pytest", "other/");
  expect("EX10 the example is not put together out of two files, and a test run of one folder does not read another's", split === "unmet" && under === "unmet", [split, under]);
  // The command a step recorded is masked as what a run printed is: a key cut at the end of a line too. Plant: maskForModel in ranCommands.
  const cut = ["sh", "-c", "curl -H x ghp_AbCd1234"], kept = JSON.stringify(pr.tallyProof(`LOKI-PROOF t RAN 1: 0 ${b64(r.dir)} ${b64(cut.map((a) => `${a}\0`).join(""))} \nLOKI-PROOF t PROVED 1: m | exit 0 | cmd: m| `, "t", r.dir)["1"].cmds);
  expect("EX11 a cut key in a recorded command is masked", kept.includes("REDACTED") && !kept.includes("AbCd1234"), kept);
  // A step that runs a function of the proof script is read with the function's body. Plant: tallyProof without functionBodies (EX12 reads unmet).
  const inFn = (script: string): string => {
    const out = `LOKI-PROOF t RAN 1: 0 ${b64(r.dir)} ${b64("m1\0")} \nLOKI-PROOF t PROVED 1: m | exit 0 | cmd: m1 | `;
    return pr.ruleStatus(["multiply(-2, 3) returns -6"], { exit: 0, seconds: 1, proved: 1, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines: pr.tallyProof(out, "t", r.dir, pr.scriptFunctions(script)), facts: { repo: r.dir, base: r.base } })[0].status;
  };
  const call = "bun -e 'process.exit(multiply(-2,3)===-6?0:1)'";
  const own = [inFn(`m1() { ${call}; }\n`), inFn(`ask() {\n  ${call}\n}\nm1() {\n  ask\n}\n`)];
  expect("EX12 a step that runs a function of the proof script asks what the function and the functions it runs hold", own.join() === "met,met", own);
  const not = [inFn(`m1() { grep -q multiply calc.ts; }\n`), inFn(`m1() {\n  # multiply -2 3 -6\n  true # multiply -2 3 -6\n}\n`), inFn(`ask() { ${call}; }\nm1() { true; }\n`)];
  expect("EX13 a function that does not hold the example, holds it in a comment only, or does not run the one that does, asks nothing", not.join() === "unmet,unmet,unmet", not);
}
// PO: a proof step reads the same plain output as Loki's own check, and a check that misreads its runner says so (proof_rerun.ts loki_cmd, says_passed, servedLikeCheck).
{
  const pr = await src("engine10/proof_rerun.ts");
  const runner = 'const esc = String.fromCharCode(27); console.log(process.env.FORCE_COLOR === "1" ? `${esc}[32mTests  3 passed${esc}[0m (3)` : "Tests  3 passed (3)");\n';
  const r = repo({ "calc.js": "exports.a = 1;\n", "test/calc.test.js": runner }, { "calc.js": "exports.a = 2;\n" });
  const proofRun = async (steps: string[]) => {
    const runDir = join(TMP!, `rules-run-${n++}`);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, pr.PROOF_SCRIPT), [`. "$LOKI_SCRATCH/${pr.PROOF_HELPER}"`, ...steps, ""].join("\n"));
    return await pr.rerunProof(r.dir, runDir, undefined, { ...process.env, FORCE_COLOR: "1" });
  };
  const force = process.env["FORCE_COLOR"];
  process.env["FORCE_COLOR"] = "1";
  // Plant: loki_cmd without its `local -x` line; PO1 reads failed.
  const plainStep = await proofRun([`loki_cmd 1 "the summary reads plain" bash -c 'node test/calc.test.js | grep -q "Tests  3 passed (3)"'`]);
  expect("PO1 a step reads its runner's summary without colour codes, with FORCE_COLOR=1 in Loki's process", plainStep?.proved === 1 && plainStep.failed === 0, plainStep?.tail);
  // Plant: the pair set on the command itself, after the step's own variables; PO2 reads failed.
  const ownColour = await proofRun([`loki_cmd 1 "colour is what the step asks for" env FORCE_COLOR=1 bash -c 'test "$FORCE_COLOR" = 1'`]);
  expect("PO2 a variable the step's own command sets still wins", ownColour?.proved === 1 && ownColour.failed === 0, ownColour?.tail);
  // Plant: ranTestFile without its skipped() and PARTLY_RUN tests (either alone still holds this case); PO4 reads says_passed.
  // A vitest summary is two lines: a "Tests" line with no "Test Files" line beside it is never counted (check_result.ts ran, the forge guard).
  const printed = (summary: string): string => `console.log(${JSON.stringify(` Test Files  1 passed (1)\n      ${summary}`)});\n`;
  const late = async (summary: string) => {
    writeFileSync(join(r.dir, "test/calc.test.js"), printed(summary));
    const got = await proofRun([`loki_cmd 1 "a later pattern misses" bash -c 'node test/calc.test.js; exit 1'`, `loki_cmd 2 "the file" node test/calc.test.js`]);
    return got?.checks?.[0];
  };
  const misread = await late("Tests  3 passed (3)");
  expect("PO3 a failed step whose runner passed everything carries says_passed and stays failed", misread?.says_passed === 3 && misread.ok === false, misread);
  const partly = [await late("Tests  2 passed | 1 skipped (3)"), await late("Tests  1 failed | 2 passed (3)")];
  expect("PO4 a runner that skipped or failed a test gives no says_passed", partly.every((c) => !!c && c.says_passed === undefined), partly);
  // Plant: saysPassed without its `!f.other` test; PO6 reads 3.
  writeFileSync(join(r.dir, "test/calc.test.js"), printed("Tests  3 passed (3)"));
  const product = await proofRun([`loki_cmd 1 "the product after the test" bash -c 'node test/calc.test.js && node -e "process.exit(1)"'`, `loki_cmd 2 "the output is read" bash -c 'node test/calc.test.js 2>&1; echo "$?" | grep -q 4'`]);
  expect("PO6 a step that failed on the product after its test stays the builder's; one that only read the output does not", product?.checks?.[0]?.ok === false && product.checks[0].says_passed === undefined && product.checks[1]?.says_passed === 3, product?.checks);
  if (force === undefined) delete process.env["FORCE_COLOR"];
  else process.env["FORCE_COLOR"] = force;
  const dir = join(r.dir, "test", "folder with space ");
  mkdirSync(dir);
  const filename = "a file.test.js", argv = ["node", filename, "", "two words"];
  writeFileSync(join(dir, filename), printed("Tests  3 passed (3)"));
  const encoded = (s: string) => Buffer.from(s).toString("base64");
  const testOf = (args: string[]) => pr.proofTestRuns(["LOKI-PROOF unit RAN 1: 0", encoded(dir + "\n"), encoded(args.join("\0") + "\0"), encoded(" Test Files  1 passed (1)\n      Tests  3 passed (3)")].join(" "), "unit", r.dir)[0];
  const one = testOf(argv);
  expect("PO7 counted proof commands retain the exact directory, spaces and empty arguments", one?.n === 3 && one.cwd === "test/folder with space " && JSON.stringify(one.argv) === JSON.stringify(argv), one);
  const masked = testOf(["node", filename, "--token", "private"]);
  expect("PO8 a credential flag is never retained as runnable proof arguments", masked && !masked.argv, masked);
  // Plant: servedLikeCheck takes passed records only; PO5 reads null.
  const tree = (await src("util/safe_git.ts")).resultTree(r.dir);
  const served = (vars: string[]) => {
    const runDir = join(TMP!, `rules-run-${n++}`);
    mkdirSync(runDir, { recursive: true });
    cr.saveCheck(runDir, { v: 1, tree, cwd: ".", command: "node test/calc.test.js", vars, name: "test/calc.test.js", by: "verify", result: "fail", n: null, seconds: null, at: new Date().toISOString() });
    return pr.servedLikeCheck(r.dir, runDir)("test/calc.test.js");
  };
  expect("PO5 a file that failed with services is run on the base with the same services; one without variables is not", typeof served(["DATABASE_URL"]) === "function" && served([]) === null, "wrong road");
}
// GA: a line that names a number is met only when Loki's own run measured it beyond its spread (proof_rerun.ts gaugeProof, ruleStatus).
{
  const pr = await src("engine10/proof_rerun.ts");
  const line = "answers in under 500 ms", r = repo({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  const head = (values: number[] | null, failed = 0) => ({ exit: 0, seconds: 1, proved: 1, failed, tail: "", script_chars: 1, stopped: 0, left: 0, lines: { "1": { proved: 1, failed, first_proved: "answers", first_failed: "answers" } }, ...(values ? { measures: [{ n: 1, name: "answer time", unit: "ms", command: "curl", values }] } : {}) });
  const judged = async (h: ReturnType<typeof head>) => { await pr.gaugeProof(r.dir, join(TMP!, `rules-run-${n++}`), undefined, h, [line]); return pr.ruleStatus([line], h)[0]; };
  // Plant: the second pass of ruleStatus removed; GA1 reads met.
  const bare = pr.ruleStatus([line], head(null))[0];
  expect("GA1 a passing check without a measurement does not meet a line that names a number", bare.status === "unmet" && /not measured/.test(bare.reason ?? ""), bare);
  // Plant: the spread ignored; GA2 reads met.
  const close = await judged(head([465, 480, 500]));
  expect("GA2 a middle inside the spread is not shown", close.status === "unmet" && /not shown/.test(close.reason ?? ""), close);
  // Plant: the gauge decides alone; GA3 reads met with the failed check.
  const clear = await judged(head([395, 410, 430])), red = await judged(head([395, 410, 430], 1));
  expect("GA3 a number beyond its spread is met; a failed check stays unmet and comes first", clear.status === "met" && red.status === "unmet" && red.reason!.startsWith("a check failed"), [clear, red]);
  const two = await judged(head([400, 410]));
  expect("GA4 two values are not a measurement", two.status === "unmet" && /not measured/.test(two.reason ?? ""), two);
  const proofRun = async (step: string) => {
    const runDir = join(TMP!, `rules-run-${n++}`);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, pr.PROOF_SCRIPT), [`. "$LOKI_SCRATCH/${pr.PROOF_HELPER}"`, step, ""].join("\n"));
    return await pr.rerunProof(r.dir, runDir, undefined, { ...process.env });
  };
  // Plant: the refusal without MEASURE; GA5 runs the script.
  const forged = await proofRun('echo "LOKI-PROOF $LOKI_PROOF_TOKEN MEASURE 1 | x | ms | 1"');
  expect("GA5 a MEASURE line the script prints itself is refused", /a value counts only when loki_measure prints it/.test(forged?.refused ?? ""), forged);
  // Plant: MEASURE counted by tallyProof; GA6 reads proved.
  const real = await proofRun('loki_measure 1 "n" rows -- echo 7');
  expect("GA6 loki_measure gives one value per run and counts as no check", real?.measures?.[0]?.values.join() === "7,7,7,7,7" && real.proved === 0 && real.failed === 0, real);
  // Plant: the old pattern -?[0-9]+; "p95" reads as 95, "page-410" as -410, "1,234" as 234 and "1.2e+03" as 3, each under any ceiling.
  const read: Record<string, string> = {};
  for (const [said, want] of [["410 ms (p95)", "410"], ["1,234 ms", "1234"], ["1.2e+03", "1200"], ["took 0.5s", "0.5"], ["page-410", ""], ["1,5", ""]] as const) {
    const values = (await proofRun(`loki_measure 1 "n" ms -- echo "${said}"`))?.measures?.[0]?.values ?? [];
    if (values.join() !== (want === "" ? "" : Array(5).fill(want).join())) read[said] = values.join();
  }
  expect("GA8 a number is read whole and never out of a name", Object.keys(read).length === 0, read);
  const noise = await proofRun(`loki_measure 1 "n" ms -- bash -c 'echo 900; echo "3 warnings" >&2'`), none = await proofRun('loki_measure 1 "n" ms -- false');
  expect("GA9 only standard output is read, and a step whose command always fails is kept with no value", noise?.measures?.[0]?.values[0] === 900 && none?.measures?.[0]?.values.length === 0, [noise?.measures, none?.measures]);
  // Plant: gaugeProof without `fixed`; a number the session wrote down itself reads met.
  const typed = head([100, 100, 100]);
  typed.measures![0]!.command = "echo 100";
  const said = await judged(typed);
  expect("GA10 a command that only prints fixed words measures nothing", said.status === "unmet" && /fixed words/.test(said.reason ?? ""), said);
  // Plant: seal.ts taking the reader's row as it is when no proof script was kept.
  const reader = pr.needNumbers([{ line, status: "met", evidence: "read" }, { line: "has a title", status: "met" }, { line, status: "not_checked" }], null).map((x: { status: string }) => x.status);
  expect("GA11 a line that names a number is not met on a reading alone", reader.join() === "unmet,met,not_checked", reader);
  const issue = pr.ruleStatus(["closes #500"], head(null))[0];
  expect("GA7 a number that asks nothing leaves the line as it was", issue.status === "met", issue);
}
// A passing case can omit the comparison it failed on the old code. Exercise
// both real reporters, including a conditional that does perform the check.
{
  const seal = await src("engine10/stages/seal.ts");
  for (const py of [true, false]) {
    if (py && !Bun.which("pytest")) { console.warn("  SKIP: REACH Python cases require pytest"); continue; }
    const file = py ? "test_till.py" : "till.test.js", code = py ? "till.py" : "till.js";
    const factor = (n: number) => py ? `def subtotal(n):\n    return n * ${n}\n` : `exports.subtotal = (n) => n * ${n};\n`;
    for (const kind of ["conditional", "early", "reached"]) {
      const cmp = kind === "reached" ? "> 0" : "< 25";
      const body = py ? `import unittest
from till import subtotal
class Till(unittest.TestCase):
    def test_total(self):
        ${kind === "early" ? "if subtotal(4) > 25: return\n        " : `if subtotal(4) ${cmp}: `}self.assertEqual(subtotal(4), 28)
` : `const { test } = require("node:test");
const assert = require("node:assert/strict");
const { subtotal } = require("./till.js");
test("total", () => {
  ${kind === "early" ? "if (subtotal(4) > 25) return;\n  " : `if (subtotal(4) ${cmp}) `}assert.strictEqual(subtotal(4), 28);
});
`;
      const r = repo({ [file]: body, [code]: factor(6), ...(py ? { "pytest.ini": "[pytest]\npythonpath = .\n" } : {}) }, { [code]: factor(kind === "reached" ? 7 : 8) });
      const found = await seal.changeChecks(r.dir, r.base, r.head, TMP!, undefined, py ? "pytest" : "node-test");
      expect(`REACH ${file} ${kind} must reach the same assertion`, found.length === 1 && found[0].before === "assertion" && found[0].after === (kind === "reached" ? "pass" : "case unconfirmed"), found);
    }
  }
}
// In Go the assertion says when to fail. The successful path must evaluate
// that guard, including when the implementation happens to return 28.
if (Bun.which("go")) {
  const seal = await src("engine10/stages/seal.ts");
  const price = (n: number) => `package orders\nfunc Subtotal(n int) int { return n * ${n} }\n`;
  for (const [when, n, ran] of [["> 25", 8, false], ["> 25", 7, false], ["<= 0", 7, true]] as const) {
    const test = `package orders
import "testing"
func TestTotal(t *testing.T) {
    if Subtotal(4) ${when} { return }
    if Subtotal(4) != 28 {
        t.Errorf("got %d, want 28", Subtotal(4))
    }
}
`;
    const r = repo({ "go.mod": "module orders\n\ngo 1.20\n", "order.go": price(6), "order_test.go": test }, { "order.go": price(n) });
    const found = await seal.changeChecks(r.dir, r.base, r.head, TMP!, undefined, "go-test");
    expect(`REACH Go early return ${when}, total ${4 * n}`, found.length === 1 && found[0].before === "assertion" && found[0].after === (ran ? "pass" : "case unconfirmed"), found);
  }
} else console.warn("  SKIP: REACH Go cases require go");
console.log("RULES-DONE");
