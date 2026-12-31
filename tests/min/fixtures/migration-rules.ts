import "./home-guard.ts";
// Migration rules at verify time (engine10/migration_rules.ts). New file: no fixture owns this module. Prints ok/bad lines, exits 1 on any bad.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "migration-rules-")));
let bad = 0;
const check = (name: string, ok: boolean, got?: unknown): void => { console.log(`${ok ? "ok" : "bad"} ${name}${ok ? "" : ` ${JSON.stringify(got)}`}`); if (!ok) bad++; };
const git = (...a: string[]): string => spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).stdout.trim();
const put = (path: string, text: string): void => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const sql = (up: string): string => `-- migrate:up\n${up}\n-- migrate:down\nSELECT 1;\n`;
const revision = (id: string, down: string): string => `revision = "${id}"\ndown_revision = ${down}\n`;
try {
  const { migrationFindings } = await import("../../../loki-ts/src/engine10/migration_rules.ts");
  git("init", "-q");
  for (const n of ["1", "2", "3"]) put(`db/migrations/00${n}_t.sql`, sql(`CREATE TABLE t${n} (a int);`));
  put("alembic/versions/a1.py", revision("a1", "None"));
  put("alembic/versions/b2.py", revision("b2", '"a1"'));
  put("notes/0001_a.py", "x = 1\n");
  put("notes/0002_b.py", "x = 2\n");
  git("add", "db", "alembic", "notes");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const run = (...changed: string[]) => migrationFindings(root, base, changed);
  const one = (r: ReturnType<typeof run>, words: string): boolean => r.problems.length === 1 && r.problems[0]!.includes(words);

  put("db/migrations/001_t.sql", sql("CREATE TABLE t1 (a bigint);"));
  let r = run("db/migrations/001_t.sql");
  check("an edited base migration is a problem", one(r, "already ran it"), r);
  put("db/migrations/002_t.sql", `-- why\n\n${sql("CREATE TABLE t2 (a int);")}`);
  r = run("db/migrations/002_t.sql");
  check("a comment-only edit is not", r.problems.length === 0 && r.files.length === 1 && r.notChecked.length === 1, r);
  put("db/migrations/000_early.sql", sql("CREATE TABLE e (a int);"));
  r = run("db/migrations/000_early.sql");
  check("a number below the base head", one(r, "not above"), r);
  put("db/migrations/004_a.sql", sql("CREATE TABLE a (a int);"));
  put("db/migrations/004_b.sql", sql("CREATE TABLE b (a int);"));
  r = run("db/migrations/004_a.sql", "db/migrations/004_b.sql");
  check("two new files with one number", one(r, "one number"), r);
  put("db/migrations/005_c.sql", "CREATE TABLE c (a int);\n");
  r = run("db/migrations/005_c.sql");
  check("a missing reversal", one(r, "has no reversal"), r);
  put("alembic/versions/c3.py", revision("c3", '"a1"'));
  r = run("alembic/versions/c3.py");
  check("two Alembic heads", r.problems.some((p) => p.includes("2 heads")) && r.problems.some((p) => p.includes("not the head")), r);
  put("alembic/versions/d4.py", `${revision("d4", '"b2"')}op.execute("ALTER TABLE t DROP COLUMN a")\n`);
  r = run("alembic/versions/d4.py");
  check("DROP COLUMN in a Python string needs a person", r.problems.length === 0 && r.notChecked.includes("alembic/versions/d4.py:3 DROP COLUMN: needs a person"), r);
  put("notes/0002_b.py", "x = 3\n");
  r = run("notes/0002_b.py");
  check("a directory with 2 numbered files is not one of migrations", r.files.length === 0 && r.problems.length === 0 && r.notChecked.length === 0, r);
  const blob = git("rev-parse", `${base}:db/migrations/003_t.sql`);
  rmSync(join(root, ".git/objects", blob.slice(0, 2), blob.slice(2)));
  r = run("db/migrations/003_t.sql");
  check("a file git cannot read is named as not checked", r.problems.length === 0 && r.notChecked.some((l) => l.startsWith("db/migrations/003_t.sql:") && l.includes("could not be read")), r);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
