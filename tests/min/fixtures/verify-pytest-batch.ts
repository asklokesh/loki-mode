import "./home-guard.ts";
// Driver for the pytest batch of the verify stage (loki-ts/src/engine10/stages/verify.ts runPytestBatches), run by tests/min/scope-and-fix.sh.
// Hermetic: a stand-in .venv/bin/python prints the given summary, copies the given JUnit report and counts its calls. No pytest, no network.
// Prints "PASS <leg>" or "FAIL <leg>: <why>". Usage: HOME=<tmp>/home bun verify-pytest-batch.ts <repo root> <tmp dir>
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const v = await import(join(ROOT, "loki-ts/src/engine10/stages/verify.ts"));
const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try { await f(); out.push(`PASS pytest batch: ${name}`); } catch (e) { out.push(`FAIL pytest batch: ${name}: ${(e as Error).message.slice(0, 400)}`); }
};
const eq = (a: unknown, b: unknown, what: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };

const PY = `#!/bin/sh
[ "$1" = "-c" ] && exit 0
for a; do case "$a" in --junitxml=*) xml="\${a#--junitxml=}" ;; esac; done
echo "$*" >> calls.log
[ -f report.xml ] && cp report.xml "$xml"
cat out.txt
exit "$(cat rc)"
`;
const FILES = ["test_a.py", "test_b.py", "test_c.py"];
const tests = FILES.map((path) => ({ runner: "pytest", path }));
/** One <testcase>; `file` "" leaves the attribute out. */
const tc = (file: string, name: string, child = ""): string => `<testcase classname="${file.replace(/\.py$/, "") || "x"}" name="${name}"${file ? ` file="${file}"` : ""}>${child}</testcase>`;
const report = (cases: string[]): string => {
  const has = (tag: string): number => cases.filter((c) => c.includes(`<${tag}`)).length;
  return `<?xml version="1.0"?><testsuites><testsuite name="pytest" tests="${cases.length}" failures="${has("failure")}" errors="0" skipped="${has("skipped")}">${cases.join("")}</testsuite></testsuites>`;
};
const GREEN = [tc("test_a.py", "t1"), tc("test_a.py", "t2"), tc("test_a.py", "t3", `<skipped type="pytest.skip" message="s"/>`), tc("test_b.py", "t1"), tc("test_c.py", "t1")];
let repos = 0;
async function run(xml: string | null, summary: string, rc = 0): Promise<{ got: [string, string, number, number][]; calls: number }> {
  const repo = join(T, `r${++repos}`);
  mkdirSync(join(repo, ".venv", "bin"), { recursive: true });
  writeFileSync(join(repo, ".venv", "bin", "python"), PY);
  chmodSync(join(repo, ".venv", "bin", "python"), 0o755);
  for (const f of FILES) writeFileSync(join(repo, f), "def test_t1():\n    pass\n");
  if (xml !== null) writeFileSync(join(repo, "report.xml"), xml);
  writeFileSync(join(repo, "out.txt"), `${summary}\n`);
  writeFileSync(join(repo, "rc"), String(rc));
  const ctx = { repoDir: repo, baseSha: "HEAD", emit: () => {} };
  const got = await v.runPytestBatches(ctx, tests, null, new AbortController().signal, () => {});
  const log = join(repo, "calls.log");
  return { got: [...got.values()].map((c: any) => [c.name, c.result, c.n, c.sk]), calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0 };
}
const vouched = (r: { got: [string, string, number, number][] }): string[] => r.got.map((g) => g[0]);
const name = (f: string): string => v.testCheckName({ runner: "pytest", path: f });

await leg("all green is one process and each file has its own count", async () => {
  const r = await run(report(GREEN), "4 passed, 1 skipped in 0.10s");
  eq([r.calls, r.got], [1, [[name("test_a.py"), "pass", 2, 1], [name("test_b.py"), "pass", 1, 0], [name("test_c.py"), "pass", 1, 0]]], "calls and checks");
});
await leg("one red file leaves every file to its own run", async () => {
  const red = [...GREEN.slice(0, 4), tc("test_c.py", "t1", `<failure message="boom">x</failure>`)];
  eq((await run(report(red), "1 failed, 3 passed, 1 skipped in 0.10s", 1)).got, [], "vouched");
});
await leg("a case without a file vouches for nothing", async () => {
  eq((await run(report([...GREEN, tc("", "t9")]), "5 passed, 1 skipped in 0.10s")).got, [], "vouched");
});
await leg("counts that do not add up to the run's vouch for nothing", async () => {
  eq((await run(report(GREEN), "5 passed, 1 skipped in 0.10s")).got, [], "vouched");
});
await leg("a file with an xfail is not vouched for", async () => {
  const xf = [...GREEN, tc("test_b.py", "t2", `<skipped type="pytest.xfail" message="known"/>`)];
  eq(vouched(await run(report(xf), "4 passed, 1 skipped, 1 xfailed in 0.10s")), [name("test_a.py"), name("test_c.py")], "vouched");
});
await leg("an xpass in the summary vouches for nothing", async () => {
  eq((await run(report(GREEN), "4 passed, 1 skipped, 1 xpassed in 0.10s")).got, [], "vouched");
});
await leg("a file whose cases are all skipped is not vouched for", async () => {
  // a module skipped as a whole, as pytest writes it: no classname, the module as the name
  const sk = [...GREEN.slice(0, 4), `<testcase classname="" name="test_c" file="test_c.py"><skipped type="pytest.skip" message="s"/></testcase>`];
  eq(vouched(await run(report(sk), "3 passed, 2 skipped in 0.10s")), [name("test_a.py"), name("test_b.py")], "vouched");
});
await leg("a coverage threshold in the run vouches for nothing", async () => {
  eq((await run(report(GREEN), "Required test coverage of 80% reached. Total coverage: 91.00%\n4 passed, 1 skipped in 0.10s")).got, [], "vouched");
});
await leg("cases under two different directories vouch for nothing", async () => {
  const other = `<testcase classname="sub.test_a" name="t1" file="sub/test_a.py"></testcase>`;
  eq((await run(report([...GREEN, other]), "5 passed, 1 skipped in 0.10s")).got, [], "vouched");
});
await leg("no report written vouches for nothing", async () => {
  eq((await run(null, "4 passed, 1 skipped in 0.10s")).got, [], "vouched");
});
await leg("LOKI_E10_VERIFY_BATCH=0, a task-named file and an edited file are never members", () => {
  const f = (i: number, env: Record<string, string>): boolean => v.pytestBatchable(tests[i], new Set([name("test_a.py")]), ["test_b.py"], env);
  eq([f(2, {}), f(2, { LOKI_E10_VERIFY_BATCH: "0" }), f(0, {}), f(1, {})], [true, false, false, false], "eligibility");
});

console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
