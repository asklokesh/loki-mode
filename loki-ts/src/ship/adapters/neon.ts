// Neon as a database adapter: a branch of a database there is a copy of its data, so a snapshot and a copy to try a migration on cost one call each.
// Its calls follow neon.com/docs/reference/api.
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { databaseRunFailure, type DatabasePlace, type DatabaseProvider } from "../providers.ts";
import { postgresFacts } from "./postgres.ts";

export const NEON_KEY = "NEON_API_KEY";
export const NEON_CREDENTIAL_NAMES: readonly string[] = [NEON_KEY];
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
    async run(p, id, text) {
      let submitted = false, committed = false;
      try {
        await withSql(p, id, async (sql) => {
          await sql.begin(async (tx) => {
            p.beforeForwardWrite?.();
            submitted = true;
            await tx.unsafe(text);
          });
          committed = true;
        });
      } catch (error) { if (!committed) throw databaseRunFailure(error, submitted ? "unknown" : "aborted"); }
    },
    facts: (p, id) => withSql(p, id, postgresFacts),
    async restore(p, id, snapshot) {
      p.beforeForwardWrite?.();
      await neonCall(p, base)("POST", `/projects/${settingsOf(p).project}/branches/${encodeURIComponent(id)}/restore`, { source_branch_id: snapshot, preserve_under_name: fresh(p, "before-restore") });
    },
  };
}

