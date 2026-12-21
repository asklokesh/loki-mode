// The database of an environment (#1008): created the same way in preview, staging and production through one adopted provider, with a yes for the target
// first, its address kept in the secrets broker and its creation in the ship record. Neon is the adopted Postgres: a branch of a database there is a
// copy of its data, so a snapshot and a copy to try a migration on cost one call each. Its calls follow neon.com/docs/reference/api.
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { appendShip, newShipId, type Environment } from "./ledger.ts";
import { yesLine, type Place } from "./environments.ts";
import { rehearsalDatabase, type DatabaseFacts, type DatabasePlace, type DatabaseProvider } from "./providers.ts";
import { putSecret, secretsFor, type Step } from "./secrets.ts";
import { policyRefusal, type TargetSpec } from "./targets.ts";

export const NEON_KEY = "NEON_API_KEY";
const NEON_API = "https://console.neon.tech/api/v2";
const READY_TRIES = 30;

type Call = (method: string, path: string, body?: unknown) => Promise<Record<string, unknown>>;
function neonCall(p: DatabasePlace, base: string): Call {
  const key = p.secrets[NEON_KEY];
  if (!key) throw new Error(`no ${NEON_KEY} is stored for ${p.environment}: loki deploy secrets form --target ${p.target.name} --environment ${p.environment} --name ${NEON_KEY} --step migrations --expires 1h`);
  return async (method, path, body) => {
    const r = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(60_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(`the database provider answered ${r.status}${typeof j["message"] === "string" ? `: ${j["message"].slice(0, 200)}` : ""}`);
    return j;
  };
}

const settingsOf = (p: DatabasePlace): { project: string; database: string; role: string } => {
  const d = p.target.database!;
  if (!d.project || !d.database || !d.role) throw new Error(`target ${p.target.name} must name database.project, database.database and database.role in .loki/policies.json`);
  return { project: encodeURIComponent(d.project), database: d.database, role: d.role };
};

const COLUMNS = "select c.table_schema || '.' || c.table_name as t, string_agg(concat_ws(' ', c.column_name, c.data_type, c.character_maximum_length::text, c.is_nullable, c.column_default), '|' order by c.column_name) as s from information_schema.columns c join information_schema.tables x on x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE' where c.table_schema not in ('pg_catalog', 'information_schema') group by 1";
const INDEXES = "select schemaname || '.' || tablename as t, string_agg(indexdef, '|' order by indexname) as s from pg_indexes where schemaname not in ('pg_catalog', 'information_schema') group by 1";
const LIMITS = "select n.nspname || '.' || r.relname as t, string_agg(c.conname || ' ' || pg_get_constraintdef(c.oid), '|' order by c.conname) as s from pg_constraint c join pg_class r on r.oid = c.conrelid join pg_namespace n on n.oid = r.relnamespace where n.nspname not in ('pg_catalog', 'information_schema') group by 1";
const quoted = (t: string): string => t.split(".").map((x) => `"${x.replace(/"/g, '""')}"`).join(".");

/** Tables, columns, indexes, constraints and a digest of the rows, computed by the database itself so no row leaves it. */
async function postgresFacts(sql: SQL): Promise<DatabaseFacts> {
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

export function neonDatabase(base: string = NEON_API): DatabaseProvider {
  const branch = async (p: DatabasePlace, name: string, parent: string | null, open: boolean): Promise<string> => {
    const { project } = settingsOf(p);
    const r = await neonCall(p, base)("POST", `/projects/${project}/branches`, { branch: { name, ...(parent ? { parent_id: parent } : {}) }, ...(open ? { endpoints: [{ type: "read_write" }] } : {}) });
    const id = (r["branch"] as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string") throw new Error("the database provider made no branch");
    return id;
  };
  const address = async (p: DatabasePlace, id: string): Promise<string> => {
    const { project, database, role } = settingsOf(p);
    const q = new URLSearchParams({ branch_id: id, database_name: database, role_name: role });
    const uri = (await neonCall(p, base)("GET", `/projects/${project}/connection_uri?${q}`))["uri"];
    if (typeof uri !== "string") throw new Error("the database provider gave no address");
    return uri;
  };
  const withSql = async <T>(p: DatabasePlace, id: string, f: (sql: SQL) => Promise<T>): Promise<T> => {
    const sql = new SQL(await address(p, id), { max: 1, connectionTimeout: 10 });
    try {
      for (let i = 1; ; i++) {
        try {
          await sql.unsafe("select 1");
          break;
        } catch {
          if (i >= READY_TRIES) throw new Error("the database did not become ready");
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      return await f(sql);
    } finally {
      await sql.close();
    }
  };
  const fresh = (p: DatabasePlace, what: string): string => `loki-${p.target.name}-${p.environment}-${what}-${randomBytes(3).toString("hex")}`;
  return {
    name: "neon",
    rehearsal: false,
    async create(p) {
      const id = await branch(p, `loki-${p.target.name}-${p.environment}`, null, true);
      return { id, secrets: { DATABASE_URL: await address(p, id) } };
    },
    snapshot: (p, id) => branch(p, fresh(p, "snapshot"), id, true),
    copyOf: (p, snapshot) => branch(p, fresh(p, "copy"), snapshot, true),
    async drop(p, id) {
      await neonCall(p, base)("DELETE", `/projects/${settingsOf(p).project}/branches/${encodeURIComponent(id)}`);
    },
    run: (p, id, text) => withSql(p, id, async (sql) => {
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
      });
    }),
    facts: (p, id) => withSql(p, id, postgresFacts),
    async restore(p, id, snapshot) {
      await neonCall(p, base)("POST", `/projects/${settingsOf(p).project}/branches/${encodeURIComponent(id)}/restore`, { source_branch_id: snapshot, preserve_under_name: fresh(p, "before-restore") });
    },
  };
}

const DATABASES: Record<string, DatabaseProvider> = { rehearsal: rehearsalDatabase, neon: neonDatabase() };
export const DATABASE_PROVIDERS = Object.keys(DATABASES);
export const databaseProvider = (t: TargetSpec): DatabaseProvider | null => (t.database ? DATABASES[t.database.provider] ?? null : null);

const APP_SECRET_S = 86_400;
/** `loki deploy database create`: refused without the allow list and a yes for the target; the address goes to the broker and is never returned. */
export async function createDatabase(p: Place, a: { target: string; environment: Environment; by: string }): Promise<{ id: string; names: string[] } | { refused: string[] }> {
  const refused: string[] = [];
  const target = p.policy.targets.find((t) => t.name === a.target);
  const refusal = policyRefusal(p.repoDir, { target: a.target, environment: a.environment, commit: "database" }, p.env);
  if (refusal) refused.push(refusal);
  if (!target) return { refused: refused.length ? refused : [`no target ${a.target} is set up in .loki/policies.json`] };
  const provider = databaseProvider(target);
  if (!provider) refused.push(target.database ? `Loki has no database provider ${target.database.provider} (it has ${DATABASE_PROVIDERS.join(", ")})` : `target ${target.name} names no database in .loki/policies.json`);
  if (!yesLine(p.lines, target.name, a.environment, null)) refused.push(`a database costs money and holds data, so ${target.name} in ${a.environment} needs a yes from a named person: loki deploy yes --target ${target.name} --environment ${a.environment} --by "<name>"`);
  if (p.lines.some((l) => l.trusted && l.kind === "database" && l.target === target.name && l.environment === a.environment)) refused.push(`${a.environment} of ${target.name} already has a database`);
  if (refused.length || !provider) return { refused };
  const place = { recordDir: p.recordDir, target: target.name, environment: a.environment };
  const made = await provider.create({ recordDir: p.recordDir, target, environment: a.environment, secrets: secretsFor(place, "migrations", p.env, p.now()) });
  const production = a.environment === "production";
  const steps: Step[] = production ? ["deploy", "migrations"] : ["deploy", "migrations", "tests"];
  for (const [name, value] of Object.entries(made.secrets)) putSecret(place, { name, value, steps, by: a.by, lifetime_s: production ? APP_SECRET_S : null }, p.env, p.now());
  appendShip(p.recordDir, { id: newShipId(p.now()), kind: "database", at: p.now().toISOString(), target: target.name, environment: a.environment, commit: null, by: a.by, data: { id: made.id, provider: provider.name, rehearsal: provider.rehearsal, secrets: Object.keys(made.secrets) } });
  return { id: made.id, names: Object.keys(made.secrets) };
}
