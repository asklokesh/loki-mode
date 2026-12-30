// Who can put a build somewhere. Two halves: what a project is, which verbs of a host's own command line tool fit it and which tools are installed
// (read from files and PATH; nothing is run here), and the two interfaces the deploy step calls (#1006, #1008), DeployProvider and DatabaseProvider,
// with the rehearsal pair that implements them on this machine only. A real host or database joins by implementing the interface.
import { Database as Sqlite } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { canonicalJson } from "../util/receipt_signer.ts";
import { ensureSub, writeAtomic } from "../util/repo_record.ts";
import type { DeployOpts } from "./deploy.ts";
import type { Environment } from "./ledger.ts";
import type { TargetSpec } from "./targets.ts";

export type ProjectType = "nextjs" | "static" | "docker" | "node" | "python";

const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const read = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

/** The primary project type of a directory, or "" when none is detected. First match wins. */
export function detectType(dir: string): ProjectType | "" {
  const pkgPath = join(dir, "package.json");
  const pkg = isFile(pkgPath) ? read(pkgPath) : null;
  if (pkg !== null && pkg.includes('"next"')) return "nextjs";
  if (["next.config.js", "next.config.mjs", "next.config.ts"].some((f) => isFile(join(dir, f)))) return "nextjs";
  if ((isDir(join(dir, "dist")) && isFile(join(dir, "dist", "index.html"))) || (isDir(join(dir, "build")) && isFile(join(dir, "build", "index.html")))) return "static";
  if (pkg !== null && (pkg.includes('"vite"') || pkg.includes('"react-scripts"'))) return "static";
  if (isFile(join(dir, "Dockerfile"))) return "docker";
  if (pkg !== null && (pkg.includes('"start"') || pkg.includes('"dev"'))) return "node";
  if (isFile(join(dir, "requirements.txt")) || isFile(join(dir, "pyproject.toml"))) return "python";
  return "";
}

/** `command -v`: true when an executable of that name is on PATH. Nothing is run. */
export function commandOnPath(cli: string, env: NodeJS.ProcessEnv = process.env): boolean {
  for (const d of (env["PATH"] ?? "").split(delimiter)) {
    if (!d) continue;
    const p = join(d, cli);
    try { accessSync(p, constants.X_OK); if (statSync(p).isFile()) return true; } catch { /* not here */ }
  }
  return false;
}

/** The CI/CD systems whose config is present, space separated; "" when none. */
export function detectCicd(dir: string): string {
  const found: string[] = [];
  const wf = join(dir, ".github", "workflows");
  try { if (readdirSync(wf).some((f: string) => /\.ya?ml$/.test(f) && existsSync(join(wf, f)))) found.push("GitHub-Actions"); } catch { /* none */ }
  const files: Array<[string, string]> = [[".gitlab-ci.yml", "GitLab-CI"], ["Jenkinsfile", "Jenkins"], [join(".circleci", "config.yml"), "CircleCI"], ["azure-pipelines.yml", "Azure-Pipelines"], ["bitbucket-pipelines.yml", "Bitbucket-Pipelines"]];
  for (const [f, name] of files) if (isFile(join(dir, f))) found.push(name);
  return found.join(" ");
}

/** The static root that ships with the deploy and may carry /.well-known/, or "" when the type has none. */
export function provenanceRoot(dir: string, type: string): string {
  if (type === "nextjs") return join(dir, "public");
  if (type !== "static") return "";
  if (isFile(join(dir, "dist", "index.html"))) return join(dir, "dist");
  if (isFile(join(dir, "build", "index.html"))) return join(dir, "build");
  if (isFile(join(dir, "package.json")) && read(join(dir, "package.json")).includes('"vite"')) return join(dir, "public");
  return "";
}

// ---------- the interfaces of the deploy step ----------

export interface DeployRequest {
  /** Signed pending invocation. An interrupted pipeline may only be observed. */
  resumePipeline?: true;
  pipelineRun?: string;
  /** Installation to replace. A guarded provider must compare both values at the write. */
  expectedDeployment?: { commit: string; deploy: string; image_digest?: string; template_sha256?: string };
  /** Admitted template of the installation being checked by owns. */
  image_digest?: string;
  template_sha256?: string;
  rehearsalGuard?: () => boolean; // recheck the local owner after any simulated provider delay
  id: string; // the deploy's own id, so a watched pipeline run can be told from any other
  repoDir: string;
  recordDir: string;
  target: TargetSpec;
  environment: Environment;
  commit: string;
  secrets: Record<string, string>; // the deploy step's values from the broker; they live in this call only
  env: NodeJS.ProcessEnv;
  options?: DeployOpts; // the flags of `loki deploy --execute`, for the provider that runs a host's command line tool
}
export interface DeployResult {
  /** Fingerprint of the admitted Pod template, never its contents. */
  image_digest?: string;
  template_sha256?: string;
  ok: boolean;
  ref: string | null; // what the provider calls this deploy
  url: string | null;
  note: string; // one plain sentence
  unhealthy?: true; // it is there, and the provider's own check says it is not right
  unseen?: true; // ok, and somebody else puts it there later: an address that answers now may still be the build before it
  unsure?: true; // not ok, and it may still arrive: nobody knows what the provider did
  exit?: number; // how the provider command ended, when one ran
  unsupported?: true; // not ok because this provider cannot do what was asked (not a failure of the thing itself)
}
/** What a deploy would change, said before it is done. `changes` is one plain line per thing; [] with ok true means nothing would change. */
export interface DeployPlan { ok: boolean; changes: string[]; note: string; unsupported?: true; /** ok, and changes is empty because the target names no way to list them, not because nothing would change; the move itself can still be made */ unlisted?: true }
export interface DeployProvider {
  name: string;
  rehearsal: boolean; // true: nothing left this machine, and every record says so
  /** A rollback can refuse a different owner at mutation time. */
  guardedRollback?(target: TargetSpec): boolean;
  /** Read-only check of the active installation against commit and id. */
  owns?(r: DeployRequest): Promise<boolean>;
  deploy(r: DeployRequest): Promise<DeployResult>;
  /** Puts an earlier commit back. */
  rollback(r: DeployRequest): Promise<DeployResult>;
  /** What deploy would change, read only. A provider without it cannot say. */
  plan?(r: DeployRequest): Promise<DeployPlan>;
  /** Asks the place whether the build there answers. */
  health?(r: DeployRequest): Promise<DeployResult>;
  /** Takes the app away from the place. */
  remove?(r: DeployRequest): Promise<DeployResult>;
  /** The names of the keys this provider reads, never values. */
  secretNames?: readonly string[];
}

/** One table as it is now: its columns in one fixed order, its row count and a digest of its rows, so two states compare without printing a value. */
export interface TableFacts { schema: string; rows: number; data: string }
export type DatabaseFacts = Record<string, TableFacts>;
export interface DatabasePlace { targetCurrent?: () => boolean; recordDir: string; target: TargetSpec; environment: Environment; secrets: Record<string, string> }
export interface DrainEvidence { file?: string; generation: string; reader: string; data: string; catalog: string }
export interface DatabaseProvider {
  /** Return null for incomplete inventory, open writers or outstanding work. Retire
   * must re-read under the queue writer lock and honor the veto through commit. */
  drain?: {
    read(p: DatabasePlace, id: string): Promise<DrainEvidence | null>;
    retire(p: DatabasePlace, id: string, sql: string, accept: (fresh: DrainEvidence) => boolean, after?: { data: string; catalog: string }): Promise<boolean>;
    reverse(p: DatabasePlace, id: string, sql: string, before: DrainEvidence, after: { data: string; catalog: string }): Promise<boolean>;
  };
  name: string;
  rehearsal: boolean;
  /** Creates the database of one environment. `secrets` are the values the broker must keep (the app's connection address). */
  create(p: DatabasePlace): Promise<{ id: string; secrets: Record<string, string> }>;
  snapshot(p: DatabasePlace, id: string): Promise<string>;
  /** A separate database holding the snapshot's data, for trying a migration on. */
  copyOf(p: DatabasePlace, snapshot: string): Promise<string>;
  drop(p: DatabasePlace, id: string): Promise<void>;
  run(p: DatabasePlace, id: string, sql: string): Promise<void>;
  facts(p: DatabasePlace, id: string): Promise<DatabaseFacts>;
  /** A catalog witness, when available, also covers constraints, views and triggers outside the table facts. */
  catalog?(p: DatabasePlace, id: string): Promise<string>;
  restore(p: DatabasePlace, id: string, snapshot: string): Promise<void>;
}

export const digest = (v: unknown): string => createHash("sha256").update(canonicalJson(v)).digest("hex");

// ---------- the rehearsal pair: files under the repository record, nothing leaves the machine ----------

const rehearsalDir = (recordDir: string): string => ensureSub(recordDir, "rehearsal");
const siteFile = (r: Pick<DeployRequest, "recordDir" | "target" | "environment">): string => join(rehearsalDir(r.recordDir), `${r.target.name}.${r.environment}.json`);

// The stand-in is the rehearsal pair with faults on request: <recordDir>/rehearsal/faults.json { "fail"?: n, "slow_ms"?: n, "forget"?: n }. The next n calls fail
// with a provider-like sentence, every call waits slow_ms, and after n calls what was kept (the site file, the database file) is gone. Each count is used up as it goes.
interface Faults { fail?: number; slow_ms?: number; forget?: number }
const faultsFile = (recordDir: string): string => join(rehearsalDir(recordDir), "faults.json");
function readFaults(recordDir: string): Faults {
  try {
    return JSON.parse(readFileSync(faultsFile(recordDir), "utf8")) as Faults;
  } catch {
    return {};
  }
}
interface Drawn { failed: string | null; waited: number; forget: boolean }
/** Draws one call's faults and writes the rest back. */
async function drawFaults(recordDir: string): Promise<Drawn> {
  const f = readFaults(recordDir);
  if (!f.fail && !f.slow_ms && !f.forget) return { failed: null, waited: 0, forget: false };
  const failed = f.fail && f.fail > 0 ? "the provider answered 503: the service is not available right now" : null;
  if (failed) f.fail = f.fail! - 1;
  const forget = !!f.forget && f.forget > 0 && !failed;
  if (forget) f.forget = f.forget! - 1;
  writeAtomic(faultsFile(recordDir), `${JSON.stringify(f)}\n`);
  const waited = f.slow_ms && f.slow_ms > 0 ? f.slow_ms : 0;
  if (waited) await new Promise((r) => setTimeout(r, waited));
  return { failed, waited, forget: forget && f.forget === 0 };
}
const told = (waited: number): string => (waited ? ` (the stand-in waited ${waited} ms)` : "");

// Only this adapter knows the check preceded the actual write. Matching text or
// a similar result from another adapter does not establish that it did nothing.
const beforeWrite = Object.freeze({ ok: false, ref: null, url: null, unsure: true, note: "The local deployment changed before the write. Reconcile this rehearsal." } as const);
const installRehearsal = (r: DeployRequest) => place(r, `rehearsed ${r.commit.slice(0, 12)} in ${r.environment}: nothing left this machine`);
export function refusedBeforeWrite(provider: DeployProvider, result: DeployResult): boolean {
  return provider === rehearsalDeploy && provider.deploy === installRehearsal && result === beforeWrite;
}
async function place(r: DeployRequest, note: string): Promise<DeployResult> {
  const d = await drawFaults(r.recordDir);
  if (d.failed) return { ok: false, ref: null, url: null, note: `${d.failed}${told(d.waited)}` };
  if (r.rehearsalGuard && !r.rehearsalGuard()) return beforeWrite;
  writeAtomic(siteFile(r), `${JSON.stringify({ commit: r.commit, id: r.id })}\n`);
  if (d.forget) unlinkSync(siteFile(r));
  return { ok: true, ref: r.id, url: r.target.url?.[r.environment] ?? null, note: `${note}${told(d.waited)}` };
}
export const rehearsalDeploy: DeployProvider = {
  name: "rehearsal",
  rehearsal: true,
  deploy: installRehearsal,
  rollback: (r) => place(r, `rehearsed going back to ${r.commit.slice(0, 12)} in ${r.environment}: nothing left this machine`),
  async plan(r) {
    const there = rehearsedCommit(r.recordDir, r.target.name, r.environment);
    const changes = there === r.commit ? [] : [`put ${r.commit.slice(0, 12)} in the rehearsal place for ${r.target.name} in ${r.environment}${there ? ` (${there.slice(0, 12)} is there now)` : ""}; nothing leaves this machine`];
    return { ok: true, changes, note: changes.length ? "this is a rehearsal, so nothing outside this machine would change" : `${r.commit.slice(0, 12)} is already in the rehearsal place for ${r.environment}` };
  },
};
/** What the rehearsal says is in an environment, for a test and for `loki deploy environments`. */
export function rehearsedCommit(recordDir: string, target: string, environment: Environment): string | null {
  try {
    return (JSON.parse(readFileSync(join(recordDir, "rehearsal", `${target}.${environment}.json`), "utf8")) as { commit?: string }).commit ?? null;
  } catch {
    return null;
  }
}

const dbFile = (p: DatabasePlace, id: string): string => join(rehearsalDir(p.recordDir), `${id}.sqlite`);
function withDb<T>(p: DatabasePlace, id: string, f: (db: Sqlite) => T): T {
  if (!existsSync(dbFile(p, id))) throw new Error(`the rehearsal database ${id} is not there`);
  const db = new Sqlite(dbFile(p, id));
  try {
    return f(db);
  } finally {
    db.close();
  }
}
const copied = (p: DatabasePlace, from: string, to: string): string => {
  withDb(p, from, (db) => db.run("PRAGMA wal_checkpoint(TRUNCATE)"));
  copyFileSync(dbFile(p, from), dbFile(p, to));
  return to;
};
const mark = (): string => randomBytes(3).toString("hex");

function sqliteFacts(db: Sqlite): DatabaseFacts {
  const out: DatabaseFacts = Object.create(null) as DatabaseFacts;
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all() as { name: string }[];
  for (const { name } of tables) {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    const columns = (db.query(`PRAGMA table_info(${quoted})`).all() as Record<string, unknown>[]).map(({ cid: _cid, ...c }) => canonicalJson(c)).sort();
    const indexes = (db.query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name").all(name) as Record<string, unknown>[]);
    // A reversal reads the same table twice on one connection. Prepare a new
    // statement so Bun does not reuse the pre-reversal column names.
    const statement = db.prepare(`SELECT * FROM ${quoted}`);
    let rows: string[];
    try { rows = statement.all().map((r) => digest(r)).sort(); }
    finally { statement.finalize(); }
    out[name] = { schema: digest({ columns, indexes }), rows: rows.length, data: digest(rows) };
  }
  return out;
}

const sqliteCatalog = (db: Sqlite): string => digest({
  objects: db.query("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all(),
  version: db.query("PRAGMA user_version").get(),
  application: db.query("PRAGMA application_id").get(),
});

/** Read an existing rehearsal without the adapter's fault injection, provisioning or write access. */
export function rehearsalDigest(recordDir: string, id: string): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
  const dir = join(recordDir, "rehearsal"), file = join(dir, `${id}.sqlite`);
  try {
    const stat = lstatSync(file);
    if (!lstatSync(dir).isDirectory() || !stat.isFile() || stat.nlink !== 1) return null;
    const db = new Sqlite(file, { readonly: true });
    try { return db.transaction(() => digest({ catalog: sqliteCatalog(db), data: digest(sqliteFacts(db)) }))(); }
    finally { db.close(); }
  } catch { return null; }
}

/** One call of the database stand-in: it may fail, wait, or lose the file it kept. */
async function drawn<T>(p: DatabasePlace, id: string | null, f: () => Promise<T> | T): Promise<T> {
  const d = await drawFaults(p.recordDir);
  if (d.failed) throw new Error(`${d.failed}${told(d.waited)}`);
  const out = await f();
  if (d.forget && id && existsSync(dbFile(p, id))) unlinkSync(dbFile(p, id));
  return out;
}

const rehearsalDatabaseCalls: DatabaseProvider = {
  name: "rehearsal",
  rehearsal: true,
  async create(p) {
    const id = `${p.target.name}-${p.environment}`;
    if (existsSync(dbFile(p, id))) throw new Error(`the rehearsal database ${id} is already there`);
    const db = new Sqlite(dbFile(p, id), { create: true });
    db.run("PRAGMA user_version = 1");
    db.close();
    return { id, secrets: { DATABASE_URL: `rehearsal:${id}:${randomBytes(12).toString("hex")}` } };
  },
  snapshot: async (p, id) => copied(p, id, `${id}.snapshot-${mark()}`),
  copyOf: async (p, snapshot) => copied(p, snapshot, `${snapshot}.copy-${mark()}`),
  async drop(p, id) {
    if (existsSync(dbFile(p, id))) unlinkSync(dbFile(p, id));
  },
  run: async (p, id, sql) => withDb(p, id, (db) => {
    db.transaction(() => db.run(sql))();
  }),
  facts: async (p, id) => withDb(p, id, sqliteFacts),
  async restore(p, id, snapshot) {
    copied(p, snapshot, id);
  },
};

// Local queue contract: one sealed generation per approved partition for the retiring
// schema. Jobs remain in the table through delay, retry and lease until acknowledged.
// Only this co-located rehearsal can fence queue writes in the same SQLite transaction.
function drainEvidence(db: Sqlite, p: DatabasePlace): DrainEvidence | null {
  const d = p.target.database?.drain;
  if (!d || !d.partitions.length || !d.schema || ![d.table, d.column].every(v => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(v)) ||
      /^(sqlite_|loki_queue_)/i.test(d.table)) return null;
  for (const name of ["loki_queue_partitions", "loki_queue_jobs", d.table]) {
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name)) return null;
  }
  const rows = db.query("SELECT partition, generation, schema_version, sealed FROM loki_queue_partitions ORDER BY partition").all() as
    { partition: string; generation: number; schema_version: string; sealed: number }[];
  const missing = new Set(d.partitions);
  if (missing.size !== d.partitions.length || rows.length !== missing.size ||
      rows.some(r => !missing.delete(r.partition) || r.schema_version !== d.schema || r.sealed !== 1 ||
        !Number.isSafeInteger(r.generation) || r.generation < 0)) return null;
  // Only an explicitly approved compatible schema can remain. A new label
  // alone does not establish compatibility. Delayed and leased jobs count.
  const compatible = d.compatible_schemas ?? [];
  if (!Array.isArray(compatible) || compatible.length > 32 || new Set(compatible).size !== compatible.length ||
      compatible.some(x => typeof x !== "string" || !x || x !== x.trim() || x.toLowerCase() === d.schema.trim().toLowerCase())) return null;
  const allowed = compatible.length ? `j.schema_version COLLATE BINARY IN (${compatible.map(() => "?").join(",")})` : "0";
  if (db.query(`SELECT 1 FROM loki_queue_jobs j WHERE typeof(j.schema_version) <> 'text' OR NOT (${allowed})
      OR typeof(j.partition) <> 'text' OR NOT EXISTS (SELECT 1 FROM loki_queue_partitions p
        WHERE p.partition COLLATE BINARY = j.partition) LIMIT 1`).get(...compatible)) return null;
  // Qualify the column so SQLite cannot interpret a missing double-quoted name as a string literal.
  const values = db.query(`SELECT prior."${d.column}" FROM "${d.table}" AS prior`).all();
  if (!values.length) return null;
  return { generation: digest([p.target, p.environment, rows]), reader: digest(values.map(digest).sort()),
    data: digest(sqliteFacts(db)), catalog: sqliteCatalog(db) };
}

/** One statement only. Migration text cannot end the transaction or edit queue evidence. */
export function retirementMatches(p: DatabasePlace, sql: string): boolean {
  const d = p.target.database?.drain;
  const drop = /^\s*ALTER\s+TABLE\s+(\w+)\s+DROP\s+COLUMN\s+(\w+)\s*;?\s*$/i.exec(sql);
  return !!d && !!drop && drop[1] === d.table && drop[2] === d.column;
}

/** Apply the same transaction restrictions before dropping a column as on rollback. */
export const reversibleInDrain = (sql: string): boolean => !!sql.trim() &&
  !/\b(?:commit|rollback|begin|end|savepoint|release|attach|detach|pragma|vacuum)\b/i.test(sql);

/** Pin the live file across the copy, the final write and reversal. Copies
 * deliberately have different identities and compare only their contents. */
function drainFile(p: DatabasePlace, id: string) {
  const dir = join(p.recordDir, "rehearsal"), path = join(dir, `${id}.sqlite`);
  const stat = lstatSync(path, { bigint: true });
  if (!lstatSync(dir).isDirectory() || !stat.isFile() || stat.nlink !== 1n) throw new Error("Invalid rehearsal file");
  return { path, identity: digest([String(stat.dev), String(stat.ino)]) };
}

function lockedDrain(p: DatabasePlace, id: string, write: (db: Sqlite, identity: string) => boolean): boolean {
  const { path, identity } = drainFile(p, id);
  const db = new Sqlite(path, { readwrite: true, create: false });
  try {
    return db.transaction(() => {
      if (drainFile(p, id).identity !== identity || !write(db, identity) || drainFile(p, id).identity !== identity)
        throw new Error("Rehearsal identity or migration evidence changed");
      return true;
    }).immediate();
  } catch { return false; }
  finally { db.close(); }
}

const rehearsalDrain: NonNullable<DatabaseProvider["drain"]> = {
  read: async (p, id) => {
    const { path, identity } = drainFile(p, id);
    const db = new Sqlite(path, { readonly: true });
    try {
      return db.transaction(() => {
        const evidence = drainEvidence(db, p);
        if (!evidence || drainFile(p, id).identity !== identity) return null;
        return id === `${p.target.name}-${p.environment}` ? { ...evidence, file: identity } : evidence;
      })();
    } finally { db.close(); }
  },
  retire: async (p, id, sql, accept, after) => lockedDrain(p, id, (db, identity) => {
    if (!retirementMatches(p, sql)) return false;
    const fresh = drainEvidence(db, p);
    if (!fresh || !accept({ ...fresh, file: identity }) || drainFile(p, id).identity !== identity) return false;
    if (!after || !p.targetCurrent?.()) return false;
    db.run(sql);
    // Mismatches abort this same SQLite transaction. Do not discover that
    // the post-state differs only when someone asks to reverse the drop.
    return digest(sqliteFacts(db)) === after.data && sqliteCatalog(db) === after.catalog && p.targetCurrent() === true;
  }),
  reverse: async (p, id, sql, before, after) => lockedDrain(p, id, (db, identity) => {
    if (identity !== before.file || !p.targetCurrent?.() || digest(sqliteFacts(db)) !== after.data ||
        sqliteCatalog(db) !== after.catalog || !reversibleInDrain(sql))
      return false;
    db.run(sql);
    const restored = drainEvidence(db, p);
    return !!restored && digest({ ...restored, file: identity }) === digest(before) && p.targetCurrent?.() === true;
  }),
};

export const rehearsalDatabase: DatabaseProvider = {
  drain: rehearsalDrain,
  name: "rehearsal",
  rehearsal: true,
  create: (p) => drawn(p, `${p.target.name}-${p.environment}`, () => rehearsalDatabaseCalls.create(p)),
  snapshot: (p, id) => drawn(p, null, () => rehearsalDatabaseCalls.snapshot(p, id)),
  copyOf: (p, snapshot) => drawn(p, null, () => rehearsalDatabaseCalls.copyOf(p, snapshot)),
  drop: (p, id) => drawn(p, null, () => rehearsalDatabaseCalls.drop(p, id)),
  run: (p, id, sql) => drawn(p, id, () => rehearsalDatabaseCalls.run(p, id, sql)),
  facts: (p, id) => drawn(p, id, () => rehearsalDatabaseCalls.facts(p, id)),
  catalog: async (p, id) => withDb(p, id, sqliteCatalog),
  restore: (p, id, snapshot) => drawn(p, null, () => rehearsalDatabaseCalls.restore(p, id, snapshot)),
};
