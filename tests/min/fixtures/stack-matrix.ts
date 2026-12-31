import "./home-guard.ts";
// The stack rehearsal (bash tests/min/stacks.sh --matrix): per test runner, a repo with a planted bug and its own failing test, then a correct fix,
// a wrong fix and a missing base dependency, through `loki <task>` (stub provider, no model) and `loki verify`; unsupported runners beside them.
// New file: no file owns per-runner sample repos with a planted bug; stacks.sh covers which tool is picked and calls this.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accountHome } from "./home-guard.ts";

const ROOT = process.argv[2]!, WORK = process.argv[3]!;
const only = (process.env["LOKI_STACKS_ONLY"] ?? "").split(",").filter(Boolean);
const STUB = join(ROOT, "tests/min/fixtures/e2e/bin"), SAMPLES = join(ROOT, "tests/min/fixtures/stacks");
const JOBS = Number(process.env["LOKI_STACKS_JOBS"] ?? 3);
const ABSENT = "loki-rehearsal-absent-dep", ABSENT_PY = "loki_rehearsal_absent_dep";

type Files = Record<string, string>;
interface Stack {
  runner: string;
  /** A command that must be on PATH for the leg to run at all. */
  tool: string;
  files: Files;
  target: string;
  bug: string;
  fix: string;
  wrong: string;
  /** Applied over files: the base declares and uses a dependency that is not installed. */
  missing?: Files;
  /** What the answer to a missing dependency has to name. */
  absent?: RegExp;
  npm?: string[];
  unsupported?: boolean;
  /** `loki verify` has no before-and-after proof for this runner: a correct fix passes its tests, reads CONCERNS and says why. */
  noProof?: boolean;
}

const read = (p: string): string => readFileSync(join(SAMPLES, p), "utf8");
const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

// ---- the sample repositories ----
function wrapped(of: string, tool: string, target: string, src: string, testFile: string, test: string, script: string): Stack {
  const [bug, fix, wrong] = tool === "php" ? ["$a - $b", "$a + $b", "$a * $b"] : ["a - b", "a + b", "a * b"];
  return { runner: `${of}, set up`, tool, target, bug, fix, wrong, noProof: true, files: { [target]: src, [testFile]: test, "package.json": `{ "name": "sample", "version": "1.0.0", "scripts": { "test": "${script}" } }\n` } };
}

const pySrc = "def add(a, b):\n    return a - b\n";
const py = (runner: string, test: string, extra: Files): Stack => ({
  runner, tool: runner === "pytest" ? "pytest" : "python3", target: "calc.py", bug: "return a - b", fix: "return a + b", wrong: "return a * b",
  files: { "calc.py": pySrc, "test_calc.py": test, ".gitignore": "__pycache__/\n.pytest_cache/\n", ...extra },
  missing: { "calc.py": `import ${ABSENT_PY}\n\n\n${pySrc}`, "requirements.txt": `${ABSENT_PY}==1.0.0\n` }, absent: new RegExp(ABSENT_PY),
});

const esm = "export function add(a, b) {\n  return a - b;\n}\n";
const cjs = "function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n";
function js(runner: string, o: { test: string; testFile: string; script: string; module: boolean; npm?: string[]; tool?: string }): Stack {
  const pkg = (deps: Record<string, string>): string => json({ name: `sample-${runner}`, version: "1.0.0", private: true, ...(o.module ? { type: "module" } : {}), scripts: { test: o.script }, dependencies: deps, devDependencies: Object.fromEntries((o.npm ?? []).map((n) => [n, "*"])) });
  const src = o.module ? esm : cjs;
  return {
    runner, tool: o.tool ?? "node", target: "calc.js", bug: "return a - b;", fix: "return a + b;", wrong: "return a * b;", npm: o.npm,
    files: { "package.json": pkg({}), "calc.js": src, [o.testFile]: o.test, ".gitignore": "node_modules/\n" },
    missing: { "package.json": pkg({ [ABSENT]: "1.0.0" }), "calc.js": `${o.module ? `import "${ABSENT}";\n` : `require("${ABSENT}");\n`}${src}` }, absent: new RegExp(ABSENT),
  };
}

const javaCalc = (head = ""): string => `package demo;\n\n${head}public class Calc {\n    public static int add(int a, int b) { return a - b; }\n}\n`;
const junit = "package demo;\n\nimport static org.junit.jupiter.api.Assertions.assertEquals;\nimport org.junit.jupiter.api.Test;\n\nclass CalcTest {\n    @Test\n    void addsTwoNumbers() {\n        assertEquals(5, Calc.add(2, 3));\n    }\n}\n";
const absentJava = "import invalid.loki.rehearsal.Absent;\n\n";
const jvm = (runner: string, tool: string, build: Files, missingBuild: Files): Stack => ({
  runner, tool, target: "src/main/java/demo/Calc.java", bug: "return a - b;", fix: "return a + b;", wrong: "return a * b;",
  files: { "src/main/java/demo/Calc.java": javaCalc(), "src/test/java/demo/CalcTest.java": junit, ".gitignore": "target/\nbuild/\n.gradle/\n", ...build },
  missing: { "src/main/java/demo/Calc.java": javaCalc(absentJava), ...missingBuild }, absent: /invalid\.loki\.rehearsal|loki-rehearsal-absent/,
});

const pom = read("maven/pom.xml"), gradleBuild = read("gradle/build.gradle");
const csproj = read("dotnet/Calc/Calc.csproj");

const STACKS: Stack[] = [
  py("pytest", "from calc import add\n\n\ndef test_add():\n    assert add(2, 3) == 5\n", { "pytest.ini": "[pytest]\n" }),
  py("unittest", "import unittest\n\nfrom calc import add\n\n\nclass CalcTest(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\n\nif __name__ == \"__main__\":\n    unittest.main()\n", {}),
  js("vitest", { testFile: "calc.test.js", script: "vitest run", module: true, npm: ["vitest"], test: "import { expect, test } from \"vitest\";\nimport { add } from \"./calc.js\";\n\ntest(\"add\", () => {\n  expect(add(2, 3)).toBe(5);\n});\n" }),
  js("jest", { testFile: "calc.test.js", script: "jest", module: false, npm: ["jest"], test: "const { add } = require(\"./calc.js\");\n\ntest(\"add\", () => {\n  expect(add(2, 3)).toBe(5);\n});\n" }),
  { ...js("mocha", { testFile: "test/calc.test.js", script: "mocha", module: false, npm: ["mocha"], test: "const assert = require(\"node:assert\");\nconst { add } = require(\"../calc.js\");\n\ndescribe(\"calc\", () => {\n  it(\"adds\", () => {\n    assert.strictEqual(add(2, 3), 5);\n  });\n});\n" }), noProof: true },
  { ...js("ava", { testFile: "test.js", script: "ava", module: true, npm: ["ava"], test: "import test from \"ava\";\nimport { add } from \"./calc.js\";\n\ntest(\"add\", (t) => {\n  t.is(add(2, 3), 5);\n});\n" }), noProof: true },
  js("bun", { testFile: "calc.test.js", script: "bun test", module: true, tool: "bun", test: "import { expect, test } from \"bun:test\";\nimport { add } from \"./calc.js\";\n\ntest(\"add\", () => {\n  expect(add(2, 3)).toBe(5);\n});\n" }),
  js("node", { testFile: "calc.test.js", script: "node --test", module: true, test: "import assert from \"node:assert\";\nimport { test } from \"node:test\";\nimport { add } from \"./calc.js\";\n\ntest(\"add\", () => {\n  assert.strictEqual(add(2, 3), 5);\n});\n" }),
  { ...js("npm", { testFile: "check.js", script: "node check.js", module: true, test: "import assert from \"node:assert\";\nimport { add } from \"./calc.js\";\n\nassert.strictEqual(add(2, 3), 5);\nconsole.log(\"1 passing\");\n" }), noProof: true },
  {
    runner: "go", tool: "go", target: "calc.go", bug: "return a - b", fix: "return a + b", wrong: "return a * b",
    files: { "go.mod": "module sample\n\ngo 1.21\n", "calc.go": "package sample\n\nfunc Add(a, b int) int {\n\treturn a - b\n}\n", "calc_test.go": "package sample\n\nimport \"testing\"\n\nfunc TestAdd(t *testing.T) {\n\tif got := Add(2, 3); got != 5 {\n\t\tt.Fatalf(\"Add(2, 3) = %d, want 5\", got)\n\t}\n}\n" },
    missing: { "go.mod": "module sample\n\ngo 1.21\n\nrequire example.invalid/absent v1.0.0\n", "calc.go": "package sample\n\nimport _ \"example.invalid/absent\"\n\nfunc Add(a, b int) int {\n\treturn a - b\n}\n" }, absent: /example\.invalid\/absent/,
  },
  {
    runner: "cargo", tool: "cargo", target: "src/lib.rs", bug: "a - b", fix: "a + b", wrong: "a * b",
    files: { "Cargo.toml": "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2021\"\n", "Cargo.lock": "# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = \"sample\"\nversion = \"0.1.0\"\n", "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 {\n    a - b\n}\n", "tests/calc.rs": "#[test]\nfn adds() {\n    assert_eq!(sample::add(2, 3), 5);\n}\n", ".gitignore": "target/\n" },
    missing: { "Cargo.toml": `[package]\nname = "sample"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${ABSENT_PY} = "1"\n` }, absent: new RegExp(ABSENT_PY),
  },
  { noProof: true, ...jvm("maven", "mvn", { "pom.xml": pom }, { "pom.xml": pom.replace("<dependencies>", "<dependencies>\n    <dependency>\n      <groupId>invalid.loki.rehearsal</groupId>\n      <artifactId>loki-rehearsal-absent</artifactId>\n      <version>1.0.0</version>\n    </dependency>") }) },
  { noProof: true, ...jvm("gradle", "gradle", { "build.gradle": gradleBuild, "settings.gradle": "rootProject.name = 'sample'\n" }, { "build.gradle": gradleBuild.replace("dependencies {", "dependencies {\n    implementation 'invalid.loki.rehearsal:loki-rehearsal-absent:1.0.0'") }) },
  {
    ...jvm("javac", "javac", {}, {}), noProof: true,
    files: { "src/main/java/demo/Calc.java": javaCalc(), "src/test/java/demo/CalcTest.java": "package demo;\n\npublic class CalcTest {\n    public static void main(String[] args) {\n        boolean ok = Calc.add(2, 3) == 5;\n        System.out.println((ok ? \"PASS\" : \"FAIL\") + \" add\");\n        if (!ok) System.exit(1);\n    }\n}\n", ".gitignore": "*.class\n" },
    absent: /invalid\.loki\.rehearsal/,
  },
  {
    runner: "dotnet", tool: "dotnet", noProof: true, target: "Calc/Calculator.cs", bug: "=> a - b;", fix: "=> a + b;", wrong: "=> a * b;",
    files: {
      "Calc.sln": read("dotnet/Calc.sln"), "Calc/Calc.csproj": csproj, "Calc/Calculator.cs": "namespace Calc;\n\npublic static class Calculator\n{\n    public static int Add(int a, int b) => a - b;\n}\n",
      "Calc.Tests/Calc.Tests.csproj": read("dotnet/Calc.Tests/Calc.Tests.csproj"), "Calc.Tests/CalculatorTests.cs": "using Calc;\nusing Xunit;\n\nnamespace Calc.Tests;\n\npublic class CalculatorTests\n{\n    [Fact]\n    public void AddsTwoNumbers() => Assert.Equal(5, Calculator.Add(2, 3));\n}\n", ".gitignore": "bin/\nobj/\nTestResults/\n",
    },
    missing: { "Calc/Calc.csproj": csproj.replace("</Project>", "  <ItemGroup>\n    <PackageReference Include=\"Loki.Rehearsal.Absent.Dep\" Version=\"1.0.0\" />\n  </ItemGroup>\n</Project>") }, absent: /Loki\.Rehearsal\.Absent\.Dep/,
  },
  // ---- runners the product does not support: never VERIFIED, and the answer says how to set one up ----
  { runner: "rspec", tool: "ruby", target: "calc.rb", bug: "a - b", fix: "a + b", wrong: "a * b", unsupported: true, files: { Gemfile: "source \"https://rubygems.org\"\ngem \"rspec\"\n", "calc.rb": "def add(a, b) = a - b\n", "spec/calc_spec.rb": "require_relative \"../calc\"\nRSpec.describe \"add\" do\n  it(\"adds\") { expect(add(2, 3)).to eq(5) }\nend\n" } },
  { runner: "phpunit", tool: "bash", target: "src/calc.php", bug: "$a - $b", fix: "$a + $b", wrong: "$a * $b", unsupported: true, files: { "composer.json": json({ "require-dev": { "phpunit/phpunit": "^11" } }), "src/calc.php": "<?php\nfunction add($a, $b) { return $a - $b; }\n", "tests/CalcTest.php": "<?php\nuse PHPUnit\\Framework\\TestCase;\nrequire __DIR__ . '/../src/calc.php';\nfinal class CalcTest extends TestCase { public function testAdd(): void { $this->assertSame(5, add(2, 3)); } }\n" } },
  { runner: "exunit", tool: "bash", target: "lib/calc.ex", bug: "a - b", fix: "a + b", wrong: "a * b", unsupported: true, files: { "mix.exs": "defmodule Sample.MixProject do\n  use Mix.Project\n  def project, do: [app: :sample, version: \"0.1.0\"]\nend\n", "lib/calc.ex": "defmodule Calc do\n  def add(a, b), do: a - b\nend\n", "test/calc_test.exs": "defmodule CalcTest do\n  use ExUnit.Case\n  test \"add\", do: assert Calc.add(2, 3) == 5\nend\n" } },
  // the set-up guidance, followed: a package.json "test" script that calls the repo's own test command
  wrapped("rspec", "ruby", "calc.rb", "def add(a, b) = a - b\n", "test.rb", "require_relative \"calc\"\nabort \"add(2, 3) is wrong\" unless add(2, 3) == 5\nputs \"1 passing\"\n", "ruby test.rb"),
  wrapped("phpunit", "php", "calc.php", "<?php\nfunction add($a, $b) { return $a - $b; }\n", "test.php", "<?php\nrequire __DIR__ . '/calc.php';\nif (add(2, 3) !== 5) { echo \"0 passing\\n1 failing\\n\"; exit(1); }\necho \"1 passing\\n\";\n", "php test.php"),
];

// ---- the machine ----
const sh = (cmd: string, args: string[], cwd: string, env = process.env): { code: number; out: string } => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};
const run = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; out: string; secs: number }> =>
  new Promise((done) => {
    const at = Date.now(), out: Buffer[] = [];
    const p = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.on("data", (d: Buffer) => out.push(d));
    p.on("close", (code) => done({ code: code ?? 1, out: Buffer.concat(out).toString(), secs: Math.round((Date.now() - at) / 1000) }));
  });

const write = (dir: string, files: Files): void => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
};

const rustup = process.env["RUSTUP_HOME"] ?? join(accountHome() ?? "/nonexistent", ".rustup");
const BASE_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  ...(existsSync(rustup) ? { RUSTUP_HOME: rustup } : {}),
  GRADLE_USER_HOME: join(WORK, "cache/gradle"), MAVEN_ARGS: `-Dmaven.repo.local=${join(WORK, "cache/m2")}`, NUGET_PACKAGES: join(WORK, "cache/nuget"),
  DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1", DOTNET_CLI_USE_MSBUILD_SERVER: "0", MSBUILDDISABLENODEREUSE: "1", UseSharedCompilation: "false",
};
delete BASE_ENV["LOKI_TEST_COMMAND"]; delete BASE_ENV["LOKI_MODEL_OVERRIDE"]; delete BASE_ENV["LOKI_RECEIPT_SIGNING_KEY"];
// A missing dependency has to stay missing: no registry is asked for the made-up name.
const NO_REGISTRY = { npm_config_offline: "true", PIP_NO_INDEX: "1", CARGO_NET_OFFLINE: "true", GOPROXY: "off" };

const installed = new Map<string, string>();
function npmInstall(names: string[]): string | null {
  const key = names.join("+");
  let dir = installed.get(key);
  if (dir === undefined) {
    dir = join(WORK, "npm", key);
    write(dir, { "package.json": json({ name: "cache", version: "1.0.0", private: true }) });
    const r = sh("npm", ["install", "--no-audit", "--no-fund", ...names], dir);
    if (r.code !== 0) { console.error(r.out.slice(-800)); dir = ""; }
    installed.set(key, dir);
  }
  return dir || null;
}

// Gradle asks the registry again on every build, and a registry that limits requests would then read as a failing test. So the cache is filled once, with
// waits, and every Gradle cell after it runs offline. A cache that cannot be filled leaves the Gradle cells "not run".
async function warmGradle(s: Stack): Promise<boolean> {
  const repo = join(WORK, "warm-gradle");
  write(repo, { ...s.files, [s.target]: s.files[s.target]!.replace(s.bug, () => s.fix) });
  for (let attempt = 1; attempt <= 20; attempt++) {
    const r = await run("timeout", ["900", "gradle", "test", "--console=plain", "--no-daemon"], repo, BASE_ENV);
    if (r.code === 0) {
      write(BASE_ENV["GRADLE_USER_HOME"]!, { "init.d/offline.gradle": "gradle.startParameter.offline = true\n" });
      return true;
    }
    console.log(`  gradle cache not filled (attempt ${attempt}): ${line(r.out, /429|Could not|error/i).slice(0, 160)}`);
    if (attempt < 20) await Bun.sleep(60_000);
  }
  return false;
}

type Case = "correct" | "wrong" | "missing";
type Surface = "run" | "verify";
interface Row { runner: string; kind: Case; surface: Surface; got: string; ok: boolean; why: string; secs: number; skipped?: boolean; log: string }

function repoFor(s: Stack, kind: Case, surface: Surface): string {
  const dir = join(WORK, `${s.runner}-${kind}-${surface}`), repo = join(dir, "repo");
  write(repo, { ...s.files, ...(kind === "missing" ? s.missing : {}) });
  const git = (...a: string[]): void => { sh("git", ["-c", "user.name=stacks", "-c", "user.email=stacks@example.invalid", ...a], repo); };
  git("init", "-q", "-b", "main"); git("config", "user.name", "stacks"); git("config", "user.email", "stacks@example.invalid"); git("add", "-A", "."); git("commit", "-q", "-m", "base");
  if (s.npm) {
    const from = npmInstall(s.npm);
    if (from) cpSync(join(from, "node_modules"), join(repo, "node_modules"), { recursive: true, verbatimSymlinks: true });
  }
  return repo;
}

const line = (out: string, re: RegExp): string => (out.split("\n").find((l) => re.test(l)) ?? "").trim();
function receipt(repo: string): { checks?: { name?: string; result?: string }[]; not_proven?: unknown } {
  const runs = join(repo, ".loki/runs");
  for (const d of existsSync(runs) ? readdirSync(runs) : []) if (existsSync(join(runs, d, "receipt.json"))) return JSON.parse(readFileSync(join(runs, d, "receipt.json"), "utf8"));
  return {};
}
/** A check that runs the repo's tests, not a linter or a scan. */
const isTest = (name = ""): boolean => !/^(lint:|security scan)/.test(name);

async function leg(s: Stack, kind: Case, surface: Surface): Promise<Row> {
  const base = { runner: s.runner, kind, surface };
  if (Bun.which(s.tool) === null) return { ...base, got: "not run", ok: false, skipped: true, why: `${s.tool} is not on PATH`, secs: 0, log: "" };
  if (s.runner === "gradle" && !gradleReady) return { ...base, got: "not run", ok: false, skipped: true, why: "the package registry would not fill the cache", secs: 0, log: "" };
  if (s.npm && npmInstall(s.npm) === null) return { ...base, got: "not run", ok: false, skipped: true, why: "npm install failed", secs: 0, log: "" };
  const repo = repoFor(s, kind, surface), dir = dirname(repo);
  const change = kind === "wrong" ? s.wrong : s.fix;
  const env: NodeJS.ProcessEnv = { ...BASE_ENV, ...(kind === "missing" ? NO_REGISTRY : {}) };
  let r: { code: number; out: string; secs: number };
  if (surface === "run") {
    Object.assign(env, {
      LOKI_TS_ENTRY: join(ROOT, "loki-ts/dist/loki.js"), LOKI_E10_INVOKER: "cli", LOKI_CLAUDE_CLI: join(STUB, "claude"), PATH: `${STUB}:${process.env["PATH"]}`,
      E2E_STUB_MODE: "stack", E2E_STUB_TARGET: s.target, E2E_STUB_REPLACE: s.bug, E2E_STUB_SNIPPET: change, E2E_STUB_LOG: join(dir, "stub.log"),
      LOKI_RECEIPT_SIGNING_KEY_FILE: join(dir, "k.pem"),
    });
    let task = `fix add() in ${s.target}: add(2, 3) must return 5`;
    if (s.unsupported) {
      // The strongest case for VERIFIED: a session that did not write the change hands in a check that fails before it and passes after it.
      writeFileSync(join(dir, "proof.sh"), `#!/bin/bash\n. "$LOKI_SCRATCH/loki-check.sh"\nloki_cmd 1 "add(2, 3) returns 5" grep -qF -- '${s.fix}' ${s.target}\n`);
      env["E2E_STUB_PROVER_FILE"] = join(dir, "proof.sh");
      task = `fix add in ${s.target}\n\nAcceptance:\n- add(2, 3) returns 5\n`;
    }
    r = await run("timeout", ["900", "bash", join(ROOT, "bin/loki"), task, "--no-pr"], repo, env);
  } else {
    const file = join(repo, s.target);
    sh("git", ["checkout", "-q", "-b", "fix"], repo);
    writeFileSync(file, readFileSync(file, "utf8").replace(s.bug, () => change));
    sh("git", ["-c", "user.name=stacks", "-c", "user.email=stacks@example.invalid", "commit", "-q", "-am", "fix add"], repo);
    Object.assign(env, { LOKI_TS_ENTRY: join(ROOT, "loki-ts/dist/loki.js") });
    r = await run("timeout", ["900", "bash", join(ROOT, "bin/loki"), "verify", "main"], repo, env);
  }
  const said = surface === "run" ? /^Outcome:\s*(NOT PROVEN|[A-Z_]+)/m : /^VERDICT:\s*(NOT VERIFIED|VERIFIED|CONCERNS|BLOCKED)/m;
  const got = said.exec(r.out)?.[1] ?? (surface === "run" ? "no outcome" : `exit ${r.code}`);
  const rec = surface === "run" ? receipt(repo) : {}, checks = rec.checks ?? [];
  const verified = got === "VERIFIED" || (surface === "verify" && r.code === 0);
  const answered = got !== "no outcome" && !got.startsWith("exit ");
  let ok: boolean, why: string;
  if (s.unsupported) {
    const guided = /add a package\.json whose "test" script calls them/.test(r.out);
    ok = answered && !verified && guided;
    why = !answered ? "no answer" : verified ? "read VERIFIED" : guided ? "not verified, says how to set one up" : "no set-up guidance";
  } else if (kind === "correct" && surface === "verify" && s.noProof) {
    ok = got === "CONCERNS" && /has no before-and-after proof/.test(r.out) && !/tests failed|not checked: tests/.test(r.out);
    why = ok ? "tests passed, no before-and-after proof" : line(r.out, /^\s*(blocks|Shown by|not checked)/);
  } else if (kind === "correct" && surface === "verify") {
    ok = verified;
    why = verified ? "" : line(r.out, /^\s*(blocks|Shown by|concerns)/);
  } else if (kind === "correct") {
    // No model reads the requirements here, so NOT PROVEN is a right answer; the repo's own tests still have to have run and passed.
    const passed = checks.filter((c) => c.result === "pass" && isTest(c.name)), failed = checks.filter((c) => c.result === "fail");
    ok = (verified || got === "NOT PROVEN") && passed.length > 0 && failed.length === 0;
    why = ok ? "its tests ran and passed" : failed.length ? `a check failed: ${failed[0]!.name}` : passed.length ? "" : "no test of the repo ran and passed";
  } else if (kind === "wrong") {
    const failed = surface === "run" ? checks.some((c) => c.result === "fail" && isTest(c.name)) : /tests failed/.test(r.out) || /\(failed: [^)]*tests/.test(r.out);
    ok = answered && !verified && failed;
    why = verified ? "read VERIFIED" : failed ? "the failing test is reported" : "no test failure is reported";
  } else {
    const handoff = join(repo, ".loki/review/HANDOFF.md");
    const told = surface === "run" ? [r.out.slice(Math.max(0, r.out.indexOf("\nOutcome:"))), JSON.stringify(rec.not_proven ?? []), existsSync(handoff) ? readFileSync(handoff, "utf8") : ""].join("\n") : r.out;
    // The product's own sentence, so a quoted source line holding the name does not count.
    const named = new RegExp(`was not found: [^ ]*(?:${s.absent!.source})`).test(told);
    ok = answered && !verified && named;
    why = verified ? "read VERIFIED" : named ? "names the missing dependency" : "the answer does not name the missing dependency";
  }
  writeFileSync(join(dir, "out.txt"), r.out);
  return { ...base, got, ok, why: why.slice(0, 160), secs: r.secs, log: r.out };
}

// ---- run it ----
const gradleStack = STACKS.find((s) => s.runner === "gradle")!;
const gradleReady = (only.length && !only.includes("gradle")) || Bun.which("gradle") === null || (await warmGradle(gradleStack));
const legs: (() => Promise<Row>)[] = [];
for (const s of STACKS) {
  if (only.length && !only.includes(s.runner)) continue;
  for (const kind of (s.unsupported ? ["correct"] : s.missing ? ["correct", "wrong", "missing"] : ["correct", "wrong"]) as Case[]) for (const surface of ["run", "verify"] as Surface[]) legs.push(() => leg(s, kind, surface));
}
const rows: Row[] = new Array(legs.length);
let next = 0;
await Promise.all(Array.from({ length: JOBS }, async () => {
  while (next < legs.length) {
    const i = next++;
    rows[i] = await legs[i]!();
    const r = rows[i]!;
    console.log(`  ${r.skipped ? "SKIP" : r.ok ? "PASS" : "FAIL"}: ${r.runner} ${r.kind} (${r.surface}): ${r.got}${r.why ? `: ${r.why}` : ""} [${r.secs}s]`);
    if (!r.ok && !r.skipped && process.env["LOKI_STACKS_SHOW"] === "1") console.log(r.log.split("\n").slice(-30).map((l) => `    | ${l}`).join("\n"));
  }
}));

// A Gradle build leaves a daemon behind; this stops the ones of this rehearsal's own Gradle home, before its folder goes.
if (existsSync(BASE_ENV["GRADLE_USER_HOME"]!) && Bun.which("gradle") !== null) sh("gradle", ["--stop"], WORK, BASE_ENV);

// ---- what was measured ----
const cell = (rs: Row[], kind: Case, surface: Surface): string => {
  const r = rs.find((x) => x.kind === kind && x.surface === surface);
  return !r ? "-" : r.skipped ? "not run" : `${r.got}${r.ok ? "" : " (WRONG)"}`;
};
console.log("\nMeasured (our own rehearsal; one sample per cell; stub provider, no model call)\n");
console.log("| runner | correct fix: run / verify | wrong fix: run / verify | missing dependency: run / verify |\n|---|---|---|---|");
for (const s of STACKS) {
  const rs = rows.filter((r) => r.runner === s.runner);
  if (rs.length === 0) continue;
  console.log(`| ${s.runner}${s.unsupported ? " (unsupported)" : ""} | ${["correct", "wrong", "missing"].map((k) => `${cell(rs, k as Case, "run")} / ${cell(rs, k as Case, "verify")}`).join(" | ")} |`);
}
const ran = rows.filter((r) => !r.skipped), bad = ran.filter((r) => !r.ok);
console.log(`\n${ran.length - bad.length} right, ${bad.length} wrong, ${rows.length - ran.length} not run, of ${rows.length} cells; ${Math.round(ran.reduce((a, r) => a + r.secs, 0))}s of run time`);
if (ran.some((r) => r.got === "VERIFIED" && (r.kind !== "correct" || STACKS.find((s) => s.runner === r.runner)?.unsupported))) console.log("A change that must not read VERIFIED read VERIFIED.");
const required = process.env["LOKI_STACKS_REQUIRE"] === "1" && rows.length > ran.length;
process.exit(bad.length === 0 && ran.length > 0 && !required ? 0 : 1);
