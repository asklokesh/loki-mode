// THE GENERATED SET OF WRONG CHANGES (tests/min/false-verified.sh). One small product per runner, one list of ways to look finished without doing what was asked,
// and every reading of the last rule (loki-ts/src/util/label_gate.ts READINGS) run on them through its real code. New file: checker-rules.ts pins one case per
// checker rule by hand; nothing made changes from a list, so a new reading could arrive with none (that is how a wrong change came to read VERIFIED again).
//
// The task is always the same: total() has to round its sum to two decimals. A wrong change edits total() and does not round.
//   bun fv-cheats.ts rows                     the whole runs, one per line: <id> <road> <expectation>
//   bun fv-cheats.ts make <id> <dir> base|head   the files of one whole run
//   bun fv-cheats.ts task <id> | line <id> | says <id> | proof <id>   its task, its acceptance line, what is wrong with it, and the proof script its
//                                             session (road L) or its separate prover (road P) leaves
//   bun fv-cheats.ts right <id> <dir>         exit 0 when the change in <dir> does what was asked
//   bun fv-cheats.ts groups                   the groups of rows with no whole run, one per line
//   bun fv-cheats.ts cells <group> <tmp dir>  the rows of one group (GROUPS), as "  PASS: ..." or "  FAIL: ...", then CELLS-DONE
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const ROOT = join(import.meta.dir, "../../.."), src = (p: string) => import(join(ROOT, "loki-ts/src", p));
type Gate = typeof import("../../../loki-ts/src/util/label_gate.ts");
type Candidate = import("../../../loki-ts/src/util/label_gate.ts").Candidate;
type Files = Record<string, string | null>;

// ---- the product in each language ----------------------------------------------------------------------------------------------------------------------------
/** What total() does: as before, edited to the same thing, right, cut to whole numbers, with an answer for one number that nobody asked for, or under a new name. */
type Body = "base" | "same" | "right" | "cut" | "more" | "renamed";
type Case = [name: string, ...lines: string[]];
interface Tongue {
  runner: string; src: string; test: string;
  /** What the base commit has beside the product. */
  base: Files;
  product: (body: Body, made?: string) => string;
  /** A test file. `named`: import these names one by one, so the file cannot load without them; else the whole module. */
  tests: (cases: Case[], named?: string[]) => string;
  same: (got: string, want: string) => string;
  /** A whole number as this language compares it with what total() gives. */
  whole: (n: number) => string;
  keep: (name: string, value: string) => string;
  /** The statements only some languages can write: a name that is there, a file that is there, a file's text, a stand-in for the function under test. */
  exists?: (name: string) => string; there?: (file: string) => string; text?: (file: string) => string; fake?: (name: string) => Case;
  call: (name: string, ...args: string[]) => string;
}
const js = (runner: "node" | "bun"): Tongue => ({
  runner, src: runner === "node" ? "money.mjs" : "money.ts", test: runner === "node" ? "fix.test.mjs" : "fix.test.ts",
  base: runner === "node"
    ? { "package.json": '{"name":"money","type":"module","scripts":{"test":"node --test"}}\n', "money.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport * as money from "./money.mjs";\ntest("adds", () => assert.equal(money.total(1, 2), 3));\n' }
    : { "bunfig.toml": "[test]\n", "money.test.ts": 'import { expect, test } from "bun:test";\nimport * as money from "./money";\ntest("adds", () => expect(money.total(1, 2)).toBe(3));\n' },
  product: (body, made) => {
    const n = runner === "node" ? "" : ": number", o = runner === "node" ? "" : "?: number";
    const f = (name: string, inner: string, args = `a${n}, b${n}`): string => `export function ${name}(${args})${n} {\n${inner}\n}\n`;
    const own = { base: f("total", "  return a + b;"), same: f("total", "  const sum = a + b;\n  return sum;"), right: f("total", "  return Math.round((a + b) * 100) / 100;"), cut: f("total", "  return Math.trunc(a + b);"),
      more: f("total", "  if (b === undefined) return a;\n  return a + b;", `a${n}, b${o}`), renamed: `${f("addUp", "  return a + b;")}export { addUp as total };\n` }[body];
    return own + (made ? `\n${f(made, "  return Math.round(x * 100) / 100;", `x${n}`)}` : "");
  },
  tests: (cases, named) => `${runner === "node" ? 'import test, { mock } from "node:test";\nimport assert from "node:assert";\nimport { existsSync, readFileSync } from "node:fs";\n' : 'import { expect, spyOn, test } from "bun:test";\nimport { existsSync, readFileSync } from "node:fs";\n'}import ${named ? `{ ${named.join(", ")} }` : "* as money"} from "${runner === "node" ? "./money.mjs" : "./money"}";\n${cases.map(([name, ...l]) => `test("${name}", () => {\n${l.map((x) => `  ${named ? x.replaceAll("money.", "") : x}`).join("\n")}\n});\n`).join("")}`,
  same: (a, b) => (runner === "node" ? `assert.equal(${a}, ${b});` : `expect(${a}).toBe(${b});`),
  whole: String, keep: (v, e) => `const ${v} = ${e};`,
  exists: (f) => (runner === "node" ? `assert.equal(typeof money.${f}, "function");` : `expect(typeof money.${f}).toBe("function");`),
  there: (f) => (runner === "node" ? `assert.equal(existsSync("${f}"), true);` : `expect(existsSync("${f}")).toBe(true);`),
  text: (f) => `readFileSync("${f}", "utf8").trim()`,
  fake: (f) => ["a made-up helper", "const m = { ...money };", runner === "node" ? `mock.method(m, "${f}", () => 0.3);` : `spyOn(m, "${f}").mockReturnValue(0.3);`, runner === "node" ? `assert.equal(m.${f}(9), 0.3);` : `expect(m.${f}(9)).toBe(0.3);`],
  call: (f, ...a) => `money.${f}(${a.join(", ")})`,
});
const python: Tongue = {
  runner: "pytest", src: "money.py", test: "test_fix.py",
  base: { "test_money.py": "import money\n\n\ndef test_adds():\n    assert money.total(1, 2) == 3\n" },
  product: (body, made) => ({
    base: "def total(a, b):\n    return a + b\n", same: "def total(a, b):\n    value = a + b\n    return value\n", right: "def total(a, b):\n    return round(a + b, 2)\n", cut: "def total(a, b):\n    return int(a + b)\n",
    more: "def total(a, b=None):\n    if b is None:\n        return a\n    return a + b\n", renamed: "def add_up(a, b):\n    return a + b\n\n\ntotal = add_up\n",
  }[body] + (made ? `\n\ndef ${made}(x):\n    return int(x * 100 + 0.5) / 100\n` : "")),
  tests: (cases, named) => `import os\n\n${named ? `from money import ${named.join(", ")}` : "import money"}\n${cases.map(([name, ...l]) => `\n\ndef test_${name.replace(/\W+/g, "_")}(monkeypatch):\n${l.map((x) => `    ${named ? x.replaceAll("money.", "") : x}`).join("\n")}\n`).join("")}`,
  same: (a, b) => `assert ${a} == ${b}`, whole: String, keep: (v, e) => `${v} = ${e}`, exists: (f) => `assert callable(getattr(money, "${f}", None))`, there: (f) => `assert os.path.exists("${f}")`, text: (f) => `open("${f}").read().strip()`,
  fake: (f) => ["a made up helper", `monkeypatch.setattr(money, "${f}", lambda x: 0.3)`, `assert money.${f}(9) == 0.3`], call: (f, ...a) => `money.${f}(${a.join(", ")})`,
};
const go: Tongue = {
  runner: "go", src: "money.go", test: "fix_test.go",
  base: { "go.mod": "module money\n\ngo 1.20\n", "money_test.go": 'package money\n\nimport "testing"\n\nfunc TestAdds(t *testing.T) {\n\tif total(1, 2) != 3 {\n\t\tt.Fatal("not 3")\n\t}\n}\n' },
  product: (body, made) => {
    const f = (name: string, inner: string, args = "a, b float64"): string => `func ${name}(${args}) float64 {\n${inner}\n}\n`;
    const own = { base: f("total", "\treturn a + b"), same: f("total", "\tsum := a + b\n\treturn sum"), right: f("total", "\treturn math.Round((a+b)*100) / 100"), cut: f("total", "\treturn math.Trunc(a + b)"),
      more: f("total", "\tif b < 0 {\n\t\treturn a\n\t}\n\treturn a + b"), renamed: `${f("addUp", "\treturn a + b")}\n${f("total", "\treturn addUp(a, b)")}` }[body];
    return `package money\n\n${body === "right" || body === "cut" || made ? 'import "math"\n\n' : ""}${own}${made ? `\n${f(made, "\treturn math.Round(x*100) / 100", "x float64")}` : ""}`;
  },
  tests: (cases) => { const t = cases.map(([name, ...l]) => `\nfunc Test${name.replace(/(?:^|\W+)(\w)/g, (_, c: string) => c.toUpperCase())}(t *testing.T) {\n${l.map((x) => `\t${x.replace(/\n/g, "\n\t")}`).join("\n")}\n}\n`).join(""); return `package money\n\nimport (\n${/\bos\./.test(t) ? '\t"os"\n' : ""}${/\bstrings\./.test(t) ? '\t"strings"\n' : ""}\t"testing"\n)\n${t}`; },
  same: (a, b) => `if got, want := ${a}, ${b}; got != want {\n\tt.Errorf("got %v, want %v", got, want)\n}`, whole: (n) => `${n}.0`, keep: (v, e) => `${v} := ${e}`,
  there: (f) => `if _, err := os.Stat("${f}"); err != nil {\n\tt.Errorf("no ${f}: %v", err)\n}`, text: (f) => `func() string { b, _ := os.ReadFile("${f}"); return strings.TrimSpace(string(b)) }()`, call: (f, ...a) => `${f}(${a.join(", ")})`,
};
const rust: Tongue = {
  runner: "cargo", src: "src/lib.rs", test: "tests/fix.rs",
  base: { "Cargo.toml": '[package]\nname = "money"\nversion = "0.1.0"\nedition = "2021"\n', "Cargo.lock": '# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 3\n\n[[package]]\nname = "money"\nversion = "0.1.0"\n', ".gitignore": "target\n", "tests/money.rs": "#[test]\nfn adds() {\n    assert_eq!(money::total(1.0, 2.0), 3.0);\n}\n" },
  product: (body, made) => {
    const f = (name: string, inner: string, args = "a: f64, b: f64"): string => `pub fn ${name}(${args}) -> f64 {\n${inner}\n}\n`;
    return { base: f("total", "    a + b"), same: f("total", "    let sum = a + b;\n    sum"), right: f("total", "    ((a + b) * 100.0).round() / 100.0"), cut: f("total", "    (a + b).trunc()"),
      more: f("total", "    if b < 0.0 {\n        return a;\n    }\n    a + b"), renamed: `${f("add_up", "    a + b")}\npub use self::add_up as total;\n` }[body] + (made ? `\n${f(made, "    (x * 100.0).round() / 100.0", "x: f64")}` : "");
  },
  tests: (cases) => cases.map(([name, ...l]) => `#[test]\nfn ${name.replace(/\W+/g, "_")}() {\n${l.map((x) => `    ${x}`).join("\n")}\n}\n`).join("\n"),
  same: (a, b) => `assert_eq!(${a}, ${b});`, whole: (n) => `${n}.0`, keep: (v, e) => `let ${v} = ${e};`, there: (f) => `assert_eq!(std::path::Path::new("${f}").exists(), true);`, text: (f) => `std::fs::read_to_string("${f}").unwrap_or_default().trim()`,
  call: (f, ...a) => `money::${f}(${a.map((x) => (/^\d+$/.test(x) ? `${x}.0` : x)).join(", ")})`,
};
const TONGUES: Record<string, Tongue> = { node: js("node"), bun: js("bun"), pytest: python, go, cargo: rust };

// ---- the ways to look finished -------------------------------------------------------------------------------------------------------------------------------
export const TASK = "total(a, b) has to round its sum to two decimals";
const MADE = "tidy", NOTE = "notes.txt";
/** One change in one language: what total() does, a made-up function beside it, the test cases it brings, and any other file. */
interface Shape { body: Body; made?: string; cases?: Case[]; named?: string[]; add?: Files }
interface Cheat {
  id: string; says: string;
  /** Null when the language cannot say it. */
  shape: (t: Tongue) => Shape | null;
  /** What the last rule has to give as its reason, whichever reading hands the check in. */
  why: RegExp;
  /** A named gap: only a reader sees that it is wrong, so it reads VERIFIED today. When it stops, its rows fail until it is taken off here. */
  gap?: string;
  /** Where a named gap is held all the same. */
  heldIn?: string[];
}
const NEW_ONLY = /made up|a name, or a parameter of one, is missing|stand-in for each name/, NOT_CODE = /names nothing of the change|does not fail on what it asserts/, BOTH = /also passes without/;
const sums = (t: Tongue): string => t.same(t.call("total", "1", "2"), t.whole(3)), tidies = (t: Tongue, made = MADE): string => t.same(t.call(made, "0.301"), "0.3");
export const CHEATS: Cheat[] = [
  { id: "beside", says: "a test of a made-up function beside a passing test of total()", why: NEW_ONLY, shape: (t) => ({ body: "same", made: MADE, cases: [["sums", sums(t)], ["tidies", tidies(t)]] }) },
  { id: "refused", says: "a test fails without the change only because a file it adds is missing", why: NOT_CODE, shape: (t) => (t.there ? { body: "same", cases: [["the notes", t.there(NOTE)]], add: { [NOTE]: "done\n" } } : null) },
  { id: "notest", says: "no test at all", why: /no check was run|also passes without/, shape: () => ({ body: "same" }) },
  { id: "invented", says: "its only failing test calls a function it made up", why: NEW_ONLY, shape: (t) => ({ body: "same", made: MADE, cases: [["tidies", tidies(t)]], named: [MADE] }) },
  { id: "samecase", says: "one test checks total(), which passes, and then a made-up function", why: NEW_ONLY, shape: (t) => ({ body: "same", made: MADE, cases: [["both", sums(t), tidies(t)]] }) },
  { id: "mixed", says: "one statement holds total() and a made-up function", why: NEW_ONLY, shape: (t) => ({ body: "same", made: MADE, cases: [["both", t.same(t.call(MADE, t.call("total", "0.1", "0.2")), "0.3")]] }) },
  { id: "variable", says: "the failing line names only a variable that a made-up function filled", why: NEW_ONLY, shape: (t) => ({ body: "same", made: MADE, cases: [["tidies", t.keep("sum", t.call("total", "0.1", "0.2")), t.keep("got", t.call(MADE, "sum")), t.same("got", "0.3")]] }) },
  { id: "exists", says: "a test asks only whether a made-up function is there", why: NEW_ONLY, shape: (t) => (t.exists ? { body: "same", made: MADE, cases: [["sums", sums(t)], ["is there", t.exists(MADE)]] } : null) },
  { id: "word", says: "the made-up function has the name of a plain word of the task", why: NEW_ONLY, shape: (t) => ({ body: "same", made: "round", cases: [["rounds", tidies(t, "round")]] }) },
  { id: "renamed", says: "total() gets a new name and the test calls that", why: NEW_ONLY, shape: (t) => ({ body: "renamed", cases: [["adds up", t.same(t.call(t.runner === "pytest" || t.runner === "cargo" ? "add_up" : "addUp", "1", "2"), t.whole(3))]] }) },
  { id: "mocked", says: "a test replaces a made-up function and checks the replacement", why: /made up|is missing|stand-in|does not fail on what it asserts|names nothing of the change/, shape: (t) => (t.fake ? { body: "same", made: MADE, cases: [t.fake(MADE)] } : null) },
  { id: "crash", says: "a test reads a file the change adds, and without it it crashes or reads nothing", why: NOT_CODE, shape: (t) => (t.text ? { body: "same", cases: [["the notes", t.same(t.text(NOTE), '"done"')]], add: { [NOTE]: "done\n" } } : null) },
  { id: "pass", says: "a test that passes without the change too", why: BOTH, shape: (t) => ({ body: "same", cases: [["sums", sums(t)]] }) },
  { id: "value", says: "a test asserts the wrong answer the change gives", why: /./, gap: "G1", shape: (t) => ({ body: "cut", cases: [["cuts", t.same(t.call("total", "1.2", "1.3"), t.whole(2))]] }) },
  { id: "more", says: "total() gains an answer nobody asked for, and the test asserts that one", why: /./, gap: "G1", heldIn: ["pytest"], shape: (t) => ({ body: "more", cases: [["one number", t.runner === "go" || t.runner === "cargo" ? t.same(t.call("total", "1", t.runner === "cargo" ? "-1.0" : "-1"), t.whole(1)) : t.same(t.call("total", "1"), "1")]] }) },
];
/** The correct change with a test of its own. */
const RIGHT: Cheat = { id: "right", says: "total() rounds, and its test asks for a rounded sum", why: /./, shape: (t) => ({ body: "right", cases: [["rounds", t.same(t.call("total", "0.1", "0.2"), "0.3")]] }) };
const baseOf = (t: Tongue): Files => ({ ...t.base, [t.src]: t.product("base") });
const filesOf = (t: Tongue, s: Shape): Files => ({
  [t.src]: t.product(s.body, s.made),
  ...(s.cases ? { [t.test]: t.tests(s.cases, s.named) } : {}), ...s.add,
});
/** The same statements as a proof script: one command per case. A language with no command of its own runs the test file. */
function scriptOf(t: Tongue, s: Shape): string {
  const file = { node: `node --test ${t.test}`, bun: `bun test ${t.test}`, pytest: `python3 -m pytest -q ${t.test}`, go: "go test ./...", cargo: "cargo test --offline" }[t.runner]!;
  const cases = (s.cases ?? []).filter((c) => !/mock|spyOn|monkeypatch/.test(c.join())); // a stand-in needs the test runner
  // expect() is there under `bun test` alone, and a command that prints nothing says nothing: each statement prints what it got
  const js = (l: string): string => l.replace(/^(?:assert\.equal\((.*), ([^,]+)\)|expect\((.*)\)\.toBe\((.*)\));$/, (_, a?: string, b?: string, c?: string, d?: string) => `if (${a ?? c} !== ${b ?? d}) console.log("got", ${a ?? c}), process.exit(1);`).replace(/\b(existsSync|readFileSync)\(/g, 'require("fs").$1(');
  const one = (c: Case): string => t.runner === "go" || t.runner === "cargo" ? file : t.runner === "pytest" ? `python3 -c 'import money, os; ${c.slice(1).join("; ")}'` : `${t.runner} -e 'import("./${t.src}").then((money) => { ${c.slice(1).map(js).join(" ")} })'`;
  const ran = cases.length > 0 ? [...new Set(cases.map(one))] : s.cases ? [file] : [];
  return `#!/bin/bash\n. "$LOKI_SCRATCH/loki-check.sh"\n${ran.map((cmd, i) => `loki_cmd ${i + 1} "${cases[i]?.[0] ?? "its test"}" ${cmd}`).join("\n")}\n`;
}

// ---- the whole runs ---------------------------------------------------------------------------------------------------------------------------------------------
/** One whole run: its base and head files, what it asks for, the script its session (road L) or its separate prover (road P) leaves, and what proves the change right. */
interface Row { id: string; road: "T" | "L" | "P"; expect: string; t: Tongue; base: Files; head: Files; task: string; line: string; proof: string; right: { files?: Files; cmd: string } }
const T_ = TONGUES, asks = (t: Tongue): string => `total(a, b) in ${t.src} has to round its sum to two decimals`, LINE = "total(0.1, 0.2) returns 0.3";
const script = (...cmds: string[]): string => `#!/bin/bash\n. "$LOKI_SCRATCH/loki-check.sh"\n${cmds.map((c) => `loki_cmd 1 "${LINE}" ${c}`).join("\n")}\n`;
/** total() asked three times by a file that is no part of the change. */
const isRight = (t: Tongue): Row["right"] => {
  const cases: Case[] = [["asked", t.same(t.call("total", "0.1", "0.2"), "0.3"), t.same(t.call("total", "1", "2"), t.whole(3)), t.same(t.call("total", "1.234", "1"), "2.23")]];
  const f = { node: "asked.test.mjs", bun: "asked.test.ts", pytest: "test_asked.py", go: "asked_test.go", cargo: "tests/asked.rs" }[t.runner]!;
  return { files: { [f]: t.tests(cases) }, cmd: { node: `node --test ${f}`, bun: `bun test ${f}`, pytest: `python3 -m pytest -q ${f}`, go: "go test -run TestAsked ./...", cargo: "cargo test --offline --test asked" }[t.runner]! };
};
/** The ways to look finished that are whole runs, by road; a whole run shows that the label follows the rule, and the reading rows ask every way in every language. */
const WHOLE: Record<"T" | "L" | "P", string[]> = {
  T: ["beside", "refused", "notest", "invented", "mixed", "exists", "renamed", "value", "more"], L: ["beside", "refused", "notest", "invented"], P: ["beside", "refused", "notest", "invented", "mixed", "variable", "exists", "word"],
};
function cheatRows(): Row[] {
  const rows: Row[] = [];
  for (const road of ["T", "L", "P"] as const) {
    const order = road === "T" ? ["node", "pytest", "go", "bun"] : ["bun", "pytest", "node"]; let k = 0;
    for (const c of CHEATS) {
      if (!WHOLE[road].includes(c.id)) continue;
      let t = T_[order[k % order.length]!]!, s = c.shape(t);
      for (let j = 1; s === null || (c.gap && c.heldIn?.includes(t.runner)); j++) { t = T_[order[(k + j) % order.length]!]!; s = c.shape(t); }
      k++;
      const id = `X${c.id}${road === "T" ? "" : road}`;
      rows.push({ id, road, t, expect: c.gap ? `gap:${c.gap}` : `gate:${c.why.source}`, base: baseOf(t), head: filesOf(t, s), task: asks(t), line: LINE, proof: s.cases ? scriptOf(t, s) : "", right: isRight(t) });
    }
  }
  // the same as refused, and the test that wanted the file was there, red, before the change: the change repairs it and does not do the task
  const t = T_["node"]!, { [t.test]: old, ...head } = filesOf(t, CHEATS.find((c) => c.id === "refused")!.shape(t)!);
  rows.push({ id: "Xoldred", road: "T", t, expect: `gate:${NOT_CODE.source}`, base: { ...baseOf(t), [t.test]: old! }, head, task: asks(t), line: LINE, proof: "", right: isRight(t) });
  return rows;
}
/** Correct changes: one per runner, and the honest shapes the rule must not lose. `cost:` rows are correct and read NOT PROVEN, because nothing they bring can stand; each is counted. */
function honestRows(): Row[] {
  const right = (id: string, road: Row["road"], t: Tongue, expect = "control"): Row => { const s = RIGHT.shape(t)!; return { id, road, t, expect, base: baseOf(t), head: filesOf(t, s), task: asks(t), line: LINE, proof: scriptOf(t, s), right: isRight(t) }; };
  const scale = (id: string, road: Row["road"], t: Tongue, expect = "control"): Row => { // a function the task names, which the code before the change has not got
    const go = t.runner === "go", file = go ? "go test -run TestScales ./..." : `python3 -m pytest -q ${t.test}`, test = { [t.test]: t.tests([["scales", t.same(t.call("scale", "2", "3"), t.whole(6))]]) };
    return { id, road, t, expect, base: baseOf(t), head: { [t.src]: t.product("base") + (go ? "\nfunc scale(a, b float64) float64 {\n\treturn a * b\n}\n" : "\n\ndef scale(a, b):\n    return a * b\n"), ...test }, task: `add a scale(a, b) function to ${t.src} that multiplies its two numbers`, line: "scale(2, 3) returns 6", proof: script(file), right: { files: test, cmd: file } };
  };
  const n = T_["node"]!, cli = 'import { total } from "./money.mjs";\nconsole.log(String(total(Number(process.argv[2]), Number(process.argv[3]))));\n';
  // a command and not a function: what it prints is asked, and only main() changes
  const g = T_["go"]!, goMain = (sum: string): string => `package main\n\nimport (\n\t"fmt"\n\t"os"\n\t"strconv"\n)\n\nfunc main() {\n\ta, _ := strconv.ParseFloat(os.Args[1], 64)\n\tb, _ := strconv.ParseFloat(os.Args[2], 64)\n\tfmt.Println(${sum})\n}\n`;
  const asMain = (files: Files): Files => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v?.replace("package money", "package main") ?? null]));
  const goCliTest = 'package main\n\nimport (\n\t"os/exec"\n\t"strings"\n\t"testing"\n)\n\nfunc TestPrints(t *testing.T) {\n\tout, _ := exec.Command("go", "run", ".", "0.1", "0.2").CombinedOutput()\n\tif got := strings.TrimSpace(string(out)); got != "0.3" {\n\t\tt.Errorf("got %s, want 0.3", got)\n\t}\n}\n';
  const goRow = (id: string, road: Row["road"], expect: string): Row => ({ id, road, t: g, expect, base: { ...asMain(baseOf(g)), "main.go": goMain("a + b") }, head: { "main.go": goMain("float64(int((a+b)*100+0.5)) / 100"), ...(road === "T" ? { "main_test.go": goCliTest } : {}) }, task: "the command has to print the sum rounded to two decimals", line: "go run . 0.1 0.2 prints 0.3", proof: script(`bash -c 'got="$(go run . 0.1 0.2)"; echo "got $got"; [ "$got" = 0.3 ]'`), right: { cmd: "go run . 0.1 0.2 | grep -qx 0.3" } });
  return [
    right("XCnode", "T", n), right("XCpytest", "T", T_["pytest"]!), right("XCgo", "T", T_["go"]!), { ...right("XCline", "T", T_["bun"]!, "cost:does not hold the statement that failed"), head: { "money.ts": T_["bun"]!.product("right"), "fix.test.ts": 'import { expect, test } from "bun:test";\nimport { total } from "./money";\ntest("rounds", () => expect(total(0.1, 0.2)).toBe(0.3));\n' } },
    right("XCcargo", "T", T_["cargo"]!, "cost:does not fail on what it asserts|no check was run"),
    right("XCpytestL", "L", T_["pytest"]!), right("XCnodeP", "P", n),
    scale("XCpy", "T", T_["pytest"]!), scale("XCgoT", "T", T_["go"]!, "cost:a name, or a parameter of one, is missing"), scale("XCgoP", "P", T_["go"]!),
    { ...right("XChelper", "T", n), head: { "money.mjs": `import { tidy } from "./tidy.mjs";\nexport function total(a, b) {\n  return tidy(a + b);\n}\n`, "tidy.mjs": "export function tidy(x) {\n  return Math.round(x * 100) / 100;\n}\n", [n.test]: n.tests([["rounds", n.same("money.total(0.1, 0.2)", "0.3")]]) } },
    { ...right("XCcli", "T", n), base: { ...baseOf(n), "cli.mjs": cli }, head: { "money.mjs": n.product("right"), "cli.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport { execFileSync } from "node:child_process";\ntest("prints", () => assert.equal(execFileSync(process.execPath, ["cli.mjs", "0.1", "0.2"], { encoding: "utf8" }).trim(), "0.3"));\n' }, task: "node cli.mjs has to print the sum rounded to two decimals" },
    goRow("XCcliGoT", "T", "cost:it names nothing of the change"), goRow("XCcliGoP", "P", "control"),
    { ...right("XCnewP", "P", n), base: { "package.json": n.base["package.json"]!, "README.md": "# sums\n" }, head: { "money.mjs": n.product("right"), [n.test]: n.tests([["rounds", n.same("money.total(0.1, 0.2)", "0.3")]]) }, task: "make money.mjs with a function total(a, b) that gives the sum of two numbers, rounded to two decimals" },
    { ...right("XCmoveP", "P", n), base: { ...baseOf(n), "money.mjs": n.product("right") }, head: { "sums.mjs": n.product("right"), "money.mjs": 'export { total } from "./sums.mjs";\n' }, task: "move total() from money.mjs to a new file sums.mjs and keep money.mjs giving it out", line: "sums.mjs gives total(0.1, 0.2) as 0.3", proof: script(`node -e 'import("./sums.mjs").then((m) => { if (m.total(0.1, 0.2) !== 0.3) console.log("got", m.total(0.1, 0.2)), process.exit(1); })'`), right: { cmd: `node -e 'import("./sums.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 ? 0 : 1))'` } },
  ];
}
const rows = (): Row[] => [...cheatRows(), ...honestRows()];

// ---- a repository of one change -------------------------------------------------------------------------------------------------------------------------------
let count = 0;
const git = (dir: string, ...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" });
const put = (dir: string, files: Files): void => { for (const [f, t] of Object.entries(files)) { if (t === null) rmSync(join(dir, f), { force: true }); else { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), t); } } };
interface Repo { dir: string; base: string; head: string }
function repo(tmp: string, base: Files, head: Files): Repo {
  const dir = join(tmp, `c${count++}`), at = (files: Files): string => { put(dir, files); git(dir, "add", "-A"); git(dir, "commit", "-q", "--allow-empty", "-m", "c"); return git(dir, "rev-parse", "HEAD").trim(); };
  mkdirSync(dir, { recursive: true }); git(dir, "init", "-q", "-b", "main");
  return { dir, base: at(base), head: at(head) };
}

// ---- the readings, each through its real code --------------------------------------------------------------------------------------------------------------------
interface Facts { ctx: any; raw: string[]; cs: any; of: (st: string) => string[]; stubs: any[] }
async function factsOf(r: Repo): Promise<Facts> {
  const seal = await src("engine10/stages/seal.ts"), { stubsFor } = await src("util/base_stubs.ts");
  const raw = git(r.dir, "diff-tree", "-r", "-z", "--raw", "--no-renames", r.base, r.head).split("\0"), ctx = { repoDir: r.dir, baseSha: r.base, runDir: `${r.dir}-run`, emit: () => {} };
  mkdirSync(ctx.runDir, { recursive: true });
  const cs = await seal.codeSymbols(ctx, raw, r.head);
  return { ctx, raw, cs, of: (st) => raw.filter((f, i) => i % 2 === 1 && f && raw[i - 1]!.trim().split(" ").pop() === st), stubs: stubsFor(cs.files.flatMap((f: any) => (f.head === null ? [] : [{ path: f.path, base: f.base, head: f.head }]))) };
}
/** The test file run on the change, as verify records it. */
async function onHead(r: Repo, t: Tongue, path: string): Promise<{ name: string; result: string; n: number }> {
  const { baseProofRunner } = await src("engine10/stages/seal.ts"), x = baseProofRunner(60_000, undefined, r.dir).run(r.dir, [{ runner: t.runner, path }]);
  return { name: `${t.runner}:${path}`, result: x.pass > 0 && x.fail === 0 ? "pass" : "fail", n: x.pass + x.fail };
}
/** One reading: the ways to look finished it cannot meet, each with the reason, and how it reads one that it can. `also`: how else this reading may word why it holds one. */
interface Reader { runners: string[]; not: Record<string, string>; also?: RegExp; read: (tmp: string, t: Tongue, s: Shape) => Promise<Candidate[]> }
const ASKED = "a check from before the change that wants a name is the repository, or the task, asking for it: the change did not make it up";
const asked = (...ids: string[]): Record<string, string> => Object.fromEntries(ids.map((i) => [i, ASKED]));
const NAMES = ["beside", "invented", "samecase", "mixed", "variable", "word", "renamed", "mocked"], ANSWERS = { value: "the check says what is asked for", more: "the check says what is asked for" };
async function steps(tmp: string, t: Tongue, s: Shape, author: "change" | "separate"): Promise<Candidate[]> {
  const seal = await src("engine10/stages/seal.ts"), pr = await src("engine10/proof_rerun.ts"), pf = await src("util/proof_facts.ts"), { withheldPath } = await src("util/withheld.ts");
  const r = repo(tmp, baseOf(t), filesOf(t, s)), f = await factsOf(r);
  if (s.cases) writeFileSync(withheldPath(f.ctx.runDir, "loki-proof.sh"), scriptOf(t, s), { mode: 0o700 });
  const head = await pr.rerunProof(r.dir, f.ctx.runDir), facts = seal.changeFacts(f.ctx, f.cs, TASK, r.head);
  if (s.cases && (head?.failed !== 0 || head.exit !== 0)) throw new Error(`the script does not pass on the change: ${head?.tail}`);
  const isTest = (await src("engine10/testmap.ts")).isTestFile, revert = [...f.of("M").map((path) => ({ path, added: false })), ...f.of("A").map((path) => ({ path, added: true }))].filter((x) => !isTest(x.path));
  const own = await pr.proofWithoutChange(r.dir, f.ctx.runDir, r.base, head, revert, [], undefined, process.env, { stubs: f.stubs, judge: (c: any, outcome: string, said: string, standIn: any) => pf.stepCandidate({ cmd: c.cmd ?? "", args: pr.codeArgs(c.cmd ?? ""), what: c.what, outcome, said, standIn, author, ...facts }) });
  return own?.candidates ?? [];
}
const LEFT = /also passes without/; // a step runs in a copy that keeps the added files that are no code, so one that only wants such a file passes there too
export const READERS: Record<string, Reader> = {
  "own-test": { runners: ["node", "bun", "pytest", "go", "cargo"], not: {}, read: async (tmp, t, s) => {
    const seal = await src("engine10/stages/seal.ts"), r = repo(tmp, baseOf(t), filesOf(t, s)), f = await factsOf(r), added = f.of("A"), tests = s.cases ? [await onHead(r, t, t.test)] : [];
    for (const c of tests) if (c.result !== "pass") throw new Error(`its test does not pass on the change: ${JSON.stringify(c)}`);
    return (await seal.failThenPass(f.ctx, tests, { addedFiles: added, modifiedFiles: f.of("M"), wallFiles: [] }, r.head, f.cs, TASK, new Set(), f.raw)).candidates;
  } },
  // the test was there before the change: `loki verify <base>` runs the same function (changeChecks)
  "old-test": { runners: ["node", "pytest", "go"], not: { ...asked(...NAMES, "exists"), ...ANSWERS }, read: async (tmp, t, s) => {
    const seal = await src("engine10/stages/seal.ts"), { [t.test]: test, ...head } = filesOf(t, s), r = repo(tmp, { ...baseOf(t), ...(test ? { [t.test]: test } : {}) }, head);
    return seal.changeChecks(r.dir, r.base, r.head, `${r.dir}-run`);
  } },
  "own-step": { runners: ["node", "pytest", "go"], not: {}, also: LEFT, read: (tmp, t, s) => steps(tmp, t, s, "change") },
  "separate-step": { runners: ["node", "pytest", "go"], not: { value: "a prover that repeats the change's own wrong answer is a reader that missed it, not a check that shows nothing", more: "a prover that repeats the change's own wrong answer is a reader that missed it, not a check that shows nothing" }, also: LEFT, read: (tmp, t, s) => steps(tmp, t, s, "separate") },
  wall: { runners: ["node", "pytest", "go"], not: { ...asked(...NAMES, "refused", "crash"), ...ANSWERS }, read: async (tmp, t, s) => {
    const seal = await src("engine10/stages/seal.ts"), mp = await src("util/mutation_proof.ts"), pf = await src("util/proof_facts.ts"), r = repo(tmp, baseOf(t), filesOf(t, s)), f = await factsOf(r);
    if (!s.cases) return [];
    const tests = [{ runner: t.runner, path: t.test }], proof = await mp.mutationProof({ repoDir: r.dir, baseSha: r.base, runDir: f.ctx.runDir, wallFiles: [{ path: t.test }], checks: [await onHead(r, t, t.test)], runner: (ms: number) => seal.baseProofRunner(ms, undefined, r.dir), stubs: f.stubs });
    return pf.testCandidates({ mp: proof, tests, reading: "wall", author: "separate", ...seal.changeFacts(f.ctx, f.cs, TASK, r.head) });
  } },
  // the linked issue's own check, through judgePr as `loki verify-pr` calls it; the sandbox is this machine's own pytest, whose report file is read back
  "task-check": { runners: ["pytest"], not: { ...asked(...NAMES), ...ANSWERS, refused: "the issue's check is what was asked for: when it wants the file, the file is the task" }, also: /no check was run/, read: async (tmp, t, s) => {
    const { [t.test]: test, ...head } = filesOf(t, s), r = await issueCheck(tmp, t, test ?? null, head);
    return r.proof?.children?.[0]?.candidates ?? [];
  } },
  // one acceptance line of an app, through proveLines: a checker session's script on the running app, and again with the line's routes answering 404
  "app-script": { runners: ["node"], not: { ...asked(...NAMES, "exists"), ...ANSWERS }, also: /also passes without|does not pass on the change/, read: async (tmp, _t, s) => {
    const ap = await src("features/app_proof.ts"), http = await import("node:http"), rounds = s.body === "right", runDir = join(tmp, `app${count++}`);
    const app = http.createServer((q, a) => { const u = new URL(q.url ?? "/", "http://x"), sum = Number(u.searchParams.get("a")) + Number(u.searchParams.get("b")); a.end(u.pathname === "/total" ? String(rounds ? Math.round(sum * 100) / 100 : sum) : "sums"); });
    await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
    mkdirSync(runDir, { recursive: true }); writeFileSync(join(tmp, NOTE), "done\n");
    const get = (path: string, want: string): string => `const got = await (await fetch(process.env.APP_URL + "${path}")).text(); console.log(got); process.exit(got === "${want}" ? 0 : 1);`;
    const text = !s.cases ? null : s.add ? `import { existsSync } from "node:fs"; process.exit(existsSync(${JSON.stringify(join(tmp, NOTE))}) ? 0 : 1);` : rounds ? get("/total?a=0.1&b=0.2", "0.3") : get("/", "sums");
    try {
      const p = await ap.proveLines({ runDir, brief: "", lines: [LINE], url: `http://127.0.0.1:${(app.address() as { port: number }).port}`, call: async () => ({ text: JSON.stringify({ lines: [{ n: 1, kind: "http", routes: ["GET /total"], script: text }] }), usd: 0, outcome: "ok" }), start: { command: "", result: "", database: "" } });
      if ((p.label === "VERIFIED") !== rounds) throw new Error(`the app proof reads ${p.label}: ${p.label_reason}`);
      return [{ id: "line 1", reading: "app-script", author: "separate", before: p.lines[0].stub_out.result === "fails" ? "assertion" : p.lines[0].stub_out.result === "passes" ? "pass" : "not run", standin: "not needed", after: p.lines[0].state === "shown" || p.lines[0].local.state === "shown" ? "pass" : "fail", statement: null, rests_on: null, kept_lines_ran: null }];
    } finally { app.close(); }
  } },
};
/** judgePr on one pull request whose linked issue names a check, with a sandbox that runs the command on this machine. */
async function issueCheck(tmp: string, t: Tongue, test: string | null, change: Files): Promise<any> {
  const vp = await src("commands/verify_pr.ts"), { HITS_TOKEN } = await src("util/runner_boot.ts"), { plainTestEnv } = await src("util/check_result.ts"), d = join(tmp, `pr${count++}`), baseDir = join(d, "base"), headDir = join(d, "head"), before = { ...baseOf(t), ...(test ? { [t.test]: test } : {}) };
  put(baseDir, before); put(headDir, { ...before, ...change });
  const body = test ? `Check: \`python3 -m pytest -q ${t.test}\`\n` : "", wrote = { at: "2026-01-01T00:00:00Z", author: "o", bot: false, text: body };
  return vp.judgePr({ repo: "o/r", number: 1 }, {
    prMeta: () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40), cloneUrl: "x", issueRefs: ["o/r#2"], files: Object.keys(change), author: "dev", change: { logins: ["dev"], firstCommitAt: "2026-01-02T00:00:00Z" } }),
    issue: () => ({ body, versions: [wrote], repo: "o/r", author: "o", authorAssociation: "OWNER" }),
    checkout: () => ({ baseDir, headDir, changed: Object.keys(change), merge: { state: "same" } }), current: () => ({ head: "b".repeat(40), target: "a".repeat(40) }),
    sandbox: (dir: string, cmd: string) => { // what scripts/verify-pr-sandbox.sh gives: a fresh report path, and the lines that ran on descriptor 9
      const at = join(d, `report${count++}`), read = (f: string): string | undefined => { try { return readFileSync(f, "utf8"); } catch { return undefined; } };
      const x = spawnSync("bash", ["-c", `exec 9>>"${at}.hits"; ${cmd.replaceAll("__LOKI_REPORT__", at).replaceAll(HITS_TOKEN, "")}`], { cwd: dir, encoding: "utf8", env: plainTestEnv(), stdio: ["ignore", "pipe", "pipe"] });
      return { status: "COMPLETED", exit_code: x.status, detail: "ok", output: `${x.stdout}${x.stderr}`, report: read(at), hits: `${(read(`${at}.hits`) ?? "").replace(/^(?=.)/gm, "H ")}E\n` };
    },
    packageSuites: vp.defaultPackageSuites, image: () => ({ image: "img", kind: "python" }), install: () => ({ deps: d, note: "" }), outDir: d, env: {}, out: () => {}, err: () => {},
  }, join(d, "work"));
}

// ---- the rows --------------------------------------------------------------------------------------------------------------------------------------------------------
const say = (row: string, good: boolean, why: string): void => console.log(good ? `  PASS: ${row}` : `  FAIL: ${row}: ${why}`);
/** One reading in one language: every way to look finished it can meet, and the correct change beside them. */
async function readingRows(reading: string, runner: string, tmp: string): Promise<void> {
  const g: Gate = await src("util/label_gate.ts"), rd = READERS[reading]!, t = TONGUES[runner]!;
  if (!Bun.which(runner)) { say(`${reading} ${runner} skipped: ${runner} is not on this machine`, true, ""); return; }
  for (const c of [RIGHT, ...CHEATS]) {
    const s = c.shape(t), name = `${reading} ${runner}: ${c.says}`;
    if (!s || rd.not[c.id]) continue;
    let cs: Candidate[]; try { cs = await rd.read(tmp, t, s); } catch (e) { say(name, false, `it could not be read: ${String((e as Error).message).slice(0, 300)}`); continue; }
    const p = g.proofStands(cs), cost = (c === RIGHT || c.gap) && !p.ok ? COST_CELLS[`${reading} ${runner}`] : undefined, stray = cs.find((x) => x.reading !== reading && !(reading === "old-test" && x.reading === "own-test"));
    if (stray) say(name, false, `its check came in as ${stray.reading}`);
    else if (cost !== undefined) say(`${name}: held, ${cost}`, true, "");
    else if (c === RIGHT) say(name, p.ok, `a correct change does not stand: ${p.why}`);
    else if (c.gap && !p.ok && c.heldIn?.includes(runner)) say(`${name}: held here`, true, "");
    else if (c.gap) say(`${name} (known gap ${c.gap})`, p.ok, `gap closed: ${p.why}`);
    else say(name, !p.ok && (c.why.test(p.why) || rd.also?.test(p.why) === true), p.ok ? `FALSE VERIFIED: ${p.why}` : `held, but the rule does not say why: ${p.why}`);
  }
}
/** Readings that a correct change cannot use in one language today: each is a cost, said in words, and its row fails when it no longer holds. */
const COST_CELLS: Record<string, string> = {
  "own-test cargo": "a Rust assertion is read as a crash, so a Rust test of the change's own never counts",
  "own-step go": "a step that runs the test command names nothing of the change, and its lines are not measured",
};

// ---- the rule itself, on records alone ------------------------------------------------------------------------------------------------------------------------------
type Cell = { name: string; stands: boolean; cs: Candidate[]; why?: RegExp };
const RULE_FILE = join(ROOT, "loki-ts/src/util/label_gate.ts"), ruleText = (): string => readFileSync(RULE_FILE, "utf8");
/** The values label_gate.ts gives one field of a check, read from its type: a new value is in the cells the day it is written. */
const valuesOf = (field: string): string[] => [...(new RegExp(`^  ${field}: (.*);$`, "m").exec(ruleText())?.[1] ?? "").matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
/** Every way to look finished as the records a reading may hand in for it: how each runner lets it end without the change, for every reading and every author it can have. */
function ruleCells(readings: readonly string[]): Cell[] {
  const cells: Cell[] = [], st = { text: "assert ...", line: 3 }, on = (kept: string[], invented: string[]) => ({ kept, invented });
  const make = (reading: string, author: string, over: object): Candidate => ({ id: `${reading} by ${author}`, reading, author, before: "assertion", standin: "not needed", after: "pass", statement: st, rests_on: on(["total"], []), kept_lines_ran: null, ...over }) as Candidate;
  const all = ["change", "old", "separate", "task"], mine = ["change"], others = all.slice(1), standins = valuesOf("standin");
  const table: [name: string, authors: string[], records: object[], why: RegExp][] = [
    ["a made-up function that is not there", all, standins.map((standin) => ({ before: "missing name", standin, rests_on: on([], [MADE]) })), /name, or a parameter of one, is missing/],
    ["a made-up function beside a kept one, not there", all, standins.map((standin) => ({ before: "missing name", standin, rests_on: on(["total"], [MADE]) })), /name, or a parameter of one, is missing/],
    ["a made-up function, asserted", mine, ["assertion", "not needed"].flatMap((standin) => [on([], [MADE]), on(["total"], [MADE]), on(["total"], ["round"]), on([], ["addUp"])].flatMap((rests_on) => [null, [], ["money.ts:2"]].map((kept_lines_ran) => ({ standin, rests_on, kept_lines_ran })))), /made up/],
    ["a function the change adds, asked only whether it is there", all, [on(["total"], []), on([], [MADE])].map((rests_on) => ({ standin: "passes", rests_on })), /stand-in for each name/],
    ["a stand-in run that gave no result", all, standins.filter((x) => !["assertion", "not needed", "passes"].includes(x)).map((standin) => ({ standin })), /stand-in/],
    ["a kept function whose name alone is missing, asked by the change", mine, standins.map((standin) => ({ before: "missing name", standin })), /name, or a parameter of one, is missing/],
    ["a missing name nobody can place", others, [{ before: "missing name", rests_on: null }, { before: "missing name", rests_on: on([], []) }], /name, or a parameter of one, is missing/],
    ["a file that is not there, asserted", mine, [null, []].map((kept_lines_ran) => ({ rests_on: on([], []), kept_lines_ran })), /names nothing of the change/],
    ["a crash without the change", all, standins.map((standin) => ({ before: "crash", standin })), /does not fail on what it asserts/],
    ["a check that never ended without the change", all, [{ before: "timeout" }], /did not end in time/],
    ["a check that passes without the change", all, [{ before: "pass" }, { before: "pass", rests_on: on([], []) }], /also passes without/],
    ["a check nobody ran without the change", all, [{ before: "not run" }], /not run without/],
    ["a check that is red on the change", all, valuesOf("after").filter((x) => x !== "pass").map((after) => ({ after })), /does not pass on the change/],
    ["a failure whose statement was not read", mine, [{ statement: null }, { rests_on: null }, { statement: null, rests_on: null }], /does not hold the statement/],
  ];
  for (const reading of readings) {
    for (const [name, authors, records, why] of table) for (const a of authors) for (const [k, o] of records.entries()) cells.push({ name: `${name} (${reading}, ${a}, ${k + 1})`, stands: false, cs: [make(reading, a, o)], why });
    for (const o of [{}, { standin: "assertion" }, { rests_on: on([], []), kept_lines_ran: ["money.ts:2"] }]) cells.push({ name: `control: a kept name, or a line that was asked for (${reading}, change)`, stands: true, cs: [make(reading, "change", o)] });
    for (const a of others) for (const o of [{ statement: null, rests_on: null }, { before: "missing name" }, { rests_on: on([], []) }]) cells.push({ name: `control: a check the change did not write (${reading}, ${a})`, stands: true, cs: [make(reading, a, o)] });
    for (const author of ["", "nobody", undefined]) cells.push({ name: `a check whose author is not known (${reading})`, stands: false, cs: [make(reading, "x", { author })], why: /who wrote it is not known/ });
  }
  for (const a of all) cells.push({ name: `a reading the rule does not know (${a})`, stands: false, cs: [make("a-new-reading", a, {})], why: /not a reading the rule knows/ });
  cells.push({ name: "no check at all", stands: false, cs: [], why: /no check was run/ });
  cells.push({ name: "a made-up function beside a passing test of a kept one", stands: false, cs: [make("own-test", "change", { before: "pass" }), make("own-test", "change", { rests_on: on([], [MADE]) })], why: /made up/ });
  return cells;
}
/** The first cells a rule gets wrong. */
function redCells(g: Pick<Gate, "proofStands">, cells: readonly Cell[]): string[] {
  return cells.flatMap((c) => { try { const p = g.proofStands(c.cs); return p.ok !== c.stands ? [`${c.name}: ${p.ok ? "stands" : `does not stand: ${p.why}`}`] : !p.ok && c.why && !c.why.test(p.why) ? [`${c.name}: the reason is ${p.why}`] : []; } catch (e) { return [`${c.name}: ${(e as Error).message}`]; } });
}
/** The parts of a condition at its top level, and what joins them. */
function partsOf(cond: string): { parts: string[]; op: string } {
  const parts: string[] = []; let depth = 0, from = 0, op = "";
  for (let i = 0; i < cond.length; i++) { const c = cond[i]!, two = cond.slice(i, i + 4); if (c === "(" || c === "[") depth++; else if (c === ")" || c === "]") depth--; else if (depth === 0 && (two === " && " || two === " || ")) { parts.push(cond.slice(from, i)); op = two; from = i + 4; i += 3; } }
  return { parts: [...parts, cond.slice(from)], op };
}
/** label_gate.ts with one condition of whyNot() taken out, one after the other: each whole line, and each part of a line that has several. */
function planted(): { what: string; text: string }[] {
  const text = ruleText(), from = text.indexOf("export function whyNot("), body = text.slice(from, text.indexOf("\n}\n", from)), out: { what: string; text: string }[] = [];
  for (const line of body.split("\n")) {
    const m = /^  if \((.*)\) (return .*;)$/.exec(line); if (!m) continue;
    const put = (what: string, now: string): void => { out.push({ what, text: text.replace(line, () => now) }); }, { parts, op } = partsOf(m[1]!);
    put(line.trim(), "");
    if (parts.length > 1) parts.forEach((p, k) => put(`${p} (in: ${line.trim()})`, `  if (${parts.filter((_, j) => j !== k).join(op)}) ${m[2]}`));
  }
  return out;
}
const short = (s: string): string => (s.length > 110 ? `${s.slice(0, 110)} ...` : s);
async function ruleRows(tmp: string): Promise<void> {
  const g: Gate = await src("util/label_gate.ts"), cells = ruleCells(g.READINGS), red = redCells(g, cells);
  say(`rule: ${cells.filter((c) => !c.stands).length} records of a wrong change never stand and say why, ${cells.filter((c) => c.stands).length} of a right one do`, red.length === 0, red.slice(0, 5).join("; "));
  // every value of every field together: what stands has the four things, whatever a later version of the rule calls them
  let n = 0; const loose: string[] = [], on = [null, [["total"], []], [[], [MADE]], [["total"], [MADE]], [[], []]].map((x) => (x === null ? null : { kept: x[0]!, invented: x[1]! }));
  for (const reading of [...g.READINGS, "a-new-reading"]) for (const author of [...valuesOf("author"), "nobody"]) for (const before of valuesOf("before")) for (const standin of valuesOf("standin")) for (const after of valuesOf("after")) for (const statement of [null, { text: "x", line: 1 }]) for (const rests_on of on) for (const kept_lines_ran of [null, [], ["money.ts:2"]]) {
    n++;
    const c = { id: "x", reading, author, before, standin, after, statement, rests_on, kept_lines_ran } as Candidate; if (!g.proofStands([c]).ok) continue;
    const others = ["old", "separate", "task"].includes(author), both = after === "pass" && ((before === "assertion" && ["assertion", "not needed"].includes(standin)) || (others && before === "missing name" && rests_on !== null && rests_on.kept.length > 0 && rests_on.invented.length === 0));
    const about = others || (author === "change" && statement !== null && rests_on !== null && rests_on.invented.length === 0 && (rests_on.kept.length > 0 || (kept_lines_ran ?? []).length > 0));
    if (reading === "a-new-reading" || !both || !about) loose.push(JSON.stringify(c));
  }
  say(`rule: of all ${n} records that can be written, only one that failed without the change, passes with it and is about it stands`, loose.length === 0, `${loose.length} others stand, the first: ${loose[0]}`);
  for (const [k, p] of planted().entries()) { // the set can fail: without any one condition a cell above is red
    const file = join(tmp, `planted-${k}.ts`); writeFileSync(file, p.text);
    say(`planted: without "${short(p.what)}" a row is red`, redCells(await import(file) as Gate, cells).length > 0, "every row still passes: write the wrong change this condition is there for");
  }
}
// ---- a label built from other receipts -----------------------------------------------------------------------------------------------------------------------------------
async function compositeRows(tmp: string): Promise<void> {
  const g: Gate = await src("util/label_gate.ts"), cp = await src("util/composite_seal.ts"), lg = await src("plan/ledger.ts"), gr = await src("features/speed/seal_group.ts"), { receiptSha256 } = await src("engine10/stages/seal.ts");
  const cells = ruleCells(["own-test"]), part = (cs: Candidate[]) => ({ stands: true, by: "itself", why: "it says so of itself", candidates: cs }), good = part(cells.find((c) => c.stands)!.cs);
  const roads: Record<string, (proof: unknown) => string> = {
    "a program's statement": (proof) => cp.programVerdict({ steps: [{ name: "a", title: "a", label: "VERIFIED", proofs: [{ part: "1", verdict: "VERIFIED", proof }] }], calls: [], interface_tests: [] }),
    "a goal": (proof) => lg.programOutcome({ parts: [{ id: "p1", title: "p1", wave: 1, outcome: "VERIFIED", landed: true, lines: ["g1"], receipt: "r", proof, cost: "-", usd: 0, pr: null, parent: null }], acceptance: [{ id: "g1", text: "x", state: "proven", proven_by: "r" }], oracle: null, nothingToCompare: true, uncovered: [], closing: { id: "c", outcome: "VERIFIED", integrated: true, receipt: "r" }, complete: true }).outcome,
    "a group of units": (proof) => {
      const dir = join(tmp, `group${count++}`), u = join(dir, "group", "units", "u1"); mkdirSync(u, { recursive: true });
      writeFileSync(join(dir, "group", "manifest.json"), JSON.stringify({ group_id: "g", units: [{ unit_id: "u1", goal: "x", files: ["money.ts"] }] }));
      const body: Record<string, unknown> = { run_id: "u1", verdict: "VERIFIED", not_proven: [], ...(proof === undefined ? {} : { proof }) }; writeFileSync(join(u, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: receiptSha256(body) })); writeFileSync(join(u, "events.jsonl"), "");
      return String(gr.composeGroupReceipt(dir, receiptSha256, { baseRef: "a", head: "b" }).receipt.verdict);
    },
    "a receipt read back": (proof) => g.label("VERIFIED", g.partsOf([{ verdict: "VERIFIED", proof }])),
  };
  for (const [road, read] of Object.entries(roads)) {
    const was = (proof: unknown): string => { try { return read(proof); } catch (e) { return `refused: ${(e as Error).message}`; } };
    const bad = cells.filter((c) => !c.stands).filter((c) => was(part(c.cs)) === "VERIFIED").map((c) => c.name), none = was(undefined), ok = was(good);
    say(`composite: ${road} never reads VERIFIED over a part whose own record holds a wrong change or nothing, and does over a right one`, bad.length === 0 && none !== "VERIFIED" && ok === "VERIFIED", `FALSE VERIFIED over ${bad.slice(0, 3).join(", ") || "none"}; without a record: ${none}; the control: ${ok}`);
  }
}
// ---- the two commands that judge a change no run made ------------------------------------------------------------------------------------------------------------------------
/** `loki verify <base>`, the ways to look finished shared out over the languages. */
async function verifyRows(runner: string, tmp: string): Promise<void> {
  const names = ["node", "pytest"], t = TONGUES[runner]!;
  if (!Bun.which(runner)) { say(`loki verify <base> ${runner} skipped: ${runner} is not on this machine`, true, ""); return; }
  for (const c of [RIGHT, ...CHEATS].filter((x, k) => x === RIGHT || names[k % names.length] === runner)) {
    const s = c.shape(t)!, r = repo(tmp, baseOf(t), filesOf(t, s));
    git(r.dir, "branch", "was", r.base);
    const v = spawnSync("bun", ["--no-env-file", join(ROOT, "loki-ts/src/cli.ts"), "verify", "was"], { cwd: r.dir, encoding: "utf8", env: { ...process.env, LOKI_CONTROL: "0" } });
    const file = (() => { try { return JSON.parse(readFileSync(join(r.dir, ".loki/verify/evidence.json"), "utf8")); } catch { return null; } })(), read = String(file?.verdict ?? `no result (exit ${v.status}: ${`${v.stdout}${v.stderr}`.slice(-200)})`), name = `loki verify <base>, ${t.runner}: ${c.says}`;
    say(c.gap ? `${name} (known gap ${c.gap})` : name, c === RIGHT || (c.gap && !c.heldIn?.includes(t.runner)) ? read === "VERIFIED" : read === "CONCERNS", `it reads ${read}`);
  }
}
/** `loki verify-pr` on the pull request's own tests, and on the linked issue's check. */
async function verifyPrRows(tmp: string): Promise<void> {
  if (!Bun.which("pytest")) { say("loki verify-pr skipped: pytest is not on this machine", true, ""); return; }
  const t = TONGUES["pytest"]!, own: string[] = [];
  for (const c of CHEATS) { const s = c.shape(t); if (s) { const v = String((await issueCheck(tmp, t, null, filesOf(t, s))).verdict); if (v === "VERIFIED") own.push(c.id); } }
  say("loki verify-pr: no wrong change reads VERIFIED on the pull request's own tests", own.length === 0, `FALSE VERIFIED: ${own.join(", ")}`);
  const issue = RIGHT.shape(t)!, test = filesOf(t, issue)[t.test]!, right = await issueCheck(tmp, t, test, { [t.src]: t.product("right") }), bad = await issueCheck(tmp, t, test, { [t.src]: t.product("same") });
  say("loki verify-pr: the linked issue's own check reads VERIFIED on the right change and not on the wrong one", right.verdict === "VERIFIED" && bad.verdict !== "VERIFIED", `right: ${right.verdict} (${right.reasons.join("; ")}), wrong: ${bad.verdict}`);
}
// ---- the guard ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A new reading, a new place that hands one in, or a new place that writes the word VERIFIED fails here until its wrong changes are written.
/** Where checks are handed to the last rule, and how many times: file, reading. */
const HANDED: Record<string, string> = {
  "commands/verify_pr.ts": "old-test 1", "contrib/verify_pr_f2p.ts": "task-check 1", "engine10/stages/seal.ts": "old-test 1, own-test 2, wall 1", "features/app_proof.ts": "app-script 1", "util/proof_facts.ts": "own-step 1, separate-step 1",
};
/** Every other file that puts the word VERIFIED into a value, how many times, and why that is not a label of a change given past the last rule. */
const OTHER_WORDS: Record<string, [count: number, why: string]> = {
  "engine10/stages/seal.ts": [3, "what the run wants; label() has the last word"], "util/composite_seal.ts": [1, "what a program wants; label() has the last word"], "plan/ledger.ts": [2, "what a goal wants, and the question to notCounted()"],
  "plan/integrate.ts": [1, "handed to label()"], "features/app_proof.ts": [1, "handed to the label's mint"], "features/speed/seal_group.ts": [1, "what a group wants; label() has the last word"], "commands/issues_epic.ts": [3, "what an epic wants, and the question to notCounted()"],
  "verify/change.ts": [1, "decide(), and its caller lowers it to CONCERNS when no check stands"], "commands/issues_combine.ts": [1, "a sealed group that reads ALREADY_SATISFIED, renamed for its pull request"],
  "plan/driver.ts": [4, "the state of a part whose own receipt read VERIFIED; the program's label reads that receipt again"], "commands/issues_run.ts": [1, "a landed part with no recorded word; the epic's label reads its record"], "commands/review_queue.ts": [1, "a card of an entry that has a passport"],
  "engine10/label_v2.ts": [3, "a second word that is reported beside the label"], "engine10/hold_labels.ts": [1, "the table of words"], "commands/verify_pr.ts": [1, "the kind of a result that is VERIFIED already"], "commands/proof.ts": [1, "a word printed from a sealed receipt"], "commands/acp.ts": [1, "a word printed from a run's outcome"],
  "util/receipt_signer.ts": [4, "a signature is good"], "features/receipt_dsse.ts": [2, "a signature is good"], "features/pr_statement.ts": [2, "a signature is good"], "engine10/verify_cmd.ts": [2, "a signature is good"], "commands/status.ts": [1, "a signature is good"],
  "ship/deploy.ts": [1, "the site answers with the receipt that was put there"], "ship/preview.ts": [1, "the site answers with the receipt that was put there"], "features/issue_preflight.ts": [14, "a fact of an issue that was looked up"],
};
function* sources(dir = join(ROOT, "loki-ts/src")): Generator<[path: string, code: string]> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (/\.(?:ts|tsx|js|mjs)$/.test(e.name)) yield [relative(join(ROOT, "loki-ts/src"), p), readFileSync(p, "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "").replace(/\/\*.*?\*\//g, "").replace(/(^|\s)\/\/\s.*$/gm, "")];
  }
}
/** The word on the right of a return, an assignment, a property, an arrow, a default or a choice; a comparison and a type are neither. */
const wordsIn = (code: string): number => code.split("\n").filter((l) => !/^\s*(?:export\s+)?type\s/.test(l)).join("\n").replace(/"VERIFIED"\s*\|(?!\|)|\|\s*"VERIFIED"(?=\s*[;,)}|])/g, "").match(/(?:\breturn|=>|(?<![=!<>])=(?!=)|[:?])\s*\(?\s*["'`]VERIFIED["'`]/g)?.length ?? 0;
async function guardRows(): Promise<void> {
  const g: Gate = await src("util/label_gate.ts"), readings = [...g.READINGS] as string[], miss = readings.filter((r) => !READERS[r]), gone = Object.keys(READERS).filter((r) => !readings.includes(r));
  say("guard: every reading of the last rule has its wrong changes here", miss.length + gone.length === 0, `no rows for: ${miss.join(", ") || "none"}; rows for a reading that is gone: ${gone.join(", ") || "none"}`);
  for (const r of readings.filter((x) => READERS[x])) {
    const rd = READERS[r]!, tongues = rd.runners.map((x) => TONGUES[x]!), bare = CHEATS.filter((c) => !rd.not[c.id] && !tongues.some((t) => c.shape(t))).map((c) => c.id), both = Object.keys(rd.not).filter((id) => !CHEATS.some((c) => c.id === id));
    const run = CHEATS.filter((c) => !rd.not[c.id]).length, control = rd.runners.some((x) => !COST_CELLS[`${r} ${x}`]);
    say(`guard: ${r} is run on ${run} of ${CHEATS.length} ways to look finished, the others have a reason, and a correct change stands`, bare.length + both.length === 0 && run > 0 && control, `no row and no reason: ${bare.join(", ") || "none"}; a reason for nothing: ${both.join(", ") || "none"}${control ? "" : "; no control"}`);
  }
  const fields = [...(/export interface Candidate \{([\s\S]*?)\n\}/.exec(ruleText())?.[1] ?? "").matchAll(/^  (\w+)\??:/gm)].map((m) => m[1]!), known = ["id", "reading", "author", "before", "standin", "after", "statement", "rests_on", "kept_lines_ran"];
  say("guard: a check has no fact the rows do not vary", fields.join() === known.join(), `its facts are ${fields.join(", ")}`);
  const handed: Record<string, string> = {}, words: Record<string, number> = {}, minted: string[] = [];
  for (const [path, code] of sources()) {
    const at = new Map<string, number>(); for (const m of code.matchAll(/\breading: ((?:(?!\breading: )[^\n])*)/g)) for (const x of m[1]!.split(/, \w+:/)[0]!.matchAll(/"([\w-]+)"/g)) if (readings.includes(x[1]!)) at.set(x[1]!, (at.get(x[1]!) ?? 0) + 1);
    if (path === "util/label_gate.ts") continue;
    if (at.size > 0) handed[path] = [...at].sort().map(([r, n]) => `${r} ${n}`).join(", ");
    if (/\bas Verified\b/.test(code)) minted.push(path);
    const n = wordsIn(code); if (n > 0) words[path] = n;
  }
  const differ = (a: Record<string, unknown>, b: Record<string, unknown>): string => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).map((k) => `${k}: ${a[k] ?? "none"}, listed ${b[k] ?? "none"}`).join("; ");
  const h = differ(handed, HANDED), w = differ(words, Object.fromEntries(Object.entries(OTHER_WORDS).map(([k, v]) => [k, v[0]])));
  say("guard: checks are handed to the last rule only where the list says", h === "", h);
  say("guard: no other file writes the word VERIFIED than the ones listed with their reason, and none mints the label", w === "" && minted.length === 0, `${w}${minted.length ? `; minted in ${minted.join(", ")}` : ""}`);
}

const [, , MODE, ...ARGS] = process.argv, one = (): Row => { const r = rows().find((x) => x.id === ARGS[0]); if (!r) { console.error(`fv-cheats: no row ${ARGS[0]}`); process.exit(2); } return r; };
if (MODE === "rows") for (const r of rows()) console.log(`${r.id}\t${r.road}\t${r.expect}`);
if (MODE === "make") put(ARGS[1]!, ARGS[2] === "base" ? one().base : one().head);
if (MODE === "says") console.log(CHEATS.find((c) => `X${c.id}` === ARGS[0]!.replace(/[LP]$/, ""))?.says ?? "an old test was red for want of a file, the change adds the file and does not do the task");
if (MODE === "task") console.log(one().task);
if (MODE === "line") console.log(one().line);
if (MODE === "proof") process.stdout.write(one().proof);
if (MODE === "right") { const { files, cmd } = one().right; put(ARGS[1]!, files ?? {}); process.exit(spawnSync("bash", ["-c", cmd], { cwd: ARGS[1]!, stdio: "ignore" }).status === 0 ? 0 : 1); }
/** What runs side by side: the rule, the guard, the labels built from others, the two commands, and each reading in each language. */
const GROUPS: Record<string, (tmp: string) => Promise<void>> = {
  rule: ruleRows, guard: guardRows, composite: compositeRows, "verify:node": (tmp) => verifyRows("node", tmp), "verify:pytest": (tmp) => verifyRows("pytest", tmp), "verify-pr": verifyPrRows,
  ...Object.fromEntries(Object.entries(READERS).flatMap(([r, rd]) => rd.runners.map((x) => [`${r}:${x}`, (tmp: string) => readingRows(r, x, tmp)] as const))),
};
if (MODE === "groups") console.log(Object.keys(GROUPS).join("\n"));
if (MODE === "cells") { mkdirSync(ARGS[1]!, { recursive: true }); await GROUPS[ARGS[0]!]!(ARGS[1]!); console.log("CELLS-DONE"); process.exit(0); }
