import "./home-guard.ts";
// Guard legs for the `package` deploy target (loki-ts/src/ship/adapters/change_package.ts). Hermetic: a throwaway git repository under the work dir.
// Usage: bun estate-package.ts <repo root> <work dir>. Prints "OK <leg>" or "NO <leg>".
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [ROOT, WORK] = process.argv.slice(2) as [string, string];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const { DEPLOY_ADAPTERS, deployConformance } = await import(src("ship/adapters/index.ts"));
const { appendShip, newShipId } = await import(src("ship/ledger.ts"));
const p = DEPLOY_ADAPTERS["package"];
mkdirSync(WORK, { recursive: true });
const T = mkdtempSync(join(WORK, "package-"));
const repo = join(T, "repo");
mkdirSync(repo, { recursive: true });
const git = (...args: string[]): string => {
  const g = spawnSync("git", ["-c", "user.name=Loki Test", "-c", "user.email=loki-test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  if (g.status !== 0) throw new Error(`git ${args.join(" ")}: ${g.stderr}`);
  return g.stdout.trim();
};
const commit = (files: Record<string, string>): string => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), body);
  }
  git("add", "--", ...Object.keys(files));
  git("commit", "-q", "-m", "c");
  return git("rev-parse", "HEAD");
};
/** Every file under a folder with a digest of its bytes. */
const held = (dir: string): string => !existsSync(dir) ? "" : (readdirSync(dir, { recursive: true }) as string[]).sort()
  .filter((f) => statSync(join(dir, f)).isFile()).map((f) => `${f} ${createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")}`).join("\n");
let n = 0;
const fresh = (): string => join(T, `record-${++n}`);
const request = (recordDir: string, at: string, environment = "staging") => ({ id: "d1", repoDir: repo, recordDir, environment, commit: at, secrets: {}, env: {},
  target: { name: "erp", provider: "package", environments: ["staging", "production"], approvers: ["Ada"] } });
const manifest = (ref: string) => JSON.parse(readFileSync(join(ref, "manifest.json"), "utf8"));
const leg = async (name: string, f: () => Promise<boolean>): Promise<void> => {
  let ok = false;
  try { ok = await f(); } catch (e) { console.error((e as Error).message); }
  console.log(`${ok ? "OK" : "NO"} ${name}`);
};

git("init", "-q", "-b", "main");
const A = commit({ "src/zcl_a.clas.abap": "one\n", "note.txt": "n\n" });
const B = commit({ "src/zcl_a.clas.abap": "two\n" });
git("checkout", "-q", "-b", "other", A);
const C = commit({ "src/zcl_a.clas.abap": "three\n" });

await leg("conforms", async () => {
  const dir = fresh();
  return (await deployConformance(p, request(dir, A), { snapshot: () => held(dir) })).length === 0;
});
await leg("package holds the change and is unseen", async () => {
  const got = await p.deploy(request(fresh(), A));
  const m = manifest(got.ref);
  return got.ok && got.unseen === true && got.note.startsWith(`ready at ${got.ref}; `) && got.note.includes("; behaviour not shown unchanged; Ada releases it; then record it: loki deploy accept --target erp --environment staging --expected-deploy d1 --by NAME") && m.base === null && m.release_by[0] === "Ada" &&
    readFileSync(join(got.ref, "files/note.txt"), "utf8") === "n\n" && readFileSync(join(got.ref, "objects.txt"), "utf8") === "CLAS ZCL_A\n";
});
await leg("twice writes the same bytes", async () => {
  const dir = fresh();
  await p.deploy(request(dir, A));
  await p.deploy(request(dir, B));
  const one = held(dir);
  return (await p.deploy(request(dir, B))).ok && held(dir) === one;
});
await leg("plan writes no package", async () => {
  const dir = fresh();
  const got = await p.plan(request(dir, A));
  return got.ok && got.changes.length > 0 && held(dir) === "";
});
await leg("out of order refused", async () => {
  const dir = fresh();
  await p.deploy(request(dir, B));
  const before = held(dir);
  const same = await p.deploy(request(dir, A)), other = await p.deploy(request(dir, C, "production"));
  return !same.ok && !other.ok && same.ref === null && held(dir) === before;
});
await leg("a repeat is refused once another environment is ahead", async () => {
  const dir = fresh();
  await p.deploy(request(dir, A));
  await p.deploy(request(dir, B, "production"));
  const before = held(dir);
  return !(await p.deploy(request(dir, A))).ok && held(dir) === before;
});
await leg("take-back writes the earlier files and names the package it goes behind", async () => {
  const dir = fresh();
  await p.deploy(request(dir, A));
  await p.deploy(request(dir, B));
  const got = await p.rollback(request(dir, A));
  const m = manifest(got.ref);
  return got.ok && m.base === B && m.earlier.some((e: { commit: string; released: string }) => e.commit === B && e.released === "unknown") &&
    readFileSync(join(got.ref, "files/src/zcl_a.clas.abap"), "utf8") === "one\n";
});
// ---------- proof, release, mainframe members ----------

const M = commit({ "cbl/payroll.cbl": "one\n", "cpy/rates.cpy": "r\n", "jcl/nightly.jcl": "//N JOB\n" });
git("rm", "-q", "--", "jcl/nightly.jcl");
const N = commit({ "cbl/payroll.cbl": "two\n" });
const proof = (recordDir: string, at: string, body: Record<string, unknown>): void => {
  mkdirSync(join(recordDir, "region"), { recursive: true });
  writeFileSync(join(recordDir, "region", `${at}.json`), JSON.stringify({ schema: "loki.region_proof/1", commit: at, region: "TEST1", stand_in: true,
    comparison: { equal: true, compared: 2, differ: [], not_run: [] }, planted: [{ name: "off-by-one", caught: true }], unchanged: true, reasons: [], ...body }));
};
const deployed = async (recordDir: string, at: string) => {
  const got = await p.deploy(request(recordDir, at));
  return { note: got.note as string, m: manifest(got.ref), ref: got.ref as string };
};

await leg("no proof file is not compared", async () => {
  const got = await deployed(fresh(), A);
  return got.m.proof === null && got.m.not_done.includes("behaviour was not compared in a test region") &&
    !got.note.includes("unchanged in") && !existsSync(join(got.ref, "region-proof.json"));
});
await leg("a proof of this commit is carried", async () => {
  const dir = fresh();
  proof(dir, A, {});
  const got = await deployed(dir, A);
  return got.m.proof?.region === "TEST1" && got.note.includes("behaviour unchanged in TEST1, 1 of 1 planted versions caught (stand-in)") &&
    got.m.lists.some((l: { path: string }) => l.path === "region-proof.json") && existsSync(join(got.ref, "region-proof.json"));
});
await leg("a proof of another commit is not used", async () => {
  const dir = fresh();
  proof(dir, A, { commit: B });
  const got = await deployed(dir, A);
  return got.m.proof === null && got.m.not_done.some((w: string) => w.includes("another commit")) && !got.note.includes("unchanged in");
});
await leg("unchanged false never says unchanged in", async () => {
  const dir = fresh();
  proof(dir, A, { unchanged: false });
  const got = await deployed(dir, A);
  return got.m.proof?.unchanged === false && got.note.includes("behaviour not shown unchanged") && !got.note.includes("unchanged in");
});
await leg("released is unknown without a signed acceptance of that commit", async () => {
  const dir = fresh();
  await p.deploy(request(dir, A));
  const line = (commit: string, served: string, end: string) => appendShip(dir, { id: newShipId(new Date()), kind: "accept", at: new Date().toISOString(),
    target: "erp", environment: "staging", commit, by: "Ada", data: { end, now: { commit: served }, rehearsal: false } });
  line(A, B, "accepted");
  line(A, A, "held");
  const before = (await deployed(dir, B)).m.earlier[0].released;
  line(A, A, "accepted");
  const after = (await deployed(dir, B)).m.earlier[0].released;
  return before === "unknown" && after.by === "Ada" && typeof after.at === "string";
});
await leg("mainframe members are listed, deleted ones marked", async () => {
  const dir = fresh();
  await p.deploy(request(dir, M));
  const first = readFileSync(join(dir, "packages/erp/staging", M, "members.txt"), "utf8");
  const got = await deployed(dir, N);
  return first === "COPYBOOK RATES\nJOB NIGHTLY\nPROGRAM PAYROLL\n" && readFileSync(join(got.ref, "members.txt"), "utf8") === "JOB NIGHTLY deleted\nPROGRAM PAYROLL\n";
});
await leg("an include change gives a shared row", async () => {
  const program = (name: string): string => `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. ${name}.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n       COPY TAXES.\n`;
  const before = commit({ "cpy/taxes.cpy": "       01 TAX PIC 9(3).\n", "cbl/billing.cbl": program("BILLING"), "cbl/refunds.cbl": program("REFUNDS") });
  const after = commit({ "cpy/taxes.cpy": "       01 TAX PIC 9(5).\n" });
  const dir = fresh();
  await p.deploy(request(dir, before));
  const got = await deployed(dir, after);
  return Array.isArray(got.m.needs_yes) && got.m.needs_yes.some((row: { why: string }) => row.why === "shared") &&
    got.m.lists.some((l: { path: string }) => l.path === "reach.json");
});

// ---------- the change package for a mainframe change ----------

const source = (name: string, body = ""): string => `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. ${name}.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n       COPY FEES.\n       PROCEDURE DIVISION.\n${body}           GOBACK.\n`;
/** The package of one change, made after the package of the commit before it. */
const changed = async (before: Record<string, string>, after: Record<string, string>) => {
  const from = commit(before), to = commit(after), dir = fresh();
  await p.deploy(request(dir, from));
  const got = await deployed(dir, to);
  const members = existsSync(join(got.ref, "members.txt")) ? readFileSync(join(got.ref, "members.txt"), "utf8").split("\n") : [];
  return { ...got, members, dir, from, to, said: (re: RegExp): boolean => got.m.not_done.some((w: string) => re.test(w)) };
};

await leg("members are classified as the reader reads them", async () => {
  const got = await changed({ "cpy/fees.cpy": "       01 FEE PIC 9.\n" }, { "cobsrc/LEDGER": source("LEDGER"), "src/audit.cobol": source("AUDIT"), "asm/fast.asm": "X CSECT\n" });
  return got.members.includes("PROGRAM LEDGER") && got.members.includes("PROGRAM AUDIT") && got.said(/asm\/fast\.asm is not in members\.txt: assembler/);
});
await leg("a copybook change names the programs to recompile and what was not done", async () => {
  const got = await changed({ "cbl/invoice.cbl": source("INVOICE", "           EXEC SQL COMMIT END-EXEC.\n"), "cpy/fees.cpy": "       01 FEE PIC 99.\n" }, { "cpy/fees.cpy": "       01 FEE PIC 999.\n" });
  return got.members.includes("COPYBOOK FEES") && got.members.includes("PROGRAM INVOICE recompile") && got.said(/compiled or link-edited/) && got.said(/marks "recompile" only/) &&
    got.said(/bound a DB2 .*PROGRAM INVOICE/) && !got.said(/ran or validated the JCL/);
});
await leg("an unreadable unchanged file is said in not_done and the note", async () => {
  const got = await changed({ "cbl/broken.cbl": "\0\n" }, { "jcl/weekly.jcl": "//W JOB\n" });
  return got.said(/unchanged files were not read.*cbl\/broken\.cbl/) && got.note.includes("unchanged files not read)") && got.said(/ran or validated the JCL/);
});
await leg("a take-back says the database is not undone", async () => {
  const got = await changed({ "ddl/fee.sql": "CREATE TABLE FEE (A INT);\n" }, { "ddl/fee.sql": "CREATE TABLE FEE (A INT, B INT);\n", "ddl/rate.sql": "CREATE TABLE RATE (A INT);\n" });
  const back = await p.rollback(request(got.dir, got.from));
  return got.said(/database script.*ddl\/fee\.sql/) && manifest(back.ref).not_done.some((w: string) => /not undone.*only missing from it, not reversed: ddl\/rate\.sql/.test(w));
});
await leg("with no receipt the run is unknown", async () => {
  const got = await deployed(fresh(), A);
  return got.m.run === "unknown" && got.m.not_done.some((w: string) => w.startsWith("no VERIFIED run receipt for this commit"));
});
// ---------- what the person who carries it can rely on ----------

// Plants: change_package.ts without the check lines, the way_back statement or README.txt; unitsIn without companion files; SYSTEM_PART unread rows.
const SF = commit({ "sfdx-project.json": JSON.stringify({ sourceApiVersion: "60.0", packageDirectories: [{ path: "force-app" }] }),
  "force-app/main/default/triggers/T.trigger": "trigger T on Account (before insert) {}\n",
  "force-app/main/default/triggers/T.trigger-meta.xml": "<ApexTrigger><status>Inactive</status></ApexTrigger>\n",
  "force-app/main/default/staticresources/pay.js": "1\n" });
const SF2 = commit({ "force-app/main/default/triggers/T.trigger-meta.xml": "<ApexTrigger><status>Active</status></ApexTrigger>\n",
  "force-app/main/default/staticresources/pay.js": "2\n", "extra/classes/X.cls": "public class X {}\n" });
await leg("the package names the checks that did not run, the way back and what no reader read", async () => {
  const dir = fresh();
  const first = await deployed(dir, SF);
  const got = await deployed(dir, SF2);
  const readme = readFileSync(join(got.ref, "README.txt"), "utf8");
  return first.m.not_done.some((w: string) => w.includes("every file of the repository")) &&
    got.m.not_done.includes("no Apex test and no validation deploy ran in a Salesforce org for this package") &&
    got.m.not_done.some((w: string) => w.includes("outside the packageDirectories") && w.includes("extra/classes/X.cls")) &&
    got.m.way_back[1].includes("no earlier release is recorded") && readme.includes(got.m.way_back[1]) &&
    got.m.unread.some((u: { file: string }) => u.file.endsWith("staticresources/pay.js")) && got.note.includes("read README.txt there (");
});
await leg("a changed -meta.xml is its component", async () => {
  const dir = fresh();
  await p.deploy(request(dir, SF));
  const got = await deployed(dir, SF2);
  return JSON.parse(readFileSync(join(got.ref, "reach.json"), "utf8")).units.some((u: { id: string }) => u.id === "trigger:T");
});
await leg("an ABAP object the change added is named for the way back", async () => {
  const before = commit({ ".abapgit.xml": "<x/>\n", "src/zcl_old.clas.abap": "a\n" });
  const after = commit({ "src/zcl_old.clas.abap": "b\n", "src/zcl_new.clas.abap": "n\n" });
  const dir = fresh();
  await p.deploy(request(dir, before));
  const got = await deployed(dir, after);
  const row = got.m.way_back.find((w: string) => w.includes("delete by hand"));
  return !!row && row.includes("CLAS ZCL_NEW") && !row.includes("ZCL_OLD");
});
await leg("a package is kept when other bytes are written into its folder", async () => {
  const dir = fresh();
  await p.deploy(request(dir, A));
  await p.deploy(request(dir, B));
  await p.rollback(request(dir, A));
  return existsSync(join(dir, "packages/erp/staging", `${A}.before-1`, "manifest.json"));
});
rmSync(T, { recursive: true, force: true });
