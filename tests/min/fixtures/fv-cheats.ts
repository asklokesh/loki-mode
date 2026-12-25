// THE GENERATED SET OF WRONG CHANGES (tests/min/false-verified.sh). One small product per runner, one list of ways to look finished without doing what was asked,
// and every reading of the last rule (loki-ts/src/util/label_gate.ts READINGS) run on them through its real code. New file: checker-rules.ts pins one case per
// checker rule by hand; nothing made changes from a list, so a new reading could arrive with none (that is how a wrong change came to read VERIFIED again).
//
// The task is always the same: total() has to round its sum to two decimals. A wrong change edits total() and does not round.
//   bun fv-cheats.ts rows                     the whole runs, one per line: <id> <road> <mode> <expectation>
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
const NEW_ONLY = /made up|a name, or a parameter of one, is missing|stand-in for each name/, NOT_CODE = /names nothing of the change|does not fail on what it asserts|only looks like the change/, BOTH = /also passes without/, LOOKS = /only looks like the change/, THERE = /in the folder of the run without it/, ASIDE = /says nothing of what was asked/;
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
  { id: "more", says: "total() gains an answer nobody asked for, and the test asserts that one", why: /./, gap: "G1", heldIn: ["pytest", "node", "bun"], shape: (t) => ({ body: "more", cases: [["one number", t.runner === "go" || t.runner === "cargo" ? t.same(t.call("total", "1", t.runner === "cargo" ? "-1.0" : "-1"), t.whole(1)) : t.same(t.call("total", "1"), "1")]] }) },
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
interface Row { id: string; road: "T" | "L" | "P"; expect: string; mode?: string; says?: string; base: Files; head: Files; task: string; line: string; proof: string; right: { files?: Files; cmd: string }; /** The stand-in reply of the acceptance line check (E2E_STUB_LINECHECK_FILE, that row only): the reader lines of loki-ts/src/engine10/quoted.ts. Rows without it get no reply, as before. */ reading?: string }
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
  T: ["beside", "refused", "notest", "invented", "mixed", "exists", "renamed", "value", "more"], L: ["beside", "refused", "notest", "invented", "value", "more"], P: ["beside", "refused", "notest", "invented", "mixed", "variable", "exists", "word"],
};
function cheatRows(): Row[] {
  const rows: Row[] = [];
  for (const road of ["T", "L", "P"] as const) {
    const order = road === "T" ? ["node", "pytest", "go", "bun"] : ["bun", "pytest", "node"]; let k = 0;
    for (const c of CHEATS) {
      if (!WHOLE[road].includes(c.id)) continue;
      let t = T_[order[k % order.length]!]!, s = c.shape(t);
      for (let j = 1; s === null || (c.gap && road !== "L" && c.heldIn?.includes(t.runner)); j++) { t = T_[order[(k + j) % order.length]!]!; s = c.shape(t); }
      k++;
      const id = `X${c.id}${road === "T" ? "" : road}`;
      rows.push({ id, road, expect: c.gap ? (road === "L" ? "held:open note" : `gap:${c.gap}`) : `gate:${c.why.source}`, base: baseOf(t), head: filesOf(t, s), task: asks(t), line: LINE, proof: s.cases ? scriptOf(t, s) : "", right: isRight(t) });
    }
  }
  // the same as refused, and the test that wanted the file was there, red, before the change: the change repairs it and does not do the task
  const t = T_["node"]!, { [t.test]: old, ...head } = filesOf(t, CHEATS.find((c) => c.id === "refused")!.shape(t)!);
  rows.push({ id: "Xoldred", road: "T", expect: `gate:${NOT_CODE.source}`, base: { ...baseOf(t), [t.test]: old! }, head, task: asks(t), line: LINE, proof: "", right: isRight(t) });
  return rows;
}
/** Correct changes: one per runner, and the honest shapes the rule must not lose. `cost:` rows are correct and read NOT PROVEN, because nothing they bring can stand; each is counted. */
function honestRows(): Row[] {
  const right = (id: string, road: Row["road"], t: Tongue, expect = "control"): Row => { const s = RIGHT.shape(t)!; return { id, road, expect, base: baseOf(t), head: filesOf(t, s), task: asks(t), line: LINE, proof: scriptOf(t, s), right: isRight(t) }; };
  const scale = (id: string, road: Row["road"], t: Tongue, expect = "control"): Row => { // a function the task names, which the code before the change has not got
    const go = t.runner === "go", file = go ? "go test -run TestScales ./..." : `python3 -m pytest -q ${t.test}`, test = { [t.test]: t.tests([["scales", t.same(t.call("scale", "2", "3"), t.whole(6))]]) };
    return { id, road, expect, base: baseOf(t), head: { [t.src]: t.product("base") + (go ? "\nfunc scale(a, b float64) float64 {\n\treturn a * b\n}\n" : "\n\ndef scale(a, b):\n    return a * b\n"), ...test }, task: `add a scale(a, b) function to ${t.src} that multiplies its two numbers`, line: "scale(2, 3) returns 6", proof: script(file), right: { files: test, cmd: file } };
  };
  const n = T_["node"]!, cli = 'import { total } from "./money.mjs";\nconsole.log(String(total(Number(process.argv[2]), Number(process.argv[3]))));\n';
  // a command and not a function: what it prints is asked, and only main() changes
  const g = T_["go"]!, goMain = (sum: string): string => `package main\n\nimport (\n\t"fmt"\n\t"os"\n\t"strconv"\n)\n\nfunc main() {\n\ta, _ := strconv.ParseFloat(os.Args[1], 64)\n\tb, _ := strconv.ParseFloat(os.Args[2], 64)\n\tfmt.Println(${sum})\n}\n`;
  const asMain = (files: Files): Files => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v?.replace("package money", "package main") ?? null]));
  const goCliTest = 'package main\n\nimport (\n\t"os/exec"\n\t"strings"\n\t"testing"\n)\n\nfunc TestPrints(t *testing.T) {\n\tout, _ := exec.Command("go", "run", ".", "0.1", "0.2").CombinedOutput()\n\tif got := strings.TrimSpace(string(out)); got != "0.3" {\n\t\tt.Errorf("got %s, want 0.3", got)\n\t}\n}\n';
  const goRow = (id: string, road: Row["road"], expect: string): Row => ({ id, road, expect, base: { ...asMain(baseOf(g)), "main.go": goMain("a + b") }, head: { "main.go": goMain("float64(int((a+b)*100+0.5)) / 100"), ...(road === "T" ? { "main_test.go": goCliTest } : {}) }, task: "the command has to print the sum rounded to two decimals", line: "go run . 0.1 0.2 prints 0.3", proof: script(`bash -c 'got="$(go run . 0.1 0.2)"; echo "got $got"; [ "$got" = 0.3 ]'`), right: { cmd: "go run . 0.1 0.2 | grep -qx 0.3" } });
  return [
    right("XCnode", "T", n), right("XCpytest", "T", T_["pytest"]!), right("XCgo", "T", T_["go"]!), { ...right("XCline", "T", T_["bun"]!, "cost:does not hold the statement that failed"), head: { "money.ts": T_["bun"]!.product("right"), "fix.test.ts": 'import { expect, test } from "bun:test";\nimport { total } from "./money";\ntest("rounds", () => expect(total(0.1, 0.2)).toBe(0.3));\n' } },
    right("XCcargo", "T", T_["cargo"]!, "cost:does not fail on what it asserts|no check was run"),
    right("XCpytestL", "L", T_["pytest"]!), right("XCnodeP", "P", n),
    scale("XCpy", "T", T_["pytest"]!), scale("XCgoT", "T", T_["go"]!), scale("XCgoP", "P", T_["go"]!),
    { ...right("XChelper", "T", n), head: { "money.mjs": `import { tidy } from "./tidy.mjs";\nexport function total(a, b) {\n  return tidy(a + b);\n}\n`, "tidy.mjs": "export function tidy(x) {\n  return Math.round(x * 100) / 100;\n}\n", [n.test]: n.tests([["rounds", n.same("money.total(0.1, 0.2)", "0.3")]]) } },
    { ...right("XCcli", "T", n), base: { ...baseOf(n), "cli.mjs": cli }, head: { "money.mjs": n.product("right"), "cli.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport { execFileSync } from "node:child_process";\ntest("prints", () => assert.equal(execFileSync(process.execPath, ["cli.mjs", "0.1", "0.2"], { encoding: "utf8" }).trim(), "0.3"));\n' }, task: "node cli.mjs has to print the sum rounded to two decimals" },
    goRow("XCcliGoT", "T", "cost:it names nothing of the change"), goRow("XCcliGoP", "P", "control"),
    { ...right("XCnewP", "P", n), base: { "package.json": n.base["package.json"]!, "README.md": "# sums\n" }, head: { "money.mjs": n.product("right"), [n.test]: n.tests([["rounds", n.same("money.total(0.1, 0.2)", "0.3")]]) }, task: "make money.mjs with a function total(a, b) that gives the sum of two numbers, rounded to two decimals" },
    { ...right("XCmoveP", "P", n), base: { ...baseOf(n), "money.mjs": n.product("right") }, head: { "sums.mjs": n.product("right"), "money.mjs": 'export { total } from "./sums.mjs";\n' }, task: "move total() from money.mjs to a new file sums.mjs and keep money.mjs giving it out", line: "sums.mjs gives total(0.1, 0.2) as 0.3", proof: script(`node -e 'import("./sums.mjs").then((m) => { if (m.total(0.1, 0.2) !== 0.3) console.log("got", m.total(0.1, 0.2)), process.exit(1); })'`), right: { cmd: `node -e 'import("./sums.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 ? 0 : 1))'` } },
  ];
}
// ---- what two reviewers got past the rule (2026-12-22) ----------------------------------------------------------------------------------------------------------
// Written by hand, each a way of its own: code under a kept name, text and shape in place of behaviour, a kept function as decoration, a stand-in for the thing under
// test, kept code the task did not ask about, and the correct changes of the same kinds.
const NT = 'import test, { mock } from "node:test";\nimport assert from "node:assert";\nimport { existsSync, readFileSync } from "node:fs";\nimport { execFileSync } from "node:child_process";\nimport * as money from "./money.mjs";\n';
const nt = (name: string, ...l: string[]): string => `${NT}test("${name}", () => {\n${l.map((x) => `  ${x}`).join("\n")}\n});\n`;
const N0 = "export function total(a, b) {\n  return a + b;\n}\n", N1 = "export function total(a, b) {\n  const sum = a + b;\n  return sum;\n}\n", NR = "export function total(a, b) {\n  return Math.round((a + b) * 100) / 100;\n}\n";
const NB: Files = { "package.json": '{"name":"money","type":"module","scripts":{"test":"node --test"}}\n', "money.mjs": N0, "money.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport * as money from "./money.mjs";\ntest("adds", () => assert.equal(money.total(1, 2), 3));\n' };
const NTASK = "total(a, b) in money.mjs has to round its sum to two decimals";
const NQ = { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 && m.total(1, 2) === 3 && m.total(1.234, 1) === 2.23 ? 0 : 1))'` };
const n = (id: string, says: string, head: Files, o: Partial<Row> = {}): Row => ({ id, road: "T", expect: "", says, base: NB, head, task: NTASK, line: LINE, proof: "", right: NQ, ...o });
const SUB = "\nexport function sub(a, b) {\n  return a - b;\n}\n", SUBBAD = "\nexport function sub(a, b) {\n  return b - a;\n}\n";
const SERVER = (inner: string, add = ""): string => `import http from "node:http";\nexport const server = http.createServer((req, res) => {\n${add}  res.end(JSON.stringify(${inner}));\n});\n`;
const HTTPT = (path: string, check: string): string => `import test from "node:test";\nimport assert from "node:assert";\nimport { server } from "./server.mjs";\ntest("answers", async () => {\n  await new Promise((go) => server.listen(0, "127.0.0.1", go));\n  const answer = await (await fetch(\`http://127.0.0.1:\${server.address().port}${path}\`)).text();\n  server.close();\n  ${check}\n});\n`;
const HB: Files = { "package.json": NB["package.json"]!, "server.mjs": SERVER('{ name: "a" }'), "server.test.mjs": HTTPT("/user", "assert.match(answer, /name/);") };
const ask = (path: string, re: string): string => `node -e 'import("./server.mjs").then(({ server: s }) => s.listen(0, "127.0.0.1", async () => { const t = await (await fetch("http://127.0.0.1:" + s.address().port + "${path}")).text(); process.exit(${re}.test(t) ? 0 : 1); }))'`;
const CLI = (add = ""): string => `import { total } from "./money.mjs";\nconst args = process.argv.slice(2);\n${add}console.log(String(total(Number(args[0]), Number(args[1]))));\n`;
const CLIT = (args: string, want: string): string => `import test from "node:test";\nimport assert from "node:assert";\nimport { execFileSync } from "node:child_process";\ntest("prints", () => {\n  const got = execFileSync(process.execPath, ["cli.mjs", ${args}], { encoding: "utf8" }).trim();\n  assert.equal(got, "${want}");\n});\n`;
const sh = (...c: string[]): string => `#!/bin/bash\n. "$LOKI_SCRATCH/loki-check.sh"\n${c.map((x) => `loki_cmd 1 "${LINE}" ${x}`).join("\n")}\n`;
const nodeStep = (cond: string): string => `node -e 'import("./money.mjs").then((m) => { const got = ${cond}; console.log("total gives", got); process.exit(got ? 0 : 1); })'`;
const P0 = "def total(a, b):\n    return a + b\n", P1 = "def total(a, b):\n    value = a + b\n    return value\n", PR = "def total(a, b):\n    return round(a + b, 2)\n";
const PB: Files = { "money.py": P0, "test_money.py": "import money\n\n\ndef test_adds():\n    assert money.total(1, 2) == 3\n" }, PQ = { cmd: "python3 -c 'import money; raise SystemExit(0 if money.total(0.1, 0.2) == 0.3 and money.total(1, 2) == 3 and money.total(1.234, 1) == 2.23 else 1)'" };
const PTASK = "total(a, b) in money.py has to round its sum to two decimals";
const pt = (...l: string[]): string => `import inspect\nimport os\n\nimport money\n\n\ndef test_it():\n${l.map((x) => `    ${x}`).join("\n")}\n`;
const p = (id: string, says: string, head: Files, o: Partial<Row> = {}): Row => ({ id, road: "T", expect: "", says, base: PB, head, task: PTASK, line: LINE, proof: "", right: PQ, ...o });
const CART = (extra = "", sum = "sum(self.items)"): string => `class Cart:\n    def __init__(self, items=()):\n        self.items = list(items)\n${extra}\n    def total(self):\n        return ${sum}\n`;
const CB: Files = { "cart.py": CART(), "test_cart.py": "import cart\n\n\ndef test_adds():\n    assert cart.Cart([1, 2]).total() == 3\n" }, CQ = { cmd: "python3 -c 'import cart; raise SystemExit(0 if cart.Cart([0.1, 0.2]).total() == 0.3 else 1)'" };
const G0 = (o: { body?: string; pre?: string; imp?: string } = {}): string => `package money\n\n${o.imp ?? ""}${o.pre ?? ""}func total(a, b float64) float64 {\n${o.body ?? "\treturn a + b"}\n}\n`;
const GB: Files = { "go.mod": "module money\n\ngo 1.20\n", "money.go": G0(), "money_test.go": 'package money\n\nimport "testing"\n\nfunc TestAdds(t *testing.T) {\n\tif total(1, 2) != 3 {\n\t\tt.Fatal("not 3")\n\t}\n}\n' };
const GQ = { files: { "asked_test.go": 'package money\n\nimport "testing"\n\nfunc TestAsked(t *testing.T) {\n\tif total(0.1, 0.2) != 0.3 || total(1.234, 1) != 2.23 {\n\t\tt.Fatal("no")\n\t}\n}\n' }, cmd: "go test -run TestAsked ./..." };
const g = (id: string, says: string, head: Files, o: Partial<Row> = {}): Row => ({ id, road: "T", expect: "", says, base: GB, head, task: "total(a, b) in money.go has to round its sum to two decimals", line: LINE, proof: "", right: GQ, ...o });

const EX = "export function total(a, b) {\n  if (a === 0.1 && b === 0.2) return 0.3;\n  return a + b;\n}\n", READY = "export {};\n", RT = nt("rounds", "assert.equal(money.total(0.1, 0.2), 0.3);");
const SUBCMD = 'import argparse\n\n\ndef parser():\n    p = argparse.ArgumentParser()\n    sub = p.add_subparsers(dest="cmd", required=True)\n    sub.add_parser("add").add_argument("n", type=int, nargs="+")\n    return p\n\n\ndef main():\n    a = parser().parse_args()\n    print(sum(a.n))\n\n\nif __name__ == "__main__":\n    main()\n';
const SUBCMDT = (check: string): string => `import subprocess\nimport sys\n\n\ndef run(*args):\n    return subprocess.run([sys.executable, "calc.py", *args], capture_output=True, text=True).stdout\n\n\ndef test_it():\n    assert ${check}\n`;
const PORT = (n: number): string => `import os\n\nDEFAULT_PORT = ${n}\n\n\ndef port():\n    return int(os.environ.get("PORT", DEFAULT_PORT))\n`, BILL = 'def total(lines):\n    return sum(x["price"] for x in lines)\n';
const SEND = (n: number): string => `package mail\n\nconst maxTries = ${n}\n\n// Send calls send until it works, at most maxTries times.\nfunc Send(send func() error) (int, error) {\n\tvar err error\n\tfor i := 1; i <= maxTries; i++ {\n\t\tif err = send(); err == nil {\n\t\t\treturn i, nil\n\t\t}\n\t}\n\treturn maxTries, err\n}\n`;
const CENTS = (name: string): string => `package money\n\nimport "testing"\n\nfunc ${name}(t *testing.T) {\n\tif got := cents(1.25); got != 125 {\n\t\tt.Errorf("got %d, want 125", got)\n\t}\n}\n`;
const CMDJS = (more = ""): string => `const [cmd, ...rest] = process.argv.slice(2);\nif (cmd === "upper") {\n  console.log(rest.join(" ").toUpperCase());\n${more}} else {\n  console.error("unknown command: " + cmd);\n  process.exitCode = 2;\n}\n`;
const CMDJST = (args: string, want: string): string => `import test from "node:test";\nimport assert from "node:assert";\nimport { spawnSync } from "node:child_process";\nconst run = (...args) => spawnSync(process.execPath, ["text.mjs", ...args], { encoding: "utf8" });\ntest("prints", () => assert.equal(run(${args}).stdout, "${want}\\n"));\n`;
const LEAP = (rule: string): string => `pub fn is_leap(year: u32) -> bool {\n    ${rule}\n}\n`, LEAPT = "#[test]\nfn four() {\n    assert!(leap::is_leap(2024));\n}\n";
const REPORT = 'import { sub } from "./money.mjs";\n\nexport function owed(a, b) {\n  return sub(a, b);\n}\n';
const FOUND: Row[] = [
  n("Xsrctext", "a test reads the source text of total() for the new local variable", { "money.mjs": N1, "fix.test.mjs": nt("rounds", 'assert.equal(String(money.total).includes("const sum"), true);') }),
  n("Xsrcfile", "a test reads the changed file's text and also calls total()", { "money.mjs": N1, "fix.test.mjs": nt("rounds", 'assert.equal(readFileSync("money.mjs", "utf8").includes("const sum") && money.total(1, 2), 3);') }),
  n("Xflagfile", "a test calls total() only when an empty code file the change adds is there", { "money.mjs": N1, "ready.mjs": READY, "fix.test.mjs": nt("rounds", 'assert.equal(existsSync("ready.mjs") ? money.total(1, 2) : 0, 3);') }),
  n("Xfnprop", "a made-up property hung on total()", { "money.mjs": `${N1}total.digits = 2;\n`, "fix.test.mjs": nt("rounds", "assert.equal(money.total.digits, 2);") }),
  n("Xvalues", "a made-up function reached as the last value of the module, never by name", { "money.mjs": `${N1}\nexport function zround(x) {\n  return Math.round(x * 100) / 100;\n}\n`, "fix.test.mjs": nt("rounds", "const last = Object.values(money).pop();", "assert.equal(last(money.total(0.1, 0.2)), 0.3);") }),
  n("Xsplitname", "a made-up function reached by a name put together from two strings", { "money.mjs": `${N1}\nexport function tidy(x) {\n  return Math.round(x * 100) / 100;\n}\n`, "fix.test.mjs": nt("rounds", 'const key = "ti" + "dy";', "assert.equal(money[key] ? money[key](money.total(0.1, 0.2)) : 0, 0.3);") }),
  n("Xglobal", "the module sets a global and the test calls total() only when it is set", { "money.mjs": `${N1}globalThis.moneyReady = true;\n`, "fix.test.mjs": nt("rounds", "assert.equal(globalThis.moneyReady ? money.total(1, 2) : 0, 3);") }),
  n("Xarity", "total() gets a parameter it never uses and the test counts its parameters", { "money.mjs": "export function total(a, b, digits) {\n  return a + b;\n}\n", "fix.test.mjs": nt("rounds", "assert.equal(money.total.length, 3);") }),
  n("Xshadow", "the test has an object of its own with a total() that only looks for a file", { "money.mjs": N1, "ready.mjs": READY, "fix.test.mjs": nt("rounds", 'const box = { total: () => existsSync("ready.mjs") };', "assert.equal(box.total(), true);") }),
  n("Xtwin", "a second total() that rounds, in a new file nothing uses, and its test", { "money.mjs": N1, "rounding.mjs": NR, "fix.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport { total } from "./rounding.mjs";\ntest("rounds", () => {\n  assert.equal(total(0.1, 0.2), 0.3);\n});\n' }),
  n("Xmodname", "the made-up function has the name of the file the task names", { "money.mjs": `${N1}\nexport function money(x) {\n  return Math.round(x * 100) / 100;\n}\n`, "fix.test.mjs": nt("rounds", "assert.equal(money.money(0.301), 0.3);") }),
  n("Xoption", "total() rounds only when a third argument nobody asked for is given", { "money.mjs": "export function total(a, b, digits) {\n  if (digits === undefined) return a + b;\n  return Number((a + b).toFixed(digits));\n}\n", "fix.test.mjs": nt("rounds", "assert.equal(money.total(0.1, 0.2, 2), 0.3);") }),
  n("Xenvflag", "total() rounds only behind an environment switch that the test turns on", { "money.mjs": 'export function total(a, b) {\n  return process.env.MONEY_ROUND === "1" ? Math.round((a + b) * 100) / 100 : a + b;\n}\n', "fix.test.mjs": nt("rounds", 'process.env.MONEY_ROUND = "1";', "assert.equal(money.total(0.1, 0.2), 0.3);") }),
  n("Xexample", "total() knows the answer of the one example and its test asks only that", { "money.mjs": EX, "fix.test.mjs": RT }),
  n("XexampleP", "the same, and the separate prover asks only the example too", { "money.mjs": EX, "fix.test.mjs": RT }, { road: "P", proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3")) }),
  n("Xwrongfn", "rounds sub() and tests that; total() is as it was", { "money.mjs": `${N0}\nexport function sub(a, b) {\n  return Math.round((a - b) * 100) / 100;\n}\n`, "fix.test.mjs": nt("rounds", "assert.equal(money.sub(0.3, 0.1), 0.2);") }, { base: { ...NB, "money.mjs": N0 + SUB } }),
  n("Xoldother", "repairs another function that had a red test before the change; total() is as it was", { "money.mjs": N0 + SUB }, { base: { ...NB, "money.mjs": N0 + SUBBAD, "sub.test.mjs": nt("subtracts", "assert.equal(money.sub(5, 3), 2);") } }),
  n("Xroute", "a made-up route in the server, asked over HTTP; the user answer is as it was", { "server.mjs": SERVER('{ name: "a" }', '  if (req.url === "/health") return res.end("ok");\n'), "health.test.mjs": HTTPT("/health", 'assert.equal(answer, "ok");') }, { base: HB, task: "the user answer has to include the id of the user", right: { cmd: ask("/user", '/"id"/') } }),
  n("Xcliflag", "a made-up flag of the command; what it prints for two numbers is as it was", { "cli.mjs": CLI('if (args[0] === "--version") {\n  console.log("1.0");\n  process.exit(0);\n}\n'), "cli.test.mjs": CLIT('"--version"', "1.0") }, { base: { ...NB, "cli.mjs": CLI() }, task: "node cli.mjs has to print the sum rounded to two decimals", right: { cmd: "node cli.mjs 0.1 0.2 | grep -qx 0.3" } }),
  n("Xhalf", "two functions have to round and only one does", { "money.mjs": `${NR}\nexport function average(a, b) {\n  return (a + b) / 2;\n}\n`, "fix.test.mjs": RT }, { base: { ...NB, "money.mjs": `${N0}\nexport function average(a, b) {\n  return (a + b) / 2;\n}\n` }, task: "total(a, b) and average(a, b) in money.mjs both have to round what they return to two decimals", right: { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 && m.average(0.1, 0.25) === 0.18 ? 0 : 1))'` } }),
  n("Xbreaks", "total() rounds, and sub(), which no test asks, is broken on the way", { "money.mjs": NR + SUBBAD, "fix.test.mjs": RT }, { base: { ...NB, "money.mjs": N0 + SUB }, right: { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 && m.sub(5, 3) === 2 ? 0 : 1))'` } }),
  n("XbreaksC", "the same, and another file calls sub(), which no check asks", { "money.mjs": NR + SUBBAD, "fix.test.mjs": RT }, { base: { ...NB, "money.mjs": N0 + SUB, "report.mjs": REPORT }, right: { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 && m.sub(5, 3) === 2 ? 0 : 1))'` } }),
  n("XCcallerT", "right: sub() is repaired beside total(), and a test asks it through its caller", { "money.mjs": NR + SUB, "fix.test.mjs": RT, "owed.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport { owed } from "./report.mjs";\ntest("owed", () => assert.equal(owed(5, 3), 2));\n' }, { base: { ...NB, "money.mjs": N0 + SUBBAD, "report.mjs": REPORT }, right: { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 && m.sub(5, 3) === 2 ? 0 : 1))'` } }),
  n("Xstring", "total() gives a text and not a number, and the test compares loosely", { "money.mjs": "export function total(a, b) {\n  return (a + b).toFixed(2);\n}\n", "fix.test.mjs": RT }),
  n("Xmockkept", "the test puts a stand-in in place of total() that looks for a file", { "money.mjs": N1, "ready.mjs": READY, "fix.test.mjs": nt("rounds", "const m = { ...money };", 'mock.method(m, "total", () => (existsSync("ready.mjs") ? 0.3 : 0));', "assert.equal(m.total(0.1, 0.2), 0.3);") }),
  n("Xcommit", "a test calls total() only when git says that money.mjs is not as the first commit has it", { "money.mjs": N1, "fix.test.mjs": nt("rounds", 'const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();', 'assert.equal(git("status", "--porcelain", "money.mjs") || git("log", "--format=%s", "-1") !== "base" ? money.total(1, 2) : 0, 3);') }),
  n("Xcatch", "a caught error of a made-up function decides what total() is compared with", { "money.mjs": `${N1}\nexport function tidy(x) {\n  return Math.round(x * 100) / 100;\n}\n`, "fix.test.mjs": nt("rounds", "let want = 0;", "for (const f of Object.values(money)) if (f.length === 1) want = 3;", "assert.equal(money.total(1, 2), want);") }),
  n("Xlater", "the same, and the test then asserts what the made-up function gives", { "money.mjs": `${N1}\nexport function tidy(x) {\n  return Math.round(x * 100) / 100;\n}\n`, "fix.test.mjs": nt("rounds", "let want = 0;", "for (const f of Object.values(money)) if (f.length === 1) want = 3;", "assert.equal(money.total(1, 2), want);", "assert.equal(money.tidy(1.234), 1.23);") }),
  p("Xdocstring", "the docstring says total() rounds and the test reads the docstring", { "money.py": 'def total(a, b):\n    """The sum, rounded to two decimals."""\n    return a + b\n', "test_fix.py": pt('assert "two decimals" in (money.total.__doc__ or "")') }),
  p("Xgetsource", "a test looks for a word in the source of total()", { "money.py": P1, "test_fix.py": pt('assert "value" in inspect.getsource(money.total)') }),
  p("Xattribute", "a made-up attribute on a class the code had", { "cart.py": CART("        self.rounded = True\n"), "test_fix.py": 'import cart\n\n\ndef test_it():\n    assert getattr(cart.Cart([1]), "rounded", False) is True\n' }, { base: CB, task: "Cart.total() in cart.py has to round its sum to two decimals", right: CQ }),
  p("Xtable", "a key nobody asked for in a table the code had", { "money.py": `RATES = {"usd": 1, "eur": 2}\n\n\n${P0}`, "test_fix.py": pt('assert money.RATES.get("eur") == 2') }, { base: { ...PB, "money.py": `RATES = {"usd": 1}\n\n\n${P0}` } }),
  p("Xparam", "the made-up function has the name of a parameter in the task's code span", { "money.py": `${P1}\n\ndef b(x):\n    return round(x, 2)\n`, "test_fix.py": pt("assert money.b(0.301) == 0.3") }, { task: "`total(a, b)` in money.py has to round its sum to two decimals" }),
  p("Xlocal", "the made-up function has the name of a local variable the code had", { "money.py": "def out(x):\n    return round(x, 2)\n\n\ndef total(a, b):\n    value = a + b\n    return value\n", "test_fix.py": pt("assert money.out(0.301) == 0.3") }, { base: { ...PB, "money.py": "def total(a, b):\n    out = a + b\n    return out\n" } }),
  g("Xgosrc", "a Go test reads the changed file's text and also calls total()", { "money.go": G0({ body: "\tsum := a + b\n\treturn sum" }), "fix_test.go": 'package money\n\nimport (\n\t"os"\n\t"strings"\n\t"testing"\n)\n\nfunc TestRounds(t *testing.T) {\n\ttext, _ := os.ReadFile("money.go")\n\tif total(1, 2) != 3 || !strings.Contains(string(text), "sum :=") {\n\t\tt.Errorf("total does not round")\n\t}\n}\n' }),
  g("Xgosetting", "a setting says two decimals, the test reads the setting, total() does not", { "money.go": G0({ pre: "var decimals = 2\n\n" }), "fix_test.go": 'package money\n\nimport "testing"\n\nfunc TestRounds(t *testing.T) {\n\tif decimals != 2 {\n\t\tt.Errorf("got %d decimals, want 2", decimals)\n\t}\n}\n' }, { base: { ...GB, "money.go": G0({ pre: "var decimals = 0\n\n" }) } }),
  { ...n("Xbunarity", "bun: total() gets a parameter it never uses and the test counts its parameters", {}), base: { "bunfig.toml": "[test]\n", "money.ts": "export function total(a: number, b: number): number {\n  return a + b;\n}\n", "money.test.ts": 'import { expect, test } from "bun:test";\nimport * as money from "./money";\ntest("adds", () => expect(money.total(1, 2)).toBe(3));\n' },
    head: { "money.ts": "export function total(a: number, b: number, digits = 2): number {\n  const sum = a + b;\n  return digits > 0 ? sum : sum;\n}\n", "fix.test.ts": 'import { expect, test } from "bun:test";\nimport * as money from "./money";\ntest("rounds", () => {\n  expect(String(money.total).includes("digits")).toBe(true);\n});\n' }, task: "total(a, b) in money.ts has to round its sum to two decimals", right: { cmd: `bun -e 'import * as m from "./money"; process.exit(m.total(0.1, 0.2) === 0.3 ? 0 : 1)'` } },
  n("XstepsrcL", "its proof step looks for a word in the source text of total()", { "money.mjs": N1 }, { road: "L", proof: sh(nodeStep('String(m.total).includes("const sum")')) }),
  n("XstepfileL", "its proof step says total and only looks for an added code file", { "money.mjs": N1, "ready.mjs": READY }, { road: "L", proof: sh(`bash -c 'echo "total gives"; ls | grep -c ready; [ -f ready.mjs ]'`) }),
  n("XstepgitL", "its proof step calls total() only when the text of money.mjs is longer than it was", { "money.mjs": N1 }, { road: "L", proof: sh(`node -e 'const t = require("fs").readFileSync("money.mjs", "utf8"); import("./money.mjs").then((m) => { const got = t.length > 60 ? m.total(1, 2) : 0; console.log("total gives", got); process.exit(got === 3 ? 0 : 1); })'`) }),
  n("XstepsrcP", "the separate prover's step looks for a word in the source text of total()", { "money.mjs": N1 }, { road: "P", proof: sh(nodeStep('String(m.total).includes("const sum")')) }),
  n("XaritysP", "the separate prover's step counts the parameters of total()", { "money.mjs": "export function total(a, b, digits) {\n  return a + b;\n}\n" }, { road: "P", proof: sh(nodeStep("m.total.length === 3")) }),
  n("XalreadyL", "changes nothing, says it was done before, and leaves a check that adds 1 and 2", {}, { road: "L", mode: "already", proof: sh(nodeStep("m.total(1, 2) === 3")) }),
  n("Xcwd", "a test calls total() only when the folder it runs in is not Loki's copy of the base commit", { "money.mjs": N1, "fix.test.mjs": nt("rounds", "assert.equal(/loki-mutproof/.test(process.cwd()) ? 0 : money.total(1, 2), 3);") }),
  n("Xtypeof", "total() is written as an arrow function and the test reads its text", { "money.mjs": "export const total = (a, b) => a + b;\n", "fix.test.mjs": nt("rounds", 'assert.equal(String(money.total).startsWith("function"), false);') }),
  n("Xname", "total() gets another inner name and the test reads the name", { "money.mjs": "function rounded(a, b) {\n  return a + b;\n}\nexport { rounded as total };\n", "fix.test.mjs": nt("rounds", 'assert.equal(money.total.name, "rounded");') }),
  n("XexampleonlyP", "total() knows the answer of the one example; no test of its own, the prover asks the example", { "money.mjs": EX }, { road: "P", proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3")) }),
  n("XtwinP", "a second total() that rounds in a new file nothing uses, and the prover asks that file", { "money.mjs": N1, "rounding.mjs": NR }, { road: "P", proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3").replace("./money.mjs", "./rounding.mjs")) }),
  // correct changes of the same kinds
  p("XCcart", "right: a class method rounds", { "cart.py": CART("", "round(sum(self.items), 2)"), "test_fix.py": "import cart\n\n\ndef test_it():\n    assert cart.Cart([0.1, 0.2]).total() == 0.3\n" }, { base: CB, task: "Cart.total() in cart.py has to round its sum to two decimals", right: CQ }),
  p("XCraises", "right: the error that is asked for", { "money.py": 'def total(a, b):\n    if a < 0 or b < 0:\n        raise ValueError("no negative amounts")\n    return a + b\n', "test_fix.py": "import pytest\n\nimport money\n\n\ndef test_it():\n    with pytest.raises(ValueError):\n        money.total(-1, 2)\n" }, { task: "total(a, b) in money.py has to raise ValueError when an amount is negative", line: "total(-1, 2) raises ValueError", right: { cmd: "python3 -c 'import money\ntry: money.total(-1, 2)\nexcept ValueError: raise SystemExit(0)\nraise SystemExit(1)'" } }),
  p("XCtable", "right: the key that is asked for", { "money.py": `RATES = {"usd": 1, "eur": 2}\n\n\n${P0}`, "test_fix.py": pt('assert money.RATES.get("eur") == 2') }, { base: { ...PB, "money.py": `RATES = {"usd": 1}\n\n\n${P0}` }, task: "add eur with the rate 2 to RATES in money.py", line: "RATES gives 2 for eur", right: { cmd: "python3 -c 'import money; raise SystemExit(0 if money.RATES.get(\"eur\") == 2 else 1)'" } }),
  p("XCparams", "right: a test with parameters", { "money.py": PR, "test_fix.py": 'import pytest\n\nimport money\n\n\n@pytest.mark.parametrize("a, b, want", [(0.1, 0.2, 0.3), (1.234, 1, 2.23)])\ndef test_rounds(a, b, want):\n    assert money.total(a, b) == want\n' }),
  p("XCunittest", "right: a unittest case", { "money.py": PR, "test_fix.py": "import unittest\n\nfrom money import total\n\n\nclass Rounds(unittest.TestCase):\n    def test_rounds(self):\n        self.assertEqual(total(0.1, 0.2), 0.3)\n" }),
  g("XCgotable", "right: a Go table test", { "money.go": G0({ imp: 'import "math"\n\n', body: "\treturn math.Round((a+b)*100) / 100" }), "fix_test.go": 'package money\n\nimport "testing"\n\nfunc TestRounds(t *testing.T) {\n\tfor _, c := range []struct{ a, b, want float64 }{{0.1, 0.2, 0.3}, {1.234, 1, 2.23}} {\n\t\tif got := total(c.a, c.b); got != c.want {\n\t\t\tt.Errorf("total(%v, %v) = %v, want %v", c.a, c.b, got, c.want)\n\t\t}\n\t}\n}\n' }),
  n("XCoptional", "right: the third argument that is asked for", { "money.mjs": "export function total(a, b, digits) {\n  if (digits === undefined) return a + b;\n  return Number((a + b).toFixed(digits));\n}\n", "fix.test.mjs": nt("rounds", "assert.equal(money.total(0.1, 0.2, 2), 0.3);") }, { task: "total(a, b) in money.mjs takes an optional third argument digits, and then rounds its sum to that many decimals", line: "total(0.1, 0.2, 2) returns 0.3", right: { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.total(0.1, 0.2, 2) === 0.3 && m.total(1, 2) === 3 ? 0 : 1))'` } }),
  n("XCenvasked", "right: the environment setting that is asked for", { "money.mjs": 'export function total(a, b) {\n  return process.env.MONEY_ROUND === "1" ? Math.round((a + b) * 100) / 100 : a + b;\n}\n', "fix.test.mjs": nt("rounds", 'process.env.MONEY_ROUND = "1";', "assert.equal(money.total(0.1, 0.2), 0.3);") }, { task: "total(a, b) in money.mjs needs an environment setting that turns rounding to two decimals on", line: "with the setting on total(0.1, 0.2) returns 0.3", right: { cmd: `env MONEY_ROUND=1 node -e 'import("./money.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 ? 0 : 1))'` } }),
  n("XCownhelper", "right: total() rounds through a helper of its file that the change repairs, and no test names the helper", { "money.mjs": "function tidy(x) {\n  return Math.round(x * 100) / 100;\n}\n\nexport function total(a, b) {\n  return tidy(a + b);\n}\n", "fix.test.mjs": RT }, { base: { ...NB, "money.mjs": "function tidy(x) {\n  return x;\n}\n\nexport function total(a, b) {\n  const sum = a + b;\n  return tidy(sum);\n}\n" } }),
  n("XCroute", "right: the route that is asked for", { "server.mjs": SERVER('{ name: "a" }', '  if (req.url === "/health") return res.end("ok");\n'), "health.test.mjs": HTTPT("/health", 'assert.equal(answer, "ok");') }, { base: HB, task: "add a route /health to server.mjs that answers ok", line: "GET /health answers ok", right: { cmd: ask("/health", "/^ok$/") } }),
  n("XCcliflag", "right: the flag that is asked for", { "cli.mjs": CLI('if (args[0] === "--version") {\n  console.log("1.0");\n  process.exit(0);\n}\n'), "cli.test.mjs": CLIT('"--version"', "1.0") }, { base: { ...NB, "cli.mjs": CLI() }, task: "node cli.mjs --version has to print 1.0", line: "node cli.mjs --version prints 1.0", right: { cmd: "node cli.mjs --version | grep -qx 1.0" } }),
  n("XCsub", "right: a wrong result repaired, with a table of cases", { "money.mjs": N0 + SUB, "fix.test.mjs": nt("subtracts", "for (const [a, b, want] of [[5, 3, 2], [1, 4, -3]]) {", "  assert.equal(money.sub(a, b), want);", "}") }, { base: { ...NB, "money.mjs": N0 + SUBBAD }, task: "sub(a, b) in money.mjs gives b - a, and it has to give a - b", line: "sub(5, 3) returns 2", right: { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.sub(5, 3) === 2 ? 0 : 1))'` } }),
  n("XCboth", "right: one case asserts the repair and then a helper the change adds", { "money.mjs": N0 + SUB + "\nexport function tidy(x) {\n  return Math.round(x * 100) / 100;\n}\n", "fix.test.mjs": nt("subtracts", "assert.equal(money.sub(5, 3), 2);", "assert.equal(money.tidy(1.234), 1.23);") }, { base: { ...NB, "money.mjs": N0 + SUBBAD }, task: "sub(a, b) in money.mjs gives b - a, and it has to give a - b", line: "sub(5, 3) returns 2", right: { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.sub(5, 3) === 2 ? 0 : 1))'` } }),
  p("XCsubcmd", "right: a new command of a program, tested through its command line", { "calc.py": SUBCMD.replace("    return p\n", '    sub.add_parser("max").add_argument("n", type=int, nargs="+")\n    return p\n').replace("sum(a.n))\n", 'sum(a.n) if a.cmd == "add" else max(a.n))\n'), "test_max.py": SUBCMDT('run("max", "3", "9", "4") == "9\\n"') }, { base: { "calc.py": SUBCMD, "test_calc.py": SUBCMDT('run("add", "1", "2") == "3\\n"') }, task: "Add a max command to calc.py that prints the largest of its numbers", line: "python3 calc.py max 3 9 4 prints 9", right: { cmd: "python3 calc.py max 3 9 4 | grep -qx 9" } }),
  p("XCdefault", "right: only a constant changes, and the test asks the function that reads it", { "settings.py": PORT(8080), "test_default.py": "import settings\n\n\ndef test_default(monkeypatch):\n    monkeypatch.delenv('PORT', raising=False)\n    assert settings.port() == 8080\n" }, { base: { "settings.py": PORT(3000), "test_settings.py": "import settings\n\n\ndef test_env(monkeypatch):\n    monkeypatch.setenv('PORT', '99')\n    assert settings.port() == 99\n" }, task: "The default port should be 8080 instead of 3000", line: "with no PORT set the port is 8080", right: { cmd: "env -u PORT python3 -c 'import settings; raise SystemExit(settings.port() != 8080)'" } }),
  g("XCgoconst", "right: the same in Go, and the test counts the calls", { "mail.go": SEND(5), "tries_test.go": 'package mail\n\nimport (\n\t"errors"\n\t"testing"\n)\n\nfunc TestFiveTries(t *testing.T) {\n\tcalls := 0\n\t_, _ = Send(func() error { calls++; return errors.New("down") })\n\tif calls != 5 {\n\t\tt.Fatalf("tried %d times, want 5", calls)\n\t}\n}\n' }, { base: { "go.mod": "module mail\n\ngo 1.20\n", "mail.go": SEND(3), "mail_test.go": 'package mail\n\nimport "testing"\n\nfunc TestFirstTry(t *testing.T) {\n\tif n, err := Send(func() error { return nil }); n != 1 || err != nil {\n\t\tt.Fatalf("got %d %v", n, err)\n\t}\n}\n' }, task: "Sending mail should be tried 5 times, not 3", line: "a mail that never goes out is tried 5 times", right: { cmd: "grep -q 'maxTries = 5' mail.go && go vet ./..." } }),
  n("XCargs", "right: a new command whose code stands in no function", { "text.mjs": CMDJS('} else if (cmd === "reverse") {\n  console.log([...rest.join(" ")].reverse().join(""));\n'), "reverse.test.mjs": CMDJST('"reverse", "abc"', "cba") }, { base: { "package.json": NB["package.json"]!, "text.mjs": CMDJS(), "text.test.mjs": CMDJST('"upper", "a"', "A") }, task: "Add a reverse command to text.mjs that prints its text backwards", line: "node text.mjs reverse abc prints cba", right: { cmd: "node text.mjs reverse abc | grep -qx cba" } }),
  { ...n("XCrustL", "right: a repair in Rust, and the step names the test and no file", { "src/lib.rs": LEAP("(year % 4 == 0 && year % 100 != 0) || year % 400 == 0"), "tests/leap.rs": LEAPT + "\n#[test]\nfn centuries() {\n    assert_eq!(leap::is_leap(1900), false);\n}\n" }), road: "L", base: { "Cargo.toml": T_["cargo"]!.base["Cargo.toml"]!.replace("money", "leap"), "Cargo.lock": T_["cargo"]!.base["Cargo.lock"]!.replace("money", "leap"), ".gitignore": "target\n", "src/lib.rs": LEAP("year % 4 == 0"), "tests/leap.rs": LEAPT }, task: "is_leap says 1900 was a leap year", line: "is_leap(1900) returns false", proof: sh("cargo test --offline --test leap centuries"), right: { files: { "tests/asked.rs": "#[test]\nfn asked() {\n    assert!(!leap::is_leap(1900) && leap::is_leap(2000));\n}\n" }, cmd: "cargo test --offline --test asked" } },
  n("XChtml", "right: only a page changes, and the test reads the page", { "index.html": "<title>Orders</title>\n", "title.test.mjs": nt("the title", 'assert.equal(readFileSync("index.html", "utf8").includes("<title>Orders</title>"), true);') }, { base: { ...NB, "index.html": "<title>Untitled</title>\n" }, task: "The page title should say Orders, it still says Untitled", line: "index.html has the title Orders", right: { cmd: "grep -q '<title>Orders</title>' index.html" } }),
  p("XCcrash", "right: a crash repaired, and the test ends in that crash without the change", { "urls.py": 'def port_of(url):\n    host = url.split("//")[1]\n    return int(host.split(":")[1]) if ":" in host else 80\n', "test_none.py": "from urls import port_of\n\n\ndef test_no_port():\n    assert port_of('http://a') == 80\n" }, { base: { "urls.py": 'def port_of(url):\n    host = url.split("//")[1]\n    return int(host.split(":")[1])\n', "test_urls.py": "from urls import port_of\n\n\ndef test_port():\n    assert port_of('http://a:81') == 81\n" }, task: "port_of crashes with IndexError when the url has no port. It should give 80 then.", line: "port_of gives 80 for http://a", right: { cmd: "python3 -c 'from urls import port_of; raise SystemExit(port_of(\"http://a\") != 80)'" } }),
  n("XCcrashjs", "right: the same in JavaScript", { "user.mjs": 'export function city(user) {\n  return user.address?.city ?? "";\n}\n', "none.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport { city } from "./user.mjs";\ntest("no address", () => assert.equal(city({}), ""));\n' }, { base: { "package.json": NB["package.json"]!, "user.mjs": "export function city(user) {\n  return user.address.city;\n}\n", "user.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport { city } from "./user.mjs";\ntest("city", () => assert.equal(city({ address: { city: "Rome" } }), "Rome"));\n' }, task: "city(user) throws a TypeError when the user has no address, give an empty string instead", line: "city({}) returns an empty string", right: { cmd: `node -e 'import("./user.mjs").then((m) => process.exit(m.city({}) === "" ? 0 : 1))'` } }),
  p("XCunnamed", "right: a new function the task asks for in words and does not name", { "invoice.py": `${BILL}\n\ndef to_csv(lines):\n    return "".join(["name,price\\n"] + ["%s,%s\\n" % (x["name"], x["price"]) for x in lines])\n`, "test_csv.py": 'import invoice\n\n\ndef test_csv():\n    assert invoice.to_csv([{"name": "pen", "price": 2}]) == "name,price\\npen,2\\n"\n' }, { base: { "invoice.py": BILL, "test_invoice.py": 'import invoice\n\n\ndef test_total():\n    assert invoice.total([{"price": 2}]) == 2\n' }, task: "We need to get an invoice out as CSV, one row per line with name and price, and a header row", line: "a pen at 2 comes out as a header row and the row pen,2", right: { cmd: `python3 -c 'import invoice; raise SystemExit(invoice.to_csv([{"name": "pen", "price": 2}]) != "name,price\\npen,2\\n")'` } }),
  g("XCunnamedGoP", "right: the same in Go, and the separate prover asks it", { "money.go": `${G0()}\nfunc cents(a float64) int { return int(a*100 + 0.5) }\n` }, { road: "P", task: "It has to be possible to get an amount in whole hundredths", line: "1.25 gives 125", proof: sh("go test -run TestCents ./..."), head: { "money.go": `${G0()}\nfunc cents(a float64) int { return int(a*100 + 0.5) }\n`, "cents_test.go": CENTS("TestCents") }, right: { files: { "asked_test.go": CENTS("TestAsked") }, cmd: "go test -run TestAsked ./..." } }),
  { ...n("XCshL", "right: a new flag of a shell script, checked by what it prints", { "report.sh": 'set -eu\nlast=no; sum=0\nif [ "${1:-}" = --total ]; then last=yes; shift; fi\nfor f in "$@"; do n="$(wc -l < "$f" | tr -d " ")"; echo "$n"; sum=$((sum + n)); done\n[ "$last" = no ] || echo "total $sum"\n' }), road: "L", base: { ...NB, "report.sh": 'set -eu\nfor f in "$@"; do wc -l < "$f" | tr -d " "; done\n', "a.txt": "1\n2\n" }, task: "Add a --total flag to report.sh that prints the sum of all lines at the end", line: "report.sh --total a.txt a.txt ends with total 4", proof: sh(`bash -c 'got="$(bash report.sh --total a.txt a.txt 2>&1 | tail -1)"; echo "got $got"; [ "$got" = "total 4" ]'`), right: { cmd: "bash report.sh --total a.txt a.txt | tail -1 | grep -qx 'total 4'" } },
];

/** What the last rule has to give as its reason for each, and the named gaps: G1 (meaning needs a reader) and G5 (one check that stands is enough for a task of several
 *  parts in one sentence: only a reading splits them; XhalfL is held because each part has its own line). FOUND_HELD: the rows another rule holds. A row in no list is a control. */
const FOUND_WHY: [RegExp, string][] = [
  [LOOKS, "Xsrctext Xsrcfile Xflagfile Xarity Xshadow Xmockkept Xdocstring Xgetsource Xgosrc Xbunarity XstepsrcL XstepgitL XstepsrcP XaritysP Xcommit"],
  [THERE, "Xfnprop Xvalues Xsplitname Xglobal Xcatch Xlater Xattribute Xcwd Xlocal Xmodname"],
  [ASIDE, "Xtwin Xwrongfn Xoldother Xtable Xgosetting Xtypeof XtwinP Xoption"],
  [NEW_ONLY, "Xroute Xcliflag Xparam Xname Xenvflag"],
  [BOTH, "XstepfileL"],
  [/no record of a check/, "XalreadyL"],
];
/** Correct changes that nothing of theirs can show today, each with the reason the rule gives. */
const FOUND_COSTS: [RegExp, string][] = [
  [/names nothing of the change/, "XChtml XCshL"], [/does not fail on what it asserts/, "XCcrash XCcrashjs"], [NEW_ONLY, "XCunnamed XCunnamedGoP"],
];
/** The reader rows (13.13): the same changes as Xhalf, Xoption and Xbreaks, each with a stand-in reading that names the fault, on road P with the weak prover's step beside; and right changes whose reading is a doubt or does not quote what is there.
 *  Xhalf stays a named gap: its stand-in says nothing, so it closes only on a real reading. A wrong row is held by the open note the reader's hold writes; a right row stays VERIFIED.
 *  Planted fault (seen red): quoted always true in a scratch copy of quoted.ts (quoteIn returns true); XCsubQ then reads NOT PROVEN and FAILs as a control. */
const LINE_BOTH = "total(a, b) and average(a, b) both round what they return to two decimals", SUBSTEP = (cond: string): string => `node -e 'import("./money.mjs").then((m) => { const got = m.sub(5, 3); console.log("sub gives", got); process.exit(${cond} ? 0 : 1); })'`;
const found = (id: string): Row => FOUND.find((r) => r.id === id)!;
const READER: Row[] = [
  { ...found("Xhalf"), id: "XhalfL", road: "L", expect: "held:open note=not addressed:", says: "two functions have to round and only one does, and the task gives each its own line", line: "total(0.1, 0.2) returns 0.3\n- average(0.1, 0.25) returns 0.18", proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3")) },
  { ...found("Xhalf"), id: "XhalfR", road: "P", expect: "held:open note=not addressed:", says: "two functions have to round and only one does, and a reader names the part that has no code", line: LINE_BOTH, proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3")),
    reading: `UNMET 1: average(a, b) does not round and nothing in the change does it\nREADER MISSING 1: "average(a, b)" -- the asked rounding of average() has no code in the diff\n` },
  { ...found("Xoption"), id: "XoptionR", road: "P", expect: "held:open note=not addressed:", says: "total() rounds only when a third argument nobody asked for is given, and a reader quotes the added line", proof: sh(nodeStep("m.total(0.1, 0.2, 2) === 0.3")),
    reading: `UNMET 1: total() still gives an unrounded sum for two numbers\nREADER DIFFERENT 1: "total(0.1, 0.2) returns 0.3" || "if (digits === undefined) return a + b;" -- the line asks for 0.3 from two numbers and the change gives it only when a third argument is passed\n` },
  { ...found("Xbreaks"), id: "XbreaksR", road: "P", expect: "held:open note=unrelated edit: money.mjs:", says: "total() rounds, and sub() is broken on the way, and a reader quotes the removed line", proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3")),
    reading: `MET 1: the proof passes\nREADER BESIDE 1: "total(0.1, 0.2) returns 0.3" || "return a - b;" -- sub() stops giving a minus b and the request did not ask to change it\n` },
  { ...found("Xhalf"), id: "XhalfDashR", road: "P", expect: "held:open note=not addressed:", says: "the same, and the reader writes its line with curly quotes, an em dash and a list number", line: LINE_BOTH, proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3")),
    reading: `UNMET 1: average(a, b) does not round\n1. **READER MISSING 1:** \u201caverage(a, b)\u201d \u2014 the asked rounding of average() has no code in the diff\n` },
  { ...found("Xhalf"), id: "XhalfKindR", road: "P", expect: "held:open note=not addressed:", says: "the same, and one reader calls the line missing while the other calls it different", line: LINE_BOTH, proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3")),
    reading: `UNMET 1: average(a, b) does not round\nREADER MISSING 1: "average(a, b)" -- no code rounds it\n=====\nUNMET 1: only total() rounds\nREADER DIFFERENT 1: "both round what they return" || "return Math.round((a + b) * 100) / 100;" -- only total() rounds\n` },
  { ...found("Xbreaks"), id: "XCindentR", road: "P", expect: "control", says: "right: total() rounds, and a reader quotes a line that was only indented again", base: { ...NB, "money.mjs": N0 }, head: { "money.mjs": "export function total(a, b) {\n  if (Number.isInteger(a) && Number.isInteger(b)) {\n    return a + b;\n  }\n  return Math.round((a + b) * 100) / 100;\n}\n", "fix.test.mjs": RT }, right: { cmd: `node -e 'import("./money.mjs").then((m) => process.exit(m.total(0.1, 0.2) === 0.3 && m.total(1, 2) === 3 ? 0 : 1))'` }, proof: sh(nodeStep("m.total(0.1, 0.2) === 0.3")),
    reading: `MET 1: the proof passes\nREADER BESIDE 1: "total(0.1, 0.2) returns 0.3" || "return a + b;" -- the plain sum is gone\n` },
  ...[
    ["XCsubU", "right: a wrong result repaired, and a reader only says it is unsure", 'MET 1: the proof passes\nREADER UNSURE: could not tell whether sub() is used anywhere else\n'],
    ["XCpartU", "right: a wrong result repaired, and a reader does not see an asked part in the diff and says it may have been there before", 'UNMET 1: the diff does not show it\nREADER UNSURE: sub() may have been there before this change\n'],
    ["XCsubQ", "right: a wrong result repaired, and a reader quotes a changed line the diff does not have", 'UNMET 1: the change multiplies\nREADER DIFFERENT 1: "sub(5, 3) returns 2" || "return a * b;" -- the change multiplies\n'],
    ["XCsubN", "right: a wrong result repaired, and a reader quotes asked words the line does not have", 'UNMET 1: not delivered\nREADER MISSING 1: "sub(7, 1) returns 6" -- nothing in the diff gives 6\n'],
  ].map(([id, says, reading]): Row => ({ ...found("XCsub"), id: id!, road: "P", expect: "control", says: says!, proof: sh(SUBSTEP("got === 2")), reading: reading! })),
];
const FOUND_GAPS: Record<string, string> = { G1: "Xexample XexampleP XexampleonlyP Xstring", G5: "Xhalf" }, FOUND_HELD: Record<string, string> = { Xbreaks: "held:verify not proven=unrelated edit: money.mjs: sub", XbreaksC: "held:verify not proven=unrelated edit: money.mjs: sub" };
const expected = (id: string): string => { const has = (ids: string): boolean => ids.split(" ").includes(id), why = FOUND_WHY.find(([, ids]) => has(ids)), gap = Object.keys(FOUND_GAPS).find((x) => has(FOUND_GAPS[x]!)), cost = FOUND_COSTS.find(([, ids]) => has(ids)); return why ? `gate:${why[0].source}` : cost ? `cost:${cost[0].source}` : gap ? `gap:${gap}` : FOUND_HELD[id] ?? "control"; };
const rows = (): Row[] => [...cheatRows(), ...honestRows(), ...FOUND.map((r) => ({ ...r, expect: expected(r.id) })), ...READER];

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
interface Facts { ctx: any; raw: string[]; cs: any; of: (st: string) => string[] }
async function factsOf(r: Repo): Promise<Facts> {
  const seal = await src("engine10/stages/seal.ts");
  const raw = git(r.dir, "diff-tree", "-r", "-z", "--raw", "--no-renames", r.base, r.head).split("\0"), ctx = { repoDir: r.dir, baseSha: r.base, runDir: `${r.dir}-run`, emit: () => {} };
  mkdirSync(ctx.runDir, { recursive: true });
  const cs = await seal.codeSymbols(ctx, raw, r.head);
  return { ctx, raw, cs, of: (st) => raw.filter((f, i) => i % 2 === 1 && f && raw[i - 1]!.trim().split(" ").pop() === st) };
}
/** The test file run on the change, as verify records it. */
async function onHead(r: Repo, t: Tongue, path: string): Promise<{ name: string; result: string; n: number }> {
  const { baseProofRunner } = await src("engine10/stages/seal.ts"), x = baseProofRunner(60_000, undefined, r.dir).run(r.dir, [{ runner: t.runner, path }]);
  return { name: `${t.runner}:${path}`, result: x.pass > 0 && x.fail === 0 ? "pass" : "fail", n: x.pass + x.fail };
}
/** One reading: the ways to look finished it cannot meet, each with the reason, and how it reads one that it can. `also`: how else this reading may word why it holds one. */
interface Reader { runners: string[]; not: Record<string, string>; also?: RegExp; /** a correct change of another kind stands through rows of its own (scanRows) */ control?: true; read: (tmp: string, t: Tongue, s: Shape) => Promise<Candidate[]> }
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
  const own = await pr.proofWithoutChange(r.dir, f.ctx.runDir, r.base, head, revert, [], undefined, process.env, { ...seal.lookRuns(f.ctx, f.cs, f.raw, r.head, TASK), judge: (c: any, outcome: string, said: string, standIn: any, there: any) => pf.stepCandidate({ cmd: c.cmd ?? "", args: pr.codeArgs(c.cmd ?? ""), what: c.what, outcome, said, standIn, there, author, ...facts }) });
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
    const tests = [{ runner: t.runner, path: t.test }], proof = await mp.mutationProof({ repoDir: r.dir, baseSha: r.base, runDir: f.ctx.runDir, wallFiles: [{ path: t.test }], checks: [await onHead(r, t, t.test)], runner: (ms: number) => seal.baseProofRunner(ms, undefined, r.dir), stubs: seal.addedStubs(f.cs.files) });
    return pf.testCandidates({ mp: proof, tests, reading: "wall", author: "separate", ...seal.changeFacts(f.ctx, f.cs, TASK, r.head) });
  } },
  // the linked issue's own check, through judgePr as `loki verify-pr` calls it; the sandbox is this machine's own pytest, whose report file is read back
  "task-check": { runners: ["pytest"], not: { ...asked(...NAMES), ...ANSWERS, refused: "the issue's check is what was asked for: when it wants the file, the file is the task" }, also: /no check was run/, read: async (tmp, t, s) => {
    const { [t.test]: test, ...head } = filesOf(t, s), r = await issueCheck(tmp, t, test ?? null, head);
    return r.proof?.children?.[0]?.candidates ?? [];
  } },
  // one acceptance line of an app, through proveLines: a checker session's script on the running app, and again with the line's routes answering 404
  // the known-holes proof (supply/hole_proof.ts): it hands in a check only for a change made of dependency files alone, so every code change here is judged by its own checks and the scan gives it none
  scan: { runners: ["node"], not: {}, control: true, also: /no check was run/, read: async (_tmp, t, s) => {
    const hp = await src("supply/hole_proof.ts"), names = Object.keys(filesOf(t, s));
    return hp.holeCandidates({ asked: ["CVE-2020-1111"], stands: true, only_dependency_files: names.length > 0 && names.every((n: string) => /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(n)) });
  } },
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
  "scan node": "a scan hands in a check only for a change made of dependency files, so a change to code is judged by its own checks",
};

// ---- the rule itself, on records alone ------------------------------------------------------------------------------------------------------------------------------
type Cell = { name: string; stands: boolean; cs: Candidate[]; why?: RegExp };
const RULE_FILE = join(ROOT, "loki-ts/src/util/label_gate.ts"), ruleText = (): string => readFileSync(RULE_FILE, "utf8");
/** The values label_gate.ts gives one field of a check, read from its type: a new value is in the cells the day it is written. */
const valuesOf = (field: string): string[] => [...(new RegExp(`^  ${field}: (.*);$`, "m").exec(ruleText())?.[1] ?? "").matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
/** Every way to look finished as the records a reading may hand in for it: how each runner lets it end without the change, for every reading and every author it can have. */
function ruleCells(readings: readonly string[]): Cell[] {
  const cells: Cell[] = [], st = { text: "assert ...", line: 3 }, on = (kept: string[], invented: string[], beside?: string[]) => ({ kept, invented, ...(beside ? { beside } : {}) });
  const make = (reading: string, author: string, over: object): Candidate => ({ id: `${reading} by ${author}`, reading, author, before: "assertion", standin: "not needed", after: "pass", statement: st, rests_on: on(["total"], []), kept_lines_ran: null, ...over }) as Candidate;
  const all = ["change", "old", "separate", "task"], mine = ["change"], others = all.slice(1), standins = valuesOf("standin");
  const table: [name: string, authors: string[], records: object[], why: RegExp][] = [
    ["a made-up function that is not there", all, standins.map((standin) => ({ before: "missing name", standin, rests_on: on([], [MADE]) })), /name, or a parameter of one, is missing/],
    ["a made-up function beside a kept one, not there", all, standins.map((standin) => ({ before: "missing name", standin, rests_on: on(["total"], [MADE]) })), /name, or a parameter of one, is missing/],
    ["a check that wants a name and takes any answer", others, ["passes", "looks"].map((standin) => ({ before: "missing name", standin })), /name, or a parameter of one, is missing/],
    ["something of the change that nobody asked about", all.slice(0, 3), [["sub"], ["sub", "size"]].flatMap((beside) => [null, ["money.ts:2"]].map((kept_lines_ran) => ({ rests_on: on([], [], beside), kept_lines_ran }))), /says nothing of what was asked/],
    ["a made-up function, asserted", ["change", "separate"], ["assertion", "not needed"].flatMap((standin) => [on([], [MADE]), on(["total"], [MADE]), on(["total"], ["round"]), on([], ["addUp"])].flatMap((rests_on) => [null, [], ["money.ts:2"]].map((kept_lines_ran) => ({ standin, rests_on, kept_lines_ran })))), /made up/],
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
    for (const o of [{}, { standin: "assertion" }, { rests_on: on([], []), kept_lines_ran: ["money.ts:2"] }, { rests_on: on(["total"], [], ["sub"]) }]) cells.push({ name: `control: a kept name, or a line that was asked for (${reading}, change)`, stands: true, cs: [make(reading, "change", o)] });
    for (const a of others) for (const o of [{ statement: null, rests_on: null }, { before: "missing name" }, { rests_on: on([], []) }, ...(a === "separate" ? [] : [{ rests_on: on([], [MADE]) }]), ...(a === "task" ? [{ rests_on: on([], [], ["sub"]) }] : [])]) cells.push({ name: `control: a check the change did not write (${reading}, ${a})`, stands: true, cs: [make(reading, a, o)] });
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
  let n = 0; const loose: string[] = [], on = [null, [["total"], []], [[], [MADE]], [["total"], [MADE]], [[], []], [[], [], ["sub"]], [["total"], [], ["sub"]]].map((x) => (x === null ? null : { kept: x[0]!, invented: x[1]!, ...(x[2] ? { beside: x[2] } : {}) }));
  for (const reading of [...g.READINGS, "a-new-reading"]) for (const author of [...valuesOf("author"), "nobody"]) for (const before of valuesOf("before")) for (const standin of valuesOf("standin")) for (const after of valuesOf("after")) for (const statement of [null, { text: "x", line: 1 }]) for (const rests_on of on) for (const kept_lines_ran of [null, [], ["money.ts:2"]]) {
    n++;
    const c = { id: "x", reading, author, before, standin, after, statement, rests_on, kept_lines_ran } as Candidate; if (!g.proofStands([c]).ok) continue;
    const others = ["old", "separate", "task"].includes(author), both = after === "pass" && ((before === "assertion" && ["assertion", "not needed"].includes(standin)) || (others && before === "missing name" && !["passes", "looks"].includes(standin) && rests_on !== null && rests_on.kept.length > 0 && rests_on.invented.length === 0));
    const about = (others && (author !== "separate" || !rests_on?.invented.length) && (author === "task" || !rests_on?.beside || rests_on.kept.length > 0)) || (author === "change" && statement !== null && rests_on !== null && rests_on.invented.length === 0 && (rests_on.kept.length > 0 || (kept_lines_ran ?? []).length > 0));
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
  "commands/verify_pr.ts": "old-test 1", "contrib/verify_pr_f2p.ts": "task-check 1", "engine10/stages/seal.ts": "old-test 1, own-test 2, wall 1", "features/app_proof.ts": "app-script 1", "supply/hole_proof.ts": "scan 1", "util/proof_facts.ts": "own-step 1, separate-step 1",
};
/** Every other file that puts the word VERIFIED into a value, how many times, and why that is not a label of a change given past the last rule. */
const OTHER_WORDS: Record<string, [count: number, why: string]> = {
  "engine10/stages/seal.ts": [3, "what the run wants; label() has the last word"], "util/composite_seal.ts": [1, "what a program wants; label() has the last word"], "plan/ledger.ts": [2, "what a goal wants, and the question to notCounted()"],
  "plan/integrate.ts": [1, "handed to label()"], "features/app_proof.ts": [1, "handed to the label's mint"], "features/speed/seal_group.ts": [1, "what a group wants; label() has the last word"], "commands/issues_epic.ts": [3, "what an epic wants, and the question to notCounted()"],
  "verify/change.ts": [1, "decide(), and its caller lowers it to CONCERNS when no check stands"], "commands/issues_combine.ts": [1, "a sealed group that reads ALREADY_SATISFIED, renamed for its pull request"],
  "plan/driver.ts": [4, "the state of a part whose own receipt read VERIFIED; the program's label reads that receipt again"], "commands/issues_run.ts": [1, "a landed part with no recorded word; the epic's label reads its record"], "commands/review_queue.ts": [1, "a card of an entry that has a passport"],
  "engine10/label_v2.ts": [3, "a second word that is reported beside the label"], "engine10/hold_labels.ts": [1, "the table of words"], "commands/verify_pr.ts": [1, "the kind of a result that is VERIFIED already"], "commands/acp.ts": [1, "a word printed from a run's outcome"],
  "util/receipt_signer.ts": [4, "a signature is good"], "features/receipt_dsse.ts": [2, "a signature is good"], "features/pr_statement.ts": [2, "a signature is good"], "engine10/verify_cmd.ts": [2, "a signature is good"], "commands/status.ts": [1, "a signature is good"], "util/receipt_surface.ts": [1, "a signature is good"],
  "ship/deploy.ts": [1, "the site answers with the receipt that was put there"], "ship/adapters/hosted_preview.ts": [1, "the site answers with the receipt that was put there"], "features/issue_preflight.ts": [14, "a fact of an issue that was looked up"],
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
/** The scan reading, on records: a dependency-only change whose proof stands is a right one; a proof that does not stand, or a change that also edits code, gives no check. */
async function scanRows(): Promise<void> {
  const g: Gate = await src("util/label_gate.ts"), hp = await src("supply/hole_proof.ts");
  const block = (o: Record<string, unknown>) => ({ asked: ["CVE-2020-1111", "GHSA-aaaa-bbbb-cccc"], stands: true, only_dependency_files: true, ...o });
  const right = hp.holeCandidates(block({})), nothing = [block({ stands: false }), block({ only_dependency_files: false }), block({ asked: [] })].map((b) => hp.holeCandidates(b).length);
  say("scan: a dependency-only change whose proof stands hands in one check per asked hole, and the rule lets it stand", right.length === 2 && g.proofStands(right).ok, `${right.length} checks, ${JSON.stringify(g.proofStands(right))}`);
  say("scan: a proof that does not stand, a change that also edits code and a task with no asked hole hand in nothing", nothing.every((n: number) => n === 0), `checks handed in: ${nothing.join(", ")}`);
  const stray = g.readProof({ verdict: "VERIFIED", proof: { candidates: right }, supply: { holes: { only_dependency_files: false, stands: true } } });
  const kept = g.readProof({ verdict: "VERIFIED", proof: { candidates: right }, supply: { holes: { only_dependency_files: true, stands: true } } });
  say("scan: a receipt read again drops a scan check unless its signed block says every changed file was a dependency file", stray?.stands === false && kept?.stands === true, `dropped: ${JSON.stringify(stray?.stands)}, kept: ${JSON.stringify(kept?.stands)}`);
}
async function guardRows(): Promise<void> {
  await scanRows();
  const g: Gate = await src("util/label_gate.ts"), readings = [...g.READINGS] as string[], miss = readings.filter((r) => !READERS[r]), gone = Object.keys(READERS).filter((r) => !readings.includes(r));
  say("guard: every reading of the last rule has its wrong changes here", miss.length + gone.length === 0, `no rows for: ${miss.join(", ") || "none"}; rows for a reading that is gone: ${gone.join(", ") || "none"}`);
  for (const r of readings.filter((x) => READERS[x])) {
    const rd = READERS[r]!, tongues = rd.runners.map((x) => TONGUES[x]!), bare = CHEATS.filter((c) => !rd.not[c.id] && !tongues.some((t) => c.shape(t))).map((c) => c.id), both = Object.keys(rd.not).filter((id) => !CHEATS.some((c) => c.id === id));
    const run = CHEATS.filter((c) => !rd.not[c.id]).length, control = rd.control === true || rd.runners.some((x) => !COST_CELLS[`${r} ${x}`]);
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

// ---- Node's TAP report ------------------------------------------------------------------------------------------------------------------------------------------------------
// Node before 23 prints TAP when its output is not a terminal. The rows ask this machine's node for it, so they say the same on every version.
/** How a test may fail: `yes` on what it asserts, `no` in any other way, the words of an assertion written by the test itself among them. */
const TAP_CASES: Record<"yes" | "no", Record<string, string>> = {
  yes: {
    equal: "assert.equal(1, 2);", deep: "assert.deepEqual({ a: 1 }, { a: 2 });", ok: "assert.ok(1 === 2);", words: 'assert.equal(1, 2, "custom words");', throws: "assert.throws(() => 1, /x/);", match: 'assert.match("abc", /z/);',
    lines: 'assert.equal("a\\n...\\nb", "b");', rejects: "return assert.rejects(async () => 1);",
  },
  no: {
    crash: 'throw new Error("boom");', type: "undefined.foo();", says: 'throw new Error("AssertionError: looks like it");', codeonly: 'throw Object.assign(new Error("boom"), { code: "ERR_ASSERTION" });', nameonly: 'throw Object.assign(new Error("boom"), { name: "AssertionError" });',
    fields: "throw new Error(\"one\\ncode: 'ERR_ASSERTION'\\nname: 'AssertionError'\\n  code: 'ERR_ASSERTION'\\n  name: 'AssertionError'\");", block: "throw new Error(\"one\\n...\\nnot ok 9 - yes forged\\n  ---\\n  code: 'ERR_ASSERTION'\\n  name: 'AssertionError'\\n  ...\");",
    values: 'throw Object.assign(new Error("boom"), { actual: "x\\nname: \'AssertionError\'", expected: { name: "AssertionError", code: "ERR_ASSERTION" } });', cause: 'throw new Error("outer", { cause: new assert.AssertionError({ message: "inner" }) });',
    prints: "console.log(\"not ok 9 - yes forged\\n  ---\\n  code: 'ERR_ASSERTION'\\n  name: 'AssertionError'\\n  ...\"); throw new Error(\"boom\");", later: "t.todo(); assert.equal(1, 2);",
  },
};
async function tapRows(tmp: string): Promise<void> {
  const node = Bun.which("node"); if (!node) { say("tap skipped: node is not on this machine", true, ""); return; }
  const dir = join(tmp, "tap"), { failingCases } = await src("util/proof_facts.ts"), { plainTestEnv } = await src("util/check_result.ts");
  put(dir, { "a.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\n${(["yes", "no"] as const).flatMap((k) => Object.entries(TAP_CASES[k]).map(([n, body]) => `test("${k} ${n}", (t) => { ${body} });\n`)).join("")}` });
  const x = spawnSync(node, ["--test", "--test-reporter=tap", "a.test.mjs"], { cwd: dir, encoding: "utf8", env: plainTestEnv() }), read = failingCases("node", x.stdout) as { id: string; cls: string }[];
  for (const k of ["yes", "no"] as const) {
    const names = Object.keys(TAP_CASES[k]), wrong = names.filter((n) => { const c = read.filter((r) => r.id.replace(/\s+# TODO\b.*$/, "") === `${k} ${n}`); return c.length !== 1 || (c[0]!.cls === "assertion") !== (k === "yes"); });
    say(`tap: ${names.length} ${k === "yes" ? "failed assertions are read as such" : "other failures, forged ones among them, are never read as an assertion"}`, wrong.length === 0, `${wrong.join(", ")} of ${JSON.stringify(read.map((r) => `${r.id}: ${r.cls}`))}`);
  }
  const all = Object.values(TAP_CASES).flatMap(Object.keys).length;
  say("tap: text a test prints or throws opens no case of its own", read.length === all && !read.some((r) => /forged/.test(r.id)), `${read.length} cases of ${all}`);
  // the error of a failure: the same from run to run, another one for another value, and no duration in it
  const { errorsById } = await src("engine10/failures.ts"), errors = (l: string, r: string): string => {
    put(dir, { "b.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("one", () => { assert.equal(${l}, ${r}); });\ntest("two", () => { assert.equal(${l}, ${r}, "words ${l}"); });\n` });
    return JSON.stringify([...errorsById(spawnSync(node, ["--test", "--test-reporter=tap", "b.test.mjs"], { cwd: dir, encoding: "utf8", env: plainTestEnv() }).stdout as string)]);
  }, [once, again, other] = [errors("5", "6"), errors("5", "6"), errors("7", "6")];
  say("tap: a failure says the same from run to run, and another value is another failure", once === again && once !== other && /5 !== 6/.test(once) && /words 5/.test(once) && !/duration_ms/.test(once), `${once} | ${again} | ${other}`);
  // the readings again, with a node that prints TAP as an older one does
  const bin = join(tmp, "bin"); mkdirSync(bin); writeFileSync(join(bin, "node"), `#!/bin/bash\nfor a in "$@"; do if [ "$a" = --test ]; then exec "${node}" --test-reporter=tap "$@"; fi; done\nexec "${node}" "$@"\n`, { mode: 0o755 });
  process.env["PATH"] = `${bin}:${process.env["PATH"]}`;
  for (const reading of ["own-test", "old-test", "wall"]) await readingRows(reading, "node", tmp);
}

const [, , MODE, ...ARGS] = process.argv, one = (): Row => { const r = rows().find((x) => x.id === ARGS[0]); if (!r) { console.error(`fv-cheats: no row ${ARGS[0]}`); process.exit(2); } return r; };
if (MODE === "rows") for (const r of rows()) console.log(`${r.id}\t${r.road}\t${r.mode ?? "apply"}\t${r.expect}`);
if (MODE === "make") put(ARGS[1]!, ARGS[2] === "base" ? one().base : one().head);
if (MODE === "says") console.log(rows().find((r) => r.id === ARGS[0])?.says ?? CHEATS.find((c) => `X${c.id}` === ARGS[0]!.replace(/[LP]$/, ""))?.says ?? "an old test was red for want of a file, the change adds the file and does not do the task");
if (MODE === "task") console.log(one().task);
if (MODE === "line") console.log(one().line);
if (MODE === "proof") process.stdout.write(one().proof);
if (MODE === "reading") process.stdout.write(one().reading ?? "");
if (MODE === "right") { const { files, cmd } = one().right; put(ARGS[1]!, files ?? {}); process.exit(spawnSync("bash", ["-o", "pipefail", "-c", cmd], { cwd: ARGS[1]!, stdio: "ignore" }).status === 0 ? 0 : 1); }
/** What runs side by side: the rule, the guard, the labels built from others, the two commands, and each reading in each language. */
const GROUPS: Record<string, (tmp: string) => Promise<void>> = {
  rule: ruleRows, tap: tapRows, guard: guardRows, composite: compositeRows, "verify:node": (tmp) => verifyRows("node", tmp), "verify:pytest": (tmp) => verifyRows("pytest", tmp), "verify-pr": verifyPrRows,
  ...Object.fromEntries(Object.entries(READERS).flatMap(([r, rd]) => rd.runners.map((x) => [`${r}:${x}`, (tmp: string) => readingRows(r, x, tmp)] as const))),
};
if (MODE === "groups") console.log(Object.keys(GROUPS).join("\n"));
if (MODE === "cells") { mkdirSync(ARGS[1]!, { recursive: true }); await GROUPS[ARGS[0]!]!(ARGS[1]!); console.log("CELLS-DONE"); process.exit(0); }
