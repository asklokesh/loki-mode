// The thread that talks to Postgres for db/pg.ts, which waits for each answer. One connection, one statement at a time. New file: a worker needs an
// entry of its own; it is bundled as dist/pg-worker.js beside dist/server.js.
import { workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import pg from "pg";

export interface PgAsk { id: number; sql: string; args: unknown[]; inTx: boolean }
export type PgAnswer = { id: number } & ({ rows: unknown[][]; names: string[]; n: number } | { error: string; code: string | null });

const { signal, port, url, setup } = workerData as { signal: SharedArrayBuffer; port: MessagePort; url: string; setup: string[] };
const flag = new Int32Array(signal);
// numbers as SQLite gives them: counts, sums and true/false are plain numbers
const NUMERIC_TYPES = [20, 21, 23, 1700];
for (const oid of NUMERIC_TYPES) pg.types.setTypeParser(oid, Number);
pg.types.setTypeParser(16, (v) => (v === "t" ? 1 : 0));

let client: pg.Client | null = null;
async function connected(): Promise<pg.Client> {
  if (client) return client;
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000, application_name: "loki-hub", keepAlive: true });
  c.on("error", () => { if (client === c) client = null; }); // the server went away between statements: the next one connects again
  await c.connect();
  for (const s of setup) await c.query(s);
  client = c;
  return c;
}

port.on("message", (m: PgAsk) => {
  void (async () => {
    let answer: PgAnswer;
    try {
      if (m.inTx && !client) throw new Error("the connection to the database was lost inside a transaction");
      const r = await (await connected()).query({ text: m.sql, values: m.args, rowMode: "array" });
      answer = { id: m.id, rows: r.rows as unknown[][], names: (r.fields ?? []).map((f) => f.name), n: r.rowCount ?? 0 };
    } catch (e) {
      const err = e as Error & { code?: string };
      answer = { id: m.id, error: err.message || err.code || "no answer", code: err.code ?? null };
    }
    port.postMessage(answer);
    Atomics.add(flag, 0, 1);
    Atomics.notify(flag, 0);
  })();
});
