// What is left of Ask: the helpers chat and Talk use to have a question answered (by the worker in src/ask), and the sweep at start.
import { Database } from "bun:sqlite";
import { isPgUrl, type Db } from "../../db/migrate.ts";
import { pgLabel } from "../../db/pg.ts";
import { markInterrupted, pidAlive } from "../../ask/store.ts";
import type { RouteCtx } from "./index.ts";

const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

export const NO_STORE_ADDRESS = "This Hub cannot answer questions yet: the address of its database server is not in LOKI_CONTROL_DB, so the part that reads the record cannot open it.";
/** What the read-only tools server opens: the SQLite file, or the database server's address (it holds a password, so it goes by environment only). "" when neither is known. */
export function askStore(db: Db): string {
  const client = db.$client as unknown;
  if (client instanceof Database) return client.filename && client.filename !== ":memory:" ? client.filename : process.env.LOKI_CONTROL_DB ?? "";
  const url = process.env.LOKI_CONTROL_DB?.trim() ?? "";
  return isPgUrl(url) && pgLabel(url) === (client as { filename?: string }).filename ? url : "";
}
/** How long one question may take. */
export const askMs = (): number => num(process.env.LOKI_ASK_TIMEOUT_S, 600) * 1000;
/** Longer than any Hub works on one question: what still waits after it lost its answerer. */
export const askGone = (at: string | null): boolean => Date.now() - Date.parse(at ?? "") > askMs() + 60_000;
/** Ends the rows whose worker is gone, so they hold no place. On a database server the worker may be another Hub's, whose process id says nothing here: only time does. */
export const sweepAsk = (db: Db): void => void markInterrupted(db, db.$client instanceof Database ? pidAlive : (_pid, startedAt) => !askGone(startedAt));

export function mount(ctx: RouteCtx): void {
  // A restart leaves running rows with dead worker pids; flip them so they hold no place.
  sweepAsk(ctx.db);
}
