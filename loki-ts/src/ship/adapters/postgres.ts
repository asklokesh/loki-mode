// Postgres as the open default database: any server that speaks the Postgres protocol. The admin address is the broker value POSTGRES_ADMIN_URL of step
// "migrations"; a database of an environment is made, copied and dropped with CREATE DATABASE ... TEMPLATE and DROP DATABASE, so a snapshot is a template.
// The app's own DATABASE_URL goes back through create(). Facts are computed by the database itself, so no row leaves it.
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import type { DatabaseFacts, DatabasePlace, DatabaseProvider } from "../providers.ts";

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
const safeName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 40);
const mark = (): string => randomBytes(3).toString("hex");

function adminOf(p: DatabasePlace): string {
  const url = p.secrets[POSTGRES_ADMIN_KEY];
  if (!url) throw new Error(`no ${POSTGRES_ADMIN_KEY} is stored for ${p.environment}: loki deploy secrets form --target ${p.target.name} --environment ${p.environment} --name ${POSTGRES_ADMIN_KEY} --step migrations --expires 1h`);
  return url;
}
function addressOf(admin: string, name: string): string {
  const u = new URL(admin);
  u.pathname = `/${name}`;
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
  const made = async (p: DatabasePlace, name: string, template: string | null): Promise<string> => {
    await admin(p, async (sql) => {
      await sql.unsafe(`CREATE DATABASE ${ident(name)}${template ? ` TEMPLATE ${ident(template)}` : ""}`);
    });
    return name;
  };
  const gone = (p: DatabasePlace, name: string): Promise<void> => admin(p, async (sql) => {
    await sql.unsafe(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
  });
  return {
    name: "postgres",
    rehearsal: false,
    async create(p) {
      const id = await made(p, safeName(`loki_${p.target.name}_${p.environment}`), null);
      return { id, secrets: { DATABASE_URL: addressOf(adminOf(p), id) } };
    },
    snapshot: (p, id) => made(p, `${id}_snap_${mark()}`, id),
    copyOf: (p, snapshot) => made(p, `${snapshot}_copy_${mark()}`, snapshot),
    drop: (p, id) => gone(p, id),
    run: (p, id, text) => using(addressOf(adminOf(p), id), async (sql) => {
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
      });
    }),
    facts: (p, id) => using(addressOf(adminOf(p), id), postgresFacts),
    async restore(p, id, snapshot) {
      await gone(p, id);
      await made(p, id, snapshot);
    },
  };
}
