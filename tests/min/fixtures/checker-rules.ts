// Driver for the unit rows of tests/min/false-verified.sh: checker rules through the real modules on small repositories made here (git and python3, node; no
// model, no network). Prints "PASS: <row>" or "FAIL: <row>: <why>", then "RULES-DONE". Usage: bun checker-rules.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
  expect("FB4 a language stubs are not written in has no stub, and the receipt's words for it are fixed", st.stubLanguage("calc_test.go") === null && st.stubsFor([{ path: "calc.go", base: "", head: "package calc\nfunc Mul() {}\n" }]).length === 0 && st.NO_STUB_LANGUAGE === "stub run not supported", st.stubLanguage("calc_test.go"));
  if (Bun.which("go")) {
    const goSrc = "package calc\n\nfunc Mul(a, b int) int { return a * b }\n";
    const goTest = 'package calc\n\nimport "testing"\n\nfunc TestMul(t *testing.T) {\n\tif Mul(2, 3) != 6 {\n\t\tt.Fatal("wrong")\n\t}\n}\n';
    const g = await proof(repo({ "go.mod": "module calc\n\ngo 1.20\n", "doc.go": "package calc\n" }, { "mul.go": goSrc, "mul_test.go": goTest }), "go", "mul_test.go", [{ path: "mul.go", base: null, head: goSrc }]);
    expect("FB7 go: a missing name reads 'stub run not supported' and does not count", g.fail_before?.[0]?.class === "missing name" && g.fail_before?.[0]?.with_stubs === "stub run not supported" && !g.fail_before?.[0]?.counted && !(g.failed ?? []).length, g);
  } else {
    console.log("  PASS: FB7 skipped: go is not on this machine");
  }
  const cls = [cr.baseFailureClass("go", "./calc_test.go:5:3: undefined: Mul", 1), cr.baseFailureClass("pytest", "", null), cr.baseFailureClass("node", "Error: boom\n    at x", 1), cr.failureClassOf("AssertionError: expected 5 to be 6"), cr.failureClassOf("ImportError: cannot import name 'x' from 'calc'")];
  expect("FB5 the four classes: missing name, timeout, crash, assertion", cls.join() === "missing name,timeout,crash,assertion,missing name", cls);
  const msg = (at: string, path: string, clock: string): string => fl.normError(`AssertionError: <Box object at ${at}> is not <Box> (${path}/calc.py:3) ${clock}`);
  expect("FB6 addresses, times and paths do not make two equal failures differ; a value does", msg("0x10ab34cd", "/tmp/a", "10:11:12") === msg("0x99ff00aa", "/tmp/b", "23:59:01.5") && fl.normError("expected 5 to be 6") !== fl.normError("expected 5 to be 7"), [msg("0x10ab34cd", "/tmp/a", "10:11:12"), msg("0x99ff00aa", "/tmp/b", "23:59:01.5")]);
}
console.log("RULES-DONE");
