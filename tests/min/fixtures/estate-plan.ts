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
// mainframe source: two programs share a copybook, one writes a file that a job step gives a dataset
const feeds = (await import(join(ROOT, "loki-ts/src/estate/plan_feed.ts"))) as typeof import("../../../loki-ts/src/estate/plan_feed.ts");
const cobol = (await import(join(ROOT, "loki-ts/src/estate/cobol.ts"))) as typeof import("../../../loki-ts/src/estate/cobol.ts");
const lines = (...l: string[]): string => `${l.join("\n")}\n`;
const program = (name: string, ...rest: string[]): string => lines("       IDENTIFICATION DIVISION.", `       PROGRAM-ID. ${name}.`, ...rest);
const mainframe = {
  "src/CUSTUPD.cbl": program("CUSTUPD", "       ENVIRONMENT DIVISION.", "       INPUT-OUTPUT SECTION.", "       FILE-CONTROL.", "           SELECT OUT-FILE ASSIGN TO CUSTOUT.",
    "       DATA DIVISION.", "       FILE SECTION.", "       FD  OUT-FILE.", "       COPY CUSTREC.", "       PROCEDURE DIVISION.", "           OPEN OUTPUT OUT-FILE.", "           WRITE CUST-REC.", "           CLOSE OUT-FILE.", "           GOBACK."),
  "cpy/CUSTREC.cpy": lines("       01  CUST-REC.", "           05  CUST-ID PIC X(8)."),
  "jobs/NIGHT.jcl": lines("//NIGHT    JOB (A),'N'", "//STEP1    EXEC PGM=CUSTUPD", "//CUSTOUT  DD DSN=PROD.CUST.OUT,DISP=OLD"),
};
const shared = { ...mainframe, "src/CUSTRPT.cbl": program("CUSTRPT", "       DATA DIVISION.", "       WORKING-STORAGE SECTION.", "       COPY CUSTREC.", "       PROCEDURE DIVISION.", "           GOBACK.") };
const fed = (name: string, files: Record<string, string>, touched: string[]) => feeds.estateFeed(repo(name, files).repoDir, Object.keys(files), touched);

await leg("a tree of COBOL, a copybook and JCL is detected by name", async () => {
  const names = Object.keys(mainframe);
  return names.length === 3 && names.every((n) => feeds.mayHoldSystem([n])) && fed("named", mainframe, ["src/CUSTUPD.cbl"]).block !== null;
});
await leg("a touched copybook included by two programs asks", async () => {
  const got = fed("copybook", shared, ["cpy/CUSTREC.cpy"]);
  return got.data.dependents === 2 && got.question !== null && got.question.question.includes("Dependents: 2.") && !got.question.question.includes("Jobs:");
});
await leg("a copybook a touched program includes does not ask by itself", async () => {
  const got = fed("included", { "src/CUSTRPT.cbl": shared["src/CUSTRPT.cbl"], "cpy/CUSTREC.cpy": shared["cpy/CUSTREC.cpy"] }, ["src/CUSTRPT.cbl"]);
  return got.block !== null && got.question === null && got.data.uses === 0;
});
await leg("a touched program lists the dataset it writes under uses", async () => {
  const got = fed("uses", mainframe, ["src/CUSTUPD.cbl"]);
  return (got.block ?? "").includes("\n  uses dataset:PROD.CUST.OUT (writes, jobs/NIGHT.jcl:3") && (got.data.uses ?? 0) > 0;
});
await leg("a utility two jobs run does not put the other job on the list", async () => {
  const jcl = (job: string): string => lines(`//${job}    JOB (A),'N'`, "//STEP1    EXEC PGM=IDCAMS");
  const got = fed("utility", { ...mainframe, "jobs/A.jcl": jcl("AJOB"), "jobs/B.jcl": jcl("BJOB") }, ["jobs/A.jcl"]);
  return !(got.block ?? "").includes("BJOB") && !(got.block ?? "").includes("jobs/B.jcl");
});
await leg("a clipped card line keeps the counts and loses the path's end", async () => {
  const q = `${feeds.ESTATE_ASK} The list: /${"deep/".repeat(60)}estate-list.txt. Touched units: 4. Dependents: 9. Not read: 2.`;
  const said = plan.questionSummary(q);
  return said.length <= 240 && said.includes("Touched units: 4. Dependents: 9. Not read: 2.");
});
await leg("a touched job step asks and a default never goes on", async () => {
  process.env["LOKI_E10_ASSUME"] = "1";
  try {
    const r = repo("job", mainframe), got = await stage(r, "Change jobs/NIGHT.jcl");
    return got.stop && got.data["question_blocked"] === true && String(got.data["spec_conflict_reason"]).includes("Jobs: 1.") && readFileSync(join(r.runDir, "estate-list.txt"), "utf8").includes("Loki starts, reorders or reruns no job");
  } finally { delete process.env["LOKI_E10_ASSUME"]; }
});
await leg("a reader that throws leaves the counts unknown, never zero", async () => {
  const real = cobol.reader.read;
  cobol.reader.read = () => { throw new Error("planted"); };
  try {
    const got = fed("throws", mainframe, ["src/CUSTUPD.cbl"]);
    return got.data.touched === null && got.data.dependents === null && got.data.uses === null && !(got.block ?? "").includes("no unit of a read system") && (got.question?.question ?? "").includes("Dependents: unknown.") && feeds.estateStopped(new Error("planted")).data.uses === null;
  } finally { cobol.reader.read = real; }
});

// Salesforce metadata layout with no sfdx-project.json: no reader detects it
await leg("Salesforce files no reader detects are a not read row and a question, a LaTeX .cls is not", async () => {
  const got = fed("orphan", { "src/classes/Billing.cls": "public class Billing {}\n", "src/classes/Billing.cls-meta.xml": "<ApexClass/>\n" }, ["src/classes/Billing.cls"]);
  const tex = fed("latex", { "paper.cls": "\\ProvidesClass{paper}\n" }, ["paper.cls"]);
  return (got.block ?? "").includes("dependents unknown") && got.question !== null && got.question.question.includes("Dependents: unknown.") && got.data.dependents === null && tex.block === null && tex.question === null;
});
