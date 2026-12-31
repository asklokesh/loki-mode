// The Hub's store on Postgres, for a team: several servers and command lines write to one database at once (#1000). It gives the same handle the
// SQLite file gives (bun:sqlite's Database, as far as the Hub uses it), so every route keeps one code path and one set of migrations for both.
// New file: migrate.ts chooses the store and owns the migrations; nothing owned a second engine.
//
// How: the Hub's store calls are synchronous. A worker thread (pg_worker.ts) holds the connection and this thread waits for each answer, as it does
// for a file. The SQL of the migrations, of drizzle and of the routes is SQLite's; toPg turns it into Postgres's before it is sent.
//
// Several writers: a transaction takes one advisory lock before it reads, so a read-then-write (lease the next queue item, append an event unless it
// is there) sees every earlier commit and is never interleaved with another server's. A single statement needs no lock.
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import type { PgAnswer } from "./pg_worker.ts";

const WRITER_LOCK = 7_061_993; // any fixed number: every Loki Hub on one database uses this one
const ANSWER_MS = 120_000;
const READY_MS = 2_000; // below the Hub's Kubernetes probe timeout, even when reconnecting

/** The store's name for a person: host and database, never the user or the password. */
export function pgLabel(url: string): string {
  try {
    const u = new URL(url);
    return `postgres://${u.host}${u.pathname}`;
  } catch { return "postgres"; }
}

// ---- SQLite's SQL as Postgres's ----
/** The last column of an `order by` that falls back on the order rows were written: SQLite numbers every row, Postgres numbers only queue_items (ddlToPg),
 *  so there the table's own id decides among rows of one moment. */
export const rowTie = (client: unknown): "rowid" | "id" => (client instanceof PgDatabase ? "id" : "rowid");
/** Runs f over the parts of a statement outside string literals, quoted names and comments. */
function outsideQuotes(sql: string, f: (code: string) => string): string {
  return sql.split(/('(?:[^']|'')*'|"[^"]*"|`[^`]*`|--[^\n]*)/).map((part, i) => (i % 2 ? (part.startsWith("`") ? `"${part.slice(1, -1)}"` : part) : f(part))).join("");
}
/** Full-text search over the view ddlToPg makes of a `<table>_fts`: `match ?` and its bm25 rank. The words are read the way a person types them. */
function searchToPg(sql: string): string {
  const at = sql.search(/\bmatch\s+\?/i);
  if (at < 0) return sql;
  const held = sql.slice(0, at).split("?").length; // the parameter that holds the words, used again for the rank
  const named = /\b(?:from|join)\s+([a-z_]+_fts)\s+(?!on\b|join\b|where\b|order\b)([a-z_]+)/i.exec(sql), words = (t: string): string => `${named?.[1] === t ? named[2] : t}.words`;
  return sql.replace(/\b([a-z_]+_fts)\s+match\s+\?/gi, (_, t: string) => `${words(t)} @@ websearch_to_tsquery('english', ?)`)
    .replace(/\bbm25\(\s*([a-z_]+_fts)\b[^)]*\)/gi, (_, t: string) => `-ts_rank(${words(t)}, websearch_to_tsquery('english', $${held}))`);
}
const cache = new Map<string, string>();
export function toPg(sql: string): string {
  const hit = cache.get(sql);
  if (hit !== undefined) return hit;
  let ignore = false, n = 0;
  let out = sql.replace(/\bcase when json_valid\(([^()\s]+)\) then \1 end\b/gi, "$1") // SQLite's guard against a damaged cell: loki_json is that guard here
    .replace(/\bcast\(round\(([^()]+)\)\s+as\s+integer\)/gi, "cast(round(($1)::numeric) as bigint)") // half away from zero, as SQLite rounds
    .replace(/json_extract\(\s*([^,()]+?)\s*,\s*'\$\.([a-z_][a-z_0-9]*(?:\.[a-z_][a-z_0-9]*)*)'\s*\)/gi, (_, col: string, path: string) => (path.includes(".") ? `(loki_json(${col})#>>'{${path.split(".").join(",")}}')` : `(loki_json(${col})->>'${path}')`))
    .replace(/json_extract\(\s*([^,()]+?)\s*,\s*'\$\[(\d+)\]'\s*\)/gi, "(loki_json($1)->>$2)") // one item of a stored array
    .replace(/\bjson_set\(\s*([^,()]+?)((?:\s*,\s*'\$\.[a-z_]+'\s*,\s*\?)+)\s*\)/gi, (_, col: string, pairs: string) => {
      // SQLite applies these text updates in order, including multiple paths in one call.
      let value = `loki_json(${col})::jsonb`;
      for (const [, key] of pairs.matchAll(/\$\.([a-z_]+)/gi)) value = `jsonb_set(${value}, '{${key}}', to_jsonb((?)::text))`;
      return value + "::text";
    });
  out = searchToPg(out).replace(/\bselect\s+value\s+from\s+json_each\(\s*\?\s*\)/gi, "select value from json_array_elements_text((?)::json) as value");
  out = out.replace(/\bon conflict \(([^)]*)\)/gi, (_, cols: string) => `on conflict (${cols.replace(/"[a-z_]+"\."/g, '"')})`); // the table is not named there
  out = outsideQuotes(out, (code) => code
    .replace(/\binsert\s+or\s+ignore\s+into\b/gi, () => { ignore = true; return "insert into"; })
    .replace(/\bis\s+not\s+\?/gi, "is distinct from ?")
    .replace(/\bis\s+\?/gi, "is not distinct from ?")
    .replace(/\blike\b/gi, "ilike") // SQLite's like ignores case
    .replace(/\bdesc\b/gi, "desc nulls last") // SQLite sorts null first, Postgres last
    // Queue priority is NOT NULL. Match the existing queue_items_pick index's
    // DESC order and let Postgres sort ties by rowid within each prefix.
    .replace(/\border by priority desc nulls last, created_at, rowid\b/gi, "order by priority desc, created_at, rowid")
    .replace(/\basc\b/gi, "asc nulls first")
    .replace(/\bas\s+integer\)/gi, "as bigint)")
    .replace(/\bjulianday\(/gi, "to_timestamptz_loki(")
    .replace(/\bgroup_concat\(/gi, "string_agg(")
    .replace(/\bifnull\(/gi, "coalesce(")
    .replace(/\binstr\(/gi, "strpos(")
    .replace(/\bjson_valid\(([^()]+)\)/gi, "(loki_json($1) is not null)")
    .replace(/\bchar\((\d+)\)/gi, "chr($1)"));
  out = outsideQuotes(out, (code) => code.replace(/\?/g, () => `$${++n}`));
  if (/^\s*insert into "[a-z_]+" \("id",/i.test(out)) out = out.replace(/(values |\), )\(null,/g, "$1(default,"); // drizzle's way to say: number this row
  if (ignore) out += " on conflict do nothing";
  if (cache.size < 2000) cache.set(sql, out);
  return out;
}
/** One migration statement: types, automatic ids and the row order the queue reads, and no foreign keys (SQLite never enforced them here). */
function ddlToPg(sql: string): string {
  // a full-text table keeps an index of another table's rows, fed by triggers: here it is a view over that table, always current, and the triggers have no part
  const fts = /^\s*create\s+virtual\s+table\s+`([a-z_]+)`\s+using\s+fts5\(([^']*)content='([a-z_]+)',\s*content_rowid='([a-z_]+)'/i.exec(sql);
  if (fts) {
    const cols = fts[2]!.split(",").map((c) => c.trim()).filter(Boolean);
    return `create view "${fts[1]}" as select ${fts[4]} as rowid, ${cols.join(", ")}, to_tsvector('english', ${cols.map((c) => `coalesce(${c}, '')`).join(" || ' ' || ")}) as words from ${fts[3]}`;
  }
  if (/^\s*create\s+trigger\b/i.test(sql)) {
    if (/_fts\b/.test(sql)) return "select 1";
    throw new Error("a trigger in a migration has no Postgres form here");
  }
  const table = /^\s*create\s+table\s+(?:if\s+not\s+exists\s+)?`([a-z_]+)`/i.exec(sql)?.[1];
  let out = sql.replace(/,\s*FOREIGN KEY \([^)]*\) REFERENCES `[a-z_]+`\([^)]*\)[^,\n]*/gi, "")
    .replace(/\binteger\s+PRIMARY KEY AUTOINCREMENT(\s+NOT NULL)?/gi, "bigserial PRIMARY KEY")
    .replace(/(`\s+)integer\b/gi, "$1bigint")
    .replace(/(`\s+)real\b/gi, "$1double precision")
    .replace(/(`\s+)text\b/gi, '$1text COLLATE "C"'); // compared byte by byte, as SQLite does
  if (table === "queue_items") out = out.replace(/\(\s*\n/, "(\n\t`rowid` bigserial,\n"); // SQLite numbers every row; the queue's order uses it
  if (/^\s*create\s+(unique\s+)?index\b/i.test(sql)) out = out.replace(/"[a-z_]+"\."/g, '"');
  return /^\s*(create|alter|drop)\b/i.test(sql) ? outsideQuotes(out, (c) => c) : toPg(out);
}

/** Which folders are this machine's checkouts is a fact of one machine, so in a shared store each server sees only its own rows of local_repos: a
 *  view over machine_repos, keyed by a hash of the host name. */
export const PG_LOCAL_REPOS = [
  "alter table local_repos rename to machine_repos",
  `alter table machine_repos add machine text collate "C" not null default current_setting('loki.machine')`,
  "create view local_repos as select source_id, realpath, name, discovered_at from machine_repos where machine = current_setting('loki.machine')",
];
const PG_SETUP = (): string[] => [
  `set loki.machine = '${createHash("sha256").update(hostname()).digest("hex").slice(0, 16)}'`,
  "set client_min_messages = warning",
];
/** A text cell as a time, null when it is damaged, as SQLite's julianday reads it: one damaged date never ends the clean-up. Made at every start. */
const PG_TIME = "create or replace function to_timestamptz_loki(t text) returns timestamptz language plpgsql stable as $$ begin return t::timestamptz; exception when others then return null; end $$";
/** A text cell as JSON, null when it is damaged: a damaged cell never ends a query. Made at every start, so a store of an older version has it too. */
const PG_JSON = "create or replace function loki_json(t text) returns json language plpgsql immutable as $$ begin return t::json; exception when others then return null; end $$";

const workerFile = (): string => {
  const at = [
    join(import.meta.dir, "pg_worker.ts"), // src/db (source checkout)
    join(import.meta.dir, "pg-worker.js"), // packages/control-plane/dist (bundled server)
    join(import.meta.dir, "../../packages/control-plane/dist/pg-worker.js"), // loki-ts/dist (bundled CLI; an installed npm package)
    join(import.meta.dir, "../../packages/control-plane/src/db/pg_worker.ts"), // loki-ts/dist in a checkout
  ].find((f) => existsSync(f));
  if (!at) throw new Error("the Postgres part of this install is missing (packages/control-plane/dist/pg-worker.js)");
  return at;
};

type Row = Record<string, unknown>;
class PgStatement {
  constructor(private readonly db: PgDatabase, private readonly sql: string) {}
  private row(a: { names: string[] }, r: unknown[]): Row {
    return Object.fromEntries(a.names.map((k, i) => [k, r[i]]));
  }
  all(...args: unknown[]): Row[] { const a = this.db.send(this.sql, args); return a.rows.map((r) => this.row(a, r)); }
  get(...args: unknown[]): Row | null { const a = this.db.send(this.sql, args), r = a.rows[0]; return r ? this.row(a, r) : null; }
  values(...args: unknown[]): unknown[][] { return this.db.send(this.sql, args).rows; }
  run(...args: unknown[]): { changes: number; lastInsertRowid: number } { return { changes: this.db.send(this.sql, args).n, lastInsertRowid: 0 }; }
}

export class PgDatabase {
  readonly filename: string;
  private readonly expectedDatabase: string | null;
  private readonly signal = new Int32Array(new SharedArrayBuffer(4));
  private readonly connect: () => { port: MessagePort; worker: Worker };
  private active: ReturnType<PgDatabase["connect"]> | null = null;
  private depth = 0;
  private closed = false;
  private asked = 0;
  /** The newest audit row this Hub has seen in the database; null until its tables are there. Every writer only adds newer ones. */
  private mark: number | null = null;
  /** The Hub's own stops that were open at this Hub's last commit: with one of these still open, going back again is a new loss. */
  private heard = new Set<string>();

  /** Connects, or throws one sentence that names the host and database and never the password. */
  constructor(url: string, o: { readonly?: boolean } = {}) {
    this.filename = pgLabel(url);
    try {
      const path = new URL(url).pathname.slice(1);
      this.expectedDatabase = path ? decodeURIComponent(path) : null;
    } catch {
      throw new Error(`the database at ${this.filename} did not open: invalid database address`);
    }
    const setup = [...PG_SETUP(), ...(o.readonly ? ["set default_transaction_read_only = on"] : [])];
    this.connect = () => {
      const { port1, port2 } = new MessageChannel();
      const worker = new Worker(workerFile(), { workerData: { signal: this.signal.buffer, port: port2, url, setup }, transferList: [port2] });
      const lost = () => { if (this.active?.worker === worker) this.disconnect(); };
      worker.on("error", lost);
      worker.on("exit", lost);
      worker.unref();
      return { port: port1, worker };
    };
    try { this.raw("select 1", []); } catch (e) {
      this.close();
      throw new Error(`the database at ${this.filename} did not open: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  private raw(sql: string, args: unknown[], timeout = ANSWER_MS): { rows: unknown[][]; names: string[]; n: number } {
    if (this.closed) throw new Error(`the database at ${this.filename} is closed`); // as a closed file says: its thread is gone, and waiting for it held the whole process
    if (this.depth && !this.active) throw new Error("Database session lost inside a transaction.");
    const id = ++this.asked, until = performance.now() + timeout;
    const { port } = this.active ??= this.connect();
    port.postMessage({ id, sql, args: args.map((x) => (x === undefined ? null : x)), inTx: this.depth > 0 });
    for (;;) {
      const seen = Atomics.load(this.signal, 0);
      const left = until - performance.now();
      if (left <= 0) {
        // A late answer can carry a write or an open transaction. Never
        // reuse the channel or let the next request queue behind it.
        this.disconnect();
        throw new Error(`the database at ${this.filename} gave no answer in ${timeout / 1000} s`);
      }
      const got = receiveMessageOnPort(port) as { message: PgAnswer } | undefined;
      if (!got) {
        Atomics.wait(this.signal, 0, seen, Math.min(1000, left));
        continue;
      }
      if (got.message.id !== id) {
        this.disconnect();
        throw new Error("Unexpected reply from the database session.");
      }
      if ("error" in got.message) {
        if (got.message.lost) this.disconnect();
        throw Object.assign(new Error(got.message.error), { code: got.message.code, statement: sql });
      }
      return got.message;
    }
  }
  /** As bun:sqlite's. */
  get inTransaction(): boolean { return this.depth > 0; }
  send(sql: string, args: unknown[]): { rows: unknown[][]; names: string[]; n: number } { return this.raw(toPg(sql), args); }
  query(sql: string): PgStatement { return new PgStatement(this, sql); }
  prepare(sql: string): PgStatement { return new PgStatement(this, sql); }
  exec(sql: string): void { if (!/^\s*pragma\b/i.test(sql)) this.raw(toPg(sql), []); }
  /** As bun:sqlite's: the returned function runs f in a transaction (a savepoint inside another), and undoes it when f throws. */
  transaction<A extends unknown[], T>(f: (...a: A) => T): ((...a: A) => T) & Record<"deferred" | "immediate" | "exclusive", (...a: A) => T> {
    const run = (...a: A): T => {
      const inner = this.depth > 0, point = `loki_${this.depth}`;
      // A lost BEGIN reply may leave a transaction open on the old session.
      try { this.raw(inner ? `savepoint ${point}` : "begin", []); }
      catch (e) { this.disconnect(); throw e; }
      this.depth++;
      try {
        let seen: number | null = null, open: string[] = [];
        if (!inner) {
          if (this.mark === null) this.raw(`select pg_advisory_xact_lock(${WRITER_LOCK})`, []);
          else {
            seen = Number(this.raw(`select pg_advisory_xact_lock(${WRITER_LOCK}), coalesce(max(id), 0) from actions`, []).rows[0]?.[1] ?? 0);
            if (seen < this.mark) this.stopBehind();
          }
        }
        const out = f(...a);
        // read again before the commit, so the mark covers the rows this transaction writes: losing exactly those is seen too
        if (!inner && this.mark !== null) {
          try {
            const now = this.raw("select coalesce(max(id), 0), (select string_agg(id, ',') from stops where lifted_at is null and stopped_by = 'service:hub') from actions", []).rows[0];
            seen = Number(now?.[0] ?? 0); open = String(now?.[1] ?? "").split(",");
          }
          catch (e) { // a statement failed earlier and was caught: the commit below undoes it all, a stop for going back included, so the mark stays
            if ((e as { code?: string }).code !== "25P02") throw e;
            seen = null;
          }
        }
        if (inner) this.raw(`release savepoint ${point}`, []);
        else {
          try { this.raw("commit", []); }
          catch (cause) {
            this.disconnect();
            throw Object.assign(new Error("Commit outcome unknown. Reconcile before retrying.", { cause }), { code: "commit_unknown" });
          }
          if (seen !== null) { this.mark = seen; this.heard = new Set(open); } // only what a committed transaction saw or wrote
        }
        return out;
      } catch (e) {
        if (this.active) {
          try { this.raw(inner ? `rollback to savepoint ${point}` : "rollback", []); }
          catch { this.disconnect(); }
        }
        throw e;
      } finally { this.depth--; }
    };
    return Object.assign(run, { deferred: run, immediate: run, exclusive: run });
  }
  /** The database holds less than this Hub has already read from it: a failover to a copy that was behind, or an older copy loaded under it. Leases,
   *  results and holds recorded since may be gone, so everything stops, as after a restore, until a person looks and lifts the stop. Written inside the
   *  caller's transaction, under the writer's lock. A Hub that restarted after the failover has no earlier reading and cannot tell. */
  private stopBehind(): void {
    const why = "The database this Hub uses went back to an earlier state, as after a failover to a copy that was behind. Recorded work may be missing. Check what is queued and what ran, then lift this stop.";
    const at = new Date().toISOString();
    const row = this.send("select detail from actions where kind = 'hub.queue_settings' and target = '*' order by id desc limit 1", []).rows[0];
    type Held = { halted?: unknown; reason?: unknown; max_open?: unknown } | null;
    let held: Held = null;
    try { held = JSON.parse(String(row?.[0])) as Held; } catch { /* an unreadable setting already reads as halted */ }
    const ours = !row || held?.halted === false; // lifting this stop never lifts a halt a person set, or one that only reads as set
    // one stop: another Hub on this database may have written it already, and it stands while the halt does
    const open = this.send("select id from stops where lifted_at is null and kind = 'all' and stopped_by = 'service:hub' and reason = ?", [why]).rows.map((r) => String(r[0]));
    if (!ours && open.some((id) => !this.heard.has(id))) return;
    const mine = ours || (held?.halted === true && held.reason === why); // a halt these stops set goes with the last of them
    this.send("insert into stops (id, kind, target, org_id, reason, stopped_by, stopped_at, reached, lifted_at, lifted_by) values (?, 'all', '*', null, ?, 'service:hub', ?, ?, null, null)",
      [`stp_${randomBytes(8).toString("hex")}`, why, at, JSON.stringify({ gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [], halt_set: mine })]);
    if (ours) this.send("insert into actions (ts, actor, kind, target, result, detail, org_id) values (?, 'service:hub', 'hub.queue_settings', '*', 'ok', ?, null)",
      [at, JSON.stringify({ halted: true, reason: why, max_open: held?.max_open ?? null })]);
  }
  /** Applies the migrations this database has not had, each in the order of the journal. Two servers starting at once take turns. */
  migrate(entries: { tag: string; when: number; sql: string }[], once: readonly string[] = PG_LOCAL_REPOS): void {
    this.transaction(() => {
      this.raw('create table if not exists __drizzle_migrations (id bigserial primary key, hash text not null, created_at bigint)', []);
      const last = Number((this.raw("select max(created_at) from __drizzle_migrations", []).rows[0]?.[0] as number | null) ?? 0);
      this.raw(PG_TIME, []);
      this.raw(PG_JSON, []);
      for (const e of entries.filter((x) => x.when > last)) {
        for (const s of e.sql.split("--> statement-breakpoint")) if (s.replace(/--[^\n]*/g, "").trim()) this.raw(ddlToPg(s), []);
        this.raw("insert into __drizzle_migrations (hash, created_at) values ($1, $2)", [createHash("sha256").update(e.sql).digest("hex"), e.when]);
      }
      if (last === 0) for (const s of once) this.raw(s, []);
    })();
    if (once === PG_LOCAL_REPOS) this.mark = 0; // the Hub's own tables are there from here on
  }
  /** Probe the actual session, including a table read. A demoted primary may still answer select 1.
   * Drop a stalled or read-only session so the next request resolves the writer endpoint again. */
  ready(queue = false): boolean {
    if (this.closed || this.depth) return false;
    try {
      const sql = `select current_setting('transaction_read_only') = 'off' and not pg_is_in_recovery()
        and ($1::text is null or current_database()::text = $1::text)
        and has_table_privilege('sources', 'INSERT') and has_table_privilege('sources', 'UPDATE')
        ${queue ? "and has_table_privilege('queue_items', 'INSERT') and has_table_privilege('queue_items', 'UPDATE')" : ""},
        exists(select 1 from sources)`;
      if (this.raw(sql, [this.expectedDatabase], READY_MS).rows[0]?.[0] === 1) return true;
    } catch { /* readiness exposes no database details */ }
    this.disconnect();
    return false;
  }
  private disconnect(): void {
    const session = this.active;
    this.active = null;
    if (!session) return;
    session.port.close();
    void session.worker.terminate().catch(() => { /* the worker may already have exited */ });
  }
  close(): void { this.closed = true; this.disconnect(); }
}

/** Copies every row of a store into an empty one (`loki control copy`: a person's file becomes a team's database). All or nothing: one transaction.
 *  Returns the rows copied per table; refuses a target that already holds runs, so two histories are never mixed. */
export function copyStore(from: Database, to: Database): Record<string, number> {
  const count = (h: Database, t: string): number => Number((h.query(`select count(*) n from ${t}`).get() as { n: number }).n);
  if (count(to, "runs") > 0 || count(to, "events") > 0) throw new Error("the target already holds runs; copy into an empty database");
  // Opening a store writes none of these rows; a team that set the target up does, and the copy deletes what is there.
  const setUp = ["api_tokens", "queue_items", "spend_caps", "team_pools", "sso_providers", "identities"].find((t) => count(to, t) > 0) ??
    (count(to, "orgs where owner = 0") > 0 ? "orgs" : undefined);
  if (setUp) throw new Error(`the target is already set up (it holds rows in ${setUp}); copy into an empty database`);
  const all = from.query("select name, sql from sqlite_master where type = 'table' and name not like 'sqlite%' and name != '__drizzle_migrations' order by name").all() as { name: string; sql: string }[];
  const search = all.filter((t) => /^create virtual/i.test(t.sql)).map((t) => t.name); // a full-text table, and the tables it keeps for itself, follow from the rows they index
  const tables = all.map((t) => t.name).filter((t) => !search.some((v) => t === v || t.startsWith(`${v}_`)));
  const done: Record<string, number> = {};
  to.transaction(() => {
    for (const table of tables) {
      to.exec(`delete from ${table}`); // what opening the target wrote: the owner's own organisation, the one-time marks
      let into: ReturnType<Database["query"]> | null = null;
      done[table] = 0;
      for (const row of from.query(`select * from ${table}`).iterate() as Iterable<Record<string, string | number | null>>) {
        const cols = Object.keys(row);
        into ??= to.query(`insert into ${table} (${cols.map((c) => `"${c}"`).join(", ")}) values (${cols.map(() => "?").join(", ")})`);
        into.run(...cols.map((c) => row[c]!));
        done[table]++;
      }
      if (!(to instanceof PgDatabase)) continue;
      // rows copied with their numbers: the next number given goes on after them
      const numbered = to.query("select column_name c from information_schema.columns where table_schema = current_schema() and table_name = ? and column_default like 'nextval%'").all(table) as { c: string }[];
      for (const { c } of numbered) to.exec(`select setval(pg_get_serial_sequence('${table}', '${c}'), coalesce((select max("${c}") from ${table}), 0) + 1, false)`);
    }
  })();
  return done;
}
