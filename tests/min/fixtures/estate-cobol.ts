import "./home-guard.ts";
// What the COBOL reader must not read as code, or drop. Run by tests/min/estate.sh: <repo root> <work dir>.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [root, work] = process.argv.slice(2) as [string, string];
const { readEstate } = await import(join(root, "loki-ts/src/estate/index.ts"));

const leg = (name: string, pass: boolean, got?: unknown): void => console.log(pass ? `OK ${name}` : `NO ${name}: ${JSON.stringify(got)}`);
const facts = (name: string, content: Record<string, string>): { links: { to: string }[]; unread: { why: string }[] } => {
  const dir = join(work, name);
  for (const [path, text] of Object.entries(content)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return readEstate(dir, Object.keys(content)).systems.find((s: { kind: string }) => s.kind === "cobol").facts;
};
const program = (data: string[], body: string[]): string => ["IDENTIFICATION DIVISION.", "PROGRAM-ID. MAIN.", "DATA DIVISION.", "WORKING-STORAGE SECTION.", ...data, "PROCEDURE DIVISION.", ...body, ""].map((l) => `       ${l}`).join("\n");
const to = (f: { links: { to: string }[] }): string[] => f.links.map((l) => l.to);

const comment = facts("comment", { "MAIN.cbl": program(["01 A PIC X."], ["EXEC SQL SELECT A INTO :A *> FROM OLD_T", "FROM NEW_T END-EXEC."]) });
leg("a comment inside EXEC is not read as code", to(comment).includes("table:NEW_T") && !to(comment).includes("table:OLD_T"), comment.links);
const into = facts("into", { "MAIN.cbl": program(["01 PGM PIC X(8) VALUE 'PROGA'."], ["EXEC SQL SELECT P INTO :PGM FROM T END-EXEC.", "CALL PGM."]) });
leg("an item the database writes into is not read as its starting value", into.unread.some((u) => u.why.includes("name of the called program is in PGM")), into.unread);
const copied = facts("copied", { "MAIN.cbl": program([], ["COPY P."]), "P.cpy": "       SECURITY.\n           EXEC SQL DELETE FROM T3 END-EXEC.\n" });
leg("a copybook paragraph named SECURITY drops nothing", to(copied).includes("table:T3"), copied.links);
