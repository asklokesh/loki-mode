// Postgres as the open default database: any server that speaks the Postgres protocol. The admin address is the broker value POSTGRES_ADMIN_URL of step
// "migrations"; a database of an environment is made, copied and dropped with CREATE DATABASE ... TEMPLATE and DROP DATABASE, so a snapshot is a template.
// The app's own DATABASE_URL goes back through create(). Facts are computed by the database itself, so no row leaves it.
// The catalog and the answer to a lost commit reply are read back from the database too; neon.ts reads with the same functions.
import { SQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseRunFailure, databaseRunFailure, digest, drainCompatible, retirementFence, retirementMatches, reversibleInDrain, sealedInventory,
  type DatabaseFacts, type DatabasePlace, type DatabaseProvider, type DrainEvidence, type Readback } from "../providers.ts";
import type { DrainSpec } from "../targets.ts";

export const POSTGRES_ADMIN_KEY = "POSTGRES_ADMIN_URL";

const COLUMNS = "select c.table_schema || '.' || c.table_name as t, string_agg(concat_ws(' ', c.column_name, c.data_type, c.character_maximum_length::text, c.is_nullable, c.column_default), '|' order by c.column_name) as s from information_schema.columns c join information_schema.tables x on x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE' where c.table_schema not in ('pg_catalog', 'information_schema') group by 1";
const INDEXES = "select schemaname || '.' || tablename as t, string_agg(indexdef, '|' order by indexname) as s from pg_indexes where schemaname not in ('pg_catalog', 'information_schema') group by 1";
const LIMITS = "select n.nspname || '.' || r.relname as t, string_agg(c.conname || ' ' || pg_get_constraintdef(c.oid), '|' order by c.conname) as s from pg_constraint c join pg_class r on r.oid = c.conrelid join pg_namespace n on n.oid = r.relnamespace where n.nspname not in ('pg_catalog', 'information_schema') group by 1";
const quoted = (t: string): string => t.split(".").map((x) => `"${x.replace(/"/g, '""')}"`).join(".");

/** Tables, columns, indexes, constraints and a digest of the rows, computed by the database itself so no row leaves it. */
export async function postgresFacts(sql: SQL): Promise<DatabaseFacts> {
  const map = async (q: string): Promise<Map<string, string>> => new Map((await sql.unsafe(q) as { t: string; s: string }[]).map((r) => [r.t, r.s]));
  const columns = await map(COLUMNS);
  const indexes = await map(INDEXES);
  const limits = await map(LIMITS);
  const out: DatabaseFacts = {};
  for (const [t, s] of [...columns].sort()) {
    const [row] = await sql.unsafe(`select count(*)::int as n, md5(coalesce(string_agg(h, '' order by h), '')) as d from (select md5(to_jsonb(x)::text) as h from ${quoted(t)} x) y`) as { n: number; d: string }[];
    out[t] = { schema: [s, indexes.get(t) ?? "", limits.get(t) ?? ""].join("\n"), rows: row!.n, data: row!.d };
  }
  return out;
}

// Names, never object numbers, and columns by name rather than position, so a copy and a reversed schema compare equal. Sequence values are data, not catalog.
// Not read: casts, operators, operator classes, text search objects, event triggers, publications, foreign servers and grants on the database itself.
const USER_SCHEMA = "n.nspname !~ '^pg_' and n.nspname <> 'information_schema'";
const acl = (column: string): string => `(select string_agg(x::text, ',' order by x::text) from unnest(${column}) x)`;
const RELATIONS = `from pg_class c join pg_namespace n on n.oid = c.relnamespace`;
const OWN_PROC = "not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')";
const CATALOG: Record<string, string> = {
  schema: `select n.nspname, pg_get_userbyid(n.nspowner) as owner, ${acl("n.nspacl")} as acl from pg_namespace n where ${USER_SCHEMA}`,
  relation: `select c.oid::regclass::text as t, c.relkind, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) as owner, ${acl("c.relacl")} as acl, c.reloptions::text as options, case when c.relkind in ('v', 'm') then pg_get_viewdef(c.oid) end as view, pg_get_partkeydef(c.oid) as partition_key, pg_get_expr(c.relpartbound, c.oid) as bound, (select string_agg(i.inhparent::regclass::text, ',' order by i.inhseqno) from pg_inherits i where i.inhrelid = c.oid) as parents ${RELATIONS} where ${USER_SCHEMA} and c.relkind in ('r', 'p', 'v', 'm', 'f', 'c', 'S')`,
  column: `select c.oid::regclass::text as t, a.attname, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid) as fallback, (select collname from pg_collation where oid = a.attcollation) as collation, ${acl("a.attacl")} as acl ${RELATIONS} join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum where ${USER_SCHEMA} and c.relkind in ('r', 'p', 'v', 'm', 'f', 'c')`,
  index: `select pg_get_indexdef(i.indexrelid) as def, i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace where ${USER_SCHEMA}`,
  constraint: `select o.conrelid::regclass::text as t, o.contypid::regtype::text as type, o.conname, pg_get_constraintdef(o.oid) as def from pg_constraint o join pg_namespace n on n.oid = o.connamespace where ${USER_SCHEMA}`,
  trigger: `select pg_get_triggerdef(g.oid) as def, g.tgenabled ${RELATIONS} join pg_trigger g on g.tgrelid = c.oid and not g.tgisinternal where ${USER_SCHEMA}`,
  rule: `select pg_get_ruledef(w.oid) as def, w.ev_enabled ${RELATIONS} join pg_rewrite w on w.ev_class = c.oid and w.rulename <> '_RETURN' where ${USER_SCHEMA}`,
  policy: "select schemaname, tablename, policyname, permissive, roles::text as roles, cmd, qual, with_check from pg_policies",
  function: `select p.oid::regprocedure::text as f, pg_get_functiondef(p.oid) as def, pg_get_userbyid(p.proowner) as owner, ${acl("p.proacl")} as acl from pg_proc p join pg_namespace n on n.oid = p.pronamespace where ${USER_SCHEMA} and p.prokind <> 'a' and ${OWN_PROC}`,
  aggregate: `select p.oid::regprocedure::text as f, g.aggtransfn::text as step, g.aggfinalfn::text as final, g.agginitval, pg_get_userbyid(p.proowner) as owner from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_aggregate g on g.aggfnoid = p.oid where ${USER_SCHEMA} and ${OWN_PROC}`,
  type: `select t.oid::regtype::text as type, t.typtype, format_type(t.typbasetype, t.typtypmod) as base, t.typnotnull, t.typdefault, pg_get_userbyid(t.typowner) as owner, (select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid) as labels from pg_type t join pg_namespace n on n.oid = t.typnamespace where ${USER_SCHEMA} and t.typtype in ('e', 'd', 'r')`,
  sequence: `select c.oid::regclass::text as t, s.seqtypid::regtype::text as type, s.seqstart::text, s.seqincrement::text, s.seqmax::text, s.seqmin::text, s.seqcache::text, s.seqcycle ${RELATIONS} join pg_sequence s on s.seqrelid = c.oid where ${USER_SCHEMA}`,
  extension: "select extname, extversion from pg_extension",
  default_grant: `select pg_get_userbyid(d.defaclrole) as role, n.nspname as schema, d.defaclobjtype, ${acl("d.defaclacl")} as acl from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace`,
};

/** One digest of the schema as the database holds it now: what the table facts leave out (views, functions, triggers, policies, types, grants). */
export async function postgresCatalog(sql: SQL): Promise<string> {
  let out = "";
  await sql.begin(async (tx) => { out = await catalogIn(tx); });
  return out;
}
/** The same read inside a transaction that is already open. */
async function catalogIn(tx: Pick<SQL, "unsafe">): Promise<string> {
  const out: Record<string, string[]> = {};
  // a setting of one database is not copied with it: read every name in full
  await tx.unsafe("SET LOCAL search_path = pg_catalog");
  for (const [kind, q] of Object.entries(CATALOG)) out[kind] = ((await tx.unsafe(`select to_jsonb(q)::text as s from (${q}) q`)) as { s: string }[]).map((r) => r.s).sort();
  await tx.unsafe("SET LOCAL search_path TO DEFAULT");
  return digest(out);
}

type Open = <T>(f: (sql: SQL) => Promise<T>) => Promise<T>;
const ENDS_A_TRANSACTION = /\b(commit|rollback|abort|end|prepare)\b/i;
/** One script in one transaction. When no answer says how it ended, the server is asked for the state of that transaction, and nothing is sent again:
 *  committed resolves, rolled back is "aborted", and everything else stays "unknown". */
export async function postgresRun(open: Open, text: string, before?: () => void, role?: (sql: SQL) => Promise<string | null>): Promise<void> {
  let submitted = false, committed = false, one = false, xid = "";
  const current = async (sql: SQL): Promise<string> => String(((await sql.unsafe("select txid_current()::text as x")) as { x?: unknown }[])[0]?.x ?? "");
  try {
    await open(async (sql) => {
      const owner = role ? await role(sql) : null;
      const numbered = await current(sql).then((x) => /^\d+$/.test(x), () => false); // a server without it stays "unknown"
      await sql.begin(async (tx) => {
        if (owner) await tx.unsafe(`SET LOCAL ROLE ${ident(owner)}`);
        if (numbered) xid = await current(tx);
        before?.();
        submitted = true;
        await tx.unsafe(text);
        if (xid) one = (await current(tx)) === xid; // a COMMIT inside the script leaves this false: its first transaction does not speak for the rest
      });
      committed = true;
    });
  } catch (error) {
    if (committed) return;
    if (!submitted) throw databaseRunFailure(error, "aborted");
    const state = /^\d+$/.test(xid) && (one || !ENDS_A_TRANSACTION.test(text))
      ? await open(async (sql) => ((await sql.unsafe(`select txid_status(${literal(xid)}::bigint) as s`)) as { s: string | null }[])[0]?.s).catch(() => null)
      : null;
    if (state === "committed" && one) return;
    throw databaseRunFailure(error, state === "aborted" ? "aborted" : "unknown");
  }
}

export type ReadbackProvider = DatabaseProvider & { readback(p: DatabasePlace, id: string, snapshot: string): Promise<Readback> };
/** Confirmed only when the database holds the tables, rows and catalog of the snapshot. */
export async function holdsSnapshot(db: DatabaseProvider, p: DatabasePlace, id: string, snapshot: string): Promise<boolean> {
  return digest(await db.facts(p, id)) === digest(await db.facts(p, snapshot)) && await db.catalog!(p, id) === await db.catalog!(p, snapshot);
}

const ident = (s: string): string => `"${s.replace(/"/g, '""')}"`;
const literal = (s: string): string => `'${s.replace(/'/g, "''")}'`;
/** A name as SQL takes it, without quotes where none are needed: a printed statement has to fit the callers' cut at 200. */
const bare = (s: string): string => /^[a-z_][a-z0-9_]*$/.test(s) ? s : ident(s);
const rename = (from: string, to: string): string => `ALTER DATABASE ${ident(from)} RENAME TO ${ident(to)}`;
const revoke = (name: string): string => `REVOKE CONNECT, TEMPORARY ON DATABASE ${ident(name)} FROM PUBLIC`;
/** A DROP DATABASE that stopped part way leaves the name listed with a connection limit of -2: nothing can use it, and it can only be dropped. */
const stateOf = async (sql: SQL, name: string): Promise<"ready" | "invalid" | null> => {
  const [row] = (await sql.unsafe(`select datconnlimit as c from pg_database where datname = ${literal(name)}`)) as { c?: number }[];
  return row ? Number(row.c) === -2 ? "invalid" : "ready" : null;
};
/** The one thing to run to put a ready copy under the name of a database that is gone or half dropped. */
const finish = (from: string, id: string, broken: boolean): string => broken
  ? `Run as admin: DROP DATABASE ${bare(id)}; ALTER DATABASE ${bare(from)} RENAME TO ${bare(id)}`
  : `restore stopped. Run as admin: ${rename(from, id)}`;
const mark = (): string => randomBytes(3).toString("hex");
/** One name for each target, environment and repository, whatever their length: Postgres cuts a name at 63 letters, and a cut one could be another's. */
function nameOf(p: DatabasePlace): string {
  const own = createHash("sha256").update([p.recordDir, p.target.name, p.environment].join("\0")).digest("hex").slice(0, 8);
  return `loki_${p.target.name.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 20)}_${p.environment}_${own}`;
}

function adminOf(p: DatabasePlace): string {
  const url = p.secrets[POSTGRES_ADMIN_KEY];
  if (!url) throw new Error(`no ${POSTGRES_ADMIN_KEY} is stored for ${p.environment}: loki deploy secrets form --target ${p.target.name} --environment ${p.environment} --name ${POSTGRES_ADMIN_KEY} --step migrations --expires 1h`);
  return url;
}
function addressOf(admin: string, name: string, login?: { user: string; password: string }): string {
  const u = new URL(admin);
  u.pathname = `/${name}`;
  if (login) {
    u.username = login.user;
    u.password = login.password;
  }
  return u.toString();
}
export type Connect = (address: string) => SQL;
export const connectPostgres: Connect = (address) => new SQL(address, { max: 1, connectionTimeout: 10 });
async function using<T>(connect: Connect, address: string, f: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = connect(address);
  try {
    return await f(sql);
  } finally {
    await sql.close();
  }
}

/** `named` gives the databases a name of their own; a login of that name is then refused rather than taken over, since it was not made here. */
export function postgresDatabase(connect: Connect = connectPostgres, named?: (p: DatabasePlace) => string): ReadbackProvider {
  const admin = <T>(p: DatabasePlace, f: (sql: SQL) => Promise<T>): Promise<T> => using(connect, adminOf(p), f);
  const inside = <T>(p: DatabasePlace, id: string, f: (sql: SQL) => Promise<T>): Promise<T> => using(connect, addressOf(adminOf(p), id), f);
  /** The login a database belongs to, or null when there is no such database. */
  const ownerOf = async (sql: SQL, name: string): Promise<string | null> => ((await sql.unsafe(`select pg_get_userbyid(datdba) as o from pg_database where datname = ${literal(name)}`)) as { o: string }[])[0]?.o ?? null;
  /** A copy of `from` that belongs to the same login. Postgres refuses it while somebody is connected to `from`, and that sentence is the answer. */
  const copied = async (p: DatabasePlace, name: string, from: string): Promise<string> => {
    await admin(p, async (sql) => {
      const owner = await ownerOf(sql, from);
      if (!owner) throw new Error(await held(sql, from) ?? `there is no database ${from}`);
      try {
        await sql.unsafe(`CREATE DATABASE ${ident(name)} OWNER ${ident(owner)} TEMPLATE ${ident(from)}`);
      } catch (e) {
        if (!/being accessed by other users/.test((e as Error).message)) throw e;
        throw new Error(`Postgres copies a database only while nobody is connected to it, and ${from} is in use: stop the app in ${p.environment}, then do this again`);
      }
      await sql.unsafe(revoke(name));
    });
    return name;
  };
  // A restore puts its copy under a name made from the database and the snapshot, so one that stopped can be found and finished.
  const restoreName = (id: string, snapshot: string): string => `${id.slice(0, 50)}_r${createHash("sha256").update(snapshot).digest("hex").slice(0, 6)}`;
  /** The exact next step when a database is gone or half dropped and the copy a restore made of it is there, or null. Short enough to survive the callers' cut at 200. */
  const held = async (sql: SQL, id: string): Promise<string | null> => {
    const found = (await sql.unsafe(`select datname as d from pg_database where starts_with(datname, ${literal(`${id.slice(0, 50)}_r`)}) and datconnlimit <> -2`) as { d?: string }[])
      .map((r) => r.d ?? "").filter((d) => /^[0-9a-f]{6}$/.test(d.slice(id.slice(0, 50).length + 2)));
    if (!found.length) return null;
    return found.length === 1 ? finish(found[0]!, id, await stateOf(sql, id) === "invalid") : `restores stopped, ${id} is gone. Choose one copy to rename to it: ${found.join(", ")}`;
  };
  const gone = (sql: SQL, name: string): Promise<unknown> => sql.unsafe(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
  /** A read of one database. One that a stopped restore left gone or half dropped is answered with the statement that finishes it. */
  const read = async <T>(p: DatabasePlace, id: string, f: (sql: SQL) => Promise<T>): Promise<T> => {
    try {
      return await inside(p, id, f);
    } catch (error) {
      const next = await admin(p, async (sql) => await stateOf(sql, id) === "ready" ? null : held(sql, id)).catch(() => null);
      throw next ? new Error(next) : error;
    }
  };
  return {
    name: "postgres",
    rehearsal: false,
    // The app gets a login of its own that owns this one database: never the admin address, which reaches every environment and passes row level security.
    async create(p) {
      const id = named?.(p) ?? nameOf(p);
      const password = randomBytes(24).toString("hex");
      await admin(p, async (sql) => {
        if (await ownerOf(sql, id)) throw new Error(`the server already has a database ${id}, and Loki did not touch it`);
        const known = ((await sql.unsafe(`select 1 as n from pg_roles where rolname = ${literal(id)}`)) as unknown[]).length > 0;
        if (known && named) throw new Error(`the server already has a login ${id}, and Loki did not touch it`);
        await sql.unsafe(`${known ? "ALTER" : "CREATE"} ROLE ${ident(id)} LOGIN PASSWORD ${literal(password)}`);
        await sql.unsafe(`GRANT ${ident(id)} TO CURRENT_USER`); // an admin that is not a superuser may then hand it the database and act as it
        await sql.unsafe(`CREATE DATABASE ${ident(id)} OWNER ${ident(id)}`);
        await sql.unsafe(revoke(id));
      });
      return { id, secrets: { DATABASE_URL: addressOf(adminOf(p), id, { user: id, password }) } };
    },
    snapshot: (p, id) => copied(p, `${id.slice(0, 50)}_s${mark()}`, id),
    copyOf: (p, snapshot) => copied(p, `${snapshot.slice(0, 50)}_c${mark()}`, snapshot),
    drop: (p, id) => admin(p, async (sql) => {
      const owner = await ownerOf(sql, id);
      await gone(sql, id);
      if (owner !== id) return; // a snapshot or a copy: the login still has its own database
      try {
        await sql.unsafe(`DROP ROLE IF EXISTS ${ident(id)}`);
      } catch {
        // a snapshot still belongs to it: the login stays with it
      }
    }),
    // as the owner of the database, so what a schema change makes belongs to the app's login and not to the admin
    run: (p, id, text) => postgresRun((f) => inside(p, id, f), text, p.beforeForwardWrite, (sql) => ownerOf(sql, id)),
    facts: (p, id) => read(p, id, postgresFacts),
    catalog: (p, id) => read(p, id, postgresCatalog),
    // The copy is whole before the database it replaces goes away. Every step is read back from the server's list of databases, so a restore that
    // stopped between the drop and the rename is finished by the rename alone, and is never copied or dropped a second time. One restore of a
    // database runs at a time: the session that holds the lock is the one that drops and renames.
    restore: async (p, id, snapshot) => admin(p, async (lock) => {
      const [locked] = (await lock.unsafe(`select pg_try_advisory_lock(hashtext(${literal(id)})) as l`)) as { l?: boolean }[];
      if (locked?.l !== true) throw new DatabaseRunFailure("aborted", `another restore of ${id} is running. Let it end, then read the database before anything else`);
      const next = restoreName(id, snapshot);
      const at = () => admin(p, async (sql) => ({ id: await stateOf(sql, id), next: await stateOf(sql, next) === "ready" }));
      const was = await at();
      if (was.id === "ready" || !was.next) {
        await admin(p, async (sql) => {
          if (!(await ownerOf(sql, snapshot))) throw new Error(`there is no database ${snapshot}`);
          await gone(sql, next); // a copy that was never put in place, and the snapshot it came from is here
        });
        await copied(p, next, snapshot);
      }
      try {
        p.beforeForwardWrite?.();
        if (await stateOf(lock, next) !== "ready") throw new DatabaseRunFailure("aborted", `the copy ${next} is no longer on the server, so ${id} was not dropped`);
        await lock.unsafe(revoke(next)); // a copy found from an earlier call is closed again before it takes the name
        if (was.id) await gone(lock, id);
        await lock.unsafe(rename(next, id));
      } catch (error) {
        if (error instanceof DatabaseRunFailure && error.outcome === "aborted") throw error;
        let now = await at().catch(() => null);
        if (now && !now.id && now.next) {
          // read back as not renamed, and there is nothing under the name to overwrite
          await admin(p, (sql) => sql.unsafe(rename(next, id))).catch(() => undefined);
          now = await at().catch(() => null);
        }
        if (now?.id === "ready" && !now.next) return;
        if (now?.id === "ready") throw error;
        throw new Error(finish(next, id, now?.id === "invalid"));
      }
    }),
    async readback(p, id, snapshot) {
      const next = restoreName(id, snapshot);
      const now = await admin(p, async (sql) => ({ id: await stateOf(sql, id), next: await stateOf(sql, next) === "ready", owner: await stateOf(sql, snapshot) === "ready" ? await ownerOf(sql, snapshot) : null }));
      const dropped = now.id === "invalid" ? `DROP DATABASE ${ident(id)}; ` : "";
      if (now.next) {
        // a database that is still listed may be about to be dropped by a running restore, so the copy is not called unused
        if (now.id === "ready") return { effect: "unknown", next: `keep ${next} until ${id} has been checked: a restore may still be running, or may have stopped before it replaced ${id}` };
        return { effect: "not applied", next: `${dropped}${rename(next, id)}; ${revoke(id)};` };
      }
      if (now.id !== "ready") return { effect: "unknown", next: now.owner ? `${dropped}CREATE DATABASE ${ident(id)} OWNER ${ident(now.owner)} TEMPLATE ${ident(snapshot)}; ${revoke(id)};` : `neither a usable ${id} nor ${snapshot} is on the server: restore from the server's own backup` };
      return await holdsSnapshot(this, p, id, snapshot) ? { effect: "confirmed" }
        : { effect: "unknown", next: `compare ${id} with ${snapshot}: it does not hold the snapshot, or was written since the restore. Do not restore again without that review` };
    },
  };
}

// ---- column retirement rehearsed on a Postgres of this machine (a rehearsal target whose database says engine "postgres") ----
// The same queue contract as the SQLite rehearsal in providers.ts. The writer lock is an ACCESS EXCLUSIVE lock on every table, taken with NOWAIT: a
// producer or worker that is in a transaction holds the retirement, and nothing waits or is ended.

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
/** Throws unless the stored admin address is a server of this machine. Contacts nothing. */
export function loopbackOnly(p: DatabasePlace): void {
  const u = new URL(adminOf(p));
  if (!LOOPBACK.has(u.hostname) || [...u.searchParams.keys()].some((k) => k !== "sslmode"))
    throw new DatabaseRunFailure("aborted", `a Postgres rehearsal runs only on a server of this machine: ${POSTGRES_ADMIN_KEY} must name 127.0.0.1, ::1 or localhost, with no other connection setting`);
}

/** A value as Postgres SQL that no quoting in it can leave. */
const postgresText = (v: string): string => `convert_from(decode('${Buffer.from(v).toString("hex")}','hex'),'UTF8')`;

/** The same fence for a Postgres rehearsal: the same two refusals, TRUNCATE of the inventory included, and triggers that stay on under replication roles. */
function postgresFence(d: DrainSpec) {
  const list = (values: string[]) => values.map(postgresText).join(",");
  const compatible = d.compatible_schemas ?? [];
  const allowed = compatible.length ? `NEW.schema_version IS NOT NULL AND NEW.partition IS NOT NULL
      AND NEW.schema_version COLLATE "C" IN (${list(compatible)}) AND NEW.partition COLLATE "C" IN (${list(d.partitions)})
      AND EXISTS (SELECT 1 FROM public.loki_queue_partitions q WHERE q.partition COLLATE "C" = NEW.partition)` : "false";
  const fn = (name: string, body: string) => `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $loki$
    BEGIN ${body} END $loki$;`;
  const on = (name: string, when: string, table: string, each: string, f: string) =>
    `CREATE TRIGGER ${name} BEFORE ${when} ON public.${table} FOR EACH ${each} EXECUTE FUNCTION public.${f}();
    ALTER TABLE public.${table} ENABLE ALWAYS TRIGGER ${name};`;
  const install = [
    fn("loki_queue_retired_job", `IF ${allowed} THEN RETURN NEW; END IF; RAISE EXCEPTION 'Retired or unapproved queue schema or partition';`),
    fn("loki_queue_retired_inventory", "RAISE EXCEPTION 'Retired queue partition inventory is sealed';"),
    on("loki_queue_retired_write", "INSERT OR UPDATE", "loki_queue_jobs", "ROW", "loki_queue_retired_job"),
    on("loki_queue_inventory_retired_write", "INSERT OR UPDATE OR DELETE", "loki_queue_partitions", "ROW", "loki_queue_retired_inventory"),
    on("loki_queue_inventory_retired_truncate", "TRUNCATE", "loki_queue_partitions", "STATEMENT", "loki_queue_retired_inventory"),
  ];
  return { install: install.join("\n"), remove: ["DROP TRIGGER loki_queue_retired_write ON public.loki_queue_jobs;",
    "DROP TRIGGER loki_queue_inventory_retired_write ON public.loki_queue_partitions;",
    "DROP TRIGGER loki_queue_inventory_retired_truncate ON public.loki_queue_partitions;",
    "DROP FUNCTION public.loki_queue_retired_job();", "DROP FUNCTION public.loki_queue_retired_inventory();"].join("\n") };
}

/** Only where the SQLite fence would exist too (a preview or staging rehearsal). There is no older form of this one. */
const fenceOf = (p: DatabasePlace, legacy = false) => !legacy && retirementFence(p) ? postgresFence(p.target.database!.drain!) : null;

type Tx = Pick<SQL, "unsafe">;
const rows = async <T>(tx: Tx, q: string): Promise<T[]> => (await tx.unsafe(q)) as T[];
const TEXT = ["text", "character varying"], WHOLE = ["smallint", "integer", "bigint"];

/** Null for anything that is not proven drained, what cannot be read included. */
async function drainedIn(tx: Tx, p: DatabasePlace): Promise<Omit<DrainEvidence, "file"> | null> {
  const d = p.target.database?.drain;
  const compatible = d && drainCompatible(d);
  // Unquoted names fold to lower case, so a name with a capital would read one table and drop another's column.
  if (!d || !compatible || d.table !== d.table.toLowerCase() || d.column !== d.column.toLowerCase()) return null;
  // A table of the same name in another schema, such as the login's own, is where its queries would go instead: unknown which queue is the live one.
  if ((await rows(tx, `select 1 as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${USER_SCHEMA} and n.nspname <> 'public'
    and c.relname in ('loki_queue_partitions', 'loki_queue_jobs', '${d.table}') limit 1`)).length) return null;
  // Ordinary tables of public, found under their bare names, with no row security that could hide a job and no inheritance.
  for (const [table, columns] of [["loki_queue_partitions", { partition: TEXT, generation: WHOLE, schema_version: TEXT, sealed: WHOLE }],
    ["loki_queue_jobs", { partition: TEXT, schema_version: TEXT }], [d.table, {}]] as [string, Record<string, string[]>][]) {
    const [found] = await rows<{ ok: boolean }>(tx, `select (c.relkind = 'r' and not c.relrowsecurity and c.oid = to_regclass('"${table}"')
      and not exists (select 1 from pg_inherits i where i.inhrelid = c.oid or i.inhparent = c.oid)) as ok from pg_class c where c.oid = to_regclass('public."${table}"')`);
    if (found?.ok !== true) return null;
    const types = new Map((await rows<{ n: string; t: string }>(tx, `select attname as n, format_type(atttypid, null) as t from pg_attribute
      where attrelid = to_regclass('public."${table}"') and attnum > 0 and not attisdropped`)).map((r) => [r.n, r.t]));
    if (Object.entries(columns).some(([name, allowed]) => !allowed.includes(types.get(name) ?? ""))) return null;
    if (table === d.table && !types.has(d.column)) return null;
  }
  const inventory = (await rows<{ partition: string; generation: string; schema_version: string; sealed: string }>(tx,
    `select partition, generation::text as generation, schema_version, sealed::text as sealed from public.loki_queue_partitions order by partition collate "C"`))
    .map((r) => ({ partition: r.partition, generation: r.generation === null ? Number.NaN : Number(r.generation), schema_version: r.schema_version, sealed: Number(r.sealed) }));
  if (!sealedInventory(d, inventory)) return null;
  const allowed = compatible.length ? `j.schema_version collate "C" in (${compatible.map(postgresText).join(",")})` : "false";
  if ((await rows(tx, `select 1 as n from public.loki_queue_jobs j where j.schema_version is null or j.partition is null or not (${allowed})
    or not exists (select 1 from public.loki_queue_partitions q where q.partition collate "C" = j.partition) limit 1`)).length) return null;
  // JSON text of each value: exact large integers and types, with no conversion in this process.
  const values = await rows<{ v: string | null }>(tx, `select to_jsonb(prior."${d.column}")::text as v from public."${d.table}" as prior`);
  if (!values.length) return null;
  return { generation: digest([p.target, p.environment, inventory]), reader: digest(values.map((r) => digest({ [d.column]: r.v })).sort()),
    data: digest(await postgresFacts(tx as SQL)), catalog: await catalogIn(tx) };
}

/** Which database this is: a dropped, renamed or replaced one has another number, and another server another system identifier. */
async function identityIn(tx: Tx): Promise<string> {
  const [row] = await rows<{ d: string; s: string }>(tx, "select (select oid::text from pg_database where datname = current_database()) as d, (select system_identifier::text from pg_control_system()) as s");
  return digest([row!.d, row!.s]);
}

export function postgresRehearsalDatabase(connect: Connect = connectPostgres): DatabaseProvider {
  const base = postgresDatabase(connect, (p) => {
    const id = `${p.target.name}-${p.environment}`;
    if (id.length > 48) throw new Error(`the target name ${p.target.name} is too long for a rehearsal database`);
    return id;
  });
  const local = <A extends unknown[], R>(f: (p: DatabasePlace, ...a: A) => Promise<R>) => async (p: DatabasePlace, ...a: A): Promise<R> => {
    loopbackOnly(p);
    return f(p, ...a);
  };
  const inside = <T>(p: DatabasePlace, id: string, f: (sql: SQL) => Promise<T>): Promise<T> => using(connect, addressOf(adminOf(p), id), f);
  /** One transaction under the writer lock. False means nothing was committed; a commit with no answer throws as unknown. */
  const locked = async (p: DatabasePlace, id: string, write: (tx: Tx, identity: string) => Promise<boolean>): Promise<boolean> => {
    let ready = false;
    try {
      // inside: a missing or changed address is a write that never began (false), not one that was lost
      loopbackOnly(p);
      // Read committed whatever the database's default is: an older snapshot would miss a job committed just before the lock.
      await inside(p, id, (sql) => sql.begin("isolation level read committed", async (tx) => {
        const tables = await rows<{ t: string }>(tx, `select format('%I.%I', n.nspname, c.relname) as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('r', 'p') and ${USER_SCHEMA}`);
        if (tables.length) await tx.unsafe(`lock table ${tables.map((r) => r.t).join(", ")} in access exclusive mode nowait`);
        if (!await write(tx, await identityIn(tx))) throw new Error("the rehearsal database or its migration evidence changed");
        ready = true;
      }));
      return true;
    } catch (error) {
      if (ready) throw databaseRunFailure(error, "unknown");
      return false;
    }
  };
  /** The schema change itself runs as the owner of the database, like every other migration here. */
  const asOwner = async (tx: Tx, id: string, scripts: string[]): Promise<void> => {
    const [row] = await rows<{ o: string }>(tx, `select pg_get_userbyid(datdba) as o from pg_database where datname = ${literal(id)}`);
    await tx.unsafe(`SET LOCAL ROLE ${ident(row!.o)}`);
    for (const script of scripts) await tx.unsafe(script);
    await tx.unsafe("RESET ROLE");
  };
  const holds = async (tx: Tx, after: { data: string; catalog: string }): Promise<boolean> =>
    digest(await postgresFacts(tx as SQL)) === after.data && await catalogIn(tx) === after.catalog;
  const liveId = (p: DatabasePlace): string => `${p.target.name}-${p.environment}`;
  return {
    name: "rehearsal",
    rehearsal: true,
    create: local(base.create),
    snapshot: local(base.snapshot),
    copyOf: local(base.copyOf),
    drop: local(base.drop),
    run: local(base.run),
    facts: local(base.facts),
    catalog: local(base.catalog!),
    restore: local(base.restore),
    drain: {
      fence: fenceOf,
      reversible: (sql) => !ENDS_A_TRANSACTION.test(sql),
      read: local(async (p: DatabasePlace, id: string) => inside(p, id, (sql) => sql.begin("isolation level repeatable read", async (tx) => {
        const evidence = await drainedIn(tx, p);
        return !evidence ? null : id === liveId(p) ? { ...evidence, file: await identityIn(tx) } : evidence;
      }))),
      retire: (p, id, sql, accept, after) => locked(p, id, async (tx, identity) => {
        const fence = fenceOf(p);
        if (!fence || !retirementMatches(p, sql)) return false;
        const fresh = await drainedIn(tx, p);
        if (!fresh || !accept({ ...fresh, file: identity }) || !after || !p.targetCurrent?.()) return false;
        p.beforeForwardWrite?.();
        if (!p.targetCurrent()) return false;
        await asOwner(tx, id, [sql, fence.install]);
        return await holds(tx, after) && p.targetCurrent() === true;
      }),
      reverse: (p, id, sql, before, after) => locked(p, id, async (tx, identity) => {
        const fence = fenceOf(p, after.legacyFence === true);
        if (!fence || identity !== before.file || !p.targetCurrent?.() || !reversibleInDrain(sql) || ENDS_A_TRANSACTION.test(sql) || !await holds(tx, after)) return false;
        p.beforeForwardWrite?.();
        await asOwner(tx, id, [sql, fence.remove]);
        const restored = await drainedIn(tx, p);
        return !!restored && digest({ ...restored, file: identity }) === digest(before) && p.targetCurrent?.() === true;
      }),
    },
  };
}
