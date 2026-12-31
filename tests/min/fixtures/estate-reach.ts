import "./home-guard.ts";
// What a change reaches (ship/change_reach.ts). Run by tests/min/estate.sh: <repo root> <work dir>.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [root, work] = process.argv.slice(2) as [string, string];
const { reachOf } = await import(join(root, "loki-ts/src/ship/change_reach.ts"));

const leg = (name: string, pass: boolean, got?: unknown): void => console.log(pass ? `OK ${name}` : `NO ${name}: ${JSON.stringify(got)}`);
const tree = (name: string, content: Record<string, string>): { dir: string; files: string[] } => {
  const dir = join(work, name);
  for (const [path, text] of Object.entries(content)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return { dir, files: Object.keys(content) };
};
const changed = (path: string, status = "modified", added = ""): { path: string; status: string; added: string; removed: string } => ({ path, status, added, removed: "" });
const whys = (r: { needs_yes: { why: string }[] }): string => r.needs_yes.map((n) => n.why).join();

const none = tree("none", { "app.py": "print(1)\n" });
const bare = reachOf(none.dir, none.files, [changed("app.py")], null);
leg("no system Loki reads: systems is empty and nothing needs a yes", bare.systems?.length === 0 && bare.units.length === 0 && bare.needs_yes.length === 0, bare);

const cob = tree("cob", {
  "cpy/CUSTREC.cpy": "       01  CUSTOMER-RECORD.\n           05  CUSTOMER-ID      PIC 9(6).\n",
  "src/BILLING.cbl": "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. BILLING.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n       COPY CUSTREC.\n       PROCEDURE DIVISION.\n           GOBACK.\n",
});
const shared = reachOf(cob.dir, cob.files, [changed("cpy/CUSTREC.cpy")], null);
leg("a changed copybook that a program includes is shared", shared.needs_yes.some((n: { why: string }) => n.why === "shared") && shared.units.some((u: { dependents: unknown[] }) => u.dependents.length > 0), shared);

const db = tree("db", { "db/tables.sql": "CREATE TABLE customers (id NUMBER PRIMARY KEY);\nGRANT SELECT ON customers TO reporting;\n" });
const grant = reachOf(db.dir, db.files, [changed("db/tables.sql", "modified", "GRANT SELECT ON customers TO reporting;\n")], null);
leg("an added GRANT line asks for a yes about access", grant.needs_yes.some((n: { why: string; what: string }) => n.why === "access" && n.what === "db/tables.sql"), whys(grant));

const stopped = reachOf(db.dir, { filter: () => { throw new Error("no list"); } }, [changed("db/tables.sql")], null);
leg("a reader that throws leaves the reach unknown, not empty", stopped.systems === null && stopped.units.length === 0, stopped);

const del = reachOf(db.dir, db.files, [changed("db/old.sql", "deleted")], null);
leg("a deleted file with no base estate is named as removed", del.removed.join() === "db/old.sql" && del.needs_yes.some((n: { why: string }) => n.why === "removed"), del);

type Row = { id: string; certain: boolean; through?: string };
type Unit = { id: string; change: string; dependents: Row[] };
const unitOf = (r: { units: Unit[] }, id: string): Unit | undefined => r.units.find((u) => u.id === id);
const program = (name: string, ...body: string[]): string => ["       IDENTIFICATION DIVISION.", `       PROGRAM-ID. ${name}.`, "       DATA DIVISION.", "       WORKING-STORAGE SECTION.", ...body, ""].join("\n");

const db2Files = {
  "ddl/emp.sql": "CREATE TABLE PAY.EMP (ID INTEGER NOT NULL);\n",
  "src/PAYRUN.cbl": program("PAYRUN", "       PROCEDURE DIVISION.", "           EXEC SQL SELECT ID INTO :X FROM PAY.EMP END-EXEC.", "           GOBACK."),
  "src/PAYOLD.cbl": program("PAYOLD", "       PROCEDURE DIVISION.", "           EXEC SQL DELETE FROM EMP END-EXEC.", "           GOBACK."),
  "jcl/NIGHT.jcl": "//NIGHT    JOB (A),'N'\n//STEP1    EXEC PGM=PAYRUN\n",
};
const db2 = tree("db2", db2Files);
const ddl = reachOf(db2.dir, db2.files, [changed("ddl/emp.sql")], null);
const emp = unitOf(ddl, "PAY.EMP")?.dependents ?? [];
leg("a Db2 table change reaches the program that names it, certain only with the same schema", emp.some((d) => d.id === "program:PAYRUN" && d.certain) && emp.some((d) => d.id === "program:PAYOLD" && !d.certain), ddl.units);
leg("the job that runs a program that reads the table is reached through it", emp.some((d) => d.id === "job:NIGHT" && d.through === "program:PAYRUN"), emp);
leg("a table in use needs a yes", ddl.needs_yes.some((n: { why: string; what: string }) => n.why === "shared" && n.what === "PAY.EMP"), ddl.needs_yes);
const alter = tree("alter", { ...db2Files, "ddl/m1.sql": "ALTER TABLE PAY.EMP ADD PAY_GRADE CHAR(2);\n" });
const altered = reachOf(alter.dir, alter.files.filter((f) => f !== "ddl/emp.sql"), [changed("ddl/m1.sql", "added", "ALTER TABLE PAY.EMP ADD PAY_GRADE CHAR(2);\n")], null);
leg("an ALTER TABLE with no CREATE in the tree still reaches the programs", !!unitOf(altered, "PAY.EMP")?.dependents.some((d) => d.id === "program:PAYRUN"), altered);

const quotedSql = 'ALTER TABLE "pay".."emp" ADD PAY_GRADE CHAR(2);\n';
const quoted = tree("quoted", { ...db2Files, "ddl/m2.sql": quotedSql });
const byQuoted = reachOf(quoted.dir, quoted.files.filter((f) => f !== "ddl/emp.sql"), [changed("ddl/m2.sql", "added", quotedSql)], null);
leg("a table altered under a quoted name still reaches the programs", !!unitOf(byQuoted, "PAY.EMP")?.dependents.some((d) => d.id === "program:PAYRUN"), byQuoted);

const calls = tree("calls", {
  "src/SUB.cbl": program("SUB", "       PROCEDURE DIVISION.", "           GOBACK."),
  "src/MAIN.cbl": program("MAIN", "       PROCEDURE DIVISION.", "           CALL 'SUB'.", "           GOBACK."),
});
const called = reachOf(calls.dir, calls.files, [changed("src/SUB.cbl")], null);
leg("a subprogram with a caller needs a yes", called.needs_yes.some((n: { why: string; what: string }) => n.why === "shared" && n.what === "program:SUB"), called);

const loose = tree("loose", { ...db2Files, "SRC/PAYCALC": program("PAYCALC"), "SRC/PAYNEW.txt": program("PAYNEW"), "ctl/SORT01.ctl": "  SORT FIELDS=(1,4,CH,A)\n", "notes.txt": "call the desk\n", "README.md": "# Payroll\n" });
const paths = ["SRC/PAYCALC", "SRC/PAYNEW.txt", "ctl/SORT01.ctl", "notes.txt", "README.md"];
const shut = reachOf(loose.dir, loose.files, paths.map((p) => changed(p)), null);
const listed = shut.unread.map((u: { file: string }) => u.file);
leg("a member no reader opens is listed as not read and needs a yes", paths.slice(0, 3).every((p) => listed.includes(p) && shut.needs_yes.some((n: { why: string; what: string }) => n.why === "not_read" && n.what === p)), shut);
const lib = tree("lib", { ...db2Files, "SRC/CUSTFILE": "  REPRO INFILE(IN) OUTFILE(OUT)\n", "Makefile": "all:\n\ttrue\n" });
const libUnread = reachOf(lib.dir, lib.files, ["SRC/CUSTFILE", "Makefile"].map((p) => changed(p)), null).unread.map((u: { file: string }) => u.file);
leg("an extensionless member named like a file is listed, a build file is not", libUnread.includes("SRC/CUSTFILE") && !libUnread.includes("Makefile"), libUnread);
leg("an ordinary document in a mainframe tree is not listed", !listed.includes("notes.txt") && !listed.includes("README.md"), listed);
const web = tree("web", { "db/a.sql": "CREATE TABLE T (ID INTEGER);\n", "bin/run": "echo hi\n" });
leg("a tree with no mainframe source lists no unopened member", reachOf(web.dir, web.files, [changed("bin/run")], null).unread.length === 0);

const lost = reachOf(calls.dir, ["src/MAIN.cbl"], [{ ...changed("src/SUB.cbl", "deleted"), removed: "       PROGRAM-ID. SUB.\n" }], null);
leg("a deleted program lists what still calls it", !!unitOf(lost, "program:SUB")?.dependents.some((d) => d.id === "program:MAIN") && lost.needs_yes.some((n: { why: string }) => n.why === "shared"), lost);
const cpy = reachOf(cob.dir, ["src/BILLING.cbl"], [changed("cpy/CUSTREC.cpy", "deleted")], null);
leg("a deleted copybook lists what still copies it", !!unitOf(cpy, "copybook:CUSTREC")?.dependents.some((d) => d.id === "program:BILLING"), cpy);
