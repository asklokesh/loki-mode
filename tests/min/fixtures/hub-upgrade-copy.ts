import "./home-guard.ts";
// An upgrade keeps the store as it was (packages/control-plane/src/db/migrate.ts openDb): the copy before an upgrade of a SQLite store, its sha256, what is
// removed afterwards, what refuseNewer says, and the one line on Postgres. New file: no driver covers the copy.
// Prints PASS/FAIL lines, exits 1 on any FAIL. Usage: HOME=$(mktemp -d) bun --no-env-file hub-upgrade-copy.ts  (Postgres when LOKI_TEST_PG names a server)
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = join(import.meta.dirname, "../../../packages/control-plane/src"), drizzle = join(src, "../drizzle");
const { openDb } = await import(join(src, "db/migrate.ts"));
const { controlExitCmd } = await import(join(src, "../../../loki-ts/src/commands/control_exit.ts"));
const journal = (JSON.parse(readFileSync(join(drizzle, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] }).entries;
const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-upgrade-copy-")));
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "PASS" : "FAIL"} ${name}`); if (!ok) bad++; };

/** Applies the first `count` migrations the way migrateFile records them: a store an older version left. */
function apply(run: (sql: string) => void, record: (hash: string, when: number) => void, count: number): void {
  for (const e of journal.slice(0, count)) {
    const sql = readFileSync(join(drizzle, `${e.tag}.sql`), "utf8");
    for (const s of sql.split("--> statement-breakpoint")) run(s);
    record(createHash("sha256").update(sql).digest("hex"), e.when);
  }
}
function older(name: string, count = journal.length - 1): { dir: string; file: string; copy: string } {
  const dir = join(root, name), file = join(dir, "control.db");
  mkdirSync(dir);
  const db = new Database(file, { create: true });
  db.exec("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)");
  apply((s) => db.prepare(s).run(), (hash, when) => db.query("insert into __drizzle_migrations (hash, created_at) values (?, ?)").run(hash, when), count);
  db.close();
  return { dir, file, copy: `${file}.before-upgrade-${journal[count - 1]!.tag}` };
}
const applied = (file: string): number => {
  const db = new Database(file, { readonly: true });
  try { return (db.query("select count(*) n from __drizzle_migrations").get() as { n: number }).n; } finally { db.close(); }
};
/** What openDb wrote to stderr, and the message it threw. */
function open(store: string): { said: string[]; threw: string } {
  const said: string[] = [], write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((s: string) => (said.push(String(s)), true)) as typeof process.stderr.write;
  try { openDb(store).sqlite.close(); return { said, threw: "" }; }
  catch (e) { return { said, threw: (e as Error).message }; }
  finally { process.stderr.write = write; }
}
const kept = (dir: string): string[] => readdirSync(dir).filter((n) => n.includes("upgrade")).sort();
const whole = (copy: string): boolean => existsSync(copy) && existsSync(`${copy}.sha256`) && readFileSync(`${copy}.sha256`, "utf8").trim() === createHash("sha256").update(readFileSync(copy)).digest("hex");

try {
  const fresh = join(root, "new");
  mkdirSync(fresh);
  const first = open(join(fresh, "control.db"));
  check("a new file keeps no copy", first.threw === "" && kept(fresh).length === 0);
  check("nothing pending keeps no copy", open(join(fresh, "control.db")).threw === "" && kept(fresh).length === 0);
  check(":memory: keeps no copy", open(":memory:").threw === "");

  const a = older("pending"), one = open(a.file);
  check("pending: the store is upgraded and nothing is said", one.threw === "" && one.said.length === 0 && applied(a.file) === journal.length);
  check("pending: the copy is the store before the upgrade, 0600", whole(a.copy) && applied(a.copy) === journal.length - 1 && (statSync(a.copy).mode & 0o777) === 0o600 && (statSync(`${a.copy}.sha256`).mode & 0o777) === 0o600);
  check("pending: no temporary file is left", kept(a.dir).length === 2 && !readdirSync(a.dir).some((n) => n.startsWith(".upgrade-copy-")));

  const b = older("there");
  writeFileSync(b.copy, "an earlier attempt's");
  writeFileSync(`${b.copy}.sha256`, "its sha");
  check("a copy of the same name from before is replaced by the store as it is now", open(b.file).threw === "" && whole(b.copy) && applied(b.copy) === journal.length - 1 && applied(b.file) === journal.length);

  const c = older("full"), query = Database.prototype.query;
  Database.prototype.query = function (this: Database, sql: string) {
    if (sql.startsWith("vacuum into")) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    return query.call(this, sql);
  } as typeof query;
  writeFileSync(`${c.file}.before-upgrade-${journal[0]!.tag}`, "earlier");
  let failed: ReturnType<typeof open>;
  try { failed = open(c.file); } finally { Database.prototype.query = query; }
  check("the copy cannot be made: the upgrade is done", failed.threw === "" && applied(c.file) === journal.length);
  check("the copy cannot be made: one line says so and why", failed.said.length === 1 && /no copy of the store was kept.*no room on the disk/.test(failed.said[0]!));
  check("the copy cannot be made: nothing partial, and the earlier copy stays", kept(c.dir).join() === `control.db.before-upgrade-${journal[0]!.tag}`);

  const d = older("earlier"), was = `${d.file}.before-upgrade-${journal[0]!.tag}`;
  const others = [`${d.file}.before-upgrade-notes`, `${was}.keys`, join(d.dir, `other.db.before-upgrade-${journal[0]!.tag}`)];
  const left = join(d.dir, ".control.db.upgrade-temp-killed");
  for (const f of [was, `${was}.sha256`, left, ...others]) writeFileSync(f, "x");
  open(d.file);
  check("earlier copies and their sha256 are removed", !existsSync(was) && !existsSync(`${was}.sha256`) && whole(d.copy));
  check("unrelated files are kept", others.every((f) => existsSync(f)));
  check("what a killed copy left is removed", !existsSync(left));

  // `loki control leave delete`: a store whose upgrade copies are still beside it is not gone
  const g = older("leaving");
  writeFileSync(g.copy, "a copy");
  const replaced = `${g.file}.before-restore-20270101`;
  writeFileSync(replaced, "the store a restore put aside");
  rmSync(g.file);
  let gone = "";
  await controlExitCmd("leave", ["delete", "--db", g.file, "--json"], { HOME: join(root, "leaving-home") }, { out: (t: string) => void (gone += t) });
  const step = (JSON.parse(gone) as { checks: { state: string; what: string; say: string }[] }).checks.find((c) => c.what === "the Hub's store is gone");
  check("leaving: a copy left beside a removed store is not done, and is named", step?.state === "not done" && step.say.includes(g.copy));
  check("leaving: a store a restore put aside is named too", !!step?.say.includes(replaced));

  // `loki control leave export|verify --export FILE`: only a store is a copy, and the folder of files beside it is read too
  const leaving = async (step: string, file: string): Promise<{ state: string; what: string }[]> => {
    let text = "";
    await controlExitCmd("leave", [step, "--db", g.file, "--export", file, "--json"], { HOME: join(root, "leaving-home") }, { out: (t: string) => void (text += t) });
    return (JSON.parse(text) as { checks: { state: string; what: string }[] }).checks;
  };
  const note = join(g.dir, "notes.txt");
  writeFileSync(note, "not a store");
  check("leaving: a file that is not a store is not reported as a copy of the Hub", (await leaving("export", note))[0]?.state === "unknown");
  const beside = async (): Promise<string | undefined> => (await leaving("verify", a.copy)).find((c) => c.what === "the files beside the copy are whole")?.state;
  check("leaving: a copy with no folder of files is unknown there", (await beside()) === "unknown");
  const self: string[] = [];
  for (const step of ["export", "verify"]) {
    let text = "";
    await controlExitCmd("leave", [step, "--db", a.file, "--export", a.file, "--json"], { HOME: join(root, "leaving-home") }, { out: (t: string) => void (text += t) });
    self.push((JSON.parse(text) as { checks: { state: string }[] }).checks[0]!.state);
  }
  check("leaving: the store named as its own copy is not done", self.join() === "not done,not done");
  mkdirSync(`${a.copy}.files`);
  check("leaving: a folder of files that does not check out is not done", (await beside()) === "not done");

  const newer = new Database(a.file);
  newer.query("insert into __drizzle_migrations (hash, created_at) values ('newer', ?)").run(journal[journal.length - 1]!.when + 1);
  newer.close();
  check("a newer store is refused and the kept copy is named", open(a.file).threw.includes(`put it back with: LOKI_CONTROL_DB=${a.file} loki control restore ${a.copy} (a copy made `));
  rmSync(a.copy);
  check("without a kept copy the sentence names no path", open(a.file).threw.endsWith("or restore a copy made before the upgrade"));

  const server = process.env["LOKI_TEST_PG"];
  if (server) {
    const { PgDatabase } = await import(join(src, "db/pg.ts"));
    const name = `t_${randomBytes(10).toString("hex")}`, admin = new PgDatabase(`${server}/postgres`);
    try { admin.exec(`create database ${name}`); } finally { admin.close(); }
    const url = `${server}/${name}`, pg = new PgDatabase(url);
    try { pg.migrate(journal.slice(0, -1).map((e) => ({ ...e, sql: readFileSync(join(drizzle, `${e.tag}.sql`), "utf8") }))); } finally { pg.close(); }
    const upgrade = open(url), again = open(url);
    check("Postgres: one line before the change", upgrade.threw === "" && upgrade.said.filter((s) => s.includes("about to be changed")).length === 1);
    check("Postgres: nothing pending says nothing", again.threw === "" && !again.said.some((s) => s.includes("about to be changed")));
  }
} catch (e) {
  check(`driver ran: ${(e as Error).message}`, false);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
