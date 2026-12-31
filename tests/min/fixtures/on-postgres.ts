import "./home-guard.ts";
// Preload (bun --preload) for the control-*.ts drivers: every store they open is a Postgres database instead of a SQLite file, so the routes' own legs
// prove both stores. New file: a preload cannot be one of the drivers it runs before. LOKI_TEST_PG names the server (postgres://user@host:port); each
// store path gets a database of its own there, named by the hash of the path, so two processes that open one path share one database.
import { plugin } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PgDatabase as FixtureDb } from "../../../packages/control-plane/src/db/pg.ts";
const server = process.env.LOKI_TEST_PG!;
const { PgDatabase, pgLabel } = await import(join(import.meta.dir, "../../../packages/control-plane/src/db/pg.ts"));
const created = new Map<string, string>();
(globalThis as Record<string, unknown>).lokiTestStore = (store: string): string => {
  if (/:\/\//.test(store)) return store;
  const name = `t_${createHash("sha256").update(store === ":memory:" ? randomBytes(16) : store).digest("hex").slice(0, 24)}`;
  const admin = new PgDatabase(`${server}/postgres`);
  try {
    if (!admin.query("select 1 from pg_database where datname = ?").get(name)) {
      admin.exec(`create database ${name}`);
      created.set(pgLabel(`${server}/${name}`), name);
    }
  } finally { admin.close(); }
  return `${server}/${name}`;
};
// Only this process's newly created, loopback-only stores can host destructive
// queue probes. Never install a fault on an existing or caller-supplied store.
(globalThis as Record<string, unknown>).lokiTestQueueScope = (db: FixtureDb, fault?: string): (() => void) => {
  const name = created.get(db.filename);
  if (!(db instanceof PgDatabase) || !name || new URL(server).hostname !== "127.0.0.1" || Reflect.get(db, "depth") !== 0)
    throw new Error("Queue probe requires an idle, fixture-owned PostgreSQL connection");
  const session = db.query("select current_database() as store, pg_backend_pid() as pid").get();
  const pid = session?.["pid"];
  if (session?.["store"] !== name || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
    throw new Error("Unexpected queue probe session");
  if (fault !== undefined) {
    if (!["goal.plan", "goal.rehearsal", "goal.observation", "goal.observation_repair"].includes(fault)) throw new Error("Unknown action fault");
    // Like SQLite's TEMP trigger, affect only this backend. Existing audit
    // rows and writes from the other Hub instance remain untouched.
    const condition = `kind='${fault}'${fault === "goal.plan" ? " and result='ok'" : ""}`;
    db.exec(`alter table actions add constraint fixture_refuse_action
      check (pg_backend_pid() <> ${pid} or (${condition}) is not true) not valid`);
    return () => db.exec("alter table actions drop constraint fixture_refuse_action");
  }
  // transaction(fn) is synchronous. Keep one rollback-only outer transaction
  // open across the awaited route. The driver's real nested transactions use
  // savepoints, and session loss must fail instead of reconnecting mid-probe.
  const rollback = () => {
    try { db.exec("rollback"); } finally { Reflect.set(db, "depth", 0); }
  };
  db.exec("begin");
  try {
    if (!Reflect.set(db, "depth", 1)) throw new Error("Cannot pin queue probe transaction");
    const tx = () => db.query("select txid_current()::text as id, pg_backend_pid() as pid").get();
    const opened = tx();
    if (!opened?.["id"] || opened["pid"] !== pid) throw new Error("Queue probe backend changed");
    return () => {
      try {
        const end = tx();
        if (Reflect.get(db, "depth") !== 1 || end?.["id"] !== opened["id"] || end?.["pid"] !== pid)
          throw new Error("Queue probe lost its transaction");
      } finally { rollback(); }
    };
  } catch (error) {
    rollback();
    throw error;
  }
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
