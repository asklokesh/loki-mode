// Postgres as the open default database: any server that speaks the Postgres protocol. The admin address is the broker value POSTGRES_ADMIN_URL of step
// "migrations"; a database of an environment is made, copied and dropped with CREATE DATABASE ... TEMPLATE and DROP DATABASE, so a snapshot is a template.
// The app's own DATABASE_URL goes back through create(). Facts are computed by the database itself, so no row leaves it.
import { SQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { databaseRunFailure, type DatabaseFacts, type DatabasePlace, type DatabaseProvider } from "../providers.ts";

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

const ident = (s: string): string => `"${s.replace(/"/g, '""')}"`;
const literal = (s: string): string => `'${s.replace(/'/g, "''")}'`;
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
async function using<T>(address: string, f: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(address, { max: 1, connectionTimeout: 10 });
  try {
    return await f(sql);
  } finally {
    await sql.close();
  }
}

export function postgresDatabase(): DatabaseProvider {
  const admin = <T>(p: DatabasePlace, f: (sql: SQL) => Promise<T>): Promise<T> => using(adminOf(p), f);
  /** The login a database belongs to, or null when there is no such database. */
  const ownerOf = async (sql: SQL, name: string): Promise<string | null> => ((await sql.unsafe(`select pg_get_userbyid(datdba) as o from pg_database where datname = ${literal(name)}`)) as { o: string }[])[0]?.o ?? null;
  /** A copy of `from` that belongs to the same login. Postgres refuses it while somebody is connected to `from`, and that sentence is the answer. */
  const copied = async (p: DatabasePlace, name: string, from: string): Promise<string> => {
    await admin(p, async (sql) => {
      const owner = await ownerOf(sql, from);
      if (!owner) throw new Error(`there is no database ${from}`);
      try {
        await sql.unsafe(`CREATE DATABASE ${ident(name)} OWNER ${ident(owner)} TEMPLATE ${ident(from)}`);
      } catch (e) {
        if (!/being accessed by other users/.test((e as Error).message)) throw e;
        throw new Error(`Postgres copies a database only while nobody is connected to it, and ${from} is in use: stop the app in ${p.environment}, then do this again`);
      }
      await sql.unsafe(`REVOKE CONNECT, TEMPORARY ON DATABASE ${ident(name)} FROM PUBLIC`);
    });
    return name;
  };
  const gone = (sql: SQL, name: string): Promise<unknown> => sql.unsafe(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
  return {
    name: "postgres",
    rehearsal: false,
    // The app gets a login of its own that owns this one database: never the admin address, which reaches every environment and passes row level security.
    async create(p) {
      const id = nameOf(p);
      const password = randomBytes(24).toString("hex");
      await admin(p, async (sql) => {
        if (await ownerOf(sql, id)) throw new Error(`the server already has a database ${id}, and Loki did not touch it`);
        const known = ((await sql.unsafe(`select 1 as n from pg_roles where rolname = ${literal(id)}`)) as unknown[]).length > 0;
        await sql.unsafe(`${known ? "ALTER" : "CREATE"} ROLE ${ident(id)} LOGIN PASSWORD ${literal(password)}`);
        await sql.unsafe(`GRANT ${ident(id)} TO CURRENT_USER`); // an admin that is not a superuser may then hand it the database and act as it
        await sql.unsafe(`CREATE DATABASE ${ident(id)} OWNER ${ident(id)}`);
        await sql.unsafe(`REVOKE CONNECT, TEMPORARY ON DATABASE ${ident(id)} FROM PUBLIC`);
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
    async run(p, id, text) {
      let submitted = false, committed = false;
      try {
        await using(addressOf(adminOf(p), id), async (sql) => {
          const owner = await ownerOf(sql, id);
          await sql.begin(async (tx) => {
            if (owner) await tx.unsafe(`SET LOCAL ROLE ${ident(owner)}`);
            p.beforeForwardWrite?.();
            submitted = true;
            await tx.unsafe(text);
          });
          committed = true;
        });
      } catch (error) { if (!committed) throw databaseRunFailure(error, submitted ? "unknown" : "aborted"); }
    },
    facts: (p, id) => using(addressOf(adminOf(p), id), postgresFacts),
    // the copy is whole before the database it replaces goes away
    async restore(p, id, snapshot) {
      const next = await copied(p, `${id.slice(0, 50)}_r${mark()}`, snapshot);
      await admin(p, async (sql) => {
        p.beforeForwardWrite?.();
        await gone(sql, id);
        await sql.unsafe(`ALTER DATABASE ${ident(next)} RENAME TO ${ident(id)}`);
      });
    },
  };
}
