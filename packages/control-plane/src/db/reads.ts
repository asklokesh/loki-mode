// Reads of one store that are kept until it changes, or taken together for one request.
// New file: no module owns when a question may be answered without asking the database again.
import { Database } from "bun:sqlite";

/** A mark that differs once any program has committed a change to the store. It is read from the database, so every Hub process on one store sees the same
 *  changes: SQLite's own counters for a file, the set of finished transactions for Postgres. null inside a transaction, where a read may see what is undone. */
export function changeMark(sqlite: Database): string | null {
  if (sqlite.inTransaction) return null;
  if (!(sqlite instanceof Database)) return ((sqlite as Database).query("select txid_current_snapshot()::text m").get() as { m: string }).m;
  return `${(sqlite.query("pragma data_version").get() as { data_version: number }).data_version} ${(sqlite.query("select total_changes() n").get() as { n: number }).n}`;
}

const kept = new WeakMap<object, { mark: string; values: Map<string, unknown> }>();
/** Answers from what was read since the store last changed. The mark is taken here, before any read, so a change made meanwhile shows at the next call.
 *  What is kept is shared between requests: nothing may change it. A key names everything the read depends on. */
export function keeper(sqlite: Database): <T>(key: string, read: () => T) => T {
  const mark = changeMark(sqlite);
  if (mark === null) return (_key, read) => read();
  let now = kept.get(sqlite);
  if (now?.mark !== mark) kept.set(sqlite, now = { mark, values: new Map() });
  const values = now.values;
  return <T>(key: string, read: () => T): T => {
    if (!values.has(key)) values.set(key, read());
    return values.get(key) as T;
  };
}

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
