import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

/** An older Loki must not write to a store a newer one has changed: its rows would lack what the newer version relies on. Closes the store and throws. */
function refuseNewer(sqlite: Database, newest: number): void {
  const made = hasTable(sqlite, "__drizzle_migrations") ? Number((sqlite.query("select max(created_at) m from __drizzle_migrations").get() as { m: number | null }).m ?? 0) : 0;
  if (made <= newest) return;
  sqlite.close();
  throw new Error("this Hub's data was changed by a newer version of Loki: start that version or a later one, or restore a copy made before the upgrade");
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
    const last = Number((sqlite.query("select max(created_at) m from __drizzle_migrations").get() as { m: number | null }).m ?? 0);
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
  const journal = readJournal(folder);
  const newest = newestMigration(journal);
  const entries = (): Migration[] => journal.entries.map((e) => ({ ...e, sql: readFileSync(join(folder, `${e.tag}.sql`), "utf8") }));
  // refuseNewer is asked again after migrating: a newer version may commit while this opener waits to migrate, and then neither migrator has anything to do.
  // That is all it covers: a file opener with nothing pending does not wait for a newer migration still uncommitted, and a Hub already running is not asked.
  if (isPgUrl(store)) {
    const pg = new PgDatabase(store.trim());
    refuseNewer(pg as unknown as Database, newest);
    pg.migrate(entries());
    refuseNewer(pg as unknown as Database, newest);
    const sqlite = pg as unknown as Database;
    return { db: drizzle(sqlite, { schema }), sqlite };
  }
  const sqlite = new Database(store, { create: true });
  sqlite.exec(`PRAGMA busy_timeout = ${BUSY_MS};`);
  refuseNewer(sqlite, newest);
  toWal(sqlite);
  sqlite.exec("PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;");
  migrateFile(sqlite, entries());
  refuseNewer(sqlite, newest);
  return { db: drizzle(sqlite, { schema }), sqlite };
}
