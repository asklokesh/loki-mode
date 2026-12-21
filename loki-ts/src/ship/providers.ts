// Who puts a build somewhere and who keeps its database (#1006, #1008): the two small interfaces the deploy step calls, and the rehearsal pair that
// implements them on this machine only. A real host or database joins by implementing the interface; nothing else in ship/ knows which one it is.
import { Database as Sqlite } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ensureSub, writeAtomic } from "../util/repo_record.ts";
import { canonicalJson } from "../util/receipt_signer.ts";
import type { Environment } from "./ledger.ts";
import type { TargetSpec } from "./targets.ts";

export interface DeployRequest {
  id: string; // the deploy's own id, so a watched pipeline run can be told from any other
  repoDir: string;
  recordDir: string;
  target: TargetSpec;
  environment: Environment;
  commit: string;
  secrets: Record<string, string>; // the deploy step's values from the broker; they live in this call only
}
export interface DeployResult {
  ok: boolean;
  ref: string | null; // what the provider calls this deploy
  url: string | null;
  note: string; // one plain sentence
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
