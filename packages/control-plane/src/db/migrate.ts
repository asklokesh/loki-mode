import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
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

/** Opens the store and applies the drizzle/ migrations; runs on boot. A path (":memory:" for tests) is a SQLite file, for one person on one machine; a
 *  postgres:// URL is the team store (db/pg.ts). A URL connects or throws one sentence. */
export function openDb(store: string) {
  const refused = storeRefusal(store);
  if (refused) throw new Error(refused);
  const folder = migrationsFolder();
  if (isPgUrl(store)) {
    const pg = new PgDatabase(store.trim());
    const journal = JSON.parse(readFileSync(join(folder, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
    pg.migrate(journal.entries.map((e) => ({ ...e, sql: readFileSync(join(folder, `${e.tag}.sql`), "utf8") })));
    const sqlite = pg as unknown as Database;
    return { db: drizzle(sqlite, { schema }), sqlite };
  }
  const sqlite = new Database(store, { create: true });
  sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: folder });
  return { db, sqlite };
}
