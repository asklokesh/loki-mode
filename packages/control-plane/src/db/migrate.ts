import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { failureOf } from "../server/error_words.ts";
import { PgDatabase, pgLabel } from "./pg.ts";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof openDb>["db"];
/** The typed handle over an open connection, inside its transaction when it has one. */
export const dbOf = (sqlite: Database): Db => drizzle(sqlite, { schema }) as Db;

/** True when the value names the team store, a Postgres database; anything without a URL scheme is the path of a SQLite file. */
export const isPgUrl = (value: string | undefined): boolean => /^postgres(ql)?:\/\//i.test(value?.trim() ?? "");
/** Why a value names no store the Hub has, or null. A URL of another kind is refused, never turned into a file path (#835), and never echoed. */
export const storeRefusal = (value: string | undefined): string | null =>
  value !== undefined && !isPgUrl(value) && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value.trim()) ? "the Hub keeps its data in a SQLite file or in Postgres (postgres://user@host/database); this is a URL of neither" : null;
/** Check the operator's requirement before either entry point can create a local store or probe an unintended database. */
export function postgresRefusal(value: string | undefined, required: string | undefined): string | null {
  if (required === undefined || required === "0") return null;
  if (required !== "1") return "LOKI_CONTROL_REQUIRE_POSTGRES must be 1 or 0";
  if (value && isPgUrl(value)) {
    try {
      const url = new URL(value.trim());
      if (url.hostname && /^\/[^/]+$/.test(url.pathname) && !url.hash) return null;
    } catch { /* never print the Secret or a URL parser's error */ }
  }
  return "LOKI_CONTROL_REQUIRE_POSTGRES=1 requires LOKI_CONTROL_DB to name a Postgres host and database (postgres://host/database)";
}
/** The one name of a store, for a record, a page or a comparison: the file's absolute path, or the host and database without user or password. */
export const storeLabel = (value: string): string => (isPgUrl(value) ? pgLabel(value.trim()) : resolve(value));

// source, the bundled server and the bundled CLI sit at different depths
const migrationsFolder = (): string => {
  const found = [
    join(import.meta.dir, "../../drizzle"), // src/db (source checkout)
    join(import.meta.dir, "../drizzle"), // packages/control-plane/dist (bundled server)
    join(import.meta.dir, "../../packages/control-plane/drizzle"), // loki-ts/dist (bundled CLI; also an installed npm package)
  ].find((d) => existsSync(join(d, "meta/_journal.json")));
  if (!found) throw new Error("drizzle migrations folder not found");
  return found;
};

const readJournal = (folder: string) => JSON.parse(readFileSync(join(folder, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
/** The newest migration this version knows: a store with a later one was changed by a newer version. */
export const newestMigration = (journal = readJournal(migrationsFolder())): number => Math.max(...journal.entries.map((e) => e.when));

/** True when the store has this table: one this version makes only with another feature, or an older store opened read-only. */
export function hasTable(sqlite: Database, name: string): boolean {
  const q = sqlite instanceof Database ? "select 1 x from sqlite_master where type = 'table' and name = ?" : "select 1 x from pg_tables where tablename = ? and schemaname = current_schema()";
  return !!sqlite.query(q).get(name);
}
/** True when the table has this column. Each kind of store is asked in its own words: on Postgres a question it does not know ends the transaction it is
 *  asked in, so asking in SQLite's words first and catching the error lost every write around it. */
export function hasColumn(sqlite: Database, table: string, column: string): boolean {
  const q = sqlite instanceof Database ? "select 1 x from pragma_table_info(?) where name = ?" : "select 1 x from information_schema.columns where table_schema = current_schema() and table_name = ? and column_name = ?";
  return !!sqlite.query(q).get(table, column);
}

/** Opens a handle on the store without writing to it: no migration, no journal-mode change. */
export function openReadOnly(store: string): Database {
  return isPgUrl(store) ? (new PgDatabase(store.trim(), { readonly: true }) as unknown as Database) : new Database(store, { readonly: true });
}

type Journal = readonly { tag: string; when: number }[];

/** When the newest migration the store records was made; 0 for a store that records none. */
function lastApplied(sqlite: Database): number {
  return hasTable(sqlite, "__drizzle_migrations") ? Number((sqlite.query("select max(created_at) m from __drizzle_migrations").get() as { m: number | null }).m ?? 0) : 0;
}

/** The store as it was before an upgrade, kept beside it as <store>.before-upgrade-<tag> with its .sha256. The copy holds sign-ins, so it is 0600. */
const copyPrefix = (store: string): string => `${resolve(store)}.before-upgrade-`;

/** A kept copy this version can take (its tag is in this journal) and `loki control restore` can check, the newest of them; null when there is none. */
function keptCopy(store: string, journal: Journal): string | null {
  try {
    const prefix = copyPrefix(store), dir = dirname(prefix), names = new Set(readdirSync(dir));
    const found = journal.map((e) => `${prefix}${e.tag}`).reverse().find((c) => names.has(basename(c)) && names.has(`${basename(c)}.sha256`));
    return found ?? null;
  } catch { return null; }
}

/** An older Loki must not write to a store a newer one has changed: its rows would lack what the newer version relies on. Closes the store and throws. */
function refuseNewer(sqlite: Database, newest: number, store: string, journal: Journal): void {
  if (lastApplied(sqlite) <= newest) return;
  sqlite.close();
  const copy = isPgUrl(store) ? null : keptCopy(store, journal);
  // quoted when a shell would split it; dated, because a copy from an earlier upgrade does not hold what came after it
  const quoted = (path: string): string => (/^[A-Za-z0-9_./:@+-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
  // restore writes over the store LOKI_CONTROL_DB names, so the command names this one: it may have been opened with --db
  const way = copy ? `put it back with: LOKI_CONTROL_DB=${quoted(resolve(store))} loki control restore ${quoted(copy)} (a copy made ${statSync(copy).mtime.toISOString()})` : "restore a copy made before the upgrade";
  throw new Error(`this Hub's data was changed by a newer version of Loki: start that version or a later one, or ${way}`);
}

/** The sha256 of a file of any size, as the .sha256 beside a copy of a store holds it. */
export function hashOf(file: string): string {
  const hash = createHash("sha256"), chunk = Buffer.alloc(1 << 20), fd = openSync(file, "r");
  try {
    for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** The temporary names of this store's copies. A process killed while copying leaves one, a whole copy with sign-ins. */
const leftoverPrefix = (store: string): string => `.${basename(store)}.upgrade-temp-`;

/** Copies the store before it is migrated. True when the copy is there, made here or by an opener that has migrated since. A copy of the same name that is
 *  there while the store is still unmigrated is replaced: it may be from before a restore and lack what was done after it. Never throws: an upgrade is not refused for this.
 *  The copy and its sha256 are written under temporary names, then named under the write lock: no migration can commit and no other opener can name its own
 *  copy meanwhile, so what gets the name is the store before the upgrade, and the sha256 beside it is its own. The sha256 is named first. */
function keepCopy(sqlite: Database, copy: string, last: number): boolean {
  let work = "";
  try {
    // written in a folder only the owner can enter: a file made again there, after another opener cleared it, is still out of reach
    work = mkdtempSync(join(dirname(copy), leftoverPrefix(copy.slice(0, copy.lastIndexOf(".before-upgrade-")))));
    const temp = join(work, "copy"), sum = `${temp}.sha256`;
    closeSync(openSync(temp, "wx", 0o600)); // vacuum writes into an empty file and keeps its mode
    sqlite.query("vacuum into ?").run(temp);
    chmodSync(temp, 0o600);
    writeFileSync(sum, hashOf(temp), { flag: "wx", mode: 0o600 });
    return sqlite.transaction(() => {
      if (lastApplied(sqlite) !== last) return existsSync(copy); // another opener migrated while this one copied
      renameSync(sum, `${copy}.sha256`);
      try { renameSync(temp, copy); } catch (e) { rmSync(`${copy}.sha256`, { force: true }); throw e; }
      return true;
    }).immediate() as boolean;
  } catch (e) {
    if (lastApplied(sqlite) !== last && existsSync(copy)) return true;
    const kind = failureOf(e);
    const why = kind === "disk_full" ? "there is no room on the disk" : kind === "write_failed" ? "its folder could not be written to" : String((e as Error).message).split("\n")[0]!.slice(0, 200);
    // another start's copy may stand there (one still migrating holds the lock): it is named, not vouched for
    const said = existsSync(copy) ? `this start made no new copy of the store before the upgrade: ${why}. ${copy} is there; check when it was made` : `no copy of the store was kept before this upgrade: ${why}`;
    process.stderr.write(`loki control: ${said}. The upgrade goes on.\n`);
    return false;
  } finally {
    if (work) try { rmSync(work, { recursive: true, force: true }); } catch { /* it stays; the next upgrade tries again */ }
  }
}

/** Removes this store's copies from earlier upgrades, each by its exact name: only a tag that comes before `tag` in this journal, with or without .sha256;
 *  and what a killed copy of this store left. Run once the store is migrated: an opener still copying then finds its copy no longer needed. */
function dropEarlierCopies(store: string, journal: Journal, tag: string): void {
  const prefix = basename(copyPrefix(store)), dir = dirname(resolve(store));
  const earlier = new Set(journal.slice(0, Math.max(0, journal.findIndex((e) => e.tag === tag))).map((e) => e.tag));
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const old = name.startsWith(prefix) && earlier.has(name.slice(prefix.length).replace(/\.sha256$/, ""));
    if (!old && !name.startsWith(leftoverPrefix(store))) continue;
    try { if (old) unlinkSync(join(dir, name)); else rmSync(join(dir, name), { recursive: true, force: true }); } catch { /* it stays; the next upgrade tries again */ }
  }
}

/** openReadOnly for a reader that answers from the records: a store a newer Loki has changed is refused, as openDb refuses it. */
export function openCurrentReadOnly(store: string): Database {
  const sqlite = openReadOnly(store);
  const journal = readJournal(migrationsFolder());
  refuseNewer(sqlite, newestMigration(journal), store, journal.entries);
  return sqlite;
}

type Migration = { tag: string; when: number; sql: string };

/** The tables of an open store, in this schema on Postgres. */
export function tableNames(sqlite: Database): string[] {
  const q = sqlite instanceof Database ? "select name from sqlite_master where type = 'table' and name not like 'sqlite%'" : "select tablename as name from pg_tables where schemaname = current_schema()";
  return (sqlite.query(q).all() as { name: string }[]).map((r) => r.name);
}

/** What a start of this version would do to a store. "absent": no SQLite file at the path. "empty": a store with no tables. "unknown": it could not be
 *  read, or it holds tables but no record of migrations; applied and pending are then null, never zero. */
export interface MigrationPreview {
  store: string;
  state: "current" | "pending" | "newer" | "empty" | "absent" | "unknown";
  applied: number | null;
  pending: { tag: string; statements: string[] }[] | null;
  /** The last copy the store itself recorded; null when it records none or cannot be read. */
  lastCopy: { file: string; at: string } | null;
  why: string | null;
}

/** Reads what is pending without migrating, switching the journal mode or creating a store. */
export function previewMigrations(store: string): MigrationPreview {
  const none = { applied: null, pending: null, lastCopy: null, why: null };
  const refused = storeRefusal(store);
  if (refused) return { ...none, store: "unknown", state: "unknown", why: refused };
  const label = storeLabel(store);
  if (!isPgUrl(store) && !existsSync(store)) return { ...none, store: label, state: "absent" };
  let sqlite: Database | null = null;
  try {
    const folder = migrationsFolder(), journal = readJournal(folder).entries;
    sqlite = openReadOnly(store);
    const tables = tableNames(sqlite), recorded = tables.includes("__drizzle_migrations");
    if (!recorded && tables.length) return { ...none, store: label, state: "unknown", why: "the store holds tables but no record of migrations, so it cannot be told what it is" };
    const done = recorded ? (sqlite.query("select count(*) n, max(created_at) m from __drizzle_migrations").get() as { n: number; m: number | null }) : { n: 0, m: null };
    const last = Number(done.m ?? 0);
    const lastCopy = tables.includes("backups") ? ((sqlite.query("select file, at from backups order by at desc limit 1").get() as { file: string; at: string } | null) ?? null) : null;
    // the same rule both migrators apply: newer than the newest one recorded
    const pending = journal.filter((e) => e.when > last).map((e) => ({
      tag: e.tag,
      statements: readFileSync(join(folder, `${e.tag}.sql`), "utf8").split("--> statement-breakpoint")
        .map((s) => s.replace(/--[^\n]*/g, "").trim().split("\n")[0]!.trim()).filter(Boolean),
    }));
    const state = last > Math.max(...journal.map((e) => e.when)) ? "newer" : !tables.length ? "empty" : pending.length ? "pending" : "current";
    return { store: label, state, applied: Number(done.n), pending, lastCopy, why: null };
  } catch (e) {
    return { ...none, store: label, state: "unknown", why: (e as Error).message.split("\n")[0]!.slice(0, 200) };
  } finally {
    sqlite?.close();
  }
}

/** How long a SQLite opener waits for another's lock: busy_timeout, and the same wait for the one statement SQLite does not apply it to. */
const BUSY_MS = 5000;
/** A file not yet in WAL (a brand new one, a restored copy) is switched by the first opener. SQLite answers busy at once, without busy_timeout, when
 *  another opener holds the write lock at that moment, so the same wait is made here. */
function toWal(sqlite: Database): void {
  for (const until = Date.now() + BUSY_MS; ; Bun.sleepSync(20)) {
    try { return void sqlite.exec("PRAGMA journal_mode = WAL"); }
    catch (e) { if (!(e as { code?: string }).code?.startsWith("SQLITE_BUSY") || Date.now() > until) throw e; }
  }
}

/** drizzle's SQLite migrator (same table, same hash, one statement per part, all or nothing), except that what is pending is read under the write lock.
 *  drizzle reads it first and locks later, so the Hub and a command line opening an upgraded store together both ran the same CREATE and one failed. */
function migrateFile(sqlite: Database, entries: Migration[]): void {
  sqlite.exec("CREATE TABLE IF NOT EXISTS __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)");
  const pending = (): Migration[] => {
    const last = lastApplied(sqlite);
    return entries.filter((e) => e.when > last);
  };
  if (!pending().length) return; // the ordinary start takes no write lock
  sqlite.transaction(() => {
    for (const e of pending()) {
      for (const s of e.sql.split("--> statement-breakpoint")) sqlite.prepare(s).run();
      sqlite.query("insert into __drizzle_migrations (hash, created_at) values (?, ?)").run(createHash("sha256").update(e.sql).digest("hex"), e.when);
    }
  }).immediate();
}

/** Opens the store and applies the drizzle/ migrations; runs on boot. A path (":memory:" for tests) is a SQLite file, for one person on one machine; a
 *  postgres:// URL is the team store (db/pg.ts). A URL connects or throws one sentence. */
export function openDb(store: string) {
  const refused = storeRefusal(store);
  if (refused) throw new Error(refused);
  const folder = migrationsFolder();
  const read = readJournal(folder), journal = read.entries;
  const newest = newestMigration(read);
  const entries = (): Migration[] => journal.map((e) => ({ ...e, sql: readFileSync(join(folder, `${e.tag}.sql`), "utf8") }));
  // refuseNewer is asked again after migrating: a newer version may commit while this opener waits to migrate, and then neither migrator has anything to do.
  // That is all it covers: a file opener with nothing pending does not wait for a newer migration still uncommitted, and a Hub already running is not asked.
  if (isPgUrl(store)) {
    const pg = new PgDatabase(store.trim());
    const sqlite = pg as unknown as Database;
    refuseNewer(sqlite, newest, store, journal);
    const last = lastApplied(sqlite);
    if (last > 0 && last < newest) process.stderr.write("loki control: the database is about to be changed for this version. The way back is a dump made with the database's own tool.\n");
    pg.migrate(entries());
    refuseNewer(sqlite, newest, store, journal);
    return { db: drizzle(sqlite, { schema }), sqlite };
  }
  const sqlite = new Database(store, { create: true });
  sqlite.exec(`PRAGMA busy_timeout = ${BUSY_MS};`);
  refuseNewer(sqlite, newest, store, journal);
  toWal(sqlite);
  sqlite.exec("PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;");
  // Only an upgrade has something to keep: a new store and ":memory:" record nothing. The stage of `loki control restore` is itself a copy of the file the
  // person named, and it must hold nothing else when the restore removes it.
  const last = store === ":memory:" ? 0 : lastApplied(sqlite);
  const staged = basename(store) === "copy" && dirname(store).endsWith(".restoring");
  const tag = last > 0 && last < newest && !staged ? (journal.findLast((e) => e.when <= last)?.tag ?? String(last)) : null;
  const kept = tag !== null && keepCopy(sqlite, `${copyPrefix(store)}${tag}`, last);
  migrateFile(sqlite, entries());
  if (kept) dropEarlierCopies(store, journal, tag!);
  refuseNewer(sqlite, newest, store, journal);
  return { db: drizzle(sqlite, { schema }), sqlite };
}
