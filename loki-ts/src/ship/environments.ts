// Moving one build through preview, staging and production (#1006), and taking it back (#1010). New file: deploy.ts runs one provider command; nothing
// knew what was where. Every move is a line in the ship record (ledger.ts) and a signed statement `loki verify` checks.
//   preview     any build; one with no VERIFIED receipt is labelled a preview of an unproven build
//   staging     the build must be live and healthy on preview
//   production  VERIFIED, live and healthy on staging, a yes for this target and build from a named person, every hold answered
// In each of them: the target is on the allow list, and a schema change is proven with its reversal on a copy of the data first.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../engine10/events.ts";
import { labelWords } from "../engine10/output.ts";
import { currentLabel, type Obj } from "../engine10/types.ts";
import { copyTree, ensureSub, withGate } from "../util/repo_record.ts";
import { DEFECT_OPEN_LEAD, NO_RECORD, readVerdict } from "../util/label_gate.ts";
import { safeGit } from "../util/safe_git.ts";
import { checkAfter, decideAfter, healthUrl, judgeDir, linesDir, liveUrl, probeHealth, proofAtCommit, proofAtReceipt, watchErrors, type AfterDecision, type AfterDeploy } from "./after_deploy.ts";
import { changeOf, type Change } from "./change.ts";
import { databaseProvider } from "./database.ts";
import type { DeployOpts } from "./deploy.ts";
import { adapterRefusal, DEPLOY_ADAPTERS } from "./adapters/index.ts";
import { runsDir } from "./gate.ts";
import { holdsOf, holdStates, moreHolds, waitingFor, type HoldState } from "./holds.ts";
import { actOf, alive, appendShip, isMove, newShipId, nowOf, readShip, settled, shipFile, shipRecordDir, standings, writeStatement, type Environment, type ActIds, type Now, type ReadLine, type Standing } from "./ledger.ts";
import { sendShip } from "../trace/send.ts";
import { applyMigrations, migrationsOf, migrationsSha, readAt, reverseData, type DataBack, type DataStep, type MigrationPlan, type MigrationProof } from "./migrations.ts";
import type { DatabasePlace, DeployProvider, DeployResult } from "./providers.ts";
import { secretsFor, stepSecrets } from "./secrets.ts";
import { policyRefusal, productionPolicy, type ProductionPolicy, type TargetSpec } from "./targets.ts";

const PROVIDERS: Record<string, DeployProvider> = DEPLOY_ADAPTERS; // a target whose provider is not here is refused before anything moves (adapterRefusal)
export const UNPROVEN = "preview of an unproven build";

const standing = (lines: readonly ReadLine[], target: string, environment: Environment): Standing | null => standings(lines).find((s) => s.target === target && s.environment === environment) ?? null;
/** The record as it counts for a target the way it is set up now. A rehearsal left nothing in a real place, so once a target has a real provider its
 *  rehearsals open no gate, are no base for a change and are nothing to go back to. The same for a database another provider made. */
export const linesFor = (lines: readonly ReadLine[], target: TargetSpec): ReadLine[] => lines.filter((l) => {
  if (l.target !== target.name) return true;
  if (l.kind === "database") return l.data["provider"] === target.database?.provider;
  return !isMove(l) || (l.data["rehearsal"] === true) === (PROVIDERS[target.provider]?.rehearsal === true);
});

/** One build that is, or was, in an environment, with the deploys that put it there. */
interface Layer { commit: string; url: string | null; live: boolean; deploys: ReadLine[] }
/** What an environment is made of, oldest first: each deploy goes on top, and a rollback takes off everything above the build it went back to, so a build
 *  that was taken back is never what a later rollback goes to. A deploy whose data could not be taken back stays with the build under it. */
function layersOf(lines: readonly ReadLine[], target: string, environment: Environment): Layer[] {
  const layers: Layer[] = [];
  const lay = (n: Now, l: ReadLine): void => {
    const top = layers.at(-1);
    if (top?.commit === n.commit) {
      top!.live ||= n.state === "live";
      top!.deploys.push(l);
    } else layers.push({ commit: n.commit!, url: n.url, live: n.state === "live", deploys: [l] });
  };
  for (const l of settled(lines).filter((x) => isMove(x) && x.target === target && x.environment === environment)) {
    const n = nowOf(l);
    const back = l.data["rolled_back"] as { to?: string | null; data?: DataBack } | null | undefined;
    const gone = (l.data["data_back"] as DataLater | undefined)?.ids ?? []; // their data went back when the rollback was accepted
    if (gone.length) for (const x of layers) x.deploys = x.deploys.filter((d) => !gone.includes(d.id));
    if (!n?.commit || l.data["end"] === "failed") continue;
    if (!back?.to) {
      if (l.kind !== "rollback") lay(n, l);
      continue;
    }
    const to = layers.findLastIndex((x) => x.commit === back.to);
    const off = to < 0 ? [] : layers.splice(to + 1);
    if (back.data?.ok === false) layers.at(-1)?.deploys.push(...off.flatMap((x) => x.deploys), ...(l.kind === "deploy" ? [l] : []));
  }
  return layers;
}
/** The newest build that was live under the current one, and the deploys that came after it, newest first: what goes back when it comes back. */
function earlier(lines: readonly ReadLine[], target: string, environment: Environment, current: string): { to: Layer | null; since: ReadLine[] } {
  const layers = layersOf(lines, target, environment);
  const at = layers.findLastIndex((x) => x.live && x.commit !== current);
  return { to: layers[at] ?? null, since: layers.slice(at + 1).flatMap((x) => x.deploys).reverse() };
}
/** The build a rollback of an environment would go back to; null when there is nothing there or nothing under it. */
export function goesBackTo(lines: readonly ReadLine[], target: TargetSpec, environment: Environment): string | null {
  const own = linesFor(lines, target), here = standing(own, target.name, environment);
  return here?.commit ? earlier(own, target.name, environment, here.commit).to?.commit ?? null : null;
}
/** What became of data that waited: `ids`, the deploys whose data went back; `tried`, every one that was asked. It is in the line of the acceptance. */
interface DataLater extends DataBack { ids: string[]; tried: string[] }
/** The deploys whose data still has to go back because their rollback has not been accepted, newest first. One that was tried does not wait any more. */
function dataWaits(lines: readonly ReadLine[], target: string, environment: Environment): string[] {
  let waits: string[] = [];
  for (const l of settled(lines).filter((x) => isMove(x) && x.target === target && x.environment === environment)) {
    const back = l.data["rolled_back"] as { to?: string | null; data?: DataBack } | null | undefined;
    if (back?.to) waits = back.data?.waits ?? [];
    const later = l.data["data_back"] as DataLater | undefined;
    if (later) waits = waits.filter((x) => !later.tried.includes(x));
  }
  return waits;
}

// ---------- the receipt ----------

export interface BuildReceipt { run_id: string; sha256: string; asked: string; folder: string }
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PROVEN: readonly unknown[] = ["VERIFIED", "ALREADY_SATISFIED"];

/** The VERIFIED receipt of a build: a run sealed exactly this commit, or a commit with exactly these files, and its signature holds here. */
/** Where the receipts of a repository are: its own runs folder, LOKI_DIR when set (a cut-over deploys a checkout whose receipts are elsewhere), and the copies kept with its ship record. */
const receiptRoots = (repoDir: string, recordDir: string): string[] => [...new Set([runsDir(repoDir), join(repoDir, ".loki", "runs"), join(recordDir, "runs")])];
/** The ids and the trace a line about this build carries (ledger.ts actOf); null: the line is about no build. A build that was put somewhere before keeps what it
 *  belonged to then: a yes, an acceptance and a take-back stand beside the deploy they are about. */
export function actAt(p: Place, commit: string | null): ReturnType<typeof actOf> {
  const known = commit && !p.act ? p.lines.findLast((l) => l.trusted && l.kind === "deploy" && l.commit === commit && typeof l.data["trace_id"] === "string") : undefined;
  if (known) return { ids: known.data["ids"] as ActIds, trace_id: String(known.data["trace_id"]) };
  let tree = "";
  if (commit) { try { tree = safeGit(p.repoDir, ["rev-parse", `${commit}^{tree}`]).trim(); } catch { /* a commit this checkout does not have */ } }
  return actOf(receiptRoots(p.repoDir, p.recordDir), commit ? { commit, tree } : null, p.env, p.act);
}
export async function verifiedReceipt(repoDir: string, recordDir: string, commit: string): Promise<BuildReceipt | { why: string; older?: boolean }> {
  const tree = safeGit(repoDir, ["rev-parse", `${commit}^{tree}`]).trim();
  let older = false;
  let why = `no Loki run sealed ${commit.slice(0, 12)} or the same files`;
  for (const root of receiptRoots(repoDir, recordDir)) {
    let ids: string[] = [];
    try {
      ids = readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const id of ids) {
      const path = join(root, id, "receipt.json");
      let r: Obj;
      try {
        r = JSON.parse(readFileSync(path, "utf8")) as Obj;
      } catch {
        continue;
      }
      if (r["head_sha"] !== commit && r["tree"] !== tree) continue;
      const read = readVerdict(r); // the one rule for a stored word: a finding still open lowers a stored VERIFIED
      if (!PROVEN.includes(read.verdict)) {
        why = read.why !== null && read.why.startsWith(DEFECT_OPEN_LEAD) ? `run ${id} is not VERIFIED now: ${read.why.replace(/\bDEFECT\b/g, "fault")}`
          : read.why === NO_RECORD ? `run ${id} was sealed VERIFIED by an older version of Loki, and its record cannot show the check that proves it, so it does not count as VERIFIED now`
          : read.why !== null ? `run ${id} was sealed VERIFIED and does not count as VERIFIED now: ${read.why}`
          : `run ${id} ended ${labelWords(currentLabel(read.verdict))}, not VERIFIED`;
        older = read.why === NO_RECORD;
        continue;
      }
      const v = await (await import("../engine10/verify_cmd.ts")).verifyReceipt(path);
      if (v.verdict === "VERIFIED" && v.receiptSha256) {
        const intake = readEvents(join(root, id, "events.jsonl")).findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data;
        return { run_id: id, sha256: v.receiptSha256, folder: join(root, id), asked: [intake?.["title"], intake?.["task"]].filter((x) => typeof x === "string").join("\n") };
      }
      why = `the receipt of run ${id} does not check out here (${v.reasons[0] ?? v.verdict})`;
      older = false;
    }
  }
  return { why, older };
}

/** The first commit of `head` that no VERIFIED run of Loki covers and `base` does not hold, as a sentence; null when every one is covered. A receipt covers only what lies
 *  between the commit it was measured from and the one it sealed: a run on top of somebody else's commit says nothing about that commit. So the receipts are followed
 *  down, each to the commit it was measured from, until that one is in the base. A plain merge of the base into the branch adds nothing of its own and is passed. */
export async function uncovered(repoDir: string, recordDir: string, base: string, head: string): Promise<string | null> {
  const git = (args: string[]): string => safeGit(repoDir, args);
  const under = (small: string, big: string): boolean => { try { git(["merge-base", "--is-ancestor", small, big]); return true; } catch { return false; } };
  const all = receiptRoots(repoDir, recordDir).flatMap((root) => {
    let ids: string[] = [];
    try { ids = readdirSync(root); } catch { /* no runs kept there */ }
    return ids.flatMap((id) => {
      const path = join(root, id, "receipt.json");
      try {
        const r = JSON.parse(readFileSync(path, "utf8")) as Obj;
        return FULL_SHA.test(String(r["base_sha"])) ? [{ path, r, from: String(r["base_sha"]) }] : [];
      } catch { return []; }
    });
  });
  const { verifyReceipt } = await import("../engine10/verify_cmd.ts");
  const { targetOnly } = await import("../util/pr_lessons.ts");
  const intact = async (path: string): Promise<boolean> => { const v = await verifyReceipt(path); return v.verdict === "VERIFIED" && !!v.receiptSha256; };
  const seen = new Set<string>();
  let gap = head;
  const reaches = async (at: string): Promise<boolean> => {
    if (under(at, base)) return true;
    if (seen.has(at)) return false;
    seen.add(at);
    gap = at;
    const tree = git(["rev-parse", `${at}^{tree}`]).trim();
    const parents = git(["rev-list", "--parents", "-n", "1", at]).trim().split(" ").slice(1);
    for (const { path, r, from } of all) {
      if (from === at || !(r["head_sha"] === at || (at === head && r["tree"] === tree)) || !under(from, at)) continue;
      const brought = parents.length === 2 && r["head_sha"] === at && from === parents[0] && under(parents[1]!, base) && targetOnly(r, git, from, at, parents[1]!)?.length === 0;
      if ((readVerdict(r).verdict === "VERIFIED" || brought) && (await intact(path)) && (await reaches(from))) return true;
    }
    return false;
  };
  if (await reaches(head)) return null;
  const by = git(["log", "-1", "--format=%an", gap]).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80);
  return `commit ${gap.slice(0, 12)} by ${by || "an unnamed author"} is in this change, and no VERIFIED run of Loki covers it`;
}

// ---------- the gate ----------

export interface Place { repoDir: string; recordDir: string; policy: ProductionPolicy; lines: ReadLine[]; env: NodeJS.ProcessEnv; now: () => Date; tell: (line: string) => void /* what is happening now, for a person who waits */; act?: Partial<ActIds> & { trace_id?: string | null } /* what the move belongs to, when the caller knows: a change across repositories names its goal */ }
export function placeOf(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): Place {
  const recordDir = shipRecordDir(repoDir, env);
  return { repoDir, recordDir, policy: productionPolicy(repoDir), lines: readShip(recordDir), env, now, tell: () => undefined };
}

export const databaseLine = (lines: readonly ReadLine[], target: string, environment: Environment): ReadLine | null =>
  lines.findLast((l) => l.trusted && l.kind === "database" && l.target === target && l.environment === environment) ?? null;
/** What a yes was said to, kept in its line: a yes to a rehearsal, to another provider under the same name, or to commands
 *  that were changed since (the digest of the target's own block), is not a yes to this target. */
export const yesTo = (t: TargetSpec): Obj => ({ provider: t.provider, database: t.database?.provider ?? null, setup: createHash("sha256").update(JSON.stringify([(t as unknown as Obj)[t.provider] ?? null, t.secrets_from ?? null])).digest("hex") });
/** The yes that counts now: to this target as it is set up, for this build (null: for the target itself, so its database), and not from before the build
 *  was taken back: going there again is a new decision. */
export function yesLine(lines: readonly ReadLine[], target: TargetSpec, environment: Environment, commit: string | null): ReadLine | null {
  const here = (l: ReadLine): boolean => l.trusted && l.target === target.name && l.environment === environment && l.commit === commit;
  const same = (l: ReadLine, k: string): boolean => l.data[k] === undefined || l.data[k] === yesTo(target)[k];
  const at = lines.findLastIndex((l) => l.kind === "yes" && here(l) && l.by !== null && same(l, "provider") && (commit !== null ? same(l, "setup") : same(l, "database")));
  const takenBack = commit !== null && lines.slice(at + 1).some((l) => here(l) && !!(l.data["rolled_back"] as { to?: string | null } | null | undefined)?.to);
  return at < 0 || takenBack ? null : lines[at]!;
}
/** The build a change is measured from: what is there now. A move that was cut off before it touched the data counts for nothing here: read as the
 *  base, its own schema change would never be made and its holds never asked. */
export const baseOf = (lines: readonly ReadLine[], target: string, environment: Environment): string | null =>
  standing(lines.filter((l) => l.kind !== "deploy" || l.data["end"] !== "started" || !!l.data["data"]), target, environment)?.commit ?? null;

export interface Prepared {
  target: TargetSpec | null;
  change: Change | null;
  plan: MigrationPlan;
  receipt: BuildReceipt | null;
  holds: HoldState[];
  yes: ReadLine | null;
  refused: string[];
  /** the step a person can take now for the first thing that is missing: put this build in that environment first, or say yes to it */ next: "preview" | "staging" | "yes" | null;
}
const NEEDS: Record<Environment, Environment | null> = { preview: null, staging: "preview", production: "staging" };

/** Everything a move needs, and one sentence for each thing that is missing. A production move also asks a model for holds the rules did not see; a plan (judge false) does not. */
export async function prepare(p: Place, a: { target: string; environment: Environment; commit: string }, o: { judge?: boolean } = {}): Promise<Prepared> {
  const target = p.policy.targets.find((t) => t.name === a.target) ?? null;
  const lines = target ? linesFor(p.lines, target) : p.lines;
  const got: Prepared = { target, change: null, plan: { migrations: [], problems: [] }, receipt: null, holds: [], yes: null, refused: [], next: null };
  const no = (why: string): void => void got.refused.push(why);
  const refusal = policyRefusal(p.repoDir, a, p.env);
  if (refusal) no(refusal);
  const unusable = target ? adapterRefusal("deploy", target.provider, p.env) : null;
  if (unusable) no(unusable);
  if (!target) {
    if (!refusal) no(`no target ${a.target} is set up: list it under production.targets in .loki/policies.json`);
    return got;
  }
  const receipt = await verifiedReceipt(p.repoDir, p.recordDir, a.commit);
  if ("why" in receipt) {
    if (a.environment === "production") no(`production needs a VERIFIED build: ${receipt.why}${receipt.older ? `. Nothing seals the same commit again: make the next change with loki start, and deploy the build that it seals VERIFIED` : ""}`);
  } else got.receipt = receipt;
  const before = NEEDS[a.environment];
  if (before) {
    const there = standing(lines, target.name, before);
    if (!target.environments.includes(before)) no(`${a.environment} comes after ${before}, and target ${target.name} has no ${before} environment`);
    else if (there?.commit !== a.commit) {
      got.next = before === "production" ? null : before;
      no(`this build is not on ${before} yet: loki deploy to ${before} --target ${target.name} --commit ${a.commit.slice(0, 12)}`);
    }
    else if (there.state !== "live" || !there.healthy) no(`this build is on ${before} but ${there.state === "live" ? "nobody saw it answer there" : `it is ${there.state === "held" ? "held" : "in an unknown state"} there`}`);
  }
  if (dataWaits(lines, target.name, a.environment).length) no(`the last rollback of ${a.environment} still has data to take back: when the earlier build runs there, ${acceptCommand(target.name, a.environment)}`);
  got.change = changeOf(p.repoDir, baseOf(lines, target.name, a.environment), a.commit);
  got.plan = migrationsOf(got.change, readAt(p.repoDir, a.commit));
  for (const x of got.plan.problems) no(x);
  if (got.plan.migrations.length && !target.database) no(`this build changes the database schema (${got.plan.migrations[0]!.name}) and target ${target.name} names no database, so the change cannot be proven`);
  else if (got.plan.migrations.length && !databaseProvider(target)) no(adapterRefusal("database", target.database!.provider, p.env)!);
  else if (got.plan.migrations.length && adapterRefusal("database", target.database!.provider, p.env)) no(adapterRefusal("database", target.database!.provider, p.env)!);
  else if (got.plan.migrations.length && !databaseLine(lines, target.name, a.environment)) no(`this build changes the database schema and ${a.environment} has no database yet: loki deploy database create --target ${target.name} --environment ${a.environment}`);
  if (a.environment !== "production") return got;
  got.yes = yesLine(p.lines, target, "production", a.commit);
  const saidBefore = p.lines.some((l) => l.trusted && l.kind === "yes" && l.target === target.name && l.environment === "production" && l.commit === a.commit);
  if (!got.yes && !got.refused.length) got.next = "yes";
  if (!got.yes) no(`production needs a yes for ${target.name} and this build from a named person${saidBefore ? " (the one there is was said before the build was taken back or the target was changed, or to another provider)" : ""}: loki deploy yes --target ${target.name} --environment production --commit ${a.commit.slice(0, 12)} --by "<name>"`);
  const asked = got.receipt?.asked ?? "";
  const found = holdsOf(got.change, asked);
  const more = got.refused.length || o.judge === false ? [] : await moreHolds({ runDir: judgeDir(p.recordDir, a.commit.slice(0, 12)), repoDir: p.repoDir }, got.change, asked, found, p.env);
  got.holds = holdStates([...found, ...more], a.commit, p.policy, p.lines);
  for (const w of waitingFor(got.holds, a.commit, p.policy)) no(w);
  return got;
}

// ---------- the move ----------

/** A move of the same environment that is running now on this machine, or null. */
export const running = (lines: readonly ReadLine[], target: string, environment: Environment): ReadLine | null =>
  settled(lines).findLast((l) => l.trusted && l.data["end"] === "started" && l.target === target && l.environment === environment && l.data["pid"] !== process.pid && alive(l.data["pid"])) ?? null;

export type MoveEnd = "accepted" | "held" | "rolled back" | "failed";
export interface MoveResult { ok: boolean; refused: string[]; id: string | null; end: MoveEnd | null; statement: string | null; say: string[]; exit?: number /* how the provider command ended, when one ran */; unsure?: true /* it failed and the new build may still arrive: nobody knows what is there */ }
const refusedMove = (refused: string[]): MoveResult => ({ ok: false, refused, id: null, end: null, statement: null, say: [] });

/** The part of a data step that is kept: no SQL and no value, only names, digests, counts and what happened. */
type KeptStep = Omit<DataStep, "migrations">;
const kept = ({ migrations: _sql, ...s }: DataStep): KeptStep => s;

const dbPlace = (p: Place, target: TargetSpec, environment: Environment): DatabasePlace => ({ recordDir: p.recordDir, target, environment, secrets: stepSecrets({ recordDir: p.recordDir, target: target.name, environment }, target, "migrations", p.env, p.now()) });
const stamp = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, "Z");

export interface TakenBack { ok: boolean; commit: string | null; code: DeployResult; data: DataBack; health: AfterDeploy["health"] | null }
const NO_DATA: DataBack = { ok: true, how: "none", note: "the deploy changed no data" };

/** Puts the earlier version back, then the data: the old code first, so new code never runs on an old schema. When the code cannot go back the data
 *  stays as it is, because the code that is still there needs it. The same when nobody sees the earlier version run (unseen): that data waits for the person
 *  who accepts the rollback. `arrived`: the build that is taken back was put there; the data of one that never was is needed by nothing. */
async function takeBack(p: Place, target: TargetSpec, environment: Environment, id: string, bad: { commit: string; step: DataStep | null; arrived: boolean }): Promise<TakenBack> {
  const { to, since } = earlier(p.lines, target.name, environment, bad.commit);
  // every schema change since that build, newest first: a build can go back over one that was held, or over an earlier deploy of itself
  const all = [{ id, step: bad.step }, ...since.map((l) => ({ id: l.id, step: stepOf(p, l) }))].filter((s): s is { id: string; step: DataStep } => s.step?.applied === true);
  const steps = all.map((s) => s.step);
  const noWay = (note: string): TakenBack => ({ ok: false, commit: null, code: { ok: false, ref: null, url: null, note }, data: steps.length ? { ok: false, how: "none", note: "the data was left as it is, because the new code may still be there" } : NO_DATA, health: null });
  if (!to?.commit) return noWay(`there is no earlier healthy version of ${target.name} in ${environment} to go back to`);
  let secrets: Record<string, string>;
  try {
    secrets = stepSecrets({ recordDir: p.recordDir, target: target.name, environment }, target, "deploy", p.env, p.now());
  } catch (e) {
    return noWay((e as Error).message);
  }
  const code = await PROVIDERS[target.provider]!.rollback({ id, repoDir: p.repoDir, recordDir: p.recordDir, target, environment, commit: to.commit, secrets, env: p.env });
  if (!code.ok) return { ...noWay(code.note), code };
  if (code.unseen) { // what answers now may still be the build that was taken back, so it waits for a person
    const free = bad.arrived ? [] : all.filter((s) => s.id === id), waits = all.filter((s) => !free.includes(s)).map((s) => s.id);
    const done = free.length ? await reverseAll(p, target, environment, free.map((s) => s.step)) : NO_DATA;
    const data: DataBack = waits.length && done.ok ? { ok: false, how: done.how, note: `${free.length ? `${done.note}; for the builds before it ` : ""}the data was left as it is, because the build that was there may still run: it goes back when a person accepts this`, waits } : done;
    return { ok: false, commit: to.commit, code, data, health: null };
  }
  const data = steps.length ? await reverseAll(p, target, environment, steps) : NO_DATA;
  const health = await probeHealth(healthUrl(target, liveUrl(target, environment, code.url ?? to.url)), p.env);
  return { ok: data.ok && health.status !== "FAILED_HEALTH" && !code.unhealthy, commit: to.commit, code, data, health };
}

/** What the ship record keeps of a rollback. */
const backIn = (b: TakenBack): Obj => ({ ok: b.ok, to: b.commit, data: b.data, ...(b.code.unseen ? { unseen: true } : {}) });
/** Where the code of a rollback is now, in words. */
const wentBack = (b: TakenBack, where: string): string => (!b.commit ? b.code.note
  : b.code.unseen ? `the files of ${b.commit.slice(0, 12)} are in the repository again; Loki cannot see when they run, so ${where} is held until a person looked`
  : `${where} is back at ${b.commit.slice(0, 12)}${b.code.unhealthy ? ` and is not healthy: ${b.code.note}` : ""}`);

async function reverseAll(p: Place, target: TargetSpec, environment: Environment, steps: readonly DataStep[]): Promise<DataBack> {
  const done: DataBack[] = [];
  for (const s of steps) {
    done.push(await reverseData(databaseProvider(target)!, dbPlace(p, target, environment), s));
    if (!done.at(-1)!.ok) break;
  }
  return { ok: done.every((d) => d.ok), how: done.at(-1)!.how === "none" ? "none" : done.some((d) => d.how === "snapshot") ? "snapshot" : "reversal", note: done.map((d) => d.note).join("; then the one before it: ") };
}

const after = (b: TakenBack, bad: string): Now => (b.commit === null ? { commit: bad, state: "held", healthy: false, url: null } : { commit: b.commit, state: b.ok ? "live" : "held", healthy: b.health?.status === "healthy", url: b.health?.url ?? null });

/** Puts one build in one environment: gate, data, deploy, checks, decision, and back again when the decision says so. */
export async function moveTo(asked: Place, a: { target: string; environment: Environment; commit: string; options?: DeployOpts; /** who asked for it, kept in the record */ by?: string | null }): Promise<MoveResult> {
  const busy = running(asked.lines, a.target, a.environment);
  if (busy) return refusedMove([`${busy.id} is moving a build to ${a.environment} of ${a.target} now`]);
  const got = await prepare(asked, a);
  if (got.refused.length || !got.target) return refusedMove(got.refused);
  const { target, receipt } = got;
  const p: Place = { ...asked, lines: linesFor(asked.lines, target) };
  const provider = PROVIDERS[target.provider]!;
  const id = newShipId(p.now());
  const started = stamp(p.now());
  const place = { recordDir: p.recordDir, target: target.name, environment: a.environment }, act = actAt(p, a.commit);
  const was = standing(p.lines, target.name, a.environment);
  const say: string[] = [];
  const checksSecrets = secretsFor(place, "checks", p.env, p.now());
  let deploySecrets: Record<string, string>;
  try { // read before anything is written: a Secret that cannot be read refuses the move, it never leaves a started line behind
    deploySecrets = stepSecrets(place, target, "deploy", p.env, p.now());
    if (got.plan.migrations.length) dbPlace(p, target, a.environment);
  } catch (e) {
    return refusedMove([(e as Error).message]);
  }
  const errors = await watchErrors(target.errors, checksSecrets);
  let step: DataStep | null = null;
  let deployed: DeployResult = { ok: false, ref: null, url: null, note: "not started: the data step did not pass" };
  let checks: AfterDeploy | null = null;
  let decision: AfterDecision | null = null;
  let back: TakenBack | null = null;
  let now: Now = was ? { commit: was.commit, state: was.state, healthy: was.healthy, url: was.url } : { commit: null, state: "unknown", healthy: false, url: null };
  let end: MoveEnd = "failed";
  // written before anything changes, and again once the data did: a move that is cut off leaves a line that says so, never a gap
  const begun = (): void => void appendShip(p.recordDir, { id, kind: "deploy", at: stamp(p.now()), target: target.name, environment: a.environment, commit: a.commit, by: got.yes?.by ?? null, data: { ...act, ...(a.by ? { asked_by: a.by } : {}), end: "started", pid: process.pid, now: { commit: a.commit, state: "unknown", healthy: false, url: null }, verified: receipt !== null, rehearsal: provider.rehearsal, provider: provider.name, data: step ? kept(step) : null } });
  const overtaken = withGate(`${shipFile(p.recordDir)}.gate`, () => { // read again: preparing can take minutes
    const other = running(readShip(p.recordDir), a.target, a.environment);
    if (!other) begun();
    return other;
  });
  if (overtaken) return refusedMove([`${overtaken.id} is moving a build to ${a.environment} of ${a.target} now`]);

  if (got.plan.migrations.length) {
    p.tell(`trying ${got.plan.migrations.length} schema change(s) and their reversal on a copy of the data`);
    step = await applyMigrations(databaseProvider(target)!, dbPlace(p, target, a.environment), String(databaseLine(p.lines, target.name, a.environment)!.data["id"]), got.plan.migrations);
    say.push(`data: ${step.note}`);
    if (step.applied) begun();
  }
  if (step?.left) { // the old build runs on a schema that is half changed
    now = { ...now, state: "held", healthy: false };
    end = "held";
  } else if (!step || step.applied) {
    p.tell(`${provider.name}: putting ${a.commit.slice(0, 12)} in ${a.environment}`);
    deployed = await provider.deploy({ id, repoDir: p.repoDir, recordDir: p.recordDir, target, environment: a.environment, commit: a.commit, secrets: deploySecrets, env: p.env, ...(a.options ? { options: a.options } : {}) });
    say.push(deployed.note);
    if (deployed.ok) {
      const live = liveUrl(target, a.environment, deployed.url);
      p.tell(`checking ${live ?? "nothing: no address is set"}${target.errors ? `, then watching errors for ${target.errors.window_s ?? 300} seconds` : ""}`);
      const proof = receipt ? proofAtReceipt(join(receipt.folder, "receipt.json")) : proofAtCommit(p.repoDir, a.commit, p.env);
      checks = await checkAfter({ repoDir: p.repoDir, target, live, proof, logs: linesDir(p.recordDir, id), secrets: checksSecrets, errors, env: p.env });
      decision = await decideAfter({ runDir: judgeDir(p.recordDir, id), repoDir: p.repoDir }, checks, p.env);
      if (deployed.unhealthy && decision.action === "accept") decision = { action: "hold", reason: deployed.note, by: "rule" }; // measured by the provider's own check
      if (deployed.unseen && decision.action !== "hold") decision = { action: "hold", reason: "Loki cannot see when this build runs, so what answers now may be the one before it: look, then accept it or take it back", by: "rule" };
      say.push(`${decision.action === "accept" ? "accepted" : decision.action === "hold" ? "held for you" : earlier(p.lines, target.name, a.environment, a.commit).to ? "taking it back" : "this build should not stay"}: ${decision.reason}`);
      now = { commit: a.commit, state: decision.action === "accept" ? "live" : "held", healthy: checks.health.status === "healthy" && !deployed.unseen, url: live };
      end = decision.action === "accept" ? "accepted" : "held";
    }
    if (!deployed.ok && deployed.unsure && step?.applied) { // going back now could put the old schema under a build that still arrives
      say.push("the data was left as it is, because the new build may still arrive");
      now = { commit: a.commit, state: "unknown", healthy: false, url: null };
      end = "held";
    } else if (decision?.action === "roll_back" || (!deployed.ok && step?.applied)) {
      back = await takeBack(p, target, a.environment, id, { commit: a.commit, step, arrived: deployed.ok });
      say.push(`${wentBack(back, `${a.environment} of ${target.name}`)}; data: ${back.data.note}`);
      now = after(back, a.commit);
      end = back.ok ? "rolled back" : "held";
    } else if (!deployed.ok) now = { ...now, state: "unknown", healthy: false };
  }

  const unproven = !receipt;
  if (receipt) copyTree(receipt.folder, join(ensureSub(p.recordDir, "runs"), receipt.run_id)); // so the statement and the receipt it cites stay together
  const finished = stamp(p.now());
  const statement = writeStatement(p.recordDir, id, {
    kind: "deploy", id, receipt_sha256: receipt?.sha256 ?? "", authorizing_run_id: receipt?.run_id ?? "", head_sha: a.commit, anchor_sha: a.commit, tree_sha: safeGit(p.repoDir, ["rev-parse", `${a.commit}^{tree}`]).trim(),
    target: target.name, destination: a.environment, provider: provider.name, rehearsal: provider.rehearsal, label: receipt ? "VERIFIED build" : a.environment === "preview" ? UNPROVEN : "unproven build",
    started_at: started, finished_at: finished, recorded_at: finished, command: `${provider.name} deploy`, exit_code: deployed.ok ? 0 : 1, provider_ref: deployed.ref, note: deployed.note, deployed_url: deployed.url ?? "",
    health_status: checks?.health.status ?? "unchecked", health_url: checks?.health.url ?? "", health_http_code: checks?.health.http ?? null, app_proof_lines: checks?.lines ?? null, read_only_checks: checks?.scripts ?? [], errors_after: checks?.errors ?? null,
    decision, data: step ? kept(step) : null, said_yes: got.yes ? { by: got.yes.by, at: got.yes.at } : null, holds: got.holds,
    rollback_attempted: back !== null, rollback_exit: back ? (back.ok ? 0 : 1) : null, post_rollback_health: back?.health?.status ?? "unchecked", rollback: back, end,
  });
  appendShip(p.recordDir, { id, kind: "deploy", at: finished, target: target.name, environment: a.environment, commit: a.commit, by: got.yes?.by ?? null, data: { ...act, ...(a.by ? { asked_by: a.by } : {}), end, now, verified: !unproven, rehearsal: provider.rehearsal, provider: provider.name, statement: `deploys/${id}.json`, checks, decision, data: step ? kept(step) : null, rolled_back: back ? backIn(back) : null } });
  await onItsChange(p, statement);
  if (unproven) say.unshift(a.environment === "preview" ? `this is a ${UNPROVEN}` : "this build is not proven");
  if (provider.rehearsal) say.unshift("rehearsal: nothing left this machine");
  if (now.state === "held" && now.commit) say.push(`it waits for a named person: ${acceptCommand(target.name, a.environment)}`);
  return { ok: end === "accepted", refused: [], id, end, statement, say, ...(deployed.exit === undefined ? {} : { exit: deployed.exit }), ...(end === "failed" && deployed.unsure ? { unsure: true as const } : {}) };
}

/** Puts the statement on its Change in the Hub when delivery recording is on (integrations/delivery.ts), and the act in its trace when traces are sent anywhere
 *  (trace/send.ts); it says nothing and stops nothing otherwise. */
async function onItsChange(p: Place, statement: string): Promise<void> {
  await sendShip([p.recordDir], p.env);
  const { recordPerformedDeploy } = await import("../integrations/delivery.ts");
  await recordPerformedDeploy(p.repoDir, statement, p.env);
}

/** The data step of an earlier deploy, with its SQL read again from the commit it shipped and checked against the proof. */
function stepOf(p: Place, l: ReadLine): DataStep | null {
  const s = l.data["data"] as KeptStep | null | undefined;
  if (!s || !s.applied || !l.commit) return null;
  const read = readAt(p.repoDir, l.commit);
  const files = s.proof.names.map((path) => ({ path, status: "added" as const, added: "", removed: "" }));
  const { migrations } = migrationsOf({ base: null, head: l.commit, files }, read);
  const same = migrationsSha(migrations) === s.proof.sha256;
  return { ...s, proof: { ...s.proof, proven: s.proof.proven && same }, migrations };
}

const acceptCommand = (target: string, environment: Environment): string => `loki deploy accept --target ${target} --environment ${environment} --by "<name>" --reason "<why>"`;
/** `loki deploy accept`: a named person takes the build that is held in an environment, with a reason. The app is asked once more whether it answers, and one that
 *  does not is not accepted. Data that waited for this yes (a rollback nobody could see) goes back first: the person says the earlier build is the one that runs.
 *  Nothing that was measured is changed: the deploy's own statement stays as it is, and this one names it. */
export async function acceptHeld(asked: Place, a: { target: string; environment: Environment; by: string; reason: string }): Promise<MoveResult> {
  const target = asked.policy.targets.find((t) => t.name === a.target);
  if (!target) return refusedMove([`no target ${a.target} is set up in .loki/policies.json`]);
  const unusable = adapterRefusal("deploy", target.provider, asked.env);
  if (unusable) return refusedMove([unusable]);
  const lines = linesFor(asked.lines, target);
  const cur = standing(lines, a.target, a.environment);
  if (!cur?.commit) return refusedMove([`nothing Loki put there is in ${a.environment} of ${a.target}`]);
  if (cur.state !== "held") return refusedMove([cur.state === "live" ? `build ${cur.commit.slice(0, 12)} in ${a.environment} of ${a.target} is not held` : `what is in ${a.environment} of ${a.target} is not known, so there is nothing to accept: deploy it again`]);
  const refusal = policyRefusal(asked.repoDir, { target: a.target, environment: a.environment, commit: cur.commit }, asked.env);
  if (refusal) return refusedMove([refusal]);
  const url = liveUrl(target, a.environment, cur.url);
  const waits = dataWaits(lines, a.target, a.environment);
  let health = waits.length ? null : await probeHealth(healthUrl(target, url), asked.env); // with data waiting the app may answer only once that is back
  if (health?.status === "FAILED_HEALTH") return refusedMove([`the app ${health.note} at ${health.url}, and a build that does not answer cannot be accepted: loki deploy rollback --target ${a.target} --environment ${a.environment}`]);
  const receipt = await verifiedReceipt(asked.repoDir, asked.recordDir, cur.commit);
  const deployed = settled(lines).findLast((l) => l.id === cur.deploy);
  const why = deployed?.data as { decision?: AfterDecision | null; rolled_back?: { data?: DataBack } | null; data?: { note?: string } | null } | undefined;
  const heldFor = why?.decision?.reason ?? why?.rolled_back?.data?.note ?? why?.data?.note ?? "no reason was recorded";
  const id = newShipId(asked.now());
  const at = stamp(asked.now());
  const provider = PROVIDERS[target.provider]!;
  const said = { accepts: cur.deploy, held_for: heldFor, reason: a.reason };
  // read again under the gate: the yes is to the build that was looked at, not to one that came meanwhile
  const changed = (): MoveResult | null => {
    const latest = linesFor(readShip(asked.recordDir), target);
    const there = standing(latest, a.target, a.environment);
    return running(latest, a.target, a.environment) || there?.deploy !== cur.deploy || there.state !== "held" ? refusedMove([`what is in ${a.environment} of ${a.target} changed while it was looked at: look at it again with loki deploy environments`]) : null;
  };
  const line = (end: string, state: "live" | "held", more: Obj): void => void appendShip(asked.recordDir, { id, kind: "accept", at: stamp(asked.now()), target: a.target, environment: a.environment, commit: cur.commit, by: a.by, data: { ...actAt(asked, cur.commit), end, now: { commit: cur.commit, state, healthy: health?.status === "healthy", url }, rehearsal: provider.rehearsal, provider: provider.name, ...more, ...said } });
  let dataBack: DataLater | null = null;
  if (waits.length) {
    const here = { ...asked, lines };
    let steps: { id: string; step: DataStep }[];
    try { // read before anything is written, as a deploy's is
      dbPlace(here, target, a.environment);
      steps = waits.flatMap((w) => { const l = settled(lines).findLast((x) => x.id === w), step = l ? stepOf(here, l) : null; return step?.applied ? [{ id: w, step }] : []; });
    } catch (e) {
      return refusedMove([(e as Error).message]);
    }
    const other = withGate(`${shipFile(asked.recordDir)}.gate`, () => {
      const why = changed();
      if (!why) line("started", "held", { pid: process.pid });
      return why;
    });
    if (other) return other;
    asked.tell("taking the data back");
    const ids: string[] = [];
    let got: DataBack = NO_DATA;
    const notes: string[] = [];
    for (const s of steps) {
      try { got = await reverseAll(here, target, a.environment, [s.step]); } catch (e) { got = { ok: false, how: "none", note: (e as Error).message.split("\n")[0]! }; }
      notes.push(got.note);
      if (!got.ok) break;
      ids.push(s.id);
    }
    dataBack = { ok: got.ok, how: got.how, note: notes.join("; then the one before it: ") || got.note, ids, tried: waits };
    health = await probeHealth(healthUrl(target, url), asked.env);
    if (!dataBack.ok || health.status === "FAILED_HEALTH") {
      const statement = writeStatement(asked.recordDir, id, {
        kind: "accept", id, receipt_sha256: "why" in receipt ? "" : receipt.sha256, authorizing_run_id: "why" in receipt ? "" : receipt.run_id, head_sha: cur.commit, anchor_sha: cur.commit, target: a.target, destination: a.environment, provider: provider.name, rehearsal: provider.rehearsal,
        started_at: at, finished_at: stamp(asked.now()), recorded_at: at, command: "a person accepted a held rollback and it stays held", exit_code: 1, health_status: health.status, health_url: health.url ?? "", health_http_code: health.http, asked_by: a.by, data_back: dataBack, ...said,
      });
      line("held", "held", { statement: `deploys/${id}.json`, data_back: dataBack });
      await sendShip([asked.recordDir], asked.env);
      return { ok: false, refused: [], id, end: "held", statement, say: [`data: ${dataBack.note}`, `health: ${health.note}`, dataBack.ok ? `the data is back and the app does not answer, so ${a.environment} of ${a.target} stays held: look at it, then accept it again` : `the data did not go back, so ${a.environment} of ${a.target} stays held: put it right by hand, or accept it again to take it as it is`] };
    }
  }
  const well = health!;
  const taken = withGate(`${shipFile(asked.recordDir)}.gate`, (): MoveResult => {
    const why = changed();
    if (why) return why;
    const statement = writeStatement(asked.recordDir, id, {
      kind: "accept", id, receipt_sha256: "why" in receipt ? "" : receipt.sha256, authorizing_run_id: "why" in receipt ? "" : receipt.run_id, head_sha: cur.commit, anchor_sha: cur.commit, target: a.target, destination: a.environment, provider: provider.name, rehearsal: provider.rehearsal,
      started_at: at, finished_at: at, recorded_at: at, command: "a person accepted a held deploy", exit_code: 0, health_status: well.status, health_url: well.url ?? "", health_http_code: well.http, accepted_by: a.by, ...(dataBack ? { data_back: dataBack } : {}), ...said,
    });
    line("accepted", "live", { statement: `deploys/${id}.json`, ...(dataBack ? { data_back: dataBack } : {}) });
    return { ok: true, refused: [], id, end: "accepted", statement, say: [`${a.by} accepted build ${cur.commit!.slice(0, 12)}, which was held: ${heldFor}`, ...(dataBack ? [`data: ${dataBack.note}`] : []), `health: ${well.note}`] };
  });
  await sendShip([asked.recordDir], asked.env);
  return taken;
}

/** `loki deploy rollback`: takes the newest deploy of an environment back, code and data, whenever a person asks. */
export async function rollBack(asked: Place, a: { target: string; environment: Environment; by: string; reason: string }): Promise<MoveResult> {
  const target = asked.policy.targets.find((t) => t.name === a.target);
  if (!target) return refusedMove([`no target ${a.target} is set up in .loki/policies.json`]);
  const unusable = adapterRefusal("deploy", target.provider, asked.env);
  if (unusable) return refusedMove([unusable]);
  const p: Place = { ...asked, lines: linesFor(asked.lines, target) };
  const busy = running(p.lines, a.target, a.environment);
  if (busy) return refusedMove([`${busy.id} is moving a build to ${a.environment} of ${a.target} now; wait for it, or stop it first`]);
  const cur = standing(p.lines, a.target, a.environment);
  if (!cur?.commit) return refusedMove([`nothing Loki put there is in ${a.environment} of ${a.target}`]);
  const refusal = policyRefusal(p.repoDir, { target: a.target, environment: a.environment, commit: cur.commit }, p.env);
  if (refusal) return refusedMove([refusal]);
  const id = newShipId(p.now());
  const started = stamp(p.now()), act = actAt(p, cur.commit);
  const provider = PROVIDERS[target.provider]!;
  // written before anything changes, as a deploy's is: no move starts meanwhile, and a rollback that is cut off never reads as the build still being live
  const overtaken = withGate(`${shipFile(p.recordDir)}.gate`, () => {
    const other = running(readShip(p.recordDir), a.target, a.environment);
    if (!other) appendShip(p.recordDir, { id, kind: "rollback", at: started, target: a.target, environment: a.environment, commit: cur.commit, by: a.by, data: { ...act, end: "started", pid: process.pid, now: { commit: cur.commit, state: "unknown", healthy: false, url: cur.url }, rehearsal: provider.rehearsal, provider: provider.name, reason: a.reason } });
    return other;
  });
  if (overtaken) return refusedMove([`${overtaken.id} is moving a build to ${a.environment} of ${a.target} now; wait for it, or stop it first`]);
  const back = await takeBack(p, target, a.environment, id, { commit: cur.commit, step: null, arrived: true });
  const receipt = await verifiedReceipt(p.repoDir, p.recordDir, cur.commit);
  const finished = stamp(p.now());
  const now = after(back, cur.commit);
  const statement = writeStatement(p.recordDir, id, {
    kind: "rollback", id, receipt_sha256: "why" in receipt ? "" : receipt.sha256, head_sha: cur.commit, anchor_sha: cur.commit, target: a.target, destination: a.environment, provider: provider.name, rehearsal: provider.rehearsal, started_at: started, finished_at: finished, recorded_at: finished,
    command: `${provider.name} rollback`, exit_code: back.code.ok ? 0 : 1, health_status: back.health?.status ?? "unchecked", health_url: back.health?.url ?? "", rollback_attempted: true, rollback_exit: back.ok ? 0 : 1, post_rollback_health: back.health?.status ?? "unchecked",
    asked_by: a.by, reason: a.reason, rolled_back_deploy: cur.deploy, rollback: back,
  });
  appendShip(p.recordDir, { id, kind: "rollback", at: finished, target: a.target, environment: a.environment, commit: cur.commit, by: a.by, data: { ...act, end: back.ok ? "rolled back" : "held", now, rehearsal: provider.rehearsal, provider: provider.name, statement: `deploys/${id}.json`, reason: a.reason, rolled_back: backIn(back) } });
  await onItsChange(p, statement);
  return { ok: back.ok, refused: [], id, end: back.ok ? "rolled back" : "held", statement, say: [wentBack(back, `${a.environment} of ${a.target}`), `data: ${back.data.note}`, ...(back.health ? [`health: ${back.health.note}`] : []), ...(back.code.unseen ? [`when the earlier build runs, say so: ${acceptCommand(a.target, a.environment)}`] : [])] };
}
