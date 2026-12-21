import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof openDb>["db"];
/** The typed handle over an open connection, inside its transaction when it has one. */
export const dbOf = (sqlite: Database): Db => drizzle(sqlite, { schema }) as Db;

/** The Hub stores its data in one SQLite file. A value with a URL scheme (postgres://, mysql://, ...) is refused, never turned into a file
 *  path: resolve() would make "postgres://u:p@h/db" a local file and the Hub would quietly run on SQLite. The message never echoes the value. */
export const SERVER_DB_REFUSAL = "the Hub stores its data in a SQLite file; a server database is not supported yet";
export const serverDbRefusal = (value: string | undefined): string | null => (value !== undefined && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value.trim()) ? SERVER_DB_REFUSAL : null);

/** Opens the SQLite file (":memory:" for tests) and applies drizzle/ migrations. Runs on boot. */
export function openDb(path: string) {
  const refused = serverDbRefusal(path);
  if (refused) throw new Error(refused);
  const sqlite = new Database(path, { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  const db = drizzle(sqlite, { schema });
  // source, the bundled server and the bundled CLI sit at different depths
  const migrationsFolder = [
    join(import.meta.dir, "../../drizzle"), // src/db (source checkout)
    join(import.meta.dir, "../drizzle"), // packages/control-plane/dist (bundled server)
    join(import.meta.dir, "../../packages/control-plane/drizzle"), // loki-ts/dist (bundled CLI; also an installed npm package)
  ].find((d) => existsSync(join(d, "meta/_journal.json")));
  if (!migrationsFolder) throw new Error("drizzle migrations folder not found");
  migrate(db, { migrationsFolder });
  return { db, sqlite };
}
