// Neon as a database adapter: a branch of a database there is a copy of its data, so a snapshot and a copy to try a migration on cost one call each.
// Its calls follow neon.com/docs/reference/api.
import { SQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseRunFailure, type DatabasePlace } from "../providers.ts";
import { connectPostgres, holdsSnapshot, postgresCatalog, postgresFacts, postgresRun, type Connect, type ReadbackProvider } from "./postgres.ts";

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
    if (!r.ok) throw Object.assign(new Error(`the database provider answered ${r.status}${typeof j["message"] === "string" ? `: ${j["message"].slice(0, 200)}` : ""}`), { status: r.status });
    return j;
  };
}

const settingsOf = (p: DatabasePlace): { project: string; database: string; role: string } => {
  const d = p.target.database!;
  if (!d.project || !d.database || !d.role) throw new Error(`target ${p.target.name} must name database.project, database.database and database.role in .loki/policies.json`);
  return { project: encodeURIComponent(d.project), database: d.database, role: d.role };
};

export function neonDatabase(base: string = NEON_API, connect: Connect = connectPostgres): ReadbackProvider {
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
    const sql = connect(await address(p, id));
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
  const named = (p: DatabasePlace, what: string): string => `loki-${p.target.name}-${p.environment}-${what}`;
  const fresh = (p: DatabasePlace, what: string): string => `${named(p, what)}-${randomBytes(3).toString("hex")}`;
  // The branch a restore keeps the replaced data under says which snapshot was put back, so a lost answer can be looked up.
  const keptAs = (snapshot: string): string => `before-restore-${createHash("sha256").update(snapshot).digest("hex").slice(0, 6)}`;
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
    run: (p, id, text) => postgresRun((f) => withSql(p, id, f), text, p.beforeForwardWrite),
    facts: (p, id) => withSql(p, id, postgresFacts),
    catalog: (p, id) => withSql(p, id, postgresCatalog),
    async restore(p, id, snapshot) {
      p.beforeForwardWrite?.();
      const call = neonCall(p, base), { project } = settingsOf(p);
      const kept = fresh(p, keptAs(snapshot));
      let sent: Record<string, unknown>;
      try {
        sent = await call("POST", `/projects/${project}/branches/${encodeURIComponent(id)}/restore`, { source_branch_id: snapshot, preserve_under_name: kept });
      } catch (error) {
        // A refusal of the request is proof that nothing was restored. No answer, a time out or a server fault is not.
        const status = (error as { status?: number }).status;
        if (status !== undefined && status >= 400 && status < 500 && status !== 408) throw new DatabaseRunFailure("aborted", (error as Error).message);
        throw new Error(`no answer to the restore. Do not repeat it: look for branch ${kept} at Neon (${(error as Error).message})`);
      }
      // The answer only says the restore was accepted. Read each operation until the provider says it ended.
      const operations = sent["operations"] as { id?: unknown }[] | undefined;
      if (!Array.isArray(operations) || !operations.length) throw new Error("the database provider named no restore operation to read back");
      for (const op of operations) {
        if (typeof op?.id !== "string") throw new Error("the database provider named no restore operation to read back");
        for (;;) {
          const status = ((await call("GET", `/projects/${project}/operations/${encodeURIComponent(op.id)}`))["operation"] as { status?: unknown } | undefined)?.status;
          if (status === "finished" || status === "skipped") break;
          if (status !== "scheduling" && status !== "running" && status !== "cancelling") throw new Error(`the restore operation ${op.id} reads as ${String(status)}`);
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    },
    // Neon keeps no name that proves a restore did not happen, so this answers "confirmed" or "unknown" and never "not applied".
    async readback(p, id, snapshot) {
      if (await holdsSnapshot(this, p, id, snapshot)) return { effect: "confirmed" };
      const prefix = `${named(p, keptAs(snapshot))}-`;
      const listed = (await neonCall(p, base)("GET", `/projects/${settingsOf(p).project}/branches`))["branches"];
      const kept = (Array.isArray(listed) ? listed as { name?: unknown }[] : []).map((b) => b?.name).filter((n): n is string => typeof n === "string" && n.startsWith(prefix));
      return { effect: "unknown", next: kept.length ? `the provider kept ${kept.join(", ")}, so a restore of this snapshot was accepted: compare ${id} with that branch. Do not restore again`
        : `no branch ${prefix}* is listed: check the project's operations at Neon before any further restore` };
    },
  };
}
