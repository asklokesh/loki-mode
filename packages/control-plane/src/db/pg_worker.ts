// The thread that talks to Postgres for db/pg.ts, which waits for each answer. One connection, one statement at a time. New file: a worker needs an
// entry of its own; it is bundled as dist/pg-worker.js beside dist/server.js.
import { workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import pg from "pg";
import { createHash } from "node:crypto";

export interface PgAsk { id: number; sql: string; args: unknown[]; inTx: boolean }
export type PgAnswer = { id: number } & ({ rows: unknown[][]; names: string[]; n: number } | { error: string; code: string | null; lost: boolean });

const { signal, port, url, setup } = workerData as { signal: SharedArrayBuffer; port: MessagePort; url: string; setup: string[] };
const flag = new Int32Array(signal);
// numbers as SQLite gives them: counts, sums and true/false are plain numbers
const NUMERIC_TYPES = [20, 21, 23, 1700];
for (const oid of NUMERIC_TYPES) pg.types.setTypeParser(oid, Number);
pg.types.setTypeParser(16, (v) => (v === "t" ? 1 : 0));

let client: pg.Client | null = null;
function discard(c: pg.Client): void {
  if (client !== c) return;
  client = null;
  void c.end().catch(() => { /* the original failure belongs to the caller */ });
}
port.on("close", () => { if (client) discard(client); });

async function connected(): Promise<pg.Client> {
  if (client) return client;
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000, application_name: "loki-hub", keepAlive: true });
  client = c;
  c.on("error", () => discard(c));
  c.on("end", () => { if (client === c) client = null; });
  try {
    await c.connect();
    for (const s of setup) await c.query(s);
    if (client !== c) throw new Error("the connection was lost during setup");
    return c;
  } catch (e) {
    discard(c);
    throw e;
  }
}

// A named statement is planned once per connection and not on every call, where planning cost several times what running it did. Only the short
// parameter lists are named: an IN list of hundreds makes a new text for every length, and the server keeps each named one for the session.
const PLANNED_ONCE = 40;
const planned = (sql: string, n: number): { name?: string } => (n > 0 && n <= PLANNED_ONCE ? { name: `q${createHash("sha1").update(sql).digest("hex")}` } : {});
// a kept plan that no longer fits (a column changed under this session) or a statement the server does not hold: only a fresh session answers again
const STALE_PLAN = new Set(["0A000", "26000", "42P05"]);

port.on("message", (m: PgAsk) => {
  void (async () => {
    let answer: PgAnswer;
    try {
      if (m.inTx && !client) throw new Error("the connection to the database was lost inside a transaction");
      const r = await (await connected()).query({ ...planned(m.sql, m.args.length), text: m.sql, values: m.args, rowMode: "array" });
      answer = { id: m.id, rows: r.rows as unknown[][], names: (r.fields ?? []).map((f) => f.name), n: r.rowCount ?? 0 };
    } catch (e) {
      const err = e as Error & { code?: string };
      // Ordinary SQL errors can be rolled back to a savepoint. A transport
      // failure, client timeout or read-only writer needs a fresh session.
      const recoverable = e instanceof pg.DatabaseError && e.severity === "ERROR" && !e.code?.startsWith("08") && e.code !== "25006" && !STALE_PLAN.has(e.code ?? "");
      if (client && !recoverable) discard(client);
      answer = { id: m.id, error: err.message || err.code || "no answer", code: err.code ?? null, lost: !client };
    }
    port.postMessage(answer);
    Atomics.add(flag, 0, 1);
    Atomics.notify(flag, 0);
  })();
});
