// Preload (bun --preload) for the control-*.ts drivers: every store they open is a Postgres database instead of a SQLite file, so the routes' own legs
// prove both stores. New file: a preload cannot be one of the drivers it runs before. LOKI_TEST_PG names the server (postgres://user@host:port); each
// store path gets a database of its own there, named by the hash of the path, so two processes that open one path share one database.
import { plugin } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const server = process.env.LOKI_TEST_PG!;
const { PgDatabase } = await import(join(import.meta.dir, "../../../packages/control-plane/src/db/pg.ts"));
(globalThis as Record<string, unknown>).lokiTestStore = (store: string): string => {
  if (/:\/\//.test(store)) return store;
  const name = `t_${createHash("sha256").update(store === ":memory:" ? randomBytes(16) : store).digest("hex").slice(0, 24)}`;
  const admin = new PgDatabase(`${server}/postgres`);
  try { if (!admin.query("select 1 from pg_database where datname = ?").get(name)) admin.exec(`create database ${name}`); } finally { admin.close(); }
  return `${server}/${name}`;
};
plugin({
  name: "every store on Postgres",
  setup(b) {
    b.onLoad({ filter: /control-plane\/src\/db\/migrate\.ts$/ }, (a) => ({
      loader: "ts",
      contents: readFileSync(a.path, "utf8").replace(/(export function (?:openDb|openReadOnly)\(store: string\)[^{]*\{)/g, "$1\n  store = (globalThis as any).lokiTestStore(store);"),
    }));
  },
});
