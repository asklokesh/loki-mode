// Schema migrations proven forward and back on a copy of the data (#1009). A change that alters the schema carries each migration with its reversal, as
// SQL. Loki takes a snapshot, runs the migration, its reversal and the migration again on a copy, compares every table before and after, and only then
// touches the environment's own database. New file: transform/ moves code between stacks; no module ran a database change.
import { createHash } from "node:crypto";
import { safeGit } from "../util/safe_git.ts";
import { MIGRATION_FILE, type Change } from "./change.ts";
import { digest, retirementMatches, reversibleInDrain, type DatabaseFacts, type DatabasePlace, type DatabaseProvider, type DrainEvidence } from "./providers.ts";
import { productionPolicy } from "./targets.ts";

export interface Migration { name: string; up: string; down: string }
export interface MigrationPlan { migrations: Migration[]; problems: string[] }

/** What the build brief asks for when the repository keeps migrations (engine10/stages/implement.ts), in the words this reader accepts. */
export const MIGRATION_BRIEF = "If your change alters the database schema, write it as an SQL migration in this repository's migrations folder together with its reversal: name.up.sql and name.down.sql (or up and down sections in one file, where the repository's tool uses them). The reversal must bring back every table, column and row as they were, because both are run on a copy of the data before anything is deployed.";

/** The line above for a repository that deploys through a target with a database (production.targets in its policy file), else "". Never throws. */
export function migrationAsk(repoDir: string): string {
  try {
    return productionPolicy(repoDir).targets.some((t) => t.database) ? MIGRATION_BRIEF : "";
  } catch {
    return "";
  }
}

const SECTIONS: [RegExp, RegExp][] = [
  [/^--\s*migrate:up\b.*$/im, /^--\s*migrate:down\b.*$/im],
  [/^--\s*\+goose\s+up\b.*$/im, /^--\s*\+goose\s+down\b.*$/im],
  [/^--\s*up\s*$/im, /^--\s*down\s*$/im],
];

/** The two halves of a file that holds both, or null when it has no such sections. */
export function sectionsOf(text: string): { up: string; down: string } | null {
  for (const [up, down] of SECTIONS) {
    const u = up.exec(text);
    const d = down.exec(text);
    if (u && d && d.index > u.index) return { up: text.slice(u.index + u[0].length, d.index).trim(), down: text.slice(d.index + d[0].length).trim() };
  }
  return null;
}

const DOWN = /(^|[/._-])down\.sql$/i;
const UP = /(^|[/._-])up\.sql$/i;

/** The migrations a change adds, in name order, and why any of them cannot be proven. `read` gives a file's text at the change's head. */
export function migrationsOf(change: Change, read: (path: string) => string | null): MigrationPlan {
  const files = change.files.filter((f) => MIGRATION_FILE.test(f.path) && f.status !== "deleted");
  const plan: MigrationPlan = { migrations: [], problems: [] };
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (/schema\.(prisma|rb|sql)$/i.test(f.path) || DOWN.test(f.path)) continue;
    if (f.status === "modified") plan.problems.push(`${f.path} changes a migration that may already have run: write a new one instead`);
    else if (!/\.sql$/i.test(f.path)) plan.problems.push(`${f.path} is not SQL, and Loki can prove only SQL migrations: add its up and down as SQL`);
    else {
      const text = read(f.path) ?? "";
      const both = UP.test(f.path) ? { up: text, down: read(f.path.replace(/up\.sql$/i, "down.sql")) ?? "" } : sectionsOf(text);
      if (!both || !both.down.trim()) plan.problems.push(`${f.path} has no reversal: write one, so the change can be taken back with its data`);
      else if (!both.up.trim()) plan.problems.push(`${f.path} is empty`);
      else plan.migrations.push({ name: f.path, up: both.up, down: both.down });
    }
  }
  if (!plan.migrations.length && !plan.problems.length) {
    const schema = files.find((f) => /schema\.(prisma|rb|sql)$/i.test(f.path));
    if (schema) plan.problems.push(`${schema.path} changes the schema with no migration beside it`);
  }
  return plan;
}

export const readAt = (repoDir: string, commit: string) => (path: string): string | null => {
  try {
    return safeGit(repoDir, ["show", `${commit}:${path}`]);
  } catch {
    return null;
  }
};

/** One hash for a set of migrations, so an answer or a proof is about these exact texts. */
export const migrationsSha = (m: readonly Migration[]): string => createHash("sha256").update(JSON.stringify(m.map((x) => [x.name, x.up, x.down]))).digest("hex");

/** Tables that differ between two states, each with what differs. */
export function factsDiff(before: DatabaseFacts, after: DatabaseFacts): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap((t) => {
    const a = before[t];
    const b = after[t];
    if (!a) return [`table ${t} is still there`];
    if (!b) return [`table ${t} is gone`];
    if (a.schema !== b.schema) return [`table ${t} has other columns or indexes`];
    if (a.rows !== b.rows) return [`table ${t} has ${b.rows} rows, before it had ${a.rows}`];
    return a.data === b.data ? [] : [`table ${t} has other values in its rows`];
  });
}

export interface MigrationProof {
  proven: boolean;
  sha256: string;
  names: string[];
  forward: { ok: boolean; note: string };
  reversal: { ok: boolean; note: string };
  tables: number;
  rows: number; // how many rows the copy held: a proof on an empty copy says so
  before: string;
  after_reversal: string | null;
  after?: string; // the copy with the migrations on it: the real database is the same only while nobody has written to it since the snapshot
  catalog?: { before: string; after: string };
  drain?: DrainEvidence;
}
const rowsIn = (f: DatabaseFacts): number => Object.values(f).reduce((n, t) => n + t.rows, 0);
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);

async function runAll(db: DatabaseProvider, p: DatabasePlace, id: string, list: readonly { name: string; sql: string }[], ran: (n: number) => void = () => undefined): Promise<string | null> {
  for (const [i, m] of list.entries()) {
    try {
      await db.run(p, id, m.sql);
      ran(i + 1);
    } catch (e) {
      return `${m.name}: ${why(e)}`;
    }
  }
  return null;
}
const forward = (m: readonly Migration[]): { name: string; sql: string }[] => m.map((x) => ({ name: x.name, sql: x.up }));
const backward = (m: readonly Migration[]): { name: string; sql: string }[] => [...m].reverse().map((x) => ({ name: x.name, sql: x.down }));

export const DRAIN_HOLD = "Migration held. Confirm the sealed queue generation, all partitions, no outstanding prior jobs and the previous reader in a local rehearsal.";

/** The same approved target and queue fence are required in both directions. */
function localRetirement(db: DatabaseProvider, p: DatabasePlace, id: string, m: readonly Migration[]): boolean {
  return !!p.target.database?.drain && typeof db.drain?.retire === "function" && typeof db.drain.reverse === "function" &&
    db.rehearsal === true && db.name === "rehearsal" && p.target.provider === "rehearsal" && p.target.database.provider === "rehearsal" &&
    ["preview", "staging"].includes(p.environment) && id === `${p.target.name}-${p.environment}` && m.length === 1 &&
    retirementMatches(p, m[0]!.up) && reversibleInDrain(m[0]!.down) && p.targetCurrent?.() === true;
}

/** The approved target pins the complete partition inventory and previous reader.
 * Rehearse just one column retirement. Other providers need their own atomic fence. */
export async function drainReadiness(db: DatabaseProvider, p: DatabasePlace, id: string, m: readonly Migration[]): Promise<DrainEvidence | null> {
  if (!db.drain || !localRetirement(db, p, id, m)) return null;
  try {
    const evidence = await db.drain.read(p, id);
    return evidence && [evidence.generation, evidence.reader, evidence.data, evidence.catalog, evidence.file].every(
      v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) ? evidence : null;
  } catch { return null; }
}

/** Runs the migrations, their reversal and the migrations again on a copy of a snapshot. Proven only when the reversal brings every table back exactly
 *  and the migrations run a second time. The copy is dropped whatever happens; the environment's own database is not touched. */
export async function proveOnCopy(db: DatabaseProvider, p: DatabasePlace, snapshot: string, m: readonly Migration[], drain?: DrainEvidence): Promise<MigrationProof> {
  const copy = await db.copyOf(p, snapshot);
  try {
    const start = await db.facts(p, copy);
    const catalog = await db.catalog?.(p, copy);
    const proof: MigrationProof = { proven: false, sha256: migrationsSha(m), names: m.map((x) => x.name), forward: { ok: false, note: "" }, reversal: { ok: false, note: "not run" }, tables: Object.keys(start).length, rows: rowsIn(start), before: digest(start), after_reversal: null };
    const up = await runAll(db, p, copy, forward(m));
    proof.forward = { ok: up === null, note: up ?? "ran on the copy" };
    if (up) return proof;
    const down = await runAll(db, p, copy, backward(m));
    if (down) return { ...proof, reversal: { ok: false, note: down } };
    const back = await db.facts(p, copy);
    const diff = factsDiff(start, back);
    if (catalog && catalog !== await db.catalog?.(p, copy)) diff.push("the database catalog changed");
    if (diff.length) return { ...proof, after_reversal: digest(back), reversal: { ok: false, note: `it does not bring the data back: ${diff.slice(0, 5).join("; ")}` } };
    if (drain) {
      const restored = await db.drain?.read(p, copy).catch(() => null);
      if (!restored || digest({ ...restored, file: drain.file }) !== digest(drain) || drain.data !== proof.before || drain.catalog !== catalog)
        return { ...proof, reversal: { ok: false, note: DRAIN_HOLD } };
      proof.drain = drain;
    }
    const again = await runAll(db, p, copy, forward(m));
    if (again === null && catalog && db.catalog) proof.catalog = { before: catalog, after: await db.catalog(p, copy) };
    const reversal = again ? { ok: false, note: `after it the migration does not run again: ${again}` } : { ok: true, note: `brought back ${proof.tables} tables and ${proof.rows} rows as they were` };
    return { ...proof, proven: again === null, after_reversal: digest(back), ...(again === null ? { after: digest(await db.facts(p, copy)) } : {}), reversal };
  } finally {
    await db.drop(p, copy).catch(() => undefined);
  }
}

/** What a deploy did to the data, kept in its statement and read back by a rollback. */
export interface DataStep { database: string; snapshot: string; proof: MigrationProof; applied: boolean; note: string; migrations: Migration[]; left?: true /* it stopped half way, and a person must look */ }

/** Snapshot, proof on a copy of that snapshot, then the environment's own database. Not applied unless proven. */
export async function applyMigrations(db: DatabaseProvider, p: DatabasePlace, id: string, m: readonly Migration[]): Promise<DataStep> {
  const guarded = p.target.database?.drain !== undefined;
  const drain = guarded ? await drainReadiness(db, p, id, m) : null;
  if (guarded && !drain) return { database: id, snapshot: "", applied: false, note: DRAIN_HOLD, migrations: [...m],
    proof: { proven: false, sha256: migrationsSha(m), names: m.map(x => x.name), tables: 0, rows: 0, before: "", after_reversal: null,
      forward: { ok: false, note: DRAIN_HOLD }, reversal: { ok: false, note: "not run" } } };
  const snapshot = await db.snapshot(p, id);
  const proof = await proveOnCopy(db, p, snapshot, m, drain ?? undefined);
  const step: DataStep = { database: id, snapshot, proof, applied: false, note: "", migrations: [...m] };
  if (!proof.proven) return { ...step, note: `not applied: ${proof.forward.ok ? `the reversal is not proven (${proof.reversal.note})` : `the migration fails on the copy (${proof.forward.note})`}` };
  if (drain) {
    const applied = !!proof.after && !!proof.catalog?.after && localRetirement(db, p, id, m) &&
      await db.drain!.retire(p, id, m[0]!.up,
        fresh => digest(fresh) === digest(drain) && migrationsSha(m) === proof.sha256 && p.targetCurrent?.() === true,
        { data: proof.after, catalog: proof.catalog.after }).catch(() => false) === true;
    return { ...step, applied, note: applied ? "Retired the column after the local queue drained and the previous reader succeeded on reversal." : DRAIN_HOLD };
  }
  let ran = 0;
  const failed = await runAll(db, p, id, forward(m), (n) => {
    ran = n;
  });
  if (!failed) return { ...step, applied: true, note: `applied to ${p.environment}` };
  // the one that failed left nothing, because each runs in one transaction; those before it go back by their proven reversal, so nothing people wrote
  // since the snapshot is lost
  const undone = await runAll(db, p, id, backward(m.slice(0, ran)));
  if (!undone && !otherColumns(await db.facts(p, snapshot), await db.facts(p, id)).length) return { ...step, note: `it failed on ${p.environment} (${failed}); the schema is as it was and no row was lost` };
  return { ...step, left: true, note: `it failed on ${p.environment} (${failed}) and ${undone ? `could not be taken back (${undone})` : "the schema is not as it was"}. The snapshot from before is ${snapshot}; it was not put back, because that would lose what was written since` };
}

const otherColumns = (before: DatabaseFacts, now: DatabaseFacts): string[] => Object.keys({ ...before, ...now }).filter((t) => before[t]?.schema !== now[t]?.schema);

export interface DataBack { ok: boolean; how: "reversal" | "snapshot" | "none"; note: string; waits?: string[] /* the deploys whose data goes back only when a person accepts the rollback */ }
export const NO_MIGRATION = "no migration was recorded for reversal";
/** What went away with a reversal: a table the deploy had added, with its rows, or rows of a table that stays. */
const goneRows = (had: DatabaseFacts, now: DatabaseFacts): string[] => Object.keys(had).sort().flatMap((t) => {
  const less = had[t]!.rows - (now[t]?.rows ?? 0);
  return less > 0 ? [`${less} row${less === 1 ? "" : "s"} of ${t}`] : [];
});

/** A snapshot fallback requires a current match against recorded facts. Concurrent writers must be paused separately. */
export async function reverseData(db: DatabaseProvider, p: DatabasePlace, step: DataStep): Promise<DataBack> {
  if (!step.applied) return { ok: true, how: "none", note: NO_MIGRATION };
  const drain = step.proof.drain;
  if ((!!drain !== !!p.target.database?.drain) || (drain && (!db.drain || !p.targetCurrent?.())))
    return { ok: false, how: "none", note: DRAIN_HOLD };
  if (drain) {
    // Never fall back to replacing a guarded database with an older snapshot.
    // The writer lock covers both comparisons and the entire reversal.
    const after = step.proof.after, catalog = step.proof.catalog?.after;
    const ok = !!after && !!catalog && step.proof.proven && localRetirement(db, p, step.database, step.migrations) &&
      migrationsSha(step.migrations) === step.proof.sha256 &&
      await db.drain!.reverse(p, step.database, step.migrations[0]!.down, drain, { data: after, catalog }).catch(() => false);
    return ok ? { ok: true, how: "reversal", note: "The previous reader and database matched under the rehearsal write lock." }
      : { ok: false, how: "none", note: "The rehearsal file, data or reader could not be confirmed. Review before reversal." };
  }
  const before = await db.facts(p, step.snapshot);
  if (digest(before) !== step.proof.before || (db.catalog && await db.catalog(p, step.snapshot) !== step.proof.catalog?.before))
    return { ok: false, how: "none", note: "The snapshot differs from the signed proof or lacks its catalog. No data reversal ran." };
  if (db.catalog && await db.catalog(p, step.database) !== step.proof.catalog?.after)
    return { ok: false, how: "none", note: "The database catalog differs from the signed proof. No data reversal ran." };
  const had = await db.facts(p, step.database);
  const untouched = step.proof.after !== undefined && digest(had) === step.proof.after;
  const catalogRestored = async (): Promise<boolean> => !db.catalog || step.proof.catalog?.before === await db.catalog(p, step.database);
  const copy = untouched ? "" : `; the data as it was before this rollback is kept as ${await db.snapshot(p, step.database)}`;
  const failed = step.proof.proven ? await runAll(db, p, step.database, backward(step.migrations)) : "its reversal was never proven";
  if (!failed) {
    const now = await db.facts(p, step.database);
    if (!otherColumns(before, now).length && await catalogRestored()) {
      const gone = untouched ? [] : goneRows(had, now);
      const said = digest(before) === digest(now) ? "the migration reversal matched the recorded tables from before deployment" : "the migration reversal finished without a drop in row counts. Verify later writes";
      return { ok: true, how: "reversal", note: `${gone.length ? `the reversal ran, and took ${gone.join(" and ")} with it` : said}${copy}` };
    }
  }
  const reason = failed ?? "the reversal left a different schema";
  if (!untouched) return { ok: false, how: "none", note: `${reason}. The snapshot from before the deploy, ${step.snapshot}, was not put back, because that would lose what was written since${copy}` };
  // A failed reversal may have run for minutes. Its first read cannot authorize replacing changes observed since then.
  if (digest(await db.facts(p, step.snapshot)) !== step.proof.before ||
      (db.catalog && (await db.catalog(p, step.snapshot) !== step.proof.catalog?.before || await db.catalog(p, step.database) !== step.proof.catalog?.after)) ||
      digest(await db.facts(p, step.database)) !== step.proof.after)
    return { ok: false, how: "none", note: `${reason}. The snapshot or database changed during rollback. Review them before recovery.` };
  await db.restore(p, step.database, step.snapshot);
  const same = digest(await db.facts(p, step.database)) === digest(before) && await catalogRestored();
  return { ok: same, how: "snapshot", note: same ? `${reason}. The snapshot was restored and matched the recorded checks` : `${reason}. Loki could not verify the database after attempting to restore the snapshot. Check it before resuming` };
}
