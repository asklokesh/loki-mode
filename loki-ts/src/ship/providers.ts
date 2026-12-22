// Who can put a build somewhere. Two halves: what a project is, which verbs of a host's own command line tool fit it and which tools are installed
// (read from files and PATH; nothing is run here), and the two interfaces the deploy step calls (#1006, #1008), DeployProvider and DatabaseProvider,
// with the rehearsal pair that implements them on this machine only. A real host or database joins by implementing the interface.
import { Database as Sqlite } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, copyFileSync, existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { canonicalJson } from "../util/receipt_signer.ts";
import { ensureSub, writeAtomic } from "../util/repo_record.ts";
import type { DeployOpts } from "./deploy.ts";
import type { Environment } from "./ledger.ts";
import type { TargetSpec } from "./targets.ts";

export type ProjectType = "nextjs" | "static" | "docker" | "node" | "python";

export interface DeployOption {
  provider: string;
  cli: string;
  command: string;
  docs: string;
  /** A documented rollback verb, or `manual:<note>` when the provider documents none. */
  rollback: string;
}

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

const NETLIFY_RB = "manual:Netlify documents no CLI rollback; restore the previous deploy from the Netlify dashboard";
const CF_RB = "manual:Cloudflare rollback is not automated here; roll back from the dashboard or with the provider CLI yourself";
const VERCEL: DeployOption = { provider: "Vercel", cli: "vercel", command: "vercel --prod", docs: "https://vercel.com/docs/cli", rollback: "vercel rollback" };
// The Fly binary is flyctl but the canonical deploy verb is `fly deploy`: both are intended.
const FLY: DeployOption = { provider: "Fly.io", cli: "flyctl", command: "fly deploy", docs: "https://fly.io/docs/flyctl/install/", rollback: "fly releases rollback <captured-version>" };
const NETLIFY_APP: DeployOption = { provider: "Netlify", cli: "netlify", command: "netlify deploy --prod", docs: "https://docs.netlify.com/cli/get-started/", rollback: NETLIFY_RB };
const NETLIFY_STATIC: DeployOption = { ...NETLIFY_APP, command: "netlify deploy --prod --dir=<build-output>" };
const WRANGLER_DOCS = "https://developers.cloudflare.com/workers/wrangler/install-and-update/";

/** The ordered candidate rows for a type, idiomatic provider first. Dir-blind and not filtered by what is installed. */
export function optionsForType(type: string): DeployOption[] {
  switch (type) {
    case "nextjs": return [VERCEL, NETLIFY_APP, FLY];
    case "static": return [NETLIFY_STATIC, { provider: "Cloudflare Pages", cli: "wrangler", command: "wrangler pages deploy <build-output>", docs: WRANGLER_DOCS, rollback: CF_RB }, VERCEL];
    case "docker": return [FLY, { provider: "Cloudflare", cli: "wrangler", command: "wrangler deploy", docs: WRANGLER_DOCS, rollback: CF_RB }];
    case "node": return [FLY, VERCEL];
    case "python": return [FLY];
    default: return [];
  }
}

/** The rollback column of the first row whose deploy command is `command`, or "". */
export function rollbackFor(type: string, command: string): string {
  return optionsForType(type).find((o) => o.command === command)?.rollback ?? "";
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

/** The deploy command of the first option whose CLI is installed, or "". */
export function firstInstalledCommand(type: string, env: NodeJS.ProcessEnv = process.env): string {
  return optionsForType(type).find((o) => commandOnPath(o.cli, env))?.command ?? "";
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

/** True when the command names a destructive cloud operation. The two allowlisted rollback verbs never are. */
export function isDestructive(command: string): boolean {
  if (/^(vercel rollback|fly releases rollback [0-9]+)$/.test(command)) return false;
  return /(^|[^A-Za-z0-9_-])(delete|destroy|teardown|down|drop|rm|remove|purge|prune|wipe|scale-down)([^A-Za-z0-9_-]|$)/i.test(command);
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
  ok: boolean;
  ref: string | null; // what the provider calls this deploy
  url: string | null;
  note: string; // one plain sentence
  unhealthy?: true; // it is there, and the provider's own check says it is not right
  unsure?: true; // not ok, and it may still arrive: nobody knows what the provider did
  exit?: number; // how the provider command ended, when one ran
}
export interface DeployProvider {
  name: string;
  rehearsal: boolean; // true: nothing left this machine, and every record says so
  deploy(r: DeployRequest): Promise<DeployResult>;
  /** Puts an earlier commit back. */
  rollback(r: DeployRequest): Promise<DeployResult>;
}

/** One table as it is now: its columns in one fixed order, its row count and a digest of its rows, so two states compare without printing a value. */
export interface TableFacts { schema: string; rows: number; data: string }
export type DatabaseFacts = Record<string, TableFacts>;
export interface DatabasePlace { recordDir: string; target: TargetSpec; environment: Environment; secrets: Record<string, string> }
export interface DatabaseProvider {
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
  restore(p: DatabasePlace, id: string, snapshot: string): Promise<void>;
}

export const digest = (v: unknown): string => createHash("sha256").update(canonicalJson(v)).digest("hex");

// ---------- the rehearsal pair: files under the repository record, nothing leaves the machine ----------

const rehearsalDir = (recordDir: string): string => ensureSub(recordDir, "rehearsal");
const siteFile = (r: Pick<DeployRequest, "recordDir" | "target" | "environment">): string => join(rehearsalDir(r.recordDir), `${r.target.name}.${r.environment}.json`);

function place(r: DeployRequest, note: string): DeployResult {
  writeAtomic(siteFile(r), `${JSON.stringify({ commit: r.commit, id: r.id })}\n`);
  return { ok: true, ref: r.id, url: r.target.url?.[r.environment] ?? null, note };
}
export const rehearsalDeploy: DeployProvider = {
  name: "rehearsal",
  rehearsal: true,
  deploy: async (r) => place(r, `rehearsed ${r.commit.slice(0, 12)} in ${r.environment}: nothing left this machine`),
  rollback: async (r) => place(r, `rehearsed going back to ${r.commit.slice(0, 12)} in ${r.environment}: nothing left this machine`),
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
  const out: DatabaseFacts = {};
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  for (const { name } of tables) {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    const columns = (db.query(`PRAGMA table_info(${quoted})`).all() as Record<string, unknown>[]).map(({ cid: _cid, ...c }) => canonicalJson(c)).sort();
    const indexes = (db.query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name").all(name) as Record<string, unknown>[]);
    const rows = (db.query(`SELECT * FROM ${quoted}`).all() as unknown[]).map((r) => digest(r)).sort();
    out[name] = { schema: digest({ columns, indexes }), rows: rows.length, data: digest(rows) };
  }
  return out;
}

export const rehearsalDatabase: DatabaseProvider = {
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
