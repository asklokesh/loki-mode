// Who can put a build somewhere. Two halves: what a project is, which verbs of a host's own command line tool fit it and which tools are installed
// (read from files and PATH; nothing is run here), and the two interfaces the deploy step calls (#1006, #1008), DeployProvider and DatabaseProvider,
// with the rehearsal pair that implements them on this machine only. A real host or database joins by implementing the interface.
import { Database as Sqlite } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { canonicalJson, repeatedName } from "../util/receipt_signer.ts";
import { ensureSub, writeAtomic } from "../util/repo_record.ts";
import type { DeployOpts } from "./deploy.ts";
import { privateReport } from "../util/atomic.ts";
import type { Environment } from "./ledger.ts";
import type { TargetSpec, DrainSpec } from "./targets.ts";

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

/** What an adapter read from the place itself. `commit` is what it found, when it can name one; `confirmed` says that is the build asked about. */
export interface Served { commit?: string; confirmed: boolean; note: string; /** something positively other than that build answers */ other?: true }

// ---------- the interfaces of the deploy step ----------

export interface WriterArchivePin { receipt_sha256: string; tree: string; archive_sha256: string }
export interface WriterArchive extends WriterArchivePin { archive: Buffer }
export interface DeployRequest {
  /** A take-back a named person turned on: the adapter must confirm the installation it replaces (expectedDeployment) before it writes. */
  recovery?: true;
  /** Signed pending invocation. An interrupted pipeline may only be observed. */
  resumePipeline?: true;
  pipelineRun?: string;
  /** Installation to replace. A guarded provider must compare both values at the write. */
  expectedDeployment?: { commit: string; deploy: string; image_digest?: string; template_sha256?: string };
  /** Admitted template of the installation being checked by owns. */
  image_digest?: string;
  template_sha256?: string;
  /** After kubectl get, refresh any queued merge, confirm the policy decision, then recheck local authority without consuming again. */
  kubernetesForward?: { authorize: () => boolean; refresh?: () => Promise<boolean>; current: () => boolean };
  /** Refresh any remote authority, then synchronously check and record each proposed ref update. Null means the remote already has the desired files. */
  gitopsPush?: { refresh?: () => Promise<boolean>; current: (candidate: string | null, base: string) => boolean };
  kubernetesRollbackCurrent?: () => boolean;
  /** Journal the API's admission response before waiting on rollout health. */
  kubernetesAdmitted?: (evidence: { template_sha256: string; image_digest?: string }) => boolean;
  rehearsalGuard?: () => boolean; // recheck the local owner after any simulated provider delay
  writerArchive?: WriterArchive;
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
  /** Immutable revision containing the desired GitOps configuration. */
  configuration_commit?: string;
  /** Attempt only. This is neither a confirmed configuration revision nor evidence of a running application. */
  configuration_attempt?: string;
  ok: boolean;
  ref: string | null; // what the provider calls this deploy
  url: string | null;
  note: string; // one plain sentence
  unhealthy?: true; // it is there, and the provider's own check says it is not right
  read_back?: true; // ok, and the provider read the target itself and found this build there
  unseen?: true; // ok, and somebody else puts it there later: an address that answers now may still be the build before it
  unsure?: true; // not ok, and it may still arrive: nobody knows what the provider did
  ended?: true; // unsure, but the provider's own run is over: nothing more of it will arrive
  rejected?: true; // unsure for automation, but the provider refused this write: the previous installation keeps its identity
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
  /** Read only: what serves real requests now, as far as this provider can tell for this target. null: it cannot tell. */
  serving?(r: DeployRequest): Promise<Served | null>;
  /** This target can check what it replaces before a take-back, so a named person may turn automatic recovery on for it. */
  recovers?(target: TargetSpec): boolean;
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
export interface DatabasePlace { targetCurrent?: () => boolean; beforeForwardWrite?: () => void; recordDir: string; target: TargetSpec; environment: Environment; secrets: Record<string, string> }
export interface ReversalPreimage { database_sha256: string; data_sha256: string; catalog_sha256: string }
export interface DrainEvidence { file?: string; generation: string; reader: string; data: string; catalog: string }
/** Adapter evidence of an abort, or a write whose commit cannot be confirmed. */
export class DatabaseRunFailure extends Error {
  constructor(readonly outcome: "aborted" | "unknown", message: string) { super(message); }
}
export function databaseRunFailure(error: unknown, outcome: DatabaseRunFailure["outcome"]): DatabaseRunFailure {
  return error instanceof DatabaseRunFailure ? error : new DatabaseRunFailure(outcome, error instanceof Error ? error.message : String(error));
}
/** What the database holds after a restore that may or may not have happened. `next` is the one thing to do; nothing here writes. */
export interface Readback { effect: "confirmed" | "not applied" | "unknown"; next?: string }
export interface DatabaseProvider {
  /** Return null for incomplete inventory, open writers or outstanding work. Retire
   * must re-read under the queue writer lock and honor the veto through commit. */
  drain?: {
    read(p: DatabasePlace, id: string): Promise<DrainEvidence | null>;
    retire(p: DatabasePlace, id: string, sql: string, accept: (fresh: DrainEvidence) => boolean, after?: { data: string; catalog: string }): Promise<boolean>;
    reverse(p: DatabasePlace, id: string, sql: string, before: DrainEvidence,
      after: { data: string; catalog: string; legacyFence?: boolean }): Promise<boolean>;
    /** The SQL that keeps the drained schema closed, for a database that needs other SQL than retirementFence below. */
    fence?(p: DatabasePlace, legacy?: boolean): { install: string; remove: string } | null;
    /** False for a reversal this database would refuse later: asked before the column goes. */
    reversible?(sql: string): boolean;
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
  /** Atomic read-only reconciliation witness; null when the identity or contents are unavailable. */
  reversalState?(p: DatabasePlace, id: string): ReversalPreimage | null;
  restore(p: DatabasePlace, id: string, snapshot: string): Promise<void>;
  /** What the database holds after a restore whose outcome is not known. Read only. */
  readback?(p: DatabasePlace, id: string, snapshot: string): Promise<Readback>;
}

export const digest = (v: unknown): string => createHash("sha256").update(canonicalJson(v)).digest("hex");

// ---------- the rehearsal pair: files under the repository record, nothing leaves the machine ----------

const rehearsalDir = (recordDir: string): string => ensureSub(recordDir, "rehearsal");
const siteFile = (r: Pick<DeployRequest, "recordDir" | "target" | "environment">): string => join(rehearsalDir(r.recordDir), `${r.target.name}.${r.environment}.json`);
export const WRITER_ARCHIVE_LIMIT = 16 * 1024 * 1024;
const writerHex = (value: unknown, len = 64): value is string => typeof value === "string" &&
  value.length === len && /^[a-f0-9]+$/.test(value) && !/^0+$/.test(value);
const writerGit = (value: unknown): value is string => writerHex(value, 40) || writerHex(value);
const writerDeployment = (value: unknown): value is string =>
  typeof value === "string" && /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(value);
export function writerArchivePin(value: WriterArchivePin): WriterArchivePin | null {
  return value && writerHex(value.receipt_sha256) && writerGit(value.tree) && writerHex(value.archive_sha256)
    ? { receipt_sha256: value.receipt_sha256, tree: value.tree, archive_sha256: value.archive_sha256 } : null;
}
export function writerArchiveMatches(pin: WriterArchivePin, archive: unknown): archive is Buffer {
  return !!writerArchivePin(pin) && Buffer.isBuffer(archive) && archive.length > 0 && archive.length <= WRITER_ARCHIVE_LIMIT &&
    createHash("sha256").update(archive).digest("hex") === pin.archive_sha256;
}
const writerArchiveName = (dir: string, id: string) => join(dir, "writer-" + id + ".tar");

/** Read only the exact bytes named by the atomic local rehearsal pointer.
 * This can be used by a local health adapter before deployment receipt close. */
export function readInstalledWriterArchive(recordDir: string, target: string, environment: Environment):
    (WriterArchive & { commit: string; deployment: string }) | null {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(target) || (environment !== "preview" && environment !== "staging")) return null;
  try {
    const dir = join(recordDir, "rehearsal"), file = join(dir, `${target}.${environment}.json`);
    if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory()) return null;
    const before = privateReport(file, 4096);
    if (repeatedName(before.toString("utf8")) !== null) return null;
    const site = JSON.parse(before.toString("utf8"));
    if (Object.keys(site).length !== 3 || !writerGit(site.commit) || !writerDeployment(site.id) ||
        !site.writer_protected || Object.keys(site.writer_protected).length !== 3) return null;
    const pin = writerArchivePin(site.writer_protected);
    if (!pin) return null;
    const archive = privateReport(writerArchiveName(dir, site.id), WRITER_ARCHIVE_LIMIT);
    if (!writerArchiveMatches(pin, archive) || !before.equals(privateReport(file, 4096))) return null;
    return { commit: site.commit, deployment: site.id, ...pin, archive };
  } catch { return null; }
}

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
  const pointer = siteFile(r);
  let pin: WriterArchivePin | null = null;
  if (r.writerArchive) {
    pin = writerArchivePin(r.writerArchive);
    try {
      const dir = rehearsalDir(r.recordDir);
      if (!pin || !r.rehearsalGuard || !writerDeployment(r.id) || !writerGit(r.commit) ||
          (r.environment !== "preview" && r.environment !== "staging") || realpathSync(dir) !== dir ||
          !writerArchiveMatches(pin, r.writerArchive.archive)) return beforeWrite;
      // An interrupted archive write leaves the prior pointer untouched.
      const fd = openSync(writerArchiveName(dir, r.id), "wx", 0o600);
      try { writeFileSync(fd, r.writerArchive.archive); fsyncSync(fd); }
      finally { closeSync(fd); }
      if (!r.rehearsalGuard()) return beforeWrite;
    } catch { return beforeWrite; }
  } else {
    try {
      const current = JSON.parse(readFileSync(pointer, "utf8"));
      if (current?.writer_protected !== undefined) return beforeWrite;
    } catch { /* Existing rehearsal admission handles an unavailable pointer. */ }
  }
  try { writeAtomic(pointer, `${JSON.stringify({ commit: r.commit, id: r.id, ...(pin ? { writer_protected: pin } : {}) })}\n`); }
  catch (e) {
    if (!pin) throw e;
    return { ok: false, ref: null, url: null, unsure: true, note: "The protected local installation could not be confirmed." };
  }
  if (d.forget) unlinkSync(siteFile(r));
  return { ok: true, read_back: true, ref: r.id, url: r.target.url?.[r.environment] ?? null, note: `${note}${told(d.waited)}` };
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
  version: { user_version: Number((db.query("PRAGMA user_version").get() as { user_version: number | bigint }).user_version) },
  application: { application_id: Number((db.query("PRAGMA application_id").get() as { application_id: number | bigint }).application_id) },
});

// Preserve SQLite storage classes, integer precision and raw text/blob bytes.
function sqliteReversalRows(db: Sqlite): string {
  const tables = db.query("SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string; sql: string }[];
  const kinds = new Map((db.query("PRAGMA main.table_list").all() as { name: string; type: string; wr: bigint }[])
    .map(t => [t.name, t] as const));
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  return digest(tables.map(({ name, sql }) => {
    if (!sql || /^CREATE\s+VIRTUAL/i.test(sql) || (/^sqlite_/i.test(name) && name !== "sqlite_sequence"))
      throw new Error("Unsupported table for exact reversal readback");
    const table = quote(name), kind = kinds.get(name);
    const names = (db.query(`PRAGMA table_xinfo(${table})`).all() as { name: string }[]).map(c => c.name);
    if (!names.length || kind?.type !== "table") throw new Error("No ordinary table for exact reversal readback");
    if (Number(kind.wr) === 0) {
      const rowid = ["rowid", "_rowid_", "oid"].find(candidate => !names.some(c => c.toLowerCase() === candidate));
      if (!rowid) throw new Error("The table row identity is obscured");
      names.unshift(rowid);
    }
    const columns = names.map(quote);
    const parts = columns.flatMap(c => [`typeof(${c})`, `CASE typeof(${c}) WHEN 'text' THEN CAST(${c} AS BLOB) ELSE ${c} END`]);
    const rows = db.query(`SELECT ${parts.join(", ")} FROM ${table}`).values().map(row =>
      digest(row.map(v => {
        if (typeof v === "bigint") return v.toString();
        if (typeof v === "number") {
          const bytes = Buffer.alloc(8);
          bytes.writeDoubleBE(v);
          return bytes.toString("hex");
        }
        return v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v;
      })));
    return [name, rows.sort()];
  }));
}

function sqliteReversalState(p: DatabasePlace, id: string): ReversalPreimage | null {
  const base = `${p.target.name}-${p.environment}`;
  const prefix = base + ".snapshot-";
  if (!/^[A-Za-z0-9._-]+$/.test(base) || (id !== base &&
      (!id.startsWith(prefix) || !/^[a-f0-9]{6}$/.test(id.slice(prefix.length))))) return null;
  const dir = join(p.recordDir, "rehearsal"), file = join(dir, `${id}.sqlite`);
  const identity = () => {
    const stat = lstatSync(file, { bigint: true });
    if (!lstatSync(dir).isDirectory() || !stat.isFile() || stat.nlink !== 1n || realpathSync(file) !== file)
      throw new Error("Invalid reversal database file");
    return digest([file, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
  };
  try {
    const database_sha256 = identity();
    // Never open and close a raw database descriptor in this process.
    // POSIX would release the writer's SQLite locks. Check the header in
    // a separate process so that opening a WAL database cannot create
    // sidecars. A host without this bounded reader cannot issue a witness.
    const head = ["/usr/bin/head", "/bin/head"].find(isFile);
    if (!head) return null;
    const header = execFileSync(head, ["-c", "20", file], {
      timeout: 2_000, maxBuffer: 128, env: { LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"],
    });
    if (header.length !== 20 || header.toString("ascii", 0, 16) !== "SQLite format 3\0" ||
        header[18] !== 1 || header[19] !== 1 || identity() !== database_sha256) return null;
    const db = new Sqlite(file, { readonly: true, safeIntegers: true });
    try {
      db.run("PRAGMA trusted_schema=OFF");
      return db.transaction(() => {
        const mode = db.query("PRAGMA main.journal_mode").get() as { journal_mode?: string } | null;
        if (mode?.journal_mode !== "delete" || identity() !== database_sha256) return null;
        const data_sha256 = sqliteReversalRows(db);
        const catalog_sha256 = sqliteCatalog(db);
        return identity() === database_sha256 ? { database_sha256, data_sha256, catalog_sha256 } : null;
      })();
    } finally { db.close(); }
  } catch { return null; }
}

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
    let entered = false, failedInTransaction = false;
    const run = db.transaction(() => {
      entered = true;
      p.beforeForwardWrite?.();
      try { db.run(sql); }
      catch (error) { failedInTransaction = db.inTransaction; throw error; }
    });
    try {
      if (p.beforeForwardWrite) run.immediate();
      else run();
    } catch (error) {
      throw databaseRunFailure(error, !entered || (failedInTransaction && !db.inTransaction) ? "aborted" : "unknown");
    }
  }),
  facts: async (p, id) => withDb(p, id, sqliteFacts),
  async restore(p, id, snapshot) {
    p.beforeForwardWrite?.();
    copied(p, snapshot, id);
  },
};

// Local queue contract: one sealed generation per approved partition for the retiring
// schema. Jobs remain in the table through delay, retry and lease until acknowledged.
// Only this co-located rehearsal can fence queue writes in the same SQLite transaction.
function drainEvidence(db: Sqlite, p: DatabasePlace): DrainEvidence | null {
  const d = p.target.database?.drain;
  const compatible = d && drainCompatible(d);
  if (!d || !compatible) return null;
  for (const name of ["loki_queue_partitions", "loki_queue_jobs", d.table]) {
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name)) return null;
  }
  if (db.query(`SELECT 1 FROM loki_queue_partitions WHERE typeof(partition) <> 'text' OR typeof(schema_version) <> 'text'
      OR typeof(generation) <> 'integer' OR typeof(sealed) <> 'integer' LIMIT 1`).get()) return null;
  const rows = db.query("SELECT partition, generation, schema_version, sealed FROM loki_queue_partitions ORDER BY partition").all() as
    { partition: string; generation: number; schema_version: string; sealed: number }[];
  if (!sealedInventory(d, rows)) return null;
  const allowed = compatible.length ? `j.schema_version COLLATE BINARY IN (${compatible.map(() => "?").join(",")})` : "0";
  if (db.query(`SELECT 1 FROM loki_queue_jobs j WHERE typeof(j.schema_version) <> 'text' OR NOT (${allowed})
      OR typeof(j.partition) <> 'text' OR NOT EXISTS (SELECT 1 FROM loki_queue_partitions p
        WHERE p.partition COLLATE BINARY = j.partition) LIMIT 1`).get(...compatible)) return null;
  // Qualify the column so SQLite cannot interpret a missing name as a string literal.
  // Preserve exact large integers before the SQLite driver converts them to JS numbers.
  const col = `prior."${d.column}"`;
  const values = db.query(`SELECT ${col}, CASE WHEN typeof(${col}) = 'integer' AND
    ${col} NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(${col} AS TEXT) END
    FROM "${d.table}" AS prior`).values();
  if (!values.length) return null;
  const reader = values.map(([value, exact]) => digest({ [d.column]: exact === null ? value : { integer: exact } })).sort();
  return { generation: digest([p.target, p.environment, rows]), reader: digest(reader),
    data: digest(sqliteFacts(db)), catalog: sqliteCatalog(db) };
}

/** The approved drain block read again at use: the compatible schemas, or null when anything in it cannot be trusted. Only an explicitly
 *  approved compatible schema can remain. A new label alone does not establish compatibility. Delayed and leased jobs count. */
export function drainCompatible(d: DrainSpec): string[] | null {
  if (!Array.isArray(d.partitions) || !d.partitions.length || new Set(d.partitions).size !== d.partitions.length ||
      [d.schema, ...d.partitions].some(v => typeof v !== "string" || !v || v !== v.trim()) ||
      ![d.table, d.column].every(v => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(v)) ||
      /^(sqlite_|loki_queue_)/i.test(d.table)) return null;
  const compatible = d.compatible_schemas ?? [];
  if (!Array.isArray(compatible) || compatible.length > 32 || new Set(compatible).size !== compatible.length ||
      compatible.some(x => typeof x !== "string" || !x || x !== x.trim() || x.toLowerCase() === d.schema.trim().toLowerCase())) return null;
  return compatible;
}

/** Exactly one sealed row of the retiring schema for each approved partition, and no other row. */
export function sealedInventory(d: DrainSpec, rows: readonly { partition: unknown; generation: number; schema_version: unknown; sealed: number }[]): boolean {
  const missing = new Set<unknown>(d.partitions);
  return rows.length === missing.size && rows.every(r => missing.delete(r.partition) && r.schema_version === d.schema && r.sealed === 1 &&
    Number.isSafeInteger(r.generation) && r.generation >= 0);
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

/** Keep the drained schema closed after the writer lock is released. The
 * same triggers are installed on the proof copy and the live rehearsal.
 * Encode policy values as bytes because SQLite trigger bodies cannot bind parameters. */
export function retirementFence(p: DatabasePlace, legacy = false) {
  const d = p.target.database?.drain;
  if (!d || p.target.provider !== "rehearsal" || p.target.database?.provider !== "rehearsal" ||
      !["preview", "staging"].includes(p.environment)) return null;
  const list = (values: string[]) => values.map(v => `CAST(X'${Buffer.from(v).toString("hex")}' AS TEXT)`).join(",");
  const compatible = d.compatible_schemas ?? [];
  const allowed = compatible.length ? `typeof(NEW.schema_version)='text' AND NEW.schema_version COLLATE BINARY IN (${list(compatible)})
    AND typeof(NEW.partition)='text' AND NEW.partition COLLATE BINARY IN (${list(d.partitions)})
    AND EXISTS (SELECT 1 FROM loki_queue_partitions WHERE partition COLLATE BINARY = NEW.partition)` : "0";
  const actions = ["insert", "update"];
  const install = actions.map(action => `CREATE TRIGGER loki_queue_retired_${action} BEFORE ${action} ON loki_queue_jobs
      WHEN NOT (${allowed}) BEGIN SELECT RAISE(ABORT,'Retired or unapproved queue schema or partition'); END;`);
  const names = actions.map(action => `loki_queue_retired_${action}`);
  // Keep the original SQL bytes for older signed reversals only. New drops
  // also freeze the complete sealed partition inventory through reversal.
  if (!legacy) for (const action of ["insert", "update", "delete"]) {
    const name = `loki_queue_inventory_retired_${action}`;
    names.push(name);
    install.push(`CREATE TRIGGER ${name} BEFORE ${action} ON loki_queue_partitions
      BEGIN SELECT RAISE(ABORT,'Retired queue partition inventory is sealed'); END;`);
  }
  return { install: install.join("\n"), remove: names.map(name => `DROP TRIGGER IF EXISTS ${name};`).join("\n") };
}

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
  let readyToCommit = false;
  try {
    return db.transaction(() => {
      if (drainFile(p, id).identity !== identity || !write(db, identity) || drainFile(p, id).identity !== identity)
        throw new Error("Rehearsal identity or migration evidence changed");
      readyToCommit = true;
      return true;
    }).immediate();
  } catch (error) {
    if (readyToCommit) throw databaseRunFailure(error, "unknown");
    return false;
  }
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
    const fence = retirementFence(p);
    if (!fence || !retirementMatches(p, sql)) return false;
    const fresh = drainEvidence(db, p);
    if (!fresh || !accept({ ...fresh, file: identity }) || drainFile(p, id).identity !== identity) return false;
    if (!after || !p.targetCurrent?.()) return false;
    p.beforeForwardWrite?.();
    if (drainFile(p, id).identity !== identity || !p.targetCurrent()) return false;
    db.run(sql);
    db.run(fence.install);
    // Mismatches abort this same SQLite transaction. Do not discover that
    // the post-state differs only when someone asks to reverse the drop.
    return digest(sqliteFacts(db)) === after.data && sqliteCatalog(db) === after.catalog && p.targetCurrent() === true;
  }),
  reverse: async (p, id, sql, before, after) => lockedDrain(p, id, (db, identity) => {
    const fence = retirementFence(p, after.legacyFence === true);
    if (!fence || identity !== before.file || !p.targetCurrent?.() || digest(sqliteFacts(db)) !== after.data ||
        sqliteCatalog(db) !== after.catalog || !reversibleInDrain(sql))
      return false;
    if (drainFile(p, id).identity !== identity) return false;
    p.beforeForwardWrite?.();
    db.run(sql);
    db.run(fence.remove);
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
  async run(p, id, sql) {
    let started = false;
    try { await drawn(p, id, () => { started = true; return rehearsalDatabaseCalls.run(p, id, sql); }); }
    catch (error) { throw databaseRunFailure(error, started ? "unknown" : "aborted"); }
  },
  facts: (p, id) => drawn(p, id, () => rehearsalDatabaseCalls.facts(p, id)),
  catalog: async (p, id) => withDb(p, id, sqliteCatalog),
  reversalState: sqliteReversalState,
  restore: (p, id, snapshot) => drawn(p, null, () => rehearsalDatabaseCalls.restore(p, id, snapshot)),
};
