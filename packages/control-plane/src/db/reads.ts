// Rows of one store that are read together for one request, instead of one question for each.
// New file: no module owns when a question may be answered without asking the database again.
import type { Database } from "bun:sqlite";

const ahead = new WeakMap<object, Map<string, unknown>>();
/** Runs `answer` with a place for rows read together (rowsAhead, filled by its caller): each is asked for once while it runs. `answer` must not wait, so no
 *  other request reads from it, and must not change what it reads. Inside another such run it shares that one's rows. */
export function together<T>(sqlite: Database, answer: () => T): T {
  if (ahead.has(sqlite)) return answer();
  ahead.set(sqlite, new Map());
  try { return answer(); }
  finally { ahead.delete(sqlite); }
}
/** Where rows read together are put; undefined outside `together`, where every read asks the store. */
export const rowsAhead = (sqlite: Database): Map<string, unknown> | undefined => ahead.get(sqlite);
/** One row or answer: from the rows read together when there are some, else `read`. */
export function fromAhead<T>(sqlite: Database, key: string, read: () => T): T {
  const have = ahead.get(sqlite);
  if (!have) return read();
  if (!have.has(key)) have.set(key, read());
  return have.get(key) as T;
}
/** A row written meanwhile is read again. */
export const forgetAhead = (sqlite: Database, key: string): void => void ahead.get(sqlite)?.delete(key);
