import "./home-guard.ts";
// Driver for tests/min/verify-pr.sh: the signed statements of verify-pr and of a planted run, written, checked and compared, with fake deps: no docker,
// no gh, no container. New file: the other verify-pr fixtures are owned elsewhere. Usage: bun verify-pr-statement.ts <repo root> <tmp dir>
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const at = (f: string) => join(ROOT!, "loki-ts/src", f);
const vp = await import(at("commands/verify_pr.ts"));
const vh = await import(at("commands/verify_pr_history.ts"));
const { runPlantedJob, PLANTED_STATEMENT } = await import(at("commands/verify_pr_planted.ts"));
const verify = await import(at("engine10/verify_cmd.ts"));

const expect = (leg: string, cond: boolean, why: string) => {
  if (!cond) process.exitCode = 1;
  console.log(cond ? `  PASS: ${leg}` : `  FAIL: ${leg}: ${why}`);
};
const put = (dir: string, files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), text); } };
mkdirSync(TMP!, { recursive: true });

const pair = generateKeyPairSync("ed25519");
const PEM = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const pubFile = join(TMP!, "key.pem");
writeFileSync(pubFile, pair.publicKey.export({ type: "spki", format: "pem" }) as string);
const goodKey = () => { process.env["LOKI_RECEIPT_SIGNING_KEY"] = PEM; };
const badKey = () => { process.env["LOKI_RECEIPT_SIGNING_KEY"] = "not a key"; };
/** `loki verify --pubkey KEY PATH`: its exit code, with what it prints kept off this driver's lines. */
async function verified(path: string): Promise<number | null> {
  const write = process.stdout.write;
  process.stdout.write = (() => true) as typeof write;
  try { return await verify.main(["--pubkey", pubFile, path]); } finally { process.stdout.write = write; }
}

const report = (fail?: string) => `<?xml version="1.0"?>\n<testsuites tests="1" failures="${fail ? 1 : 0}">\n<testsuite name="t">\n<testcase classname="tests/calc.test.ts" name="doubles">${fail ? `<failure message="${fail}">${fail}</failure>` : ""}</testcase>\n</testsuite>\n</testsuites>`;
const ran = (exit: number, xml: string) => ({ status: "COMPLETED", exit_code: exit, detail: "ok", output: "", report: xml });
const BASE = { "package.json": JSON.stringify({ name: "calc", scripts: { test: "vitest run" }, devDependencies: { vitest: "^2" } }), "package-lock.json": "{}", "src/calc.ts": "export function double(x: number) { return x * 2 }\n", "tests/calc.test.ts": "old test\n" };

let n = 0;
/** One plain check. `issue`: a trusted linked issue names the check, and the pull request changes the source only; else it brings its own test. */
async function check(o: { issue: boolean; sideBase?: string; blocked?: boolean }, out = join(TMP!, `out${n}`), argv: string[] = []) {
  const d = join(TMP!, `t${n++}`), baseDir = join(d, "base"), headDir = join(d, "head");
  const head = { "src/calc.ts": "export function double(x: number) { return x + x }\n", ...(o.issue ? {} : { "tests/calc.test.ts": "new test\n" }) };
  put(baseDir, BASE);
  put(headDir, { ...BASE, ...head });
  const changed = Object.keys(head), body = o.issue ? "Check: `npx vitest run tests/calc.test.ts`" : "";
  let text = "", said = "";
  const code: number = await vp.runVerifyPr(["o/r#1", ...argv], {
    prMeta: () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40), cloneUrl: "x", issueRefs: o.issue ? ["o/r#2"] : [], files: changed, sideBase: o.sideBase, change: { logins: ["dev"], firstCommitAt: "2026-01-02T00:00:00Z" } }),
    issue: () => ({ body, versions: [{ at: "2026-01-01T00:00:00Z", author: "o", bot: false, text: body }], repo: "o/r", author: "o", authorAssociation: "OWNER" }),
    checkout: () => ({ baseDir, headDir, changed, merge: { state: "same" } }),
    current: () => ({ head: "b".repeat(40), target: "a".repeat(40) }),
    // no code runs here: the source change is what passes, and the run with the marks enters each one
    sandbox: (dir: string, cmd: string) => {
      const tag = /printf '\\n([0-9a-f]{32})\\n'/.exec(cmd)?.[1];
      const fixed = readFileSync(join(dir, "src/calc.ts"), "utf8").includes("x + x");
      const got = /^(?:cd .+ && )?npm test/.test(cmd) || fixed ? ran(0, report()) : ran(1, report("expected 3 to be 4"));
      return tag ? { ...got, report: `${got.report}\n${tag}\n${Array.from({ length: 50 }, (_, i) => i + 1).join("\n")}\n` } : got;
    },
    packageSuites: vp.defaultPackageSuites,
    // everything else realDeps would reach a service or gh for is taken out
    findings: undefined, services: undefined, workflows: undefined, depFiles: undefined,
    image: () => ({ image: "img", kind: "node" }),
    install: (_d: string, s: string) => (o.blocked ? { blocked: "no dependencies" } : { deps: `/deps-${s}`, note: `installed ${s}` }),
    outDir: out, env: {}, out: (s: string) => { text += s; }, err: (s: string) => { said += s; },
  });
  const path = join(out, vp.PR_STATEMENT);
  const result = JSON.parse(readFileSync(join(out, "verify-pr-result.json"), "utf8"));
  return { code, out, path, text, said, result };
}

const cwd = process.cwd();
process.chdir(TMP!);
try {
  goodKey();
  expect("a path with a space or a quote is printed as one argument", vp.checkLine("/a b/it's.json").includes(`--pubkey KEY '/a b/it'\\''s.json'.`) && vp.checkLine("/a/b.json").includes("--pubkey KEY /a/b.json."), vp.checkLine("/a b/it's.json"));
  for (const [name, o, want, verdict] of [["VERIFIED", { issue: true }, 0, "VERIFIED"], ["TESTED", { issue: false }, 4, "TESTED"], ["a limit", { issue: true, sideBase: "release" }, 4, "VERIFIED"]] as const) {
    const r = await check(o);
    const got = existsSync(r.path) ? await verified(r.path) : null;
    if (name === "VERIFIED" && existsSync(r.path)) copyFileSync(r.path, "verified.dsse.json");
    expect(`the statement of ${name} checks with exit ${want}`, got === want && r.result.verdict === verdict && (name !== "a limit" || !!r.result.limit) && r.text.includes(`Signed record: ${r.path} (key `) && r.text.includes(`loki verify --pubkey KEY ${r.path}`), `exit ${got}, ${r.result.verdict}, limit ${r.result.limit}: ${r.text}${r.said}`);
  }
  const stopped = await check({ issue: true, blocked: true });
  expect("a check that could not run signs nothing and says that is why", !existsSync(stopped.path) && stopped.said.includes("no signed record was written: the check could not run"), stopped.said);
  // a name loki verify already reads another way is never answered by a statement put there
  mkdirSync("named", { recursive: true });
  for (const at of ["e10-planted", "named/receipt.json", "named/attestation.dsse.json"]) {
    copyFileSync("verified.dsse.json", at);
    expect(`a statement named ${at} is not passed as one`, (await verified(at)) !== 0, at);
  }
  const quiet = process.stderr.write; process.stderr.write = (() => true) as typeof process.stderr.write;
  let aged: number;
  try { aged = await verify.main(["--pubkey", pubFile, "--max-age", "1d", "verified.dsse.json"]); } finally { process.stderr.write = quiet; }
  expect("an option a statement cannot answer says nothing was checked", aged === 2, String(aged));
  const json = await check({ issue: true }, undefined, ["--json"]);
  expect("--json prints the result alone and still writes the statement", JSON.stringify(JSON.parse(json.text)) === JSON.stringify(json.result) && existsSync(json.path), json.text);

  const signed = await check({ issue: true });
  badKey();
  const unsigned = await check({ issue: true }, signed.out);
  expect("no key: no file, the same exit code, one line, and no older statement", unsigned.code === signed.code && !existsSync(unsigned.path) && !unsigned.text.includes("Signed record") && unsigned.said.split("\n").filter((l) => l.includes("no signed record")).length === 1, `${unsigned.code}/${signed.code}: ${unsigned.said}`);

  // a planted run whose one pull request is already judged: nothing is fetched and nothing is run
  goodKey();
  const dir = vh.historyDir(TMP!, "o/r", "planted"), file = join(dir, "pr-7.json"), path = join(dir, PLANTED_STATEMENT);
  const row = { pr: 7, id: "a", kind: "without_hunk", file: "a.js", lines: "1", wrong: true, suite: "pass", check: "verified", reason: "r", seconds: 1 };
  put(dir, { "job.json": JSON.stringify({ schema: "loki.verify-pr-planted/1", repo: "o/r", pid: 0, started_at: "2026-01-01T00:00:00Z", ended_at: null, prs: [7], versions: null }), "pr-7.json": JSON.stringify({ pr: 7, done: true, not_made: 0, rows: [row] }) });
  let lines = "";
  const job = () => { lines = ""; return runPlantedJob(dir, { env: { ...process.env }, docker: () => true }, (s: string) => { lines += s; }) as Promise<number>; };
  const status = (...more: string[]) => { let text = ""; vh.runHistory(["--history", "planted", "status", "o/r", ...more], TMP!, "github.com", {}, (s: string) => (text += s), (s: string) => (text += s)); return text; };
  const predicate = () => JSON.parse(Buffer.from(JSON.parse(readFileSync(path, "utf8")).payload, "base64").toString("utf8")).predicate;

  expect("a finished planted run is signed as complete", (await job()) === 0 && predicate().complete === true && predicate().not_made === 0 && (await verified(path)) === 4, lines);
  expect("status says where the statement is and how to check it", status().includes(`Signed record: ${path}\n`) && status().includes(`loki verify --pubkey KEY ${path}`) && JSON.parse(status("--json")).statement === path, status());

  writeFileSync(file, JSON.stringify({ pr: 7, done: true, not_made: 0, rows: [{ ...row, check: "failed" }] }));
  expect("a row edited later makes status say older", status().includes("The signed record is older than these rows.") && !status().includes("Signed record:") && JSON.parse(status("--json")).statement === null, status());

  writeFileSync(join(dir, "stop"), "");
  expect("a stopped planted run is not complete", (await job()) === 0 && predicate().complete === false, lines);

  vh.runHistory(["--history", "planted", "o/r"], TMP!, "github.com", { docker: () => true, start: () => 0, list: () => [{ number: 7, title: "t", body: "", mergedAt: "2026-01-01T00:00:00Z", others: 1 }] }, () => {}, () => {});
  expect("a new planted job removes the last run's signed record before anything runs", !existsSync(path), path);

  badKey();
  expect("a planted run that cannot sign keeps its exit code, says one line and leaves no older statement", (await job()) === 0 && !existsSync(path) && lines.split("\n").filter((l) => l.includes("no signed record")).length === 1, lines);
} finally {
  process.chdir(cwd);
  delete process.env["LOKI_RECEIPT_SIGNING_KEY"];
}
console.log("STATEMENT-DONE");
