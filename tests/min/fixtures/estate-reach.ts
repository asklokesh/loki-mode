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
