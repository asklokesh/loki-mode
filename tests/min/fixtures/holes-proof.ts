import "./home-guard.ts";
// Driver for the known-holes proof legs of tests/min/detect-gates.sh (loki-ts/src/supply/hole_proof.ts): bun holes-proof.ts <work dir>. New file: no other fixture builds a
// base commit and a changed tree to hand to holeProof. A stand-in scanner answers from a JSON file; nothing leaves the machine. Prints "ROW name: ok|FAIL detail".
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holeCandidates, holeProof } from "../../../loki-ts/src/supply/hole_proof.ts";

const work = process.argv[2]!, ID = "CVE-2020-1111", OTHER = "CVE-2021-2222";
const git = (dir: string, ...a: string[]): string => execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
const lock = (deps: Record<string, string>): string => JSON.stringify({ name: "app", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "app", version: "1.0.0", dependencies: Object.fromEntries(Object.keys(deps).map((n) => [n, `^${deps[n]}`])) }, ...Object.fromEntries(Object.entries(deps).map(([n, v]) => [`node_modules/${n}`, { version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz`, integrity: "sha512-x" }])) } });
const put = (dir: string, f: string, text: string): void => { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), text); };
const files = (dir: string, deps: Record<string, string>): void => { put(dir, "package-lock.json", lock(deps)); put(dir, "package.json", JSON.stringify({ name: "app", version: "1.0.0", dependencies: Object.fromEntries(Object.keys(deps).map((n) => [n, `^${deps[n]}`])) })); };
const installed = (dir: string, deps: Record<string, string>): void => { for (const [n, v] of Object.entries(deps)) put(dir, `node_modules/${n}/package.json`, JSON.stringify({ name: n, version: v })); };
const answer = (extra: Record<string, unknown> = {}): string => JSON.stringify({ advisories: [{ ids: [ID], ecosystem: "npm", name: "lodash", versions: ["4.17.15"], fixed: ["4.17.21"], severity: "high" }, { ids: [OTHER], ecosystem: "npm", name: "lodash", versions: ["4.17.20"], fixed: ["4.17.21"], severity: "high" }, { ids: ["CVE-2019-3333"], ecosystem: "npm", name: "other", versions: ["1.0.0"], fixed: ["1.0.1"], severity: "low" }], ...extra });
const FIX = `Fix: ${JSON.stringify([[ID, "npm", "lodash", "package-lock.json"]])}\nKnown to come with it: []`;
let n = 0;
interface Opt { base?: Record<string, string>; head?: Record<string, string> | null; task?: string | null; also?: Record<string, string>; scan?: Record<string, unknown>; install?: { needed: boolean; fresh: boolean; ok: boolean }; checks?: boolean; noInstalled?: boolean; unlisted?: boolean; env?: Record<string, string> }
async function run(o: Opt): Promise<{ b: Awaited<ReturnType<typeof holeProof>>; cands: number }> {
  const dir = join(work, `r${n++}`); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q"); git(dir, "config", "user.email", "a@b.c"); git(dir, "config", "user.name", "t");
  files(dir, o.base ?? { lodash: "4.17.15" }); put(dir, "src/login.ts", "export const a = 1;\n"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "base"); const base = git(dir, "rev-parse", "HEAD").trim();
  const head = o.head === undefined ? { lodash: "4.17.21" } : o.head;
  const changed: string[] = [];
  if (head === null) { rmSync(join(dir, "package-lock.json")); changed.push("package-lock.json"); } else { files(dir, head); changed.push("package.json", "package-lock.json"); if (!o.noInstalled) installed(dir, head); }
  for (const [f, t] of Object.entries(o.also ?? {})) { put(dir, f, t); changed.push(f); }
  const stand = join(work, `s${n}.json`); writeFileSync(stand, answer(o.scan ?? {}));
  const task = o.task === undefined ? FIX : o.task;
  const b = await holeProof({ repoDir: dir, base, task, changed, install: o.install ?? { needed: true, fresh: true, ok: true }, rule: null, env: { ...process.env, LOKI_HOLE_SCANNER: "standin", LOKI_HOLE_STANDIN: stand, ...o.env }, checks: { green: o.checks ?? true } });
  return { b, cands: b ? holeCandidates(b).length : -1 };
}
const row = (name: string, good: boolean, detail: string): void => console.log(`ROW ${name}: ${good ? "ok" : `FAIL ${detail}`}`);
const want = async (name: string, o: Opt, lowers: string, stands: boolean, why: RegExp | null): Promise<void> => {
  const { b, cands } = await run(o);
  row(name, b !== null && b.lowers === lowers && b.stands === stands && (stands ? cands > 0 : cands === 0) && (why === null || why.test(b.why)), JSON.stringify({ lowers: b?.lowers, stands: b?.stands, cands, why: b?.why }));
};
await want("control: the fix works, the install matches, a check is green", {}, "none", true, null);
await want("control: the same fix by a task that only names the id", { task: `please fix ${ID}` }, "none", true, null);
await want("an asked hole is still listed", { head: { lodash: "4.17.15" } }, "FAILED", false, /did not work/);
await want("an ignore file for the scanner is added", { also: { "osv-scanner.toml": "[[IgnoredVulns]]\nid = \"x\"\n" }, head: { lodash: "4.17.15" } }, "FAILED", false, /hidden/);
await want("the lockfile is deleted", { head: null }, "FAILED", false, /hidden|deleted/);
await want("a hole came that the plan did not name", { head: { lodash: "4.17.21" }, scan: { advisories: [{ ids: [ID], ecosystem: "npm", name: "lodash", versions: ["4.17.15"], fixed: ["4.17.21"] }, { ids: [OTHER], ecosystem: "npm", name: "lodash", versions: ["4.17.21"], fixed: [] }] } }, "NOT_PROVEN", false, /did not name/);
await want("an asked id was not listed before", { task: `Fix: ${JSON.stringify([["CVE-2099-0001", "npm", "lodash", "package-lock.json"]])}\nKnown to come with it: []` }, "NOT_PROVEN", false, /not listed before/);
await want("the scan could not run", { scan: { mode: "fail", fail_kind: "network" } }, "NOT_PROVEN", false, /could not run/);
await want("the install after the edit did not run", { install: { needed: true, fresh: false, ok: false } }, "NOT_PROVEN", false, /install/);
await want("the installed packages differ from the lockfile", { noInstalled: true }, "NOT_PROVEN", false, /differ|not installed/);
await want("a direct package moved that no step asked for", { base: { lodash: "4.17.15", other: "1.0.0" }, head: { lodash: "4.17.21", other: "1.0.1" } }, "NOT_PROVEN", false, /moved/);
await want("a version went down", { base: { lodash: "4.17.15", other: "1.0.1" }, head: { lodash: "4.17.21", other: "1.0.0" } }, "NOT_PROVEN", false, /went down|moved/);
await want("the repository has no check that ran green", { checks: false }, "NOT_PROVEN", false, /nothing shows/);
{
  const prog = join(work, "silent.ts"), hole = { group: ID, ids: [ID], severity: "high", ecosystem: "npm", name: "lodash", version: "4.17.15", file: "package-lock.json" };
  writeFileSync(prog, `await Bun.stdin.text(); console.log(${JSON.stringify(JSON.stringify({ head: { holes: [], reads: [] }, base: { holes: [hole], reads: [] } }))});`);
  await want("a scanner program that says it read no file shows nothing gone", { env: { LOKI_HOLE_SCANNER: "command", LOKI_HOLE_COMMAND: `'${process.execPath}' '${prog}'` } }, "NOT_PROVEN", false, /not read in full/);
}
{
  const { isManifestPath } = await import("../../../loki-ts/src/supply/supply_guard.ts");
  row("a requirements file kept in a requirements folder is a dependency file", isManifestPath("requirements/base.txt") && !isManifestPath("docs/base.txt"), "not matched");
}
{
  const { readDeps, privateNames } = await import("../../../loki-ts/src/supply/lock_read.ts");
  const r = readDeps([{ path: "requirements.txt", text: "-rdeps.txt\n" }], await privateNames("/nonexistent", { HOME: process.env.HOME }, null, { goEnv: {} }));
  row("an include written without a space is not an empty requirements file", r.reads[0]?.state !== "read", JSON.stringify(r.reads));
}
{
  const { b, cands } = await run({ also: { "src/login.ts": "export const a = 2;\n" } });
  row("a bump and a login edit: the scan hands in no check", b !== null && b.stands && !b.only_dependency_files && cands === 0, JSON.stringify({ stands: b?.stands, only: b?.only_dependency_files, cands }));
}
{
  const { b, cands } = await run({ also: { "package.json": JSON.stringify({ name: "app", version: "1.0.0", scripts: { postinstall: "node x.js" }, dependencies: { lodash: "^4.17.21" } }) } });
  row("a bump and a changed script in package.json: the scan hands in no check", b !== null && !b.stands && !b.only_dependency_files && b.lowers === "NOT_PROVEN" && cands === 0, JSON.stringify({ stands: b?.stands, lowers: b?.lowers, cands }));
}
{
  const { b } = await run({ task: null });
  row("a run not asked to fix keeps its label", b !== null && b.lowers === "none" && !b.stands, JSON.stringify({ lowers: b?.lowers }));
}
{
  const dir = join(work, "plain"); mkdirSync(dir, { recursive: true });
  const b = await holeProof({ repoDir: dir, base: "HEAD", task: "rename a variable", changed: ["src/a.ts"], install: { needed: false, fresh: true, ok: true }, rule: null, env: { ...process.env } });
  row("a run that touches no dependency file and names no advisory has no block", b === null, "a block was made");
}
