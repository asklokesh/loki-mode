import "./home-guard.ts";
// Guard cases for the system readers in the plan stage (estate/plan_feed.ts). `bun estate-plan.ts <repo root> <work dir>` prints "OK <leg>" or "NO <leg>".
// No model is asked: LOKI_JUDGE=0, so the stage reaches the readers' question by itself.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = process.argv[2]!, WORK = process.argv[3]!;
const plan = (await import(join(ROOT, "loki-ts/src/engine10/stages/plan.ts"))) as typeof import("../../../loki-ts/src/engine10/stages/plan.ts");
process.env["LOKI_JUDGE"] = "0";
delete process.env["LOKI_INTENT_TTY"];
delete process.env["LOKI_E10_ASSUME"];

function repo(name: string, files: Record<string, string>): { repoDir: string; runDir: string } {
  const repoDir = join(WORK, name, "repo"), runDir = join(WORK, name, "run");
  mkdirSync(runDir, { recursive: true });
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(repoDir, path)), { recursive: true }); writeFileSync(join(repoDir, path), text); }
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "add", ...Object.keys(files)]);
  return { repoDir, runDir };
}
const stage = async (r: { repoDir: string; runDir: string }, task: string) => plan.understandFor({ ...r, baseSha: "", emit: (() => {}) as never }, undefined, task, null, null);
const leg = async (name: string, ok: () => Promise<boolean>): Promise<void> => {
  let pass = false; try { pass = await ok(); } catch (e) { process.stderr.write(`${name}: ${String(e)}\n`); }
  console.log(`${pass ? "OK" : "NO"} ${name}`);
};

await leg("no system: nothing is added and the run goes on", async () => {
  const r = repo("none", { "notes.txt": "hello\n" }), task = "Change notes.txt";
  const { blocks } = plan.understandEvidence(r, task, undefined, null, null), got = await stage(r, task);
  return !blocks.some((b) => b.startsWith("Read from files")) && !got.stop && got.data["estate"] === undefined;
});
// a MySQL file is one the SQL reader says it does not read
const unread = { "db/sync.sql": "DELIMITER $$\nCREATE PROCEDURE sync() BEGIN SELECT 1; END$$\n" };
await leg("a touched file that was not read asks", async () => {
  const r = repo("unread", unread), task = "Change db/sync.sql";
  const { blocks } = plan.understandEvidence(r, task, undefined, null, null), got = await stage(r, task);
  return blocks.some((b) => b.includes("Not read:") && b.includes("db/sync.sql")) && got.stop && got.data["question_blocked"] === true && String(got.data["spec_conflict_reason"]).includes("estate-list.txt") && readFileSync(join(r.runDir, "estate-list.txt"), "utf8").includes("db/sync.sql");
});
await leg("a default never goes on", async () => {
  process.env["LOKI_E10_ASSUME"] = "1";
  try { const got = await stage(repo("assume", unread), "Change db/sync.sql"); return got.stop && got.data["question_blocked"] === true; }
  finally { delete process.env["LOKI_E10_ASSUME"]; }
});
