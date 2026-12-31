// Schema migrations proven forward and back on a copy of the data (#1009). A change that alters the schema carries each migration with its reversal, as
// SQL. Loki takes a snapshot, runs the migration, its reversal and the migration again on a copy, compares every table before and after, and only then
// touches the environment's own database. New file: transform/ moves code between stacks; no module ran a database change.
import { createHash } from "node:crypto";
import { safeGit } from "../util/safe_git.ts";
import { MIGRATION_FILE, type Change } from "./change.ts";
import { DatabaseRunFailure, digest, retirementFence, retirementMatches, reversibleInDrain, type DatabaseFacts, type DatabasePlace, type DatabaseProvider, type DrainEvidence, type ReversalPreimage } from "./providers.ts";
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

/** A whole file name: `002_add_schema.sql` is a migration. */
const SCHEMA_FILE = /(^|\/)schema\.(prisma|rb|sql)$/i;

/** The migrations a change adds, in name order, and why any of them cannot be proven. `read` gives a file's text at the change's head. */
export function migrationsOf(change: Change, read: (path: string) => string | null): MigrationPlan {
  const files = change.files.filter((f) => MIGRATION_FILE.test(f.path) && f.status !== "deleted");
  const plan: MigrationPlan = { migrations: [], problems: [] };
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (SCHEMA_FILE.test(f.path) || DOWN.test(f.path)) continue;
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
    const schema = files.find((f) => SCHEMA_FILE.test(f.path));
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
  reversal_preimage?: ReversalPreimage;
  drain?: DrainEvidence;
  drain_fence_sha256?: string;
}
const rowsIn = (f: DatabaseFacts): number => Object.values(f).reduce((n, t) => n + t.rows, 0);
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);

interface MigrationWriteGuard {
  refresh?: () => Promise<string | null>;
  check: () => string | null;
  /** Consumes a move approval only when the adapter reaches its live write. */
  authorize?: () => string | null;
  witness?: (index: number) => void;
  /** Records that a live write is about to start, so a process that dies in it is not read as one that wrote nothing. */
  intent?: (step: DataStep) => void;
}

async function runAll(db: DatabaseProvider, p: DatabasePlace, id: string, list: readonly { name: string; sql: string }[], guard?: MigrationWriteGuard):
    Promise<{ note: string; ran: number; aborted: boolean } | null> {
  for (const [i, m] of list.entries()) {
    try {
      const refreshed = guard?.refresh ? await guard.refresh() : null;
      const refusal = refreshed ?? guard?.check();
      if (refusal) return { note: refusal, ran: i, aborted: true };
      await db.run(guard ? { ...p, beforeForwardWrite() {
        const changed = guard.authorize ? guard.authorize() : guard.check();
        if (changed) throw new DatabaseRunFailure("aborted", changed);
        guard.witness?.(i);
      } } : p, id, m.sql);
    } catch (e) {
      return { note: `${m.name}: ${why(e)}`, ran: i, aborted: e instanceof DatabaseRunFailure && e.outcome === "aborted" };
    }
  }
  return null;
}
const forward = (m: readonly Migration[]): { name: string; sql: string }[] => m.map((x) => ({ name: x.name, sql: x.up }));
const backward = (m: readonly Migration[]): { name: string; sql: string }[] => [...m].reverse().map((x) => ({ name: x.name, sql: x.down }));

export const DRAIN_HOLD = "Migration held. Confirm the sealed queue generation, all partitions, no outstanding prior jobs and the previous reader in a local rehearsal.";

const fenceFor = (db: DatabaseProvider, p: DatabasePlace, legacy = false) => db.drain?.fence ? db.drain.fence(p, legacy) : retirementFence(p, legacy);

/** The same approved target and queue fence are required in both directions. */
function localRetirement(db: DatabaseProvider, p: DatabasePlace, id: string, m: readonly Migration[]): boolean {
  return !!p.target.database?.drain && typeof db.drain?.retire === "function" && typeof db.drain.reverse === "function" &&
    db.rehearsal === true && db.name === "rehearsal" && p.target.provider === "rehearsal" && p.target.database.provider === "rehearsal" &&
    ["preview", "staging"].includes(p.environment) && id === `${p.target.name}-${p.environment}` && m.length === 1 &&
    retirementMatches(p, m[0]!.up) && reversibleInDrain(m[0]!.down) && db.drain.reversible?.(m[0]!.down) !== false && p.targetCurrent?.() === true;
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
    const upSteps = forward(m), downSteps = backward(m);
    if (drain) {
      // Refuse a stale snapshot before running even the first statement on the copy.
      const copied = await db.drain?.read(p, copy).catch(() => null);
      const fence = fenceFor(db, p);
      if (!fence || !copied || digest({ ...copied, file: drain.file }) !== digest(drain) || drain.data !== proof.before || drain.catalog !== catalog)
        return { ...proof, forward: { ok: false, note: DRAIN_HOLD } };
      upSteps.push({ name: "queue retirement guard", sql: fence.install });
      downSteps.push({ name: "restore prior queue", sql: fence.remove });
      proof.drain_fence_sha256 = digest(fence);
    }
    const up = await runAll(db, p, copy, upSteps);
    proof.forward = { ok: up === null, note: up?.note ?? "ran on the copy" };
    if (up) return proof;
    const down = await runAll(db, p, copy, downSteps);
    if (down) return { ...proof, reversal: { ok: false, note: down.note } };
    const back = await db.facts(p, copy);
    const diff = factsDiff(start, back);
    if (catalog && catalog !== await db.catalog?.(p, copy)) diff.push("the database catalog changed");
    if (diff.length) return { ...proof, after_reversal: digest(back), reversal: { ok: false, note: `it does not bring the data back: ${diff.slice(0, 5).join("; ")}` } };
    if (drain) {
      const restored = await db.drain?.read(p, copy).catch(() => null);
      if (!restored || digest({ ...restored, file: drain.file }) !== digest(drain))
        return { ...proof, reversal: { ok: false, note: DRAIN_HOLD } };
      proof.drain = drain;
    }
    const again = await runAll(db, p, copy, upSteps);
    if (again === null && catalog && db.catalog) proof.catalog = { before: catalog, after: await db.catalog(p, copy) };
    const reversal = again ? { ok: false, note: `after it the migration does not run again: ${again.note}` } : { ok: true, note: `brought back ${proof.tables} tables and ${proof.rows} rows as they were` };
    return { ...proof, proven: again === null, after_reversal: digest(back), ...(again === null ? { after: digest(await db.facts(p, copy)) } : {}), reversal };
  } finally {
    await db.drop(p, copy).catch(() => undefined);
  }
}

/** What a deploy did to the data, kept in its statement and read back by a rollback. */
export interface DataStep { database: string; snapshot: string; proof: MigrationProof; applied: boolean; note: string; migrations: Migration[]; blocked?: true; aborted?: true; left?: true /* it stopped half way, and a person must look */ }

/** Snapshot, proof on a copy of that snapshot, then the environment's own database. Not applied unless proven. */
export async function applyMigrations(db: DatabaseProvider, p: DatabasePlace, id: string, m: readonly Migration[], guard?: MigrationWriteGuard): Promise<DataStep> {
  const guarded = p.target.database?.drain !== undefined;
  const drain = guarded ? await drainReadiness(db, p, id, m) : null;
  if (guarded && !drain) return { database: id, snapshot: "", applied: false, note: DRAIN_HOLD, migrations: [...m],
    proof: { proven: false, sha256: migrationsSha(m), names: m.map(x => x.name), tables: 0, rows: 0, before: "", after_reversal: null,
      forward: { ok: false, note: DRAIN_HOLD }, reversal: { ok: false, note: "not run" } } };
  const snapshot = await db.snapshot(p, id);
  const proof = await proveOnCopy(db, p, snapshot, m, drain ?? undefined);
  const step: DataStep = { database: id, snapshot, proof, applied: false, note: "", migrations: [...m] };
  if (!proof.proven) return { ...step, note: `not applied: ${proof.forward.ok ? `the reversal is not proven (${proof.reversal.note})` : `the migration fails on the copy (${proof.forward.note})`}` };
  let refusal: string | null = null;
  const refresh = guard?.refresh && (async () => {
    try { return refusal = await guard.refresh!(); }
    catch { return refusal = "Migration authority could not be refreshed before the live schema write."; }
  });
  const check = () => {
    try { return refusal = guard?.check() ?? null; }
    catch { return refusal = "Migration authority could not be verified before the live schema write."; }
  };
  const authorize = guard?.authorize && (() => {
    try { return refusal = check() ?? guard.authorize!() ?? check(); }
    catch { return refusal = "The deployment decision could not be confirmed before the live schema write."; }
  });
  if (drain) {
    if ((refresh && await refresh()) || check()) return { ...step, blocked: true, note: refusal! };
    if (!proof.after || !proof.catalog?.after || !localRetirement(db, p, id, m)) return { ...step, note: DRAIN_HOLD };
    guard?.intent?.(step);
    let applied: boolean;
    try {
      applied = await db.drain!.retire({ ...p, targetCurrent: () => p.targetCurrent?.() === true && !check(),
        ...(authorize ? { beforeForwardWrite() {
          const why = authorize();
          if (why) throw new DatabaseRunFailure("aborted", why);
        } } : {}) }, id, m[0]!.up,
        fresh => digest(fresh) === digest(drain) && migrationsSha(m) === proof.sha256 &&
          proof.drain_fence_sha256 === digest(fenceFor(db, p)) && p.targetCurrent?.() === true,
        { data: proof.after, catalog: proof.catalog.after });
    } catch (error) {
      return { ...step, left: true, note: `The retirement outcome is unconfirmed (${why(error)}). Review the live data and snapshot ${snapshot}.` };
    }
    if (!applied && refusal) return { ...step, blocked: true, note: refusal };
    return { ...step, applied, note: applied ? "Retired the column after the local queue drained and the previous reader succeeded on reversal." : DRAIN_HOLD };
  }
  const snapshotState = db.reversalState?.(p, snapshot);
  // The rehearsal adapter holds the original writer transaction while this
  // separate read-only connection observes the pre-write state.
  const witness = snapshotState && snapshotState.catalog_sha256 === proof.catalog?.before && m.length === 1 ?
    () => {
      const live = db.reversalState?.(p, id);
      if (live && live.data_sha256 === snapshotState.data_sha256 && live.catalog_sha256 === snapshotState.catalog_sha256)
        proof.reversal_preimage = live;
    } : undefined;
  guard?.intent?.(step);
  const failed = await runAll(db, p, id, forward(m), guard || witness ? { refresh, check, authorize, witness } : undefined);
  if (!failed && proof.reversal_preimage && db.reversalState?.(p, id)?.database_sha256 !== proof.reversal_preimage.database_sha256)
    delete proof.reversal_preimage;
  if (!failed) return { ...step, applied: true, note: `applied to ${p.environment}` };
  if (failed.aborted && refusal && failed.ran === 0) return { ...step, blocked: true, note: refusal };
  // A missing commit response leaves the failing migration's effect unknown. The
  // applied prefix may now be required by that migration, so leave it in place.
  const undone = failed.aborted ? await runAll(db, p, id, backward(m.slice(0, failed.ran))) : null;
  let comparison = "Current table data or catalog could not be compared with the proven baseline.";
  let matches = false;
  try {
    const live = await db.facts(p, id), catalog = await db.catalog?.(p, id);
    matches = digest(live) === proof.before && (!proof.catalog || catalog === proof.catalog.before);
    comparison = matches ? `Observed table facts${proof.catalog ? " and catalog" : ""} match the proven baseline.` :
      `Observed table facts${proof.catalog ? " or catalog" : ""} differ from the proven baseline.`;
  } catch { /* An unavailable readback supplies no restoration evidence. */ }
  const effect = !failed.aborted ? "The failed transaction's outcome is unconfirmed. No automatic reversal ran." : undone ?
    `The failing forward transaction aborted. Prefix reversal ${undone.aborted ? "stopped" : "has an unconfirmed outcome"} (${undone.note}).` :
    `The failing forward transaction aborted.${failed.ran ? " The applied prefix reversal completed." : ""}`;
  const hold = !failed.aborted || !!undone || !matches || !!refusal;
  const note = `${failed.note}. ${effect} ${comparison}${hold ? ` Review the live data and snapshot ${snapshot} before proceeding.` : ""}`;
  return { ...step, ...(hold ? { left: true } : failed.ran === 0 ? { aborted: true } : {}), note };
}

const otherColumns = (before: DatabaseFacts, now: DatabaseFacts): string[] => Object.keys({ ...before, ...now }).filter((t) => before[t]?.schema !== now[t]?.schema);

export interface DataBack { ok: boolean; failed_migration_deploy?: string; blocked_before_write?: true; write_unconfirmed?: true; how: "reversal" | "snapshot" | "none"; note: string; waits?: string[] /* the deploys whose data goes back only when a person accepts the rollback */ }
export const NO_MIGRATION = "no migration was recorded for reversal";
/** What went away with a reversal: a table the deploy had added, with its rows, or rows of a table that stays. */
const goneRows = (had: DatabaseFacts, now: DatabaseFacts): string[] => Object.keys(had).sort().flatMap((t) => {
  const less = had[t]!.rows - (now[t]?.rows ?? 0);
  return less > 0 ? [`${less} row${less === 1 ? "" : "s"} of ${t}`] : [];
});

/** State comparison only. The caller establishes the signed migration,
 * database binding and named reconciliation authority independently. */
export function readReversalPreimage(db: DatabaseProvider, p: DatabasePlace,
  step: Pick<DataStep, "database" | "snapshot" | "proof" | "applied">): ReversalPreimage | null {
  const { proof } = step, pin = proof.reversal_preimage;
  if (!step.applied || !proof.proven || proof.drain || p.target.database?.drain || !db.reversalState ||
      !pin || proof.names.length !== 1 || proof.before !== proof.after_reversal || pin.catalog_sha256 !== proof.catalog?.before ||
      ![pin.database_sha256, pin.data_sha256, pin.catalog_sha256, proof.before, proof.sha256].every(
        value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) return null;
  const snapshot = db.reversalState(p, step.snapshot), live = db.reversalState(p, step.database);
  if (!live || !snapshot || live.database_sha256 !== pin.database_sha256 ||
      live.data_sha256 !== pin.data_sha256 || live.catalog_sha256 !== pin.catalog_sha256 ||
      snapshot.data_sha256 !== pin.data_sha256 || snapshot.catalog_sha256 !== pin.catalog_sha256) return null;
  return live;
}

/** A snapshot fallback requires a current match against recorded facts. Concurrent writers must be paused separately. */
export async function reverseData(db: DatabaseProvider, p: DatabasePlace, step: DataStep, check?: () => string | null, intent?: () => void): Promise<DataBack> {
  if (!step.applied) return { ok: true, how: "none", note: NO_MIGRATION };
  const drain = step.proof.drain;
  if ((!!drain !== !!p.target.database?.drain) || (drain && (!db.drain || !p.targetCurrent?.())))
    return { ok: false, how: "none", blocked_before_write: true, note: DRAIN_HOLD };
  if (drain) {
    // Never fall back to replacing a guarded database with an older snapshot.
    // The writer lock covers both comparisons and the entire reversal.
    const after = step.proof.after, catalog = step.proof.catalog?.after;
    const fence = step.proof.drain_fence_sha256;
    const legacyFence = fence === undefined || fence === digest(fenceFor(db, p, true));
    if (!after || !catalog || !step.proof.proven || !localRetirement(db, p, step.database, step.migrations) ||
        (!legacyFence && fence !== digest(fenceFor(db, p))) || migrationsSha(step.migrations) !== step.proof.sha256)
      return { ok: false, how: "none", blocked_before_write: true, note: DRAIN_HOLD };
    let entered = false;
    // The adapter reopens the reader under its writer lock. Hold this same
    // decision through the transaction, including the last pre-commit check.
    const guarded: DatabasePlace = { ...p,
      targetCurrent: () => p.targetCurrent?.() === true && (!check || !check()),
      beforeForwardWrite() {
        if (!guarded.targetCurrent!()) throw new DatabaseRunFailure("aborted", DRAIN_HOLD);
        entered = true;
      } };
    intent?.();
    try {
      const ok = await db.drain!.reverse(guarded, step.database, step.migrations[0]!.down, drain, { data: after, catalog, legacyFence });
      if (ok && entered) return { ok: true, how: "reversal", note: "The previous reader and database matched under the rehearsal write lock." };
      if (!ok) return { ok: false, how: "none", ...(!entered ? { blocked_before_write: true as const } : {}),
        note: "The rehearsal file, authority, data or reader could not be confirmed. Review before reversal." };
    } catch {
      // A failed commit response cannot be treated as a transactional veto.
    }
    return { ok: false, how: "none", write_unconfirmed: true, note: "The guarded reversal could not be confirmed. Do not retry the write." };
  }
  let before: DatabaseFacts, had: DatabaseFacts, untouched: boolean, copy: string;
  // Nothing is written yet. A database that cannot be read, such as one a stopped restore left gone, is a hold a person can read.
  try {
    before = await db.facts(p, step.snapshot);
    if (digest(before) !== step.proof.before || (db.catalog && await db.catalog(p, step.snapshot) !== step.proof.catalog?.before))
      return { ok: false, how: "none", note: "The snapshot differs from the signed proof or lacks its catalog. No data reversal ran." };
    if (db.catalog && await db.catalog(p, step.database) !== step.proof.catalog?.after)
      return { ok: false, how: "none", note: "The database catalog differs from the signed proof. No data reversal ran." };
    had = await db.facts(p, step.database);
    untouched = step.proof.after !== undefined && digest(had) === step.proof.after;
    copy = untouched ? "" : `; the data as it was before this rollback is kept as ${await db.snapshot(p, step.database)}`;
  } catch (error) {
    return { ok: false, how: "none", note: why(error) };
  }
  const catalogRestored = async (): Promise<boolean> => !db.catalog || step.proof.catalog?.before === await db.catalog(p, step.database);
  intent?.();
  // From here a write may have landed. An error leaves its outcome unknown, so it is recorded and never thrown for a caller to try again.
  try {
  const failed = step.proof.proven ? await runAll(db, p, step.database, backward(step.migrations), check ? { check } : undefined) : null;
  // A refused reversal cannot grant permission to overwrite the database from the snapshot.
  if (failed?.aborted && check) return { ok: false, how: "none", note: failed.note,
    ...(failed.ran === 0 ? { blocked_before_write: true as const } : {}) };
  if (!step.proof.proven) return { ok: false, how: "none", note: "The reversal was never proven." };
  if (failed && !failed.aborted) return { ok: false, how: "none", write_unconfirmed: true,
    note: `${failed.note}. The reversal outcome is unconfirmed. Review the database before any further changes${copy}` };
  if (!failed) {
    const now = await db.facts(p, step.database);
    if (!otherColumns(before, now).length && await catalogRestored()) {
      const gone = untouched ? [] : goneRows(had, now);
      const said = digest(before) === digest(now) ? "the migration reversal matched the recorded tables from before deployment" : "the migration reversal finished without a drop in row counts. Verify later writes";
      return { ok: true, how: "reversal", note: `${gone.length ? `the reversal ran, and took ${gone.join(" and ")} with it` : said}${copy}` };
    }
  }
  const reason = failed?.note ?? "the reversal left a different schema";
  if (!untouched) return { ok: false, how: "none", note: `${reason}. The snapshot from before the deploy, ${step.snapshot}, was not put back, because that would lose what was written since${copy}` };
  // A failed reversal may have run for minutes. Its first read cannot authorize replacing changes observed since then.
  if (digest(await db.facts(p, step.snapshot)) !== step.proof.before ||
      (db.catalog && (await db.catalog(p, step.snapshot) !== step.proof.catalog?.before || await db.catalog(p, step.database) !== step.proof.catalog?.after)) ||
      digest(await db.facts(p, step.database)) !== step.proof.after)
    return { ok: false, how: "none", note: `${reason}. The snapshot or database changed during rollback. Review them before recovery.` };
  const refusal = check?.();
  if (refusal) return { ok: false, how: "none", note: refusal };
  let lost = "";
  try {
    await db.restore(check ? { ...p, beforeForwardWrite() {
      const why = check();
      if (why) throw new DatabaseRunFailure("aborted", why);
    } } : p, step.database, step.snapshot);
  } catch (error) {
    if (error instanceof DatabaseRunFailure && error.outcome === "aborted") return { ok: false, how: "none", note: `${reason}. ${why(error)}` };
    lost = ` The restore did not confirm (${why(error)}).`;
  }
  // Reconcile by reading back, whether or not the restore answered.
  const same = digest(await db.facts(p, step.database)) === digest(before) && await catalogRestored();
  if (!same && lost) return { ok: false, how: "none", write_unconfirmed: true,
    note: `${reason}.${lost} Do not retry the write. Review the database and snapshot ${step.snapshot}.` };
  return { ok: same, how: "snapshot", note: same ? `${reason}. The snapshot was restored and matched the recorded checks` : `${reason}. Loki could not verify the database after attempting to restore the snapshot. Check it before resuming` };
  } catch (error) {
    return { ok: false, how: "none", write_unconfirmed: true,
      note: `The reversal outcome is unconfirmed (${why(error)}). Do not retry the write. Review the database and snapshot ${step.snapshot}${copy}` };
  }
}
