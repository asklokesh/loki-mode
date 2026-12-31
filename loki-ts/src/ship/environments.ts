// Moving one build through preview, staging and production (#1006), and taking it back (#1010). New file: deploy.ts runs one provider command; nothing
// knew what was where. Every move is a line in the ship record (ledger.ts) and a signed statement `loki verify` checks.
//   preview     any build; one with no VERIFIED receipt is labelled a preview of an unproven build
//   staging     the build must be live and healthy on preview
//   production  VERIFIED, live and healthy on staging, a yes for this target and build from a named person, every hold answered
// In each of them: the target is on the allow list, and a schema change is proven with its reversal on a copy of the data first.
import { createHash, createPublicKey } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { writeFileSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DEPLOY_SCHEMA, kidOf, pubFor, loadSigningKey, repeatedName, signDeployRecord, signedRecordProblem } from "../util/receipt_signer.ts";
import { trustedKeys } from "../util/receipt_record.ts";
import { verifyReceipt, withRegisteredKeys, type QueueProof, type VerifyDeps } from "../engine10/verify_cmd.ts";
import { labelWords } from "../engine10/output.ts";
import { currentLabel, type Obj } from "../engine10/types.ts";
import { copyTree, parseRemote, ensureSub, withGate } from "../util/repo_record.ts";
import { DEFECT_OPEN_LEAD, NO_RECORD, readVerdict } from "../util/label_gate.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { configuredIncidentAuthority } from "../util/incident_connector.ts";
import { accessibilityLines } from "./accessibility.ts";
import { checkAfter, checkLivePages, checkPreviewWrites, decideAfter, healthUrl, judgeDir, linesDir, liveUrl, probeHealth, proofAtCommit, watchErrors, type AfterDecision, type AfterDeploy, type ProofAt } from "./after_deploy.ts";
import { OWNER_CHANGED, stagingProofCurrent, checkPromotionExamples, journeyRequest, readJourneyReport, type JourneyMonitor } from "./journeys.ts";
import { changeOf, type Change } from "./change.ts";
import { databaseProvider, migrationReady, targetCurrent } from "./database.ts";
import type { DeployOpts } from "./deploy.ts";
import { adapterRefusal, DEPLOY_ADAPTERS } from "./adapters/index.ts";
import { refusedBeforePatch } from "./adapters/kubernetes.ts";
import { exposureWords, limitedRelease, limitedStage, type LimitedRecord } from "./deploy.ts";
import { refusedBeforePush } from "./adapters/gitops.ts";
import { runsDir } from "./gate.ts";
import { HOLD_REVIEW_UNAVAILABLE, approversOf, holdsOf, holdStates, moreHolds, waitingFor, type HoldState } from "./holds.ts";
import { actOf, alive, appendShip, SHIP_ID, sessionProblem, personOf, heldMigrationDecision, configurationOid, decisionStatement, moveStatement, gitopsOrigin, gitopsReadback, gitopsSource, isMove, newShipId, nowOf, paymentIncidentOrigin, paymentIncidentScope, readShip, readShipJournal, settled, shipFile, shipRecordDir, standings, writeStatement, type Environment, type ActIds, type Now, type PaymentIncidentScope, type ReadLine, type Standing } from "./ledger.ts";
import { sendShip } from "../trace/send.ts";
import { ROLLBACK_LIMITS } from "../cli/registry.ts";
import { DRAIN_HOLD, NO_MIGRATION, applyMigrations, migrationsOf, migrationsSha, readAt, readReversalPreimage, reverseData, type DataBack, type DataStep, type MigrationPlan, type MigrationProof } from "./migrations.ts";
import { readInstalledWriterArchive, refusedBeforeWrite, rehearsalDigest, rehearsedCommit, writerArchiveMatches, writerArchivePin, type WriterArchive, type WriterArchivePin, digest, type DatabaseFacts, type DatabasePlace, type DeployProvider, type DeployResult, type Readback, type Served } from "./providers.ts";
import { redactSecrets } from "../util/redact.ts";
import { readPipelineRun } from "./pipeline.ts";
import { secretsFor, stepSecrets } from "./secrets.ts";
import { inspectDeployPolicy, loopbackRehearsal, movePolicy, policyRefusal, preflightPolicy, windowOpen, productionPolicy, type ProductionPolicy, type TargetSpec } from "./targets.ts";

export const UNPROVEN = "preview of an unproven build";
export const canObserveOwner = (target: TargetSpec): boolean => !!DEPLOY_ADAPTERS[target.provider]?.owns;
export const canGuardRollback = (target: TargetSpec): boolean =>
  target.provider === "rehearsal" || DEPLOY_ADAPTERS[target.provider]?.guardedRollback?.(target) === true;
const unguarded = (target: TargetSpec) => `${target.name} cannot guard automatic rollback. Review the active installation and roll back manually.`;

type Installation = Pick<Now, "template_sha256" | "image_digest">;
const templateOf = (s?: Installation): Installation => ({
  ...(s?.template_sha256 !== undefined ? { template_sha256: s.template_sha256 } : {}),
  ...(s?.image_digest !== undefined ? { image_digest: s.image_digest } : {}),
});

/** True only when the target itself confirms the installation. An adapter that cannot read it back never matches: a caller with another
 * way forward asks canObserveOwner first and says the target was not read back. The deploy credentials stay inside the adapter and
 * are never passed to the customer probes. */
export async function providerMatches(p: Place, target: TargetSpec, environment: Environment, commit: string, id: string, installation?: Installation): Promise<boolean> {
  const provider = DEPLOY_ADAPTERS[target.provider];
  if (!provider?.owns) return false;
  try {
    const secrets = stepSecrets({ recordDir: p.recordDir, target: target.name, environment }, target, "deploy", p.env, p.now());
    return await provider.owns({ ...templateOf(installation), repoDir: p.repoDir, recordDir: p.recordDir, target, environment, commit, id, secrets, env: p.env });
  } catch { return false; }
}

/** What the adapter itself reads of what serves real requests. null: this provider cannot tell for this target. */
export async function servingNow(p: Place, target: TargetSpec, environment: Environment, commit: string, id: string, installation?: Installation): Promise<Served | null> {
  const provider = DEPLOY_ADAPTERS[target.provider];
  if (!provider?.serving) return null;
  try {
    const secrets = stepSecrets({ recordDir: p.recordDir, target: target.name, environment }, target, "deploy", p.env, p.now());
    return await provider.serving({ ...templateOf(installation), repoDir: p.repoDir, recordDir: p.recordDir, target, environment, commit, id, secrets, env: p.env });
  } catch { return { confirmed: false, note: "what serves could not be read" }; }
}
const notThisBuild = (s: Served | null): boolean => !!s && !s.confirmed && (s.other === true || s.commit !== undefined);

const standing = (lines: readonly ReadLine[], target: string, environment: Environment): Standing | null => standings(lines).find((s) => s.target === target && s.environment === environment) ?? null;
/** The record as it counts for a target the way it is set up now. A rehearsal left nothing in a real place, so once a target has a real provider its
 *  rehearsals open no gate, are no base for a change and are nothing to go back to. The same for a database another provider made. */
export const linesFor = (lines: readonly ReadLine[], target: TargetSpec): ReadLine[] => lines.filter((l) => {
  if (l.target !== target.name) return true;
  if (l.kind === "database") return l.data["provider"] === target.database?.provider;
  return !isMove(l) || (l.data["rehearsal"] === true) === (DEPLOY_ADAPTERS[target.provider]?.rehearsal === true);
});

/** One build that is, or was, in an environment, with the deploys that put it there. */
interface Layer { image_digest?: string; commit: string; url: string | null; live: boolean; released: string | null; deploys: ReadLine[] }
/** What an environment is made of, oldest first: each deploy goes on top, and a rollback takes off everything above the build it went back to, so a build
 *  that was taken back is never what a later rollback goes to. A deploy whose data could not be taken back stays with the build under it. */
function layersOf(lines: readonly ReadLine[], target: string, environment: Environment): Layer[] {
  const layers: Layer[] = [];
  const lay = (n: Now, l: ReadLine): void => {
    // Who accepted a package build. It says nothing of health: earlier() alone reads it, for a package target.
    const released = l.kind === "accept" && l.data["end"] === "accepted" && l.data["provider"] === "package" && n.state === "live" ? l.by : null;
    const top = layers.at(-1);
    if (top?.commit === n.commit) {
      top!.live = n.state === "live" && n.healthy;
      top!.released = released;
      top!.url = n.url;
      top!.image_digest = n.image_digest;
      top!.deploys.push(l);
    } else layers.push({ image_digest: n.image_digest, commit: n.commit!, url: n.url, live: n.state === "live" && n.healthy, released, deploys: [l] });
  };
  for (const l of settled(lines).filter((x) => isMove(x) && x.target === target && x.environment === environment)) {
    const n = nowOf(l);
    const back = l.data["rolled_back"] as { to?: string | null; data?: DataBack } | null | undefined;
    const gone = reversedDeploys(lines, l);
    if (gone.length) for (const x of layers) x.deploys = x.deploys.filter((d) => !gone.includes(d.id));
    if (!n?.commit || l.data["end"] === "failed") continue;
    if (!back?.to) {
      if (l.kind !== "rollback") lay(n, l);
      continue;
    }
    const to = layers.findLastIndex((x) => x.commit === back.to);
    const off = to < 0 ? [] : layers.splice(to + 1);
    if (to >= 0) Object.assign(layers[to]!, { live: n.state === "live" && n.healthy, released: null });
    if (back.data?.ok === false) layers.at(-1)?.deploys.push(...off.flatMap((x) => x.deploys),
      ...(l.kind === "deploy" && !gone.includes(l.id) ? [l] : []));
  }
  return layers;
}
/** The newest build that was live under the current one (for a package target, or that a named person accepted: a take-back there only writes a
 *  package, and Loki measures no health without an address), and the deploys that came after it, newest first: what goes back when it comes back. */
function earlier(lines: readonly ReadLine[], target: TargetSpec, environment: Environment, current: string): { to: Layer | null; since: ReadLine[] } {
  const layers = layersOf(lines, target.name, environment);
  const at = layers.findLastIndex((x) => (x.live || (target.provider === "package" && !!x.released)) && x.commit !== current);
  const to = layers[at], since = layers.slice(at + 1).flatMap((x) => x.deploys).reverse();
  const digest = yesTo(target).setup;
  // Never apply an earlier location's code or data reversal to the current location, even under the same name.
  if (to?.deploys.at(-1)?.data["target_sha256"] !== digest || since.some((l) => l.data["target_sha256"] !== digest)) return { to: null, since: [] };
  return { to, since };
}
/** The build a rollback of an environment would go back to; null when there is nothing there or nothing under it. */
export function goesBackTo(lines: readonly ReadLine[], target: TargetSpec, environment: Environment): string | null {
  const own = linesFor(lines, target), here = standing(own, target.name, environment);
  return here?.commit && atSetup(own, target, here) ? earlier(own, target, environment, here.commit).to?.commit ?? null : null;
}
/** What became of data that waited: `ids`, the deploys whose data went back; `tried`, every one that was asked. It is in the line of the acceptance. */
interface DataLater extends DataBack { ids: string[]; tried: string[] }
// A lost reply is not evidence that a reversal failed or committed. A
// signed review records a later observation; it cannot accept the application.
export function uncertainReversal(line: ReadLine): boolean {
  if (!line.trusted || line.data.end !== "held") return false;
  if (line.kind === "rollback" || line.kind === "deploy") {
    const back = line.data.rolled_back as { to?: string; data?: DataBack; unseen?: boolean } | undefined;
    // A direct failed write has no acceptance. Never turn it into a pending
    // SQL request. Guard legacy failures without a positive receipt too.
    return !!back?.data && (back.data.write_unconfirmed === true ||
      (!!back.to && !back.unseen && back.data.ok === false && !back.data.waits?.length));
  }
  const back = line.data.data_back as DataLater | undefined;
  if (line.kind === "accept" && back?.write_unconfirmed === true) return true;
  return line.kind === "accept" && back?.ok === false &&
    !(back.blocked_before_write === true && Array.isArray(back.tried) && Array.isArray(back.ids) &&
      isDeepStrictEqual(back.tried, back.ids));
}

type ReversalPins = { deployment: string; acceptance: string | null; migration: string; automatic?: true };
function reversalPins(finish: ReadLine): ReversalPins | null {
  if (!uncertainReversal(finish)) return null;
  if (finish.kind !== "accept") {
    const back = finish.data.rolled_back as { data: DataBack; automatic_previous_deploy?: string };
    const migration = back.data.failed_migration_deploy;
    if (finish.kind === "deploy" && finish.data.provider === "rehearsal" && finish.data.rehearsal === true &&
        migration === finish.id && SHIP_ID.test(migration) && typeof back.automatic_previous_deploy === "string" &&
        SHIP_ID.test(back.automatic_previous_deploy) && back.automatic_previous_deploy !== migration &&
        back.data.write_unconfirmed === true && !back.data.blocked_before_write)
      return { deployment: finish.id, acceptance: null, migration, automatic: true };
    return finish.kind === "rollback" && migration && migration === finish.data.rolled_back_deploy &&
      SHIP_ID.test(finish.id) && SHIP_ID.test(migration)
      ? { deployment: finish.id, acceptance: null, migration } : null;
  }
  const { tried, ids } = finish.data.data_back as DataLater;
  const deployment = finish.data.accepts;
  if (!Array.isArray(tried) || !Array.isArray(ids) || tried.length !== ids.length + 1 ||
      new Set(tried).size !== tried.length || !isDeepStrictEqual(tried.slice(0, -1), ids) ||
      typeof deployment !== "string" || !SHIP_ID.test(deployment) || !SHIP_ID.test(finish.id) ||
      !tried.every(id => typeof id === "string" && SHIP_ID.test(id))) return null;
  return { deployment, acceptance: finish.id, migration: tried.at(-1)! };
}

export function reviewedReversal(lines: readonly ReadLine[], finish: ReadLine): ReadLine | null {
  const pins = reversalPins(finish);
  if (!pins) return null;
  const reviews = lines.filter(l => l.kind === "migration_review" && l.data.acceptance === pins.acceptance &&
    l.data.expected_deploy === pins.deployment);
  const review = reviews[0];
  if (reviews.length !== 1 || !review?.trusted || !review.by || !SHIP_ID.test(review.id) ||
      lines.filter(l => l.id === review.id).length !== 1 || lines.indexOf(review) <= lines.indexOf(finish) ||
      review.target !== finish.target || review.environment !== finish.environment || review.commit !== nowOf(finish)?.commit ||
      review.data.target_sha256 !== finish.data.target_sha256 || review.data.expected_deploy !== pins.deployment ||
      review.data.migration_deploy !== pins.migration || review.data.observation !== "matches_before") return null;
  const migration = completed(lines, pins.migration), rollback = completed(lines, pins.deployment);
  const step = migration?.data.data as KeptStep | undefined;
  if (migration?.kind !== "deploy" || !rollback || review.data.automatic !== pins.automatic ||
      (pins.automatic ? rollback !== finish : rollback.kind !== "rollback") || !step?.proof?.reversal_preimage ||
      completed(lines, finish.id) !== finish || !isDeepStrictEqual(review.data.preimage, step.proof.reversal_preimage) ||
      typeof review.data.inputs_sha256 !== "string" ||
      review.data.inputs_sha256 !== (pins.automatic ? automaticInputs(lines, finish) : manualInputs(lines, finish))) return null;
  return review;
}

const reversalInputs = (...rows: ReadLine[]) => createHash("sha256").update(JSON.stringify(rows)).digest("hex");

// One automatic move owns the migration and the compensation. Both signed
// reservations (before and after the migration) and the original live owner
// must still agree. Never infer a prior installation from a matching SHA.
function automaticInputs(lines: readonly ReadLine[], finish: ReadLine, root?: string, guardedWait = false): string | null {
  if (!finish.target || !finish.environment || !finish.commit) return null;
  if (guardedWait) {
    const data = (finish.data.rolled_back as { data?: DataBack } | undefined)?.data;
    if (finish.kind !== "deploy" || finish.data.end !== "held" || data?.ok !== false || data.write_unconfirmed ||
        data.blocked_before_write !== true || !isDeepStrictEqual(data.waits, [finish.id])) return null;
  } else if (!reversalPins(finish)?.automatic) return null;
  const [start, applied, end, extra] = lines.filter(l => l.id === finish.id);
  const summary = finish.data.rolled_back as { automatic_previous_deploy: string; to: string; data: DataBack };
  const previous = completed(lines, summary.automatic_previous_deploy);
  const step = finish.data.data as KeptStep | undefined;
  if (!start || !applied || end !== finish || extra || !previous || previous.kind !== "deploy" ||
      previous.data.end !== "accepted" || previous.commit !== summary.to || !summary.to || summary.to === finish.commit ||
      nowOf(previous)?.state !== "live" || nowOf(previous)?.commit !== summary.to || !nowOf(previous)?.healthy ||
      nowOf(finish)?.state !== "held" || nowOf(finish)?.commit !== summary.to ||
      !step?.applied || step.left || !step.proof?.proven || step.proof.names?.length !== 1 ||
      (guardedWait ? !step.proof.drain : !step.proof.reversal_preimage || !!step.proof.drain) ||
      start.data.end !== "started" || start.data.data !== null || applied.data.end !== "started" ||
      !isDeepStrictEqual(applied.data.data, step) || !Number.isSafeInteger(start.data.pid) || start.data.pid !== applied.data.pid ||
      ![start, applied].every(l => l.by === finish.by && l.commit === finish.commit && l.kind === "deploy") ||
      ![previous, start, applied, finish].every(l => l.trusted && l.target === finish.target && l.environment === finish.environment &&
        l.data.provider === "rehearsal" && l.data.rehearsal === true && l.data.target_sha256 === finish.data.target_sha256 &&
        l.data.program_move === undefined && !l.data.phased && !l.data.phase_effects) ||
      lines.slice(0, lines.indexOf(start)).findLast(l => isMove(l) && l.target === finish.target &&
        l.environment === finish.environment) !== previous ||
      lines.slice(lines.indexOf(start) + 1, lines.indexOf(finish)).some(l => l !== applied && isMove(l) &&
        l.target === finish.target && l.environment === finish.environment)) return null;
  if (root !== undefined) {
    const before = moveStatement(root, previous), statement = moveStatement(root, finish);
    const back = statement?.rollback as TakenBack | undefined;
    if (!before || before.end !== "accepted" || before.exit_code !== 0 || before.health_status !== "healthy" ||
        !statement || statement.end !== "held" || statement.exit_code !== 0 ||
        statement.rollback_attempted !== true || statement.rollback_exit !== 1 ||
        statement.health_status !== (finish.data.checks as AfterDeploy | null)?.health?.status ||
        !isDeepStrictEqual(statement.data, step) || !isDeepStrictEqual(statement.decision, finish.data.decision) ||
        (finish.data.decision as AfterDecision | undefined)?.action !== "roll_back" ||
        back?.ok !== false || back.code?.ok !== true || back.code.unseen || back.code.unsure ||
        back.commit !== summary.to || !isDeepStrictEqual(backIn(back), summary)) return null;
  }
  return reversalInputs(previous, start, applied, finish);
}

/** Public readback for Hub guidance only. The owner command also checks the
 * current target, physical installation, snapshot and live SQLite database. */
export const signedAutomaticReversal = (root: string, lines: readonly ReadLine[], finish: ReadLine): boolean =>
  automaticInputs(lines, finish, root) !== null;

export function pendingReversal(lines: readonly ReadLine[], target: string, environment: Environment) {
  const pending = lines.filter(l => l.target === target && l.environment === environment &&
    uncertainReversal(l) && !closeOf(lines, l.id) && !reviewedReversal(lines, l));
  return pending.length === 1 ? reversalPins(pending[0]!) : null;
}

function reversedDeploys(lines: readonly ReadLine[], line: ReadLine): string[] {
  const back = line.data.data_back as DataLater | undefined;
  const ids = Array.isArray(back?.ids) ? back.ids : [];
  const review = reviewedReversal(lines, line);
  const closed = closeOf(lines, line.id);
  const later = closed?.data["direction"] === "reversal" && settledAs(closed.data["observed"], "reversal") === "complete"
    ? [String(closed.data["migration_deploy"])] : [];
  return [...ids, ...later, ...(review ? [String(review.data.migration_deploy)] : [])];
}

// A stopped operator process may already have changed the database. Only a
// matching terminal record can distinguish that case from a safe new decision.
export function unfinishedAcceptance(lines: ReadLine[], target: string, environment: Environment, accepting = false): string | null {
  const acceptances = lines.filter(l => l.trusted && l.kind === "accept" && l.target === target && l.environment === environment);
  for (const finish of lines) {
    if (finish.target !== target || finish.environment !== environment || !uncertainReversal(finish) || closeOf(lines, finish.id)) continue;
    if (!reviewedReversal(lines, finish))
      return `${finish.kind === "accept" ? "Acceptance" : "Move"} ${finish.id} has an unconfirmed migration reversal. Reconcile the original database and signed records before any further change. No migration will be retried.${finish.data.rehearsal === false ? ` A named approver records what the database holds: ${reconcileWriteCommand(target, environment, finish.id)}` : ""}`;
    const current = standing(lines, target, environment);
    if (!accepting && current?.state === "held" && current.deploy === reversalPins(finish)?.deployment)
      return `The database was reviewed, but rollback ${current.deploy} is still held. Review and accept the application separately.`;
  }
  for (const start of acceptances) {
    if (start.data.end !== "started") continue;
    const finish = completed(lines, start.id);
    if (!finish || finish.kind !== "accept" || finish.target !== target || finish.environment !== environment ||
        finish.commit !== start.commit || finish.data.accepts !== start.data.accepts || finish.by !== start.by ||
        finish.data.target_sha256 !== start.data.target_sha256 ||
        finish.data.gitops_source_sha256 !== start.data.gitops_source_sha256 ||
        (finish.data.end !== "held" && finish.data.end !== "accepted"))
      return `Acceptance ${start.id} is unfinished. Check the original decision and database before any further change. No migration will be retried.`;
  }
  return null;
}
/** The deploys whose data still has to go back, newest first. Only recorded successful reversals can release pending work. */
export function dataWaits(lines: readonly ReadLine[], target: TargetSpec, environment: Environment): string[] {
  let waits: string[] = [];
  for (const l of settled(lines).filter((x) => isMove(x) && x.target === target.name && x.environment === environment)) {
    const back = l.data["rolled_back"] as { to?: string | null; data?: DataBack } | null | undefined;
    if (back?.to) waits = back.data?.waits ?? [];
    const reversed = reversedDeploys(lines, l);
    const repaired = closeOf(lines, l.id);
    if (String(repaired?.data["observed"]).startsWith("repaired-")) reversed.push(String(repaired!.data["migration_deploy"]));
    if (reversed.length) waits = waits.filter(x => !reversed.includes(x));
  }
  return waits;
}

// ---------- the receipt ----------

/** Only the current PR may use its worker upload. No directory is searched
 * by slug, and no persistent copy can survive a Hub trust revocation. */
export interface WorkerReceipt extends QueueProof { run: string; head: string; dir: string | null; digest: string | null }
export const workerScope = new AsyncLocalStorage<{ head: string; merged: string | null; evidence: WorkerReceipt | null }>();
function receiptFor(commit: string) {
  const scope = workerScope.getStore();
  return scope && (scope.head === commit || scope.merged === commit) ? scope : null;
}

export interface BuildReceipt { queue?: QueueProof; head: string; run_id: string; sha256: string; asked: string; folder: string }
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PROVEN: readonly unknown[] = ["VERIFIED", "ALREADY_SATISFIED"];

/** The VERIFIED receipt of a build: a run sealed exactly this commit, or a commit with exactly these files, and its signature holds here. */
/** Where the receipts of a repository are: its own runs folder, LOKI_DIR when set (a cut-over deploys a checkout whose receipts are elsewhere), and the copies kept with its ship record. */
const receiptRoots = (repoDir: string, recordDir: string): string[] => [...new Set([runsDir(repoDir), join(repoDir, ".loki", "runs"), join(recordDir, "runs")])];
/** The ids and the trace a line about this build carries (ledger.ts actOf); null: the line is about no build. A build that was put somewhere before keeps what it
 *  belonged to then: a yes, an acceptance and a take-back stand beside the deploy they are about. */
export function actAt(p: Place, commit: string | null): ReturnType<typeof actOf> {
  if (p.deliveryBuild?.commit === commit) return { ids: p.deliveryBuild.ids, trace_id: p.deliveryBuild.trace_id };
  const known = commit && !p.act ? p.lines.findLast((l) => l.trusted && l.kind === "deploy" && l.commit === commit && typeof l.data["trace_id"] === "string") : undefined;
  if (known) return { ids: known.data["ids"] as ActIds, trace_id: String(known.data["trace_id"]) };
  let tree = "";
  if (commit) { try { tree = safeGit(p.repoDir, ["rev-parse", `${commit}^{tree}`]).trim(); } catch { /* a commit this checkout does not have */ } }
  return actOf(receiptRoots(p.repoDir, p.recordDir), commit ? { commit, tree } : null, p.env, p.act);
}
// Verify the very text used for the build decision. Child receipts still come from their own paths.
function checkBuild(path: string, text: string, deps: VerifyDeps) {
  return verifyReceipt(path, { ...deps, read: (p) => p === path ? text : readFileSync(p, "utf8") });
}
// Collect only the winning chain. A failed candidate or an unrelated run must not invalidate the decision.
type ReceiptFile = { path: string; text: string; queueLog?: string };
function receiptFilesCurrent(files: readonly ReceiptFile[]): boolean {
  try {
    return files.length > 0 && files.every(({ path, text, queueLog }) => {
      if (queueLog === undefined) return readFileSync(path, "utf8") === text;
      const log = join(dirname(path), "events.jsonl");
      return lstatSync(path).isFile() && lstatSync(log).isFile() && readFileSync(path, "utf8") === text &&
        createHash("sha256").update(readFileSync(log)).digest("hex") === queueLog;
    });
  } catch { return false; }
}
export async function verifiedReceipt(repoDir: string, recordDir: string, commit: string, chosen?: ReceiptFile[], expected?: Place["phaseBuild"], imageHash?: string): Promise<BuildReceipt | { why: string; older?: boolean }> {
  let tree: string;
  // A commit this checkout does not hold has no receipt here. It is said, not thrown: a rollback that already moved must still be recorded.
  try { tree = safeGit(repoDir, ["rev-parse", `${commit}^{tree}`]).trim(); }
  catch { return { why: `${commit.slice(0, 12)} is not in this checkout, so no run that sealed it can be matched`, older: false }; }
  const deps = await withRegisteredKeys({ readIntake: true, readQueue: true }, repoDir);
  let older = false;
  let why = `no Loki run sealed ${commit.slice(0, 12)} or the same files`;
  const scoped = receiptFor(commit);
  if (scoped) {
    const w = scoped.evidence;
    const wait = (why: string) => ({ why, older: false });
    if (!w?.dir || !w.digest || (imageHash && w.digest !== imageHash)) return wait("Delivery needs current permission and a complete verified worker run from the Hub.");
    const local = w.dir === join(repoDir, ".loki", "runs", w.run);
    if (!local && (!(deps.trustedKids instanceof Map) || !deps.trustedKids.size))
      return wait("Register the worker's public signing key in receipts.trusted_keys before delivery.");
    try {
      const path = join(w.dir, "receipt.json");
      if (realpathSync(w.dir) !== w.dir || basename(w.dir) !== w.run || (!local && basename(dirname(w.dir)) !== w.source) ||
          !lstatSync(path).isFile() || !lstatSync(join(w.dir, "events.jsonl")).isFile()) throw new Error();
      const text = readFileSync(path, "utf8"), r = JSON.parse(text) as Obj;
      if (r["schema"] !== "loki.v10.receipt/1" || r["run_id"] !== w.run || r["head_sha"] !== w.head ||
          r["tree"] !== tree || readVerdict(r).verdict !== "VERIFIED") return wait("The worker receipt does not verify this build.");
      const proof = await checkBuild(path, text, deps), q = proof.queue;
      if (proof.verdict !== "VERIFIED" || !q || proof.receiptSha256 !== w.digest ||
          q.repo !== w.repo || q.source !== w.source || q.item !== w.item || q.work !== w.work || q.trace !== w.trace)
        return wait("The signed receipt, event log or worker identity does not match this queue item. Check the signing key and run history.");
      chosen?.push({ path, text, queueLog: proof.queueLog });
      return { queue: q, head: w.head, run_id: w.run, sha256: w.digest, folder: w.dir, asked: proof.intake ?? "" };
    } catch { return wait("Waiting for the signed receipt and event log from the worker."); }
  }
  for (const root of receiptRoots(repoDir, recordDir)) {
    let ids: string[] = [];
    try {
      ids = readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const id of ids) {
      // A different run over the same files can neither authorize nor mask a pinned build.
      if (expected && id !== expected.run) continue;
      const path = join(root, id, "receipt.json");
      let r: Obj, text: string;
      try {
        text = readFileSync(path, "utf8");
        r = JSON.parse(text) as Obj;
        if (!r || r["run_id"] !== id || (expected && r["receipt_sha256"] !== expected.receipt_sha256)) continue;
      } catch {
        continue;
      }
      if (typeof r["head_sha"] !== "string" || !FULL_SHA.test(r["head_sha"]) || (r["head_sha"] !== commit && r["tree"] !== tree)) continue;
      const read = readVerdict(r); // the one rule for a stored word: a finding still open lowers a stored VERIFIED
      if (imageHash && (r["receipt_sha256"] !== imageHash || r["tree"] !== tree || read.verdict !== "VERIFIED")) continue;
      if (!PROVEN.includes(read.verdict)) {
        why = read.why !== null && read.why.startsWith(DEFECT_OPEN_LEAD) ? `run ${id} is not VERIFIED now: ${read.why.replace(/\bDEFECT\b/g, "fault")}`
          : read.why === NO_RECORD ? `run ${id} was sealed VERIFIED by an older version of Loki, and its record cannot show the check that proves it, so it does not count as VERIFIED now`
          : read.why !== null ? `run ${id} was sealed VERIFIED and does not count as VERIFIED now: ${read.why}`
          : `run ${id} ended ${labelWords(currentLabel(read.verdict))}, not VERIFIED`;
        older = read.why === NO_RECORD;
        continue;
      }
      const v = await checkBuild(path, text, deps);
      if (v.verdict === "VERIFIED" && v.receiptSha256 && v.receiptSha256 === r["receipt_sha256"]) {
        chosen?.push({ path, text, queueLog: v.queueLog });
        return { ...(v.queue ? { queue: v.queue } : {}), head: r["head_sha"], run_id: id, sha256: v.receiptSha256, folder: join(root, id), asked: v.intake ?? "" };
      }
      why = `the receipt of run ${id} does not check out here (${v.reasons[0] ?? v.verdict})`;
      older = false;
    }
  }
  return { why, older };
}

/** Bind the policy answer to the reviewed base, the intake receipt and the exact receipts covering the branch.
 *  The final synchronous read catches a file changed during verification of a different commit. Only the digest leaves this process. */
export async function mergeEvidence(repoDir: string, recordDir: string, base: string, head: string) {
  const chosen: ReceiptFile[] = [];
  const tip = await verifiedReceipt(repoDir, recordDir, head, chosen);
  if ("why" in tip) return { why: `only a VERIFIED change may merge without a reviewer: ${tip.why}`, asked: "" };
  const gap = await uncovered(repoDir, recordDir, base, head, chosen);
  if (gap) return { why: gap, asked: tip.asked };
  const hash = createHash("sha256").update(JSON.stringify([base, head]));
  for (const { path, text, queueLog } of chosen) {
    hash.update(JSON.stringify([path, text]));
    if (queueLog) hash.update(queueLog);
  }
  const current = () => receiptFilesCurrent(chosen);
  return { pin: hash.digest("hex"), asked: tip.asked, current, run: tip.run_id, receipt_sha256: tip.sha256 };
}

/** The first commit of `head` that no VERIFIED run of Loki covers and `base` does not hold, as a sentence; null when every one is covered. A receipt covers only what lies
 *  between the commit it was measured from and the one it sealed: a run on top of somebody else's commit says nothing about that commit. So the receipts are followed
 *  down, each to the commit it was measured from, until that one is in the base. A plain merge of the base into the branch adds nothing of its own and is passed. */
export async function uncovered(repoDir: string, recordDir: string, base: string, head: string, chosen?: ReceiptFile[]): Promise<string | null> {
  const git = (args: string[]): string => safeGit(repoDir, args);
  const under = (small: string, big: string): boolean => { try { git(["merge-base", "--is-ancestor", small, big]); return true; } catch { return false; } };
  // Keep only lookup hints for old runs. The coverage decision below reads and verifies its own snapshot.
  const all = receiptRoots(repoDir, recordDir).flatMap((root) => {
    let ids: string[] = [];
    try { ids = readdirSync(root).sort(); } catch { /* no runs kept there */ }
    return ids.flatMap((id) => {
      const path = join(root, id, "receipt.json");
      try {
        const r = JSON.parse(readFileSync(path, "utf8")) as Obj;
        return [{ path, id, tip: r["head_sha"], tree: r["tree"] }];
      } catch { return []; }
    });
  });
  const scoped = receiptFor(head);
  let required: string | undefined;
  if (scoped) {
    // Coverage starts at the same signed receipt that admitted the tip.
    const tip = await verifiedReceipt(repoDir, recordDir, head);
    if ("why" in tip) return tip.why;
    required = join(tip.folder, "receipt.json");
    all.unshift({ path: required, id: tip.run_id, tip: tip.head, tree: "" });
  }
  const deps = await withRegisteredKeys({ readQueue: true }, repoDir);
  const { targetOnly } = await import("../util/pr_lessons.ts");

  const seen = new Set<string>();
  let gap = head;
  const reaches = async (at: string): Promise<boolean> => {
    if (under(at, base)) return true;
    if (seen.has(at)) return false;
    seen.add(at);
    gap = at;
    const tree = git(["rev-parse", `${at}^{tree}`]).trim();
    const parents = git(["rev-list", "--parents", "-n", "1", at]).trim().split(" ").slice(1);
    for (const { path, id, tip, tree: indexedTree } of all) {
      if (required && at === head && path !== required) continue;
      if (tip !== at && !(at === head && indexedTree === tree)) continue;
      let text: string, r: Obj;
      try {
        text = readFileSync(path, "utf8");
        r = JSON.parse(text) as Obj;
        if (r["run_id"] !== id) continue;
      } catch { continue; }
      const from = r["base_sha"];
      if (typeof from !== "string" || !FULL_SHA.test(from)) continue;
      if (from === at || !(r["head_sha"] === at || (at === head && r["tree"] === tree)) || !under(from, at)) continue;
      const brought = parents.length === 2 && r["head_sha"] === at && from === parents[0] && under(parents[1]!, base) && targetOnly(r, git, from, at, parents[1]!)?.length === 0;
      if (readVerdict(r).verdict !== "VERIFIED" && !brought) continue;
      const v = await checkBuild(path, text, deps);
      if (scoped && at === head && v.receiptSha256 !== scoped.evidence?.digest) continue;
      if (v.verdict === "VERIFIED" && v.receiptSha256 && v.receiptSha256 === r["receipt_sha256"] && await reaches(from)) {
        chosen?.push({ path, text, queueLog: v.queueLog });
        return true;
      }
    }
    return false;
  };
  if (await reaches(head)) return null;
  const by = git(["log", "-1", "--format=%an", gap]).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80);
  return `commit ${gap.slice(0, 12)} by ${by || "an unnamed author"} is in this change, and no VERIFIED run of Loki covers it`;
}

// ---------- the gate ----------

export interface Place {
  /** Trusted in-process enrollment reader. Never set from repository configuration or command arguments. */
  incidentEnrollment?: () => PaymentIncidentScope | null;
  writerArchive?: WriterArchive;
  /** The first local activation can still refuse an expired application observation after a provider delay. */
  rehearsalAdmission?: () => boolean;
  /** Only an ordered local staging rehearsal can rely on an earlier preview step.
   * The parent proves its full history, the final owner and the exact earlier build. */
  phasedPreview?: (preview: Standing, commit: string) => boolean;
  phaseBuild?: { commit: string; run: string; receipt_sha256: string };
  /** Pin an ordinary ordered build without granting a phased target exception. */
  expectedBuild?: Place["phaseBuild"];
  /** The approved run and its trace follow the host merge even if a new run checks the same files. */
  deliveryBuild?: NonNullable<Place["phaseBuild"]> & ReturnType<typeof actOf>;
  /** A guarded program revalidates all service decisions at the write boundary. */
  serviceGate?: () => boolean;
  programExpectation?: { goal_sha256: string; expectation_sha256: string; composite_sha256: string };
  /** The program journal can live outside this service's repository. */
  programCoordinator?: { recordDir: string; move: string };
  rehearsalParent?: () => boolean; pendingPreview?: string; merged?: { release_sha256: string; artifact_sha256: string; commit: string; pr_head: string; receipt_sha256: string; run: string }; repoDir: string; recordDir: string; policy: ProductionPolicy; lines: ReadLine[]; env: NodeJS.ProcessEnv; now: () => Date; tell: (line: string) => void /* what is happening now, for a person who waits */; act?: Partial<ActIds> & { trace_id?: string | null } /* what the move belongs to, when the caller knows: a change across repositories names its goal */ }
export function placeOf(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): Place {
  const recordDir = shipRecordDir(repoDir, env);
  // The operator's process selects the enrollment, never a step's environment or repository config.
  // Capturing its identity is local and confers no right to deploy, read an incident or contact the provider.
  const authority = configuredIncidentAuthority(process.env);
  return { repoDir, recordDir, policy: productionPolicy(repoDir), lines: readShip(recordDir), env, now, tell: () => undefined,
    ...(authority ? { incidentEnrollment: () => authority.current()?.scope ?? null } : {}) };
}

export const databaseLine = (lines: readonly ReadLine[], target: string, environment: Environment): ReadLine | null =>
  lines.findLast((l) => l.trusted && l.kind === "database" && l.target === target && l.environment === environment) ?? null;
export const unconfirmedDatabase = (id: string): string => `The database creation ${id} is unconfirmed. Reconcile it with the provider before proceeding.`;
/** What the signed record says about the binding. This does not reach the database or attest its present health. */
export function databaseStatus(lines: readonly ReadLine[], target: TargetSpec, environment: Environment): "unconfirmed" | "historical" | "baseline_required" | "bound" | null {
  const db = databaseLine(lines, target.name, environment);
  if (!db) return null;
  if (db.data["end"] === "started") return "unconfirmed";
  if (db.data["provider"] !== target.database?.provider || db.data["target_sha256"] !== yesTo(target).setup) return "historical";
  if (typeof db.data["baseline_deploy"] !== "string") return "bound";
  // A started, failed or held attempt must not unlock a different build or its migrations.
  const restored = lines.slice(lines.indexOf(db) + 1).some((l) => l.trusted && l.kind === "deploy" && l.target === target.name &&
    l.environment === environment && l.commit === db.data["baseline_commit"] && l.data["target_sha256"] === db.data["target_sha256"] &&
    l.data["verified"] === true && l.data["rehearsal"] === true && l.data["end"] === "accepted" &&
    nowOf(l)?.state === "live" && nowOf(l)?.healthy === true && nowOf(l)?.commit === l.commit);
  return restored ? "bound" : "baseline_required";
}
/** An existing database is not automatically portable. A rebind witnesses the database only until the baseline is deployed again. */
const SCHEMA_RECONCILE = "The database may have a partial schema change. Reconcile the live schema and recorded snapshot before continuing.";
// A schema write is recorded before it starts. It is settled by its move's own result, or else by what a later step or a named approver established.
const recordedWrite = (lines: readonly ReadLine[], w: ReadLine): boolean => lines.some((l) => l.trusted && l.id === w.data["move"] &&
  (w.data["direction"] === "forward" ? !!(l.data["data"] || l.data["schema_write"]) : !!l.data["rolled_back"]));
const closeOf = (lines: readonly ReadLine[], intent: string): ReadLine | undefined =>
  lines.find((l) => l.kind === "migration_close" && l.trusted && l.data["intent"] === intent && l.data["observed"] !== "partial");
/** What a close says about the write itself. A repair by hand says what the database holds now, which reads differently for each direction. */
function settledAs(observed: unknown, direction: unknown): "complete" | "unchanged" | null {
  if (observed === "complete" || observed === "unchanged") return observed;
  if (observed !== "repaired-applied" && observed !== "repaired-removed") return null;
  return (observed === "repaired-applied") === (direction === "forward") ? "complete" : "unchanged";
}
function established(lines: readonly ReadLine[], w: ReadLine): "complete" | "unchanged" | null {
  // The next reversal of a move is recorded only after the one before it succeeded.
  if (w.data["direction"] === "reversal" && lines.slice(lines.indexOf(w) + 1).some((x) => x.kind === "migration_intent" && x.trusted &&
    x.data["move"] === w.data["move"] && x.data["direction"] === "reversal")) return "complete";
  return settledAs(closeOf(lines, w.id)?.data["observed"], w.data["direction"]);
}
const completedWrites = (lines: readonly ReadLine[], direction: "forward" | "reversal"): ReadLine[] => lines.filter((w) => w.kind === "migration_intent" &&
  w.trusted && w.data["direction"] === direction && !recordedWrite(lines, w) && established(lines, w) === "complete");
/** The data step of a move that died in its forward write, once it was established that the write completed. */
function closedStep(lines: readonly ReadLine[], move: string): KeptStep | null {
  const step = completedWrites(lines, "forward").find((w) => w.data["move"] === move)?.data["step"] as KeptStep | undefined;
  return step ? { ...step, applied: true } : null;
}
/** The move itself recorded that every step went back: its own record says where the data stands. */
const recordedBack = (lines: readonly ReadLine[], w: ReadLine): boolean => lines.some((l) => l.trusted && l.id === w.data["move"] &&
  (l.data["rolled_back"] as { data?: DataBack } | null | undefined)?.data?.ok === true);
const reversedSnapshots = (lines: readonly ReadLine[]): Set<string> =>
  // a move that reversed several steps records one result for all of them: where it did not record that all went back, a step another one followed did run
  new Set([...lines.filter((w) => w.kind === "migration_intent" && w.trusted && w.data["direction"] === "reversal" && !recordedBack(lines, w) && established(lines, w) === "complete").flatMap((w) => { const s = (w.data["step"] as KeptStep | undefined)?.snapshot; return s ? [s] : []; }),
    // a result the move itself recorded as unknown, closed later as reversed
    ...lines.filter((l) => l.kind === "migration_close" && l.trusted && !!l.data["migration_deploy"] && l.data["direction"] === "reversal" &&
      settledAs(l.data["observed"], "reversal") === "complete").map((l) => String(l.data["snapshot"]))]);
/** Data a person put right by hand is never reversed by Loki again. */
const handRepaired = (lines: readonly ReadLine[]): Set<string> => new Set(lines.filter((l) => l.kind === "migration_close" && l.trusted &&
  String(l.data["observed"]).startsWith("repaired-")).map((l) => String(l.data["snapshot"])));
/** A result the move recorded as unknown: a forward write that stopped half way, or a reversal whose commit nobody confirmed. */
function unknownResult(lines: readonly ReadLine[], id: string): { write: ReadLine; migration: string } | null {
  const l = completed(lines, id);
  if (!l?.trusted) return null;
  const dataOf = (deploy: string) => (completed(lines, deploy)?.data["data"] as KeptStep | undefined) ?? closedStep(lines, deploy) ?? undefined;
  const as = (direction: "forward" | "reversal", step: KeptStep | undefined, migration: string | undefined) =>
    step && migration ? { write: { ...l, data: { move: id, direction, step } }, migration } : null;
  if (l.kind === "deploy" && (l.data["data"] as KeptStep | undefined)?.left) return as("forward", dataOf(id), id);
  const later = l.data["data_back"] as DataLater | undefined;
  if (l.kind === "accept") return later?.write_unconfirmed ? as("reversal", dataOf(later.tried.at(-1)!), later.tried.at(-1)) : null;
  const back = (l.data["rolled_back"] as { data?: DataBack } | null | undefined)?.data;
  if (!back?.write_unconfirmed) return null;
  const step = lines.findLast((x) => x.kind === "migration_intent" && x.trusted && x.data["move"] === id && x.data["direction"] === "reversal")?.data["step"] as KeptStep | undefined;
  return as("reversal", step, back.failed_migration_deploy ?? lines.find((x) => x.kind === "deploy" && ((x.data["data"] as KeptStep | null | undefined) ?? closedStep(lines, x.id))?.snapshot === step?.snapshot)?.id);
}
export const reconcileWriteCommand = (target: string, environment: Environment, intent: string): string =>
  `loki deploy reconcile-data --target ${target} --environment ${environment} --intent ${intent}`;
/** The schema write that still holds an environment, for the refusal and for the Hub. */
export function openSchemaWrite(lines: readonly ReadLine[], target: string, environment: Environment) {
  const w = lines.find((l) => l.kind === "migration_intent" && l.target === target && l.environment === environment &&
    !recordedWrite(lines, l) && !established(lines, l));
  if (!w) return null;
  const step = w.data["step"] as KeptStep | undefined;
  return { intent: w.id, move: String(w.data["move"]), direction: String(w.data["direction"]), migrations: step?.proof.names ?? [],
    snapshot: String(w.data["snapshot"]), started_at: w.at, command: reconcileWriteCommand(target, environment, w.id) };
}
function openWrite(lines: readonly ReadLine[], target: string, environment: Environment): string | null {
  const w = openSchemaWrite(lines, target, environment);
  return w && `Move ${w.move} started a ${w.direction} schema write and recorded no result. The database may be unchanged, partly changed or complete. Loki runs no migration here while this hold stands; only a reviewed close as unchanged lets a later deployment run it again. Review it against snapshot ${w.snapshot}, which changes nothing: ${w.command}`;
}
/** Written before the first statement reaches the live database. */
function writeIntent(p: Place, target: TargetSpec, environment: Environment, move: { id: string; commit: string }, direction: "forward" | "reversal", step: DataStep): void {
  appendShip(p.recordDir, { id: newShipId(p.now()), kind: "migration_intent", at: stamp(p.now()), target: target.name, environment, commit: move.commit, by: null,
    data: { move: move.id, direction, database: step.database, snapshot: step.snapshot, step: kept(step as DataStep) } });
}
function databaseProblem(p: Place, target: TargetSpec, environment: Environment): string | null {
  const unrecorded = openWrite(p.lines, target.name, environment);
  if (unrecorded) return unrecorded;
  const current = standing(p.lines, target.name, environment);
  if (current && (completed(p.lines, current.deploy)?.data["data"] as DataStep | undefined)?.left && !closeOf(p.lines, current.deploy))
    return databaseProvider(target)?.rehearsal === false
      ? `${SCHEMA_RECONCILE} A named approver records what it holds: ${reconcileWriteCommand(target.name, environment, current.deploy)}` : SCHEMA_RECONCILE;
  const status = databaseStatus(p.lines, target, environment);
  if (!status || status === "bound") return null;
  if (status === "historical") return "The database belongs to a different or unknown target configuration. Review its identity and baseline before deployment. See docs/DEPLOYMENT.md.";
  const db = databaseLine(p.lines, target.name, environment);
  if (!db) return "The database record is unavailable.";
  if (status === "unconfirmed") return unconfirmedDatabase(db.id);
  const id = db.data["id"], confirmed = db.data["baseline_data"];
  if (target.provider !== "rehearsal" || typeof id !== "string" || typeof confirmed !== "string" || rehearsedCommit(p.recordDir, target.name, environment) !== db.data["baseline_commit"] || rehearsalDigest(p.recordDir, id) !== confirmed) return "The rehearsal or data changed after confirmation. Reconcile the database with its signed migration proof.";
  return null;
}
/** What a yes was said to, kept in its line: a yes to a rehearsal, to another provider under the same name, or to commands
 *  that were changed since (the digest of the target's own block), is not a yes to this target. */
export const yesTo = (t: TargetSpec) => ({ provider: t.provider, database: t.database?.provider ?? null, setup: createHash("sha256").update(JSON.stringify(t)).digest("hex") });

// Detached builder statements let the trusted build job and the deployer use separate keys.
// The builder receives only the receipt hash. The controller verifies the actual receipt.
const IMAGE_SCHEMA = "loki.image/1";
function imageDocument(path: string, max: number): Obj {
  try {
    const file = lstatSync(path);
    if (file.isFile() && file.size > 0 && file.size <= max) {
      const text = readFileSync(path, "utf8"), doc = JSON.parse(text);
      if (doc && typeof doc === "object" && !Array.isArray(doc) && repeatedName(text) === null) return doc;
    }
  } catch { /* Do not surface metadata or paths in diagnostics. */ }
  throw new Error("Expected a complete image evidence file without duplicate fields.");
}

function signedImage(target: TargetSpec) {
  return target.provider === "kubernetes" ? target.kubernetes : target.provider === "pipeline" ? target.pipeline :
    target.provider === "gitops" ? target.gitops : undefined;
}
function imageSubject(p: Pick<Place, "repoDir">, target: TargetSpec, commit: string, receipt: string) {
  const k = signedImage(target);
  if (!k?.image || !k.image_signer || !FULL_SHA.test(commit) || !/^[a-f0-9]{64}$/.test(receipt))
    throw new Error("Image evidence needs an image_signer, full commit and receipt hash.");
  const remote = safeGit(p.repoDir, ["config", "--get", "remote.origin.url"]).trim();
  const origin = parseRemote(remote);
  if (!origin) throw new Error("Image evidence needs a repository with a named network origin.");
  const tree = safeGit(p.repoDir, ["rev-parse", commit + "^{tree}"]).trim();
  if (!FULL_SHA.test(tree) || safeGit(p.repoDir, ["rev-parse", commit + "^{commit}"]).trim() !== commit)
    throw new Error("The requested build commit is unavailable.");
  const application_origin = target.provider === "gitops" ? gitopsOrigin(remote) : null;
  if (target.provider === "gitops" && (!application_origin || !gitopsSource(p.repoDir)))
    throw new Error("The original GitOps repository is unavailable.");
  return { schema: IMAGE_SCHEMA, repo: origin.key, ...(application_origin ? { application_origin } : {}),
    commit, tree, target: target.name, target_sha256: yesTo(target).setup,
    image: k.image.replace("{commit}", commit), receipt_sha256: receipt };
}
type ImageSubject = ReturnType<typeof imageSubject>;
const imageFile = (p: Pick<Place, "recordDir">, target: TargetSpec, commit: string) => join(p.recordDir, "images", yesTo(target).setup + "-" + commit + ".json");

function checkedImage(doc: Obj, target: TargetSpec, subject: ImageSubject): string {
  const digest = doc["image_digest"];
  const pub = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519",
    x: Buffer.from(signedImage(target)!.image_signer!, "hex").toString("base64url") } });
  if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest) ||
      !isDeepStrictEqual(doc, { ...subject, image_digest: digest, signature: doc["signature"] }) ||
      signedRecordProblem(doc, "image", pub)) throw new Error("The builder signature or image identity does not match this release.");
  return digest;
}

function imagePin(p: Place, target: TargetSpec, commit: string, receipt: BuildReceipt | null): string | null {
  if (!receipt) return null;
  try {
    const subject = imageSubject(p, target, commit, receipt.sha256);
    return checkedImage(imageDocument(imageFile(p, target, commit), 8192), target, subject);
  } catch { return null; }
}

// An unrelated recheck of the same tree must neither supersede nor authorize an image.
async function receiptForTarget(p: Place, target: TargetSpec, commit: string, expected?: Place["phaseBuild"], incoming?: Obj, chosen?: ReceiptFile[]) {
  let hash: string | undefined;
  if (signedImage(target)?.image_signer) {
    try {
      if (!FULL_SHA.test(commit)) throw new Error();
      const doc = incoming ?? imageDocument(imageFile(p, target, commit), 8192);
      if (typeof doc["receipt_sha256"] !== "string") throw new Error();
      hash = doc["receipt_sha256"];
      checkedImage(doc, target, imageSubject(p, target, commit, hash));
    } catch { return { why: "Import a valid signed image statement for this exact target and commit." }; }
  }
  return verifiedReceipt(p.repoDir, p.recordDir, commit, chosen, expected, hash);
}

export async function imageEvidence(p: Place, target: TargetSpec, commit: string, file: string, signingHash?: string): Promise<Obj> {
  if (signingHash !== undefined) {
    const subject = imageSubject(p, target, commit, signingHash);
    const meta = imageDocument(file, 4 * 1024 * 1024);
    const digest = meta["containerimage.digest"], descriptor = meta["containerimage.descriptor"] as Obj | undefined;
    const provenance = meta["buildx.build.provenance"] as { invocation?: { configSource?: { uri?: unknown; digest?: Obj } } } | undefined;
    const source = provenance?.invocation?.configSource;
    const uri = typeof source?.uri === "string" ? source.uri.split("#")[0]! : "";
    if (meta["image.name"] !== subject.image || typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest) || descriptor?.["digest"] !== digest ||
        source?.digest?.[commit.length === 40 ? "sha1" : "sha256"] !== commit || parseRemote(uri)?.key !== subject.repo ||
        (subject.application_origin && !isDeepStrictEqual(gitopsOrigin(uri), subject.application_origin)))
      throw new Error("BuildKit must identify the target image tag, Git origin and revision, with matching image and descriptor digests.");
    if (!process.env["LOKI_RECEIPT_SIGNING_KEY_FILE"] && !process.env["LOKI_RECEIPT_SIGNING_KEY"])
      throw new Error("Select the trusted builder signing key explicitly.");
    const doc = signDeployRecord({ ...subject, image_digest: digest }, loadSigningKey(false));
    if (!doc) throw new Error("The configured builder key could not sign this image.");
    checkedImage(doc, target, subject);
    return doc;
  }
  const doc = imageDocument(file, 8192);
  const receipt = await receiptForTarget(p, target, commit, undefined, doc);
  if ("why" in receipt) throw new Error("Import requires a signed image and its exact VERIFIED build receipt.");
  const subject = imageSubject(p, target, commit, receipt.sha256);
  const digest = checkedImage(doc, target, subject);
  const path = imageFile(p, target, commit);
  ensureSub(p.recordDir, "images");
  try {
    writeFileSync(path, JSON.stringify(doc) + "\n", { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST" || imagePin(p, target, commit, receipt) !== digest)
      throw new Error("Cannot import this image. Reconcile existing evidence before changing a pinned build.");
  }
  return { target: target.name, commit, image_digest: digest, receipt_sha256: receipt.sha256 };
}

/** The customer exporter signs observed facts. Loki can print a request but
 * never signs the observation on the exporter's behalf or contacts a cluster. */
type ReadPlace = Pick<Place, "repoDir" | "recordDir" | "lines">;
const controllerAge = 300_000;
const CONTROLLER_HOLD = "A fresh controller report must confirm the applied configuration and serving image for this GitOps deployment.";
function controllerScope(p: ReadPlace, t: TargetSpec, s: Standing) {
  const g = t.gitops;
  if (t.provider !== "gitops" || !g?.controller_signer || !g.controller_id || !g.image_signer ||
      g.image_signer === g.controller_signer || !s.commit || !s.image_digest || s.target !== t.name ||
      !t.environments.includes(s.environment) || s.rehearsal || !atSetup(p.lines, t, s)) return;
  const source = gitopsSource(p.repoDir), move = completed(p.lines, s.deploy);
  const read = gitopsReadback(p.lines, source), config = move && read.evidence(move);
  if (!source || !move || config?.state !== "confirmed" || !read.current(s) ||
      nowOf(move)?.image_digest !== s.image_digest || !Number.isFinite(Date.parse(move.at))) return;
  if (move.kind === "deploy") {
    const statement = moveStatement(p.recordDir, move);
    if (!statement || statement.exit_code !== 0 || statement.end !== "held" || statement.rollback_attempted !== false ||
        statement.configuration_commit !== config.commit || statement.configuration_attempt !== undefined ||
        statement.receipt_sha256 !== move.data.image_receipt_sha256 || statement.image_digest !== s.image_digest) return;
  } else {
    const original = typeof move.data.rolled_back_deploy === "string" && completed(p.lines, move.data.rolled_back_deploy);
    if (!original || !decisionStatement(p.recordDir, move, original)) return;
  }
  if (s.state === "live") {
    const acceptance = read.report(move);
    if (!acceptance || !decisionStatement(p.recordDir, acceptance, move)) return;
  }
  const doc = imageDocument(imageFile(p, t, s.commit), 8192);
  if (typeof doc.receipt_sha256 !== "string" || doc.receipt_sha256 !== move.data.image_receipt_sha256) return;
  const subject = imageSubject(p, t, s.commit, doc.receipt_sha256);
  if (checkedImage(doc, t, subject) !== s.image_digest) return;
  const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519",
    x: Buffer.from(g.controller_signer, "hex").toString("base64url") } });
  const observer = kidOf(key), workers = trustedKeys(p.repoDir);
  if (pubFor(observer) || workers.bad.length || workers.keys.has(observer)) return;
  const request = {
    schema: "loki.gitops.request/1", controller_id: g.controller_id, repo: subject.repo,
    source_sha256: source, target: t.name, target_sha256: subject.target_sha256, environment: s.environment,
    deployment: s.deploy, deployed_at: move.at, commit: s.commit, tree: subject.tree,
    receipt_sha256: subject.receipt_sha256, configuration_commit: config.commit,
    namespace: (g.namespace ?? "default").replaceAll("{environment}", s.environment),
    workload: t.name.toLowerCase().replace(/[^a-z0-9-]/g, "-"), image: subject.image,
    image_digest: s.image_digest, replicas: g.replicas ?? 1,
  };
  return { request, request_sha256: createHash("sha256").update(JSON.stringify(request)).digest("hex"), key };
}
type ControllerScope = NonNullable<ReturnType<typeof controllerScope>>;
function inspectReport(scope: ControllerScope, obj: unknown) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  const doc = obj as Obj;
  const { schema, request_sha256, observed_at, applied_configuration_commit, serving_image_digest,
    generation, observed_generation, replicas, updated_replicas, ready_replicas, available_replicas, healthy, signature } = doc;
  const time = typeof observed_at === "string" ? Date.parse(observed_at) : NaN;
  if (schema !== "loki.gitops.observation/1" || scope.request_sha256 !== request_sha256 ||
      !Number.isFinite(time) || new Date(time).toISOString() !== observed_at || time < Date.parse(scope.request.deployed_at) ||
      !configurationOid(applied_configuration_commit) || typeof serving_image_digest !== "string" ||
      !/^sha256:(?!0{64}$)[a-f0-9]{64}$/.test(serving_image_digest) || typeof healthy !== "boolean" ||
      ![generation, observed_generation, replicas, updated_replicas, ready_replicas, available_replicas]
        .every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0) ||
      !isDeepStrictEqual(doc, { schema, request_sha256, observed_at, applied_configuration_commit, serving_image_digest,
        generation, observed_generation, replicas, updated_replicas, ready_replicas, available_replicas, healthy, signature }) ||
      signedRecordProblem(doc, "controller observation", scope.key)) return;
  const matches = healthy && generation !== 0 && observed_generation === generation &&
    applied_configuration_commit === scope.request.configuration_commit && serving_image_digest === scope.request.image_digest &&
    [replicas, updated_replicas, ready_replicas, available_replicas].every(n => n === scope.request.replicas);
  return { time, matches, doc };
}

/** A newer signed mismatch supersedes good news. Conflicting reports at the
 * same instant hold until a later observation. Never search back for a pass. */
function lastController(rows: ReadLine[], scope: ControllerScope) {
  let latest: ReturnType<typeof inspectReport>;
  for (const l of rows) {
    if (l.kind !== "controller" || l.data.deployment !== scope.request.deployment) continue;
    const next = inspectReport(scope, l.data.observation);
    if (!next || !l.trusted || l.target !== scope.request.target || l.environment !== scope.request.environment ||
        l.commit !== scope.request.commit || (latest && next.time < latest.time)) throw new Error(CONTROLLER_HOLD);
    if (latest && next.time === latest.time && (!latest.matches || !isDeepStrictEqual(latest.doc, next.doc))) next.matches = false;
    latest = next;
  }
  return latest;
}

export function controllerObservation(p: ReadPlace, target: TargetSpec, s: Standing) {
  const lines = moveJournal(p.recordDir, target.name, true);
  return lines && observedController(p, target, s, lines);
}

// Only the acceptance that owns a signed in-progress row may look through it.
// Its caller has reopened the entire journal and matched that one row exactly.
function observedController(p: ReadPlace, target: TargetSpec, s: Standing, lines: ReadLine[]) {
  try {
    const current = standing(lines, target.name, s.environment);
    const policy = productionPolicy(p.repoDir).targets.find(t => t.name === target.name);
    if (!current || !policy || !isDeepStrictEqual(policy, target) ||
        current.deploy !== s.deploy || current.commit !== s.commit || current.state !== s.state ||
        current.image_digest !== s.image_digest || !isDeepStrictEqual(completed(lines, s.deploy), completed(p.lines, s.deploy))) return null;
    const scope = controllerScope({ ...p, lines }, target, current);
    const report = scope && lastController(lines, scope), now = Date.now();
    if (!report?.matches || now < report.time || now >= report.time + controllerAge) return null;
    return { controller_verified: true as const, controller_observed_at: new Date(report.time).toISOString(),
      controller_valid_until: new Date(report.time + controllerAge).toISOString() };
  } catch { return null; }
}

export function controllerEvidence(p: Place, target: TargetSpec, environment: Environment, deployment: string, file?: string) {
  const incoming = file ? imageDocument(file, 8192) : null;
  return withGate(`${shipFile(p.recordDir)}.gate`, () => {
    const lines = moveJournal(p.recordDir, target.name, true);
    const current = lines && standing(lines, target.name, environment);
    if (!current || !lines || current.deploy !== deployment || changedSince(p, lines, target.name)) throw new Error(CONTROLLER_HOLD);
    const scope = controllerScope({ ...p, lines }, target, current);
    if (!scope) throw new Error(CONTROLLER_HOLD);
    const { request, request_sha256 } = scope;
    if (!incoming) return { request, request_sha256 };
    const seen = lastController(lines, scope), next = inspectReport(scope, incoming), now = Date.now();
    if (!next || now < next.time || now >= next.time + controllerAge || (seen && next.time < seen.time)) throw new Error(CONTROLLER_HOLD);
    const repeat = seen && isDeepStrictEqual(seen.doc, next.doc);
    if (!repeat) appendShip(p.recordDir, { id: newShipId(new Date(now)), at: new Date(now).toISOString(),
      kind: "controller", target: target.name, environment, commit: current.commit, by: null,
      data: { deployment, observation: incoming } });
    const retained = moveJournal(p.recordDir, target.name, true);
    const last = retained && lastController(retained, scope);
    if (!last || !isDeepStrictEqual(last.doc, next.doc)) throw new Error(CONTROLLER_HOLD);
    return { recorded: true, deployment, request_sha256, controller_verified: last.matches,
      controller_observed_at: new Date(last.time).toISOString(), controller_valid_until: new Date(last.time + controllerAge).toISOString() };
  });
}

/** A target name may now point to a different place. Only a signed move to this exact configuration proves the current environment. */
export function atSetup(lines: readonly ReadLine[], target: TargetSpec, there: Standing): boolean {
  const move = lines.findLast((l) => l.trusted && l.id === there.deploy && l.target === target.name && l.environment === there.environment && isMove(l));
  return move?.data["target_sha256"] === yesTo(target).setup;
}
/** A torn row can hide a later owner. Use the stricter read when dispatch depends on signed ownership.
 * Older unsigned observations do not move a build or authorize a deployment. */
export function moveJournal(dir: string, target: string, rehearsal: boolean): ReadLine[] | null {
  if (!rehearsal) return readShip(dir);
  const { lines, wellFormed } = readShipJournal(dir);
  const matters = (l: ReadLine) => l.kind === "approval" ||
    (l.target === target && ["deploy", "rollback", "accept", "yes", "database", "program", "controller", "migration_review", "migration_effect", "migration_intent", "migration_close", "run_close", "recovery"].includes(l.kind));
  return wellFormed && lines.every((l) => l.trusted || !matters(l)) ? lines : null;
}

/** Check the decision inputs again while holding the gate. A finished intervening move is as significant as one still running. */
export function changedSince(p: Place, latest: readonly ReadLine[], target: string): boolean {
  const relevant = (rows: readonly ReadLine[]) => rows.filter((l) => l.trusted && ((l.target === target && (isMove(l) || l.kind === "yes" || l.kind === "database" || l.kind === "migration_review" || l.kind === "migration_effect" || l.kind === "migration_close" || l.kind === "run_close" || l.kind === "recovery")) || l.kind === "approval"));
  return JSON.stringify(p.policy) !== JSON.stringify(productionPolicy(p.repoDir)) || JSON.stringify(relevant(p.lines)) !== JSON.stringify(relevant(latest));
}
const withdrawal = (l: ReadLine): boolean => l.kind === "yes" && l.data["withdrawn"] === true;
/** The yes that counts now: to this target as it is set up, for this build (null: for the target itself, so its database), not from before the build
 *  was taken back (going there again is a new decision), and not one the same person has withdrawn since. A withdrawal with no build takes back all of theirs here. */
export function yesLine(lines: readonly ReadLine[], target: TargetSpec, environment: Environment, commit: string | null, previewWrites = false, only?: readonly string[]): ReadLine | null {
  const here = (l: ReadLine): boolean => l.trusted && l.target === target.name && l.environment === environment && l.commit === commit;
  const setup = yesTo(target).setup;
  const withdrawnAfter = (from: number, by: string): boolean => lines.slice(from + 1).some((l) => l.trusted && withdrawal(l) &&
    l.by === by && l.target === target.name && l.environment === environment && (l.commit === null || l.commit === commit));
  const at = lines.findLastIndex((l, i) => l.kind === "yes" && here(l) && !!l.by?.trim() && (!only || only.includes(l.by)) && (l.data["preview_writes"] === true) === previewWrites &&
    !withdrawal(l) && !withdrawnAfter(i, l.by));
  if (at < 0 || lines[at]!.data["setup"] !== setup) return null;
  const takenBack = commit !== null && lines.slice(at + 1).some((l) => here(l) && !!(l.data["rolled_back"] as { to?: string | null } | null | undefined)?.to);
  return takenBack ? null : lines[at]!;
}
/** The build a change is measured from: what is there now. A move that was cut off before it touched the data counts for nothing here: read as the
 *  base, its own schema change would never be made and its holds never asked. */
const baseStanding = (lines: readonly ReadLine[], target: string, environment: Environment): Standing | null =>
  standing(lines.filter((l) => l.kind !== "deploy" || l.data["end"] !== "started" || !!l.data["data"]), target, environment);
/** The history a schema change is measured over: without the builds whose interrupted reversal was established as complete, so they run again. */
function schemaHistory(lines: readonly ReadLine[]): ReadLine[] {
  const reversed = reversedSnapshots(lines), ended = new Set(completedWrites(lines, "reversal").map((w) => w.data["move"]));
  return lines.filter((l) => !(l.kind === "deploy" && closeOf(lines, l.id)?.data["direction"] === "forward" &&
      settledAs(closeOf(lines, l.id)!.data["observed"], "forward") === "unchanged") && !(l.kind === "deploy" && reversed.has(String((l.data["data"] as KeptStep | undefined)?.snapshot))) &&
    !(l.kind === "rollback" && l.data["end"] === "started" && ended.has(l.id)));
}
/** Forward writes a named approver established as complete, or whose reversal a named approver closed without all of it having run, while the move that
 *  made them still stands: they are not run again. */
function closedRuns(lines: readonly ReadLine[], target: string, environment: Environment): KeptStep[] {
  const standingMoves = new Set(layersOf(lines, target, environment).flatMap((x) => x.deploys.map((d) => d.id)));
  const reversed = reversedSnapshots(lines);
  const unrecorded = completedWrites(lines, "forward").filter((w) => w.target === target && w.environment === environment && standingMoves.has(String(w.data["move"])))
    .map((w) => closedStep(lines, String(w.data["move"])));
  // A forward write the move recorded as stopped half way, then closed as complete. Its build never went in, so the measured base is still the one before it.
  const database = databaseLine(lines, target, environment)?.data["id"];
  const stopped = lines.filter((l) => l.trusted && l.kind === "deploy" && l.target === target && l.environment === environment && !!(l.data["data"] as KeptStep | null | undefined)?.left &&
    (l.data["data"] as KeptStep).database === database && (standingMoves.has(l.id) || !nowOf(l)?.commit) && settledAs(closeOf(lines, l.id)?.data["observed"], "forward") === "complete").map((l) => l.data["data"] as KeptStep);
  // Reversals go newest first. A closed one leaves in the database what did not go back: itself when closed as not run, and every older one. The build
  // went back all the same, so their files read as new again.
  const closed = new Set(lines.filter((l) => l.trusted && l.kind === "migration_close" && l.target === target && l.environment === environment &&
    l.data["direction"] === "reversal" && l.data["observed"] !== "partial").map((l) => l.data["snapshot"]));
  const applied = lines.flatMap((l) => {
    const step = l.trusted && l.kind === "deploy" ? (l.data["data"] as KeptStep | null | undefined) ?? closedStep(lines, l.id) : null;
    return step?.applied && step.database === database ? [{ id: l.id, step }] : [];
  });
  const under = applied.slice(0, applied.findLastIndex((x) => closed.has(x.step.snapshot)) + 1).filter((x) => standingMoves.has(x.id)).map((x) => x.step);
  return [...unrecorded, ...stopped, ...under].flatMap((step) => (step && !reversed.has(step.snapshot) ? [step] : []));
}
export function baseOf(lines: readonly ReadLine[], target: TargetSpec, environment: Environment): string | null {
  const prior = baseStanding(schemaHistory(lines), target.name, environment);
  if (!prior?.commit) return null;
  if (atSetup(lines, target, prior)) return prior.commit;
  const db = databaseLine(lines, target.name, environment);
  return db?.data["target_sha256"] === yesTo(target).setup && db.data["baseline_deploy"] === prior.deploy && db.data["baseline_commit"] === prior.commit ? prior.commit : null;
}

export interface Prepared {
  target: TargetSpec | null;
  change: Change | null;
  plan: MigrationPlan;
  receipt: BuildReceipt | null;
  gitops_source_sha256?: string;
  image_digest?: string;
  holds: HoldState[];
  hold_review_unavailable?: true;
  yes: ReadLine | null;
  refused: string[];
  /** the step a person can take now for the first thing that is missing: put this build in that environment first, or say yes to it */ next: "preview" | "staging" | "yes" | null;
}
export const rehearsalReview = (release: string, stage: string) => `rehearsal:${release}:${stage}`;
export const NEEDS: Record<Environment, Environment | null> = { preview: null, staging: "preview", production: "staging" };

const PROGRAM_EXPECTATION_REQUIRED = "This installation needs its signed program expectation and current coordinator decision. Use loki deploy program.";

/** Only a withdrawal recognized by the journal as retaining the prior installation can release a start. */
function releasedProgramStart(lines: readonly ReadLine[], start: ReadLine, index: number): boolean {
  if (!isMove(start) || start.kind !== "deploy" || !nowOf(start) || start.data["end"] !== "started" ||
      start.data["rehearsal"] !== true || start.data["provider"] !== "rehearsal" || start.data["data"]) return false;
  const group = lines.filter(l => l.id === start.id);
  const end = group[1];
  if (group.length !== 2 || group[0] !== start || !end?.trusted || end.kind !== "deploy" || isMove(end) ||
      end.data["end"] !== "withdrawn" || end.target !== start.target || end.environment !== start.environment ||
      end.commit !== start.commit || end.data["program_move"] !== start.data["program_move"] ||
      end.data["target_sha256"] !== start.data["target_sha256"] ||
      !isDeepStrictEqual(start.data["program_expectation"], end.data["program_expectation"]) ||
      !isDeepStrictEqual(start.data["program_source"], end.data["program_source"]) || !start.target || !start.environment)
    return false;
  const before = standing(lines.slice(0, index), start.target, start.environment);
  const after = standing([...lines.slice(0, index), start, end], start.target, start.environment);
  return isDeepStrictEqual(before, after);
}

/** A protected stage cannot be reset through an unguarded replacement or a rollback.
 * A new program may replace it after proving its own predecessor and coordinator. */
function programExpectationAt(p: Place, lines: readonly ReadLine[], a: Destination, target: TargetSpec) {
  const pin = p.programExpectation;
  const before = NEEDS[a.environment];
  const prior = before && standing(lines, a.target, before);
  const source = prior && lines.findLast(l => isMove(l) && l.kind !== "accept" && l.id === prior.deploy &&
    l.target === a.target && l.environment === before);
  const protectedAt = (environment: Environment) => lines.some((l, index) => l.trusted && l.kind === "deploy" &&
    l.target === a.target && l.environment === environment && l.data["program_expectation"] !== undefined &&
    (l.data["end"] === "withdrawn"
      ? !lines.some((start, at) => start.id === l.id && at < index && releasedProgramStart(lines, start, at))
      : !releasedProgramStart(lines, l, index)));
  if (!pin) return protectedAt(a.environment) || (before && protectedAt(before)) ? false : null;
  if (![pin.goal_sha256, pin.expectation_sha256, pin.composite_sha256].every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))) return false;
  if (!source) return before && protectedAt(before) ? false : null;
  const parent = source.data["program_move"];
  if (source.data["program_expectation"] === undefined) {
    if (before && protectedAt(before)) return false;
    return { deploy: source.id, program_move: typeof parent === "string" ? parent : null, environment: before, commit: prior?.commit ?? null };
  }
  if (!prior || source.kind !== "deploy" || source.data["end"] === "started" || source.commit !== prior.commit ||
      source.data["target_sha256"] !== yesTo(target).setup || typeof parent !== "string" || !parent ||
      !isDeepStrictEqual(pin, source.data["program_expectation"])) return false;
  return { deploy: source.id, program_move: parent, environment: before, commit: source.commit };
}

function programCoordinatorCurrent(p: Place, a: Destination & { program_move?: string }): boolean {
  const pin = p.programExpectation, coordinator = p.programCoordinator;
  if (!pin) return true;
  if (!coordinator || !a.program_move || coordinator.move !== a.program_move) return false;
  const rows = moveJournal(coordinator.recordDir, a.target, true);
  const current = rows?.findLast(l => l.kind === "program" && l.target === a.target && l.environment === a.environment);
  return !!current && current.id === a.program_move && current.commit === null && current.data["end"] === "started" &&
    current.data["pid"] === process.pid && current.data["reverse"] === false && current.data["goal_sha256"] === pin.goal_sha256 &&
    current.data["expectation_sha256"] === pin.expectation_sha256 && current.data["composite_sha256"] === pin.composite_sha256 &&
    (!p.writerArchive || (current.data["writer_protected_sha256"] === p.writerArchive.receipt_sha256 &&
      Array.isArray(current.data["writer_protected_members"]) && current.data["writer_protected_members"].some(member =>
        member?.tree === p.writerArchive!.tree && member?.archive_sha256 === p.writerArchive!.archive_sha256)));
}

export function completed(lines: readonly ReadLine[], id: string) {
  const seen = lines.filter((l) => l.id === id), end = seen.at(-1);
  return seen.every((l) => l.trusted) && seen.filter((l) => l.data["end"] !== "started").length === 1 &&
    end?.data["end"] !== "started" ? end : null;
}

type Destination = { target: string; environment: Environment };
export const REHEARSAL_CHANGED = "The local deployment or its signed record changed. Reconcile this rehearsal before proceeding.";
/** Local pointer identity only. It proves neither completion nor health. */
export function startPointerMatches(p: Place, a: Destination, deploy: string, commit: string): boolean {
  return siteMatches(p, a, deploy, commit, true);
}
function siteMatches(p: Place, a: Destination, deploy: string | null, commit: string | null, unconfirmed = false, writer?: WriterArchivePin): boolean {
  try {
    const dir = join(p.recordDir, "rehearsal"), file = join(dir, a.target + "." + a.environment + ".json");
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    if (folder && !folder.isDirectory()) return false;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (deploy === null || commit === null) return !stat && deploy === null && commit === null;
    if (!stat?.isFile() || stat.nlink !== 1) return false;
    const bytes = readFileSync(file, "utf8"), site = JSON.parse(bytes);
    if (writer || site.writer_protected !== undefined) {
      const placed = readInstalledWriterArchive(p.recordDir, a.target, a.environment);
      return !!writer && !!placed && placed.commit === commit && placed.deployment === deploy &&
        isDeepStrictEqual(writerArchivePin(placed), writer);
    }
    if (unconfirmed && (repeatedName(bytes) !== null || !isDeepStrictEqual(site, { commit, id: deploy }))) return false;
    return site.id === deploy && site.commit === commit;
  } catch { return false; }
}

/** A migration records one more start after applying its data. Kubernetes can
 * also record admission of the move and its immediate compensation. */
function reservation(p: Place, target: TargetSpec, environment: Environment, id: string, commit: string, kind: "deploy" | "rollback"): ReadLine | null {
  try {
    const all = moveJournal(p.recordDir, target.name, true);
    if (!all || p.rehearsalParent?.() === false) return null;
    const own = all.filter((l) => l.id === id);
    const starts = kind === "deploy" && !own[0]?.data["data"] && own[1]?.data["data"] ? 2 : 1;
    const admissions = own.slice(starts);
    if (!own.length || own.slice(0, starts).some(l => l.data["admission"] !== undefined || l.data["configuration_attempt"] !== undefined)) return null;
    if (target.provider === "gitops") {
      const source = gitopsSource(p.repoDir);
      if (!source || own.some(l => l.data["gitops_source_sha256"] !== source)) return null;
      if (admissions.some((l, i) => l.data["admission"] !== undefined || l.data["configuration_commit"] !== undefined ||
        l.data["configuration_sequence"] !== i + 1 || !configurationOid(l.data["configuration_attempt"]) ||
        (l.data["configuration_base"] !== "" && !configurationOid(l.data["configuration_base"])) ||
        l.data["configuration_previous"] !== (i ? admissions[i - 1]!.data["configuration_attempt"] : null))) return null;
    } else if (admissions.some((l, i) => target.provider !== "kubernetes" || i > (kind === "deploy" ? 1 : 0) ||
      l.data["admission"] !== (i ? "rollback" : kind) || !nowOf(l)?.template_sha256)) return null;
    return own.every((l) => l.trusted && l.kind === kind && l.target === target.name && l.environment === environment && l.commit === commit &&
      l.data["end"] === "started" && l.data["pid"] === process.pid && l.data["target_sha256"] === yesTo(target).setup) &&
      // A withdrawal stops a move before it writes (each write asks changedSince itself). It never takes this move's claim away:
      // what was written is still checked, and taken back if it fails.
      !changedSince({ ...p, lines: p.lines.filter((l) => !withdrawal(l)) }, linesFor(all.filter((l) => l.id !== id && !withdrawal(l)), target), target.name) ? own.at(-1)! : null;
  } catch { return null; }
}
const reserved = (...args: Parameters<typeof reservation>): boolean => !!reservation(...args);

/** A signed intent survives an interrupted push. It says which object to inspect,
 * never that the configuration branch or the serving application changed. */
function gitopsIntent(p: Place, target: TargetSpec, environment: Environment, id: string, commit: string,
    kind: "deploy" | "rollback", authorize: () => boolean, refresh?: () => Promise<boolean>) {
  let previous: string | null = null, sequence = 0;
  return { gitopsPush: { ...(refresh ? { refresh } : {}), current: (candidate: string | null, base: string) =>
    withGate(`${shipFile(p.recordDir)}.gate`, () => {
      const prior = reservation(p, target, environment, id, commit, kind);
      if (!prior || (prior.data["configuration_attempt"] ?? null) !== previous ||
          (prior.data["configuration_sequence"] ?? 0) !== sequence || (base !== "" && !configurationOid(base)) ||
          (candidate === null ? !base : !configurationOid(candidate)) || !windowOpen(target) ||
          !authorize() || !windowOpen(target)) return false;
      if (candidate === null) return true;
      appendShip(p.recordDir, { id, kind, commit, environment, by: prior.by, target: target.name, at: stamp(p.now()),
        data: { ...prior.data, configuration_attempt: candidate, configuration_base: base,
          configuration_previous: previous, configuration_sequence: ++sequence } });
      previous = candidate;
      return true;
    }) } };
}

/** Persist only the admitted identity. A restart must still observe the exact
 * template and healthy replicas before a later move can replace this one. */
function admissionRecord(p: Place, target: TargetSpec, environment: Environment, id: string, commit: string,
    kind: "deploy" | "rollback", installed = commit, operation = id) {
  if (target.provider !== "kubernetes") return {};
  return { kubernetesAdmitted: (evidence: Installation) => withGate(`${shipFile(p.recordDir)}.gate`, () => {
    const prior = reservation(p, target, environment, id, commit, kind);
    const admission = operation === id ? kind : "rollback";
    if (!prior || prior.data["admission"] !== (operation === id ? undefined : "deploy") ||
        !evidence.template_sha256 || !/^[0-9a-f]{64}$/.test(evidence.template_sha256)) return false;
    const now: Now = { ...templateOf(evidence), commit: installed, state: "unknown", healthy: false, url: null,
      ...(operation !== id ? { provider_id: operation } : {}) };
    appendShip(p.recordDir, { id, kind, commit, environment, by: prior.by, target: target.name, at: stamp(p.now()),
      data: { ...prior.data, admission, now } });
    return true;
  }) };
}

/** For a local rehearsal, the serving file, signed deployment and ledger must agree, even when a held rollback was later accepted. */
/** Read the signed installation independently of whether it is still the serving build.
 * An expansion can be superseded by retirement in the same verified rehearsal. */
function rehearsalDocument(p: Place, a: Destination, line: ReadLine, commit: string) {
  if ((line.kind !== "deploy" && line.kind !== "rollback") || line.target !== a.target || line.environment !== a.environment ||
      nowOf(line)?.commit !== commit || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(line.id) || line.data["statement"] !== `deploys/${line.id}.json`) return null;
  const statement = join(p.recordDir, "deploys", line.id + ".json");
  if (!lstatSync(statement).isFile()) return null;
  const doc = JSON.parse(readFileSync(statement, "utf8"));
  if (signedRecordProblem(doc, "local deployment") ||
      doc.schema !== DEPLOY_SCHEMA || doc.id !== line.id || doc.kind !== line.kind || doc.rehearsal !== true || doc.provider !== "rehearsal" ||
      doc.target !== a.target || doc.destination !== a.environment || doc.target_sha256 !== line.data["target_sha256"] ||
      doc.head_sha !== line.commit || (doc.rollback?.commit ?? doc.head_sha) !== commit) return null;
  if (line.data["program_expectation"] !== undefined || doc.program_expectation !== undefined) {
    if (!["program_move", "program_expectation", "program_source"].every(key => isDeepStrictEqual(line.data[key], doc[key]))) return null;
  }
  if (!isDeepStrictEqual(doc.writer_protected, line.data["writer_protected"])) return null;
  return doc;
}

/** The receipt for a past installation is evidence of a step, never of what is there now. */
export function installedInRehearsal(p: Place, a: Destination, line: ReadLine): boolean {
  try {
    const current = nowOf(line)?.commit;
    const doc = current && rehearsalDocument(p, a, line, current);
    if (!doc || doc.health_status !== "healthy") return false;
    if (line.kind === "rollback") return line.data["end"] === "rolled back" && doc.rollback_exit === 0 &&
      doc.rolled_back_deploy === line.data["rolled_back_deploy"];
    return doc.end === "accepted" && line.data["end"] === "accepted" && (!p.phaseBuild ||
      (doc.head_sha === p.phaseBuild.commit && doc.receipt_sha256 === p.phaseBuild.receipt_sha256 && doc.authorizing_run_id === p.phaseBuild.run));
  } catch { return false; }
}

export function rehearsalMatches(p: Place, a: Destination, now: Standing | null | undefined, exact = true): boolean {
  if (p.policy.targets.find((t) => t.name === a.target)?.provider !== "rehearsal") return !p.merged;
  try {
    if (!now?.commit) return (!now || now.state === "empty") && siteMatches(p, a, null, null);
    const line = completed(p.lines, now.deploy);
    if (!line) return false;
    const writer = line.data["writer_protected"] as WriterArchivePin | undefined;
    if (!siteMatches(p, a, line.id, now.commit, false, writer) ||
        (p.writerArchive && exact && !isDeepStrictEqual(writer, writerArchivePin(p.writerArchive)))) return false;
    const doc = rehearsalDocument(p, a, line, now.commit);
    if (!doc) return false;
    if (!p.merged || !exact) return true;
    if (line.commit !== p.merged.commit || doc.health_status !== "healthy") return false;
    if (line.kind === "rollback") return line.data["end"] === "rolled back" && doc.rollback_exit === 0;
    return line.commit === now.commit && line.data["end"] === "accepted" && doc.end === "accepted" &&
      isDeepStrictEqual(line.data["merged"], p.merged) && isDeepStrictEqual(doc.merged, p.merged);
  } catch { return false; }
}

/** A fresh baseline may occupy an empty location after upgrading from unbound history.
 * It cannot rely on that history to promote, roll back, or take over an occupied site. */
function rehearsalReady(p: Place, a: Destination & { commit: string }): boolean {
  if (p.pendingPreview) {
    const interrupted = standing(p.lines, a.target, a.environment);
    return !p.merged && a.environment === "preview" && interrupted?.state === "unknown" && interrupted.commit === a.commit &&
      interrupted.deploy === p.pendingPreview && siteMatches(p, a, interrupted.deploy, interrupted.commit);
  }
  const before = NEEDS[a.environment];
  if (before && !rehearsalMatches(p, { ...a, environment: before }, standing(p.lines, a.target, before))) return false;
  // An interrupted pre-data start or a failed attempt did not replace the current owner.
  // Still compare the actual site to that owner's evidence before retrying.
  const was = baseStanding(settled(p.lines).filter((l) => l.kind !== "deploy" || l.data["end"] !== "failed"), a.target, a.environment);
  if (was && completed(p.lines, was.deploy)?.data["writer_protected"] && !p.writerArchive) return false;
  if (rehearsalMatches(p, a, was, false)) return true;
  const old = was && completed(p.lines, was.deploy);
  return !p.merged && !!old && old.kind === "deploy" && old.data["end"] === "accepted" &&
    old.data["target_sha256"] === undefined && old.data["statement"] === undefined && siteMatches(p, a, null, null);
}

/** A single service cannot demonstrate that its callers can run against the next
 * version. Once reserved, keep the local target with its program across rollback,
 * retries and policy edits. A pre-upgrade program_move alone also occurs on
 * ordinary deployments, so it cannot positively identify a phased workspace. */
export function phaseRefusal(p: Place, t: TargetSpec, a: Destination, baseline?: string): string | null {
  if (t.provider !== "rehearsal" || p.phaseBuild) return null;
  const rows = p.lines.filter(l => l.trusted && l.target === t.name && l.data["rehearsal"] === true);
  const claimed = rows.some(l => l.kind === "program" ? Array.isArray(l.data["observations"]) :
    isMove(l) && (l.data["phased"] === true || l.data["phase_effects"] === true));
  if (!t.phase_effects && !claimed) {
    // Older rows lack the marker. A changed setup must not strip a prior program's protection.
    if (!rows.some(l => isMove(l) && l.data["program_move"] && l.data["target_sha256"] !== yesTo(t).setup)) return null;
  } else if (baseline && t.phase_effects && a.environment !== "production" &&
      !rows.some(l => l.kind === "program" || isMove(l) && (l.data["program_move"] || l.data["phased"] ||
        l.data["target_sha256"] !== yesTo(t).setup || l.environment === a.environment &&
        !(l.kind === "deploy" && l.data["end"] === "started" && !l.data["data"] && l.commit === baseline)))) {
    // Initial enrollment only. The ordinary staging gate also checks health,
    // configuration, signature and the preview's actual serving pointer.
    const preview = standing(rows, t.name, "preview");
    if ((a.environment === "preview" || preview?.commit === baseline) && safeGit(p.repoDir, ["rev-parse", "HEAD"]).trim() === baseline) return null;
  }
  return "This local target needs its signed phased program. Use loki deploy program to move or reverse it. Only the initial checked-out baseline can be seeded directly.";
}

/** Everything a move needs, and one sentence for each thing that is missing. A production move also asks a model for holds the rules did not see; a plan (judge false) does not. */
export async function prepare(p: Place, a: { target: string; environment: Environment; commit: string }, o: { judge?: boolean } = {}): Promise<Prepared> {
  return prepareBuild(p, a, preflightPolicy, o.judge !== false);
}

/** Non-recording counterpart to prepare. No deployment caller can opt out of the real policy decision. */
export function inspectBuild(p: Place, a: Destination & { commit: string }): Promise<Prepared> {
  return prepareBuild(p, a, inspectDeployPolicy, false);
}

async function prepareBuild(p: Place, a: Destination & { commit: string }, decide: typeof policyRefusal, judge: boolean, localRehearsal = false,
    chosen?: ReceiptFile[]): Promise<Prepared> {
  const target = p.policy.targets.find((t) => t.name === a.target) ?? null;
  const lines = target ? linesFor(p.lines, target) : p.lines;
  const got: Prepared = { target, change: null, plan: { migrations: [], problems: [] }, receipt: null, holds: [], yes: null, refused: [], next: null };
  const no = (why: string): void => void got.refused.push(why);
  const refusal = decide(p.repoDir, a, p.env);
  if (refusal) no(refusal);
  const unusable = target ? adapterRefusal("deploy", target.provider, p.env) : null;
  if (unusable) no(unusable);
  if (!target) {
    if (!refusal) no(`no target ${a.target} is set up: list it under production.targets in .loki/policies.json`);
    return got;
  }
  if (target.provider === "gitops") {
    const source = gitopsSource(p.repoDir);
    if (!source) { no("The original GitOps checkout and origin could not be identified."); return got; }
    got.gitops_source_sha256 = source;
  }
  const interrupted = unfinishedAcceptance(lines, target.name, a.environment);
  if (interrupted) { no(interrupted); return got; }
  const lost = cutOff(lines, target, a.environment);
  if (lost) { no(cutOffSay(lost)); return got; }
  const independent = phaseRefusal(p, target, a, a.commit);
  if (independent) { no(independent); return got; }
  if (programExpectationAt(p, lines, a, target) === false) { no(PROGRAM_EXPECTATION_REQUIRED); return got; }
  const ordered = p.phaseBuild ?? p.expectedBuild ?? p.merged;
  const expected = ordered ?? p.deliveryBuild;
  const receipt = await receiptForTarget(p, target, a.commit, expected, undefined, chosen);
  if ("why" in receipt) {
    if (a.environment === "production") no(`production needs a VERIFIED build: ${receipt.why}${receipt.older ? `. Nothing seals the same commit again: make the next change with loki start, and deploy the build that it seals VERIFIED` : ""}`);
  } else got.receipt = receipt;
  if (signedImage(target)?.image_signer) {
    const pin = imagePin(p, target, a.commit, got.receipt);
    if (!pin) {
      no("Import the signed image for this target, commit and VERIFIED receipt with loki deploy image import before moving it.");
      return got;
    }
    got.image_digest = pin;
  }
  if (expected && ((ordered && target.provider !== "rehearsal") || (p.phaseBuild && a.environment === "production") ||
      a.commit !== expected.commit || got.receipt?.run_id !== expected.run || got.receipt.sha256 !== expected.receipt_sha256))
    no(ordered ? "Each ordered deployment needs the reviewed build and its original verification receipt." :
      "Automatic delivery needs the original verification receipt for the approved change.");
  const before = NEEDS[a.environment];
  if (target.preview_writes) {
    if (!yesLine(p.lines, target, "preview", null, true)) no("The isolated preview fixture needs a named approval for this target and its exact check hashes.");
    if (before) {
      const preview = lines.findLast((l) => l.trusted && l.kind === "deploy" && l.environment === "preview" && l.target === target.name && l.commit === a.commit);
      const writes = (preview?.data["checks"] as AfterDeploy | undefined)?.preview_writes;
      if (writes?.state !== "shown" || writes.target_sha256 !== yesTo(target).setup) no("This build has no passing isolated preview check for the current target.");
    }
  }
  if (before) {
    const there = standing(lines, target.name, before);
    if (!target.environments.includes(before)) no(`${a.environment} comes after ${before}, and target ${target.name} has no ${before} environment`);
    else if (!there || (there.commit !== a.commit && !(a.environment === "staging" && before === "preview" &&
        target.provider === "rehearsal" && p.phasedPreview?.(there, a.commit)))) {
      got.next = before === "production" ? null : before;
      no(`this build is not on ${before} yet: loki deploy to ${before} --target ${target.name} --commit ${a.commit.slice(0, 12)}`);
    }
    else if (got.gitops_source_sha256 && completed(lines, there.deploy)?.data["gitops_source_sha256"] !== got.gitops_source_sha256)
      no("The prior environment was not confirmed from this GitOps checkout. Repeat the preceding stage with the original source.");
    else if (got.image_digest && there.image_digest !== got.image_digest) no("The previous environment did not run this signed image. Repeat the preceding deployment before promotion.");
    else if (there.state !== "live" || !there.healthy) {
      const open = there.state === "unknown" ? openMove(lines, target, before) : null;
      const next = there.state === "held" ? acceptCommand(target.name, before, there.deploy) :
        open?.reconcile ? reconcileRunCommand(target.name, before, open.move.id) : deployAgain(target.name, before, a.commit);
      no(`this build is on ${before} but ${there.state === "live" ? "nobody saw it answer there" : `it is ${there.state === "held" ? "held" : "in an unknown state"} there`}: ${next}`);
    }
    else if (got.gitops_source_sha256 && !gitopsReadback(lines, got.gitops_source_sha256).current(there))
      no("The prior GitOps stage needs one signed operator confirmation for its original configuration.");
    else if (target.provider === "gitops" && !controllerObservation(p, target, there)) no(CONTROLLER_HOLD);
    else if (!atSetup(lines, target, there)) {
      got.next = before === "production" ? null : before;
      no(`the target changed or its prior configuration is unknown. Deploy this build to ${before} again before promoting it`);
    }
  }
  if (a.environment === "production") {
    const there = standing(lines, target.name, "production");
    const stage = limitedStage(target, DEPLOY_ADAPTERS[target.provider], a.commit, there?.state === "live" ? there.commit : null, p.env);
    if (stage && "refused" in stage) {
      no(stage.refused);
      const next = noControl(lines, target, there);
      if (next) no(next);
    }
  }
  if (dataWaits(lines, target, a.environment).length) no(`the last rollback of ${a.environment} still has data to take back: when the earlier build runs there, ${acceptCommand(target.name, a.environment, standing(lines, target.name, a.environment)?.deploy)}`);
  const db = databaseLine(p.lines, target.name, a.environment);
  const issue = databaseProblem(p, target, a.environment);
  if (issue) no(issue);
  const prior = baseStanding(lines, target.name, a.environment);
  if (got.gitops_source_sha256 && prior?.commit) {
    const original = completed(lines, prior.deploy)?.data["gitops_source_sha256"];
    // An older journal can only be re-established by recording the same revision.
    if (original !== got.gitops_source_sha256 && (original !== undefined || prior.commit !== a.commit))
      no("The installed build belongs to an unconfirmed GitOps checkout. Review the original location before changing it.");
  }
  if (target.provider === "gitops" && prior?.commit && prior.state !== "live" && prior.commit !== a.commit) {
    // Retrying the same application revision does not run its migrations a
    // second time. The last attempt alone cannot release the original hold.
    const layer = layersOf(lines, target.name, a.environment).at(-1);
    const history = gitopsReadback(lines, got.gitops_source_sha256 ?? null);
    const lastAccepted = layer?.deploys.findLastIndex(l => l.kind === "accept" && !!history.confirmation(l)) ?? -1;
    if (layer?.commit === prior.commit && layer.deploys.slice(lastAccepted + 1).some(l => l.trusted && l.kind === "deploy" &&
        ((l.data["data"] as KeptStep | undefined)?.applied || !!closedStep(lines, l.id))))
      no("A GitOps deployment with an applied migration is unconfirmed. Reconcile the cluster and database before another build. Retry only the same build or request an authorized rollback.");
  }
  const base = baseOf(lines, target, a.environment);
  const confirming = db && databaseStatus(p.lines, target, a.environment) === "baseline_required";
  if ((confirming && (!got.receipt || base !== a.commit || db.data["baseline_commit"] !== a.commit)) ||
      (db && prior?.commit && !atSetup(lines, target, prior) && base !== a.commit)) no("Deploy the verified database baseline on this target before changing it.");
  got.change = changeOf(p.repoDir, base, a.commit);
  got.plan = migrationsOf(got.change, readAt(p.repoDir, a.commit));
  for (const ran of closedRuns(lines, target.name, a.environment)) {
    const names = new Set(ran.proof.names), same = got.plan.migrations.filter((m) => names.has(m.name));
    if (!same.length) continue;
    if (migrationsSha(same) !== ran.proof.sha256) no("A migration that already ran on this database was changed since. Put it back and add a new migration.");
    else got.plan = { ...got.plan, migrations: got.plan.migrations.filter((m) => !names.has(m.name)) };
  }
  for (const x of got.plan.problems) no(x);
  if (got.plan.migrations.length && !target.database) no(`this build changes the database schema (${got.plan.migrations[0]!.name}) and target ${target.name} names no database, so the change cannot be proven`);
  else if (got.plan.migrations.length && !databaseProvider(target)) no(adapterRefusal("database", target.database!.provider, p.env)!);
  else if (got.plan.migrations.length && adapterRefusal("database", target.database!.provider, p.env)) no(adapterRefusal("database", target.database!.provider, p.env)!);
  else if (got.plan.migrations.length && !databaseLine(lines, target.name, a.environment)) no(`this build changes the database schema and ${a.environment} has no database yet: loki deploy database create --target ${target.name} --environment ${a.environment}`);
  if (!got.refused.length && target.database?.drain && got.plan.migrations.length &&
      !await migrationReady(p, target, a.environment, got.plan.migrations)) no(DRAIN_HOLD);
  if (target.provider === "rehearsal" && !got.refused.length &&
      (!moveJournal(p.recordDir, a.target, true) || !rehearsalReady({ ...p, lines }, a))) no(REHEARSAL_CHANGED);
  // A later yes by somebody who is not an approver does not hide an approver's: only theirs count where a list is set.
  if (a.environment === "production" || target.approvers) got.yes = yesLine(p.lines, target, a.environment, a.commit, false, target.approvers);
  if (target.approvers && (!got.yes?.by || !target.approvers.includes(got.yes.by))) {
    got.next = "yes";
    no(`A service owner must approve this build for ${target.name} in ${a.environment}. ${target.approvers.join(" or ")} can: loki deploy yes --target ${target.name} --environment ${a.environment} --commit ${a.commit.slice(0, 12)} --by "<name>"`);
  }
  if (a.environment !== "production") return got;
  if (p.merged && got.yes) {
    // The existing --via approval is signed. Scope this one to this bundle and this staging result.
    // Journal order still places the approval after acceptance when timestamps coincide.
    const stage = standing(lines, target.name, "staging"), release = p.merged.release_sha256;
    const index = p.lines.findLastIndex((line) => line.trusted && line.kind === "deploy" && line.id === stage?.deploy &&
      line.commit === a.commit && line.data["end"] === "accepted" && (line.data["merged"] as Obj)?.["release_sha256"] === release);
    if (!stage || index < 0 || p.lines.indexOf(got.yes) <= index || !p.policy.approvers.some((x) => x.name === got.yes?.by) ||
        got.yes.data["via"] !== rehearsalReview(release, stage.deploy)) got.yes = null;
  }
  const saidBefore = p.lines.some((l) => l.trusted && l.kind === "yes" && !withdrawal(l) && l.target === target.name && l.environment === "production" && l.commit === a.commit);
  if (localRehearsal && (target.provider !== "rehearsal" || !got.receipt || got.plan.migrations.length || got.yes))
    no("Review the changed build, policy or approval before rehearsal.");
  if (!got.yes && !localRehearsal && !got.refused.length) got.next = "yes";
  if (!got.yes && p.merged) no("production needs a yes for this exact release and staging result from a named approver");
  else if (!got.yes && !localRehearsal) no(`production needs a yes for ${target.name} and this build from a named person${saidBefore ? " (the one there is was withdrawn, or was said before the build was taken back or the target was changed, or to another provider)" : ""}: loki deploy yes --target ${target.name} --environment production --commit ${a.commit.slice(0, 12)} --by "<name>"`);
  const asked = got.receipt?.asked ?? "";
  const found = holdsOf(got.change, asked);
  const more = got.refused.length || !judge ? [] : await moreHolds({ runDir: judgeDir(p.recordDir, a.commit.slice(0, 12)), repoDir: p.repoDir }, got.change, asked, found, p.env);
  if (more === null) got.hold_review_unavailable = true;
  got.holds = holdStates([...found, ...(more ?? [])], a.commit, p.policy, p.lines);
  for (const w of waitingFor(got.holds, a.commit, p.policy)) no(w);
  return got;
}

// ---------- the move ----------

/** Two requests in the same process still compete. Only the step of a particular program may run within its own parent move. */
export const running = (lines: readonly ReadLine[], target: string, environment: Environment, parent?: string): ReadLine | null =>
  settled(lines).findLast((l) => l.trusted && l.data["end"] === "started" && l.target === target && l.environment === environment &&
    !(l.kind === "program" && l.id === parent && l.data["pid"] === process.pid) && alive(l.data["pid"])) ?? null;
export const busyReason = (l: ReadLine): string => l.kind === "database" ? unconfirmedDatabase(l.id)
  : `${l.id} is moving ${l.kind === "program" ? `program ${String(l.data["program"])}` : "a build"} to ${l.environment} of ${l.target} now, wait for it to end`;

export type MoveEnd = "accepted" | "held" | "rolled back" | "failed";
export interface MoveResult { ok: boolean; refused: string[]; id: string | null; end: MoveEnd | null; statement: string | null; say: string[]; exit?: number /* how the provider command ended, when one ran */; unsure?: true /* it failed and the new build may still arrive: nobody knows what is there */ }
const refusedMove = (refused: string[]): MoveResult => ({ ok: false, refused, id: null, end: null, statement: null, say: [] });

// A signed retry watches the first dispatch. For an unsigned invocation the
// pending record prevents another dispatch until an operator reconciles it.
function pendingPipeline(lines: readonly ReadLine[], target: string, environment: Environment) {
  const prior = settled(lines).findLast(l => isMove(l) && l.target === target && l.environment === environment);
  return prior?.data["pipeline_pending"] && !runClosed(lines, prior.id) ? prior : undefined;
}
const runClosed = (lines: readonly ReadLine[], move: string): boolean => lines.some((l) => l.kind === "run_close" && l.trusted && l.data["move"] === move);
/** A command that may have run and recorded no result: its process is gone and Loki cannot read the target back, so it is not run over silently. */
function cutOff(lines: readonly ReadLine[], target: TargetSpec, environment: Environment): ReadLine | null {
  if (target.provider !== "command" && target.provider !== "cli") return null;
  const last = settled(lines).findLast((l) => isMove(l) && l.target === target.name && l.environment === environment);
  return last && last.data["end"] === "started" && !alive(last.data["pid"]) && !runClosed(lines, last.id) ? last : null;
}
export const reconcileRunCommand = (target: string, environment: Environment, move: string): string =>
  `loki deploy reconcile-data --target ${target} --environment ${environment} --move ${move}`;
const rollbackCommand = (target: string, environment: Environment, id: string): string =>
  `loki deploy rollback --target ${target} --environment ${environment} --expected-deploy ${id} --by "<name>" --reason "<why>"`;
const deployAgain = (target: string, environment: Environment, commit: string): string =>
  `loki deploy to ${environment} --target ${target} --commit ${commit.slice(0, 12)}`;
/** The newest move of an environment when a person still has to know about it: it has no recorded result, or one was recorded for it by hand.
 *  `reconcile` is true while `loki deploy reconcile-data --move` can still close it. */
export function openMove(lines: readonly ReadLine[], target: TargetSpec, environment: Environment): { move: ReadLine; closed: ReadLine | null; reconcile: boolean } | null {
  const move = settled(lines).findLast((l) => isMove(l) && l.target === target.name && l.environment === environment);
  if (!move || (move.data["end"] === "started" && alive(move.data["pid"]))) return null;
  const closed = lines.findLast((l) => l.kind === "run_close" && l.trusted && l.data["move"] === move.id) ?? null;
  const reconcile = [pendingPipeline(lines, target.name, environment), cutOff(lines, target, environment)].some((l) => l?.id === move.id);
  return closed || reconcile || move.data["end"] === "started" ? { move, closed, reconcile } : null;
}
/** A limited run that was started and recorded no result. The share is unknown, never zero. */
export function unrecordedShare(move: ReadLine): string | null {
  if (typeof move.data["limit_id"] !== "string" || move.data["limited"]) return null;
  const percent = typeof move.data["limit_percent"] === "number" ? `up to ${move.data["limit_percent"]}% of users` : "some users";
  return `A limited run was started (${move.data["limit_id"]}) and its result was not recorded: ${percent} may still be on ${String(move.commit).slice(0, 12)}. Check the share in your pipeline.`;
}
/** A limited release that stopped part way and still stands: who may be on it, and how to take it back. */
export function limitedShare(lines: readonly ReadLine[], target: TargetSpec, there: Standing | null | undefined): { up_to_percent: number; commit: string; take_back: string | null; say: string } | null {
  if (!there) return null;
  let row = completed(lines, there.deploy);
  if (row?.kind === "rollback" && row.data["end"] !== "rolled back") row = completed(lines, String(row.data["rolled_back_deploy"]));
  const x = row?.data["limited"] as LimitedRecord | undefined;
  if (!row?.commit || !x?.partial) return null;
  const open = openMove(lines, target, there.environment);
  const take_back = goesBackTo(lines, target, there.environment) ? rollbackCommand(target.name, there.environment, there.deploy!) : null;
  const first = open?.reconcile ? `${reconcileRunCommand(target.name, there.environment, open.move.id)}, then ` : "";
  return { up_to_percent: x.limit_percent, commit: row.commit, take_back,
    say: `Up to ${x.limit_percent}% of users may still be on ${row.commit.slice(0, 12)}. ${take_back ? `Take it back: ${first}${take_back}` : `Loki cannot take it back from here: put ${x.prior.slice(0, 12)} back in your pipeline.`}` };
}
/** Why production has no live build to compare a limited run with, and what to do about it; null when it has one or nothing at all. */
function noControl(lines: readonly ReadLine[], target: TargetSpec, there: Standing | null): string | null {
  if (!there || there.state === "live") return null;
  const limited = limitedShare(lines, target, there);
  if (limited) return limited.say;
  const open = openMove(lines, target, "production");
  if (open) {
    const share = unrecordedShare(open.move);
    const next = open.reconcile ? `Check production, then confirm that move: ${reconcileRunCommand(target.name, "production", open.move.id)}` : null;
    return [share, next].filter(Boolean).join(" ") || null;
  }
  return there.state === "held" ? `Production is held: ${acceptCommand(target.name, "production", there.deploy)}, or ${rollbackCommand(target.name, "production", there.deploy!)}` : null;
}
/** Said before a limited run, never a gate: a run that fails could not be taken back by Loki. */
export function noWayBack(lines: readonly ReadLine[], target: TargetSpec, commit: string): string | null {
  const there = standing(lines, target.name, "production");
  if (!target.exposure || there?.state !== "live" || !there.commit || there.commit === commit || earlier(lines, target, "production", commit).to) return null;
  return `Warning: the build live in production (${there.commit.slice(0, 12)}) was recorded under a different target configuration. If this limited run fails, Loki cannot take it back: be ready to put ${there.commit.slice(0, 12)} back in your pipeline.`;
}
const cutOffSay = (l: ReadLine): string => `An earlier ${l.kind} ${l.id} has no recorded result: it may or may not have run. Check ${l.environment}, then confirm that move: ${reconcileRunCommand(l.target!, l.environment!, l.id)}`;

export type RunClose = Destination & { move: string; observed?: string; by?: string; reason?: string };
export type RunCloseResult = { refused: string } | { run: { status: string; conclusion: string | null; url: string } | null; say: string; id?: string };
/** Close a move whose result was never recorded. The pipeline's original run is read first; otherwise a named person's statement stands. Nothing is run. */
export async function reconcileRun(p: Place, a: RunClose): Promise<RunCloseResult> {
  const refused = (why: string) => ({ refused: why });
  const session = sessionProblem(p.env);
  if (session) return refused(session);
  const target = p.policy.targets.find((t) => t.name === a.target);
  if (!target || !target.environments.includes(a.environment)) return refused(`${a.target} in ${a.environment} is not on the allow list in .loki/policies.json`);
  const journal = readShipJournal(p.recordDir);
  if (!journal.complete) return refused("The signed deployment history is missing or incomplete.");
  const lines = linesFor(journal.lines, target);
  if (a.observed !== undefined) {
    if (!a.by?.trim() || personOf(a.by, p.env) !== a.by) return refused("Name the person who looked: --by NAME.");
    if (target.approvers && !target.approvers.includes(a.by)) return refused(`${a.by} may not confirm this. ${target.approvers.join(" or ")} may.`);
    if (a.observed !== "deployed" && a.observed !== "not-deployed") return refused("Say what you found: --observed deployed or not-deployed.");
    if (!a.reason?.trim() || a.reason.length > 1000) return refused("Give the reason for this statement in up to 1000 characters: --reason TEXT.");
    const done = lines.find((l) => l.kind === "run_close" && l.trusted && l.data["move"] === a.move);
    if (done) return done.by === a.by && done.data["observed"] === a.observed && done.data["reason"] === a.reason ?
      { run: null, id: done.id, say: `Already recorded as ${done.id}.` } : refused("This move was already confirmed with a different statement.");
  }
  const move = [pendingPipeline(lines, target.name, a.environment), cutOff(lines, target, a.environment) ?? undefined].find((l) => l?.id === a.move);
  if (!move) return refused("No move with that ID is waiting for a result in this environment.");
  if (move.data["end"] === "started" && alive(move.data["pid"])) return refused("That move is still running.");
  let run: { status: string; conclusion: string | null; url: string } | null = null;
  if (target.provider === "pipeline" && typeof move.data["pipeline_pending"] === "string") {
    try {
      run = await readPipelineRun({ target, repoDir: p.repoDir,
        secrets: stepSecrets({ recordDir: p.recordDir, target: target.name, environment: a.environment }, target, "deploy", p.env, p.now()) }, move.data["pipeline_pending"]);
    } catch { /* unreadable: the statement of a person is what is left */ }
  }
  let share = "";
  if (target.provider === "pipeline" && typeof move.data["limit_id"] === "string") {
    // The limited run has an id of its own, and it can still be moving its share.
    const limited = await readPipelineRun({ target, repoDir: p.repoDir,
      secrets: stepSecrets({ recordDir: p.recordDir, target: target.name, environment: a.environment }, target, "deploy", p.env, p.now()) }, move.data["limit_id"]).catch(() => null);
    if (limited && limited.status !== "completed") return refused(`The limited run is not over (${limited.status}): ${limited.url}. It may still write, so nothing is closed.`);
    const note = unrecordedShare(move);
    if (note) share = ` ${limited ? `The limited run ended ${limited.conclusion ?? "with no result"}: ${limited.url}.` : "The limited run could not be read."} ${note}`;
  }
  if (run && run.status !== "completed") return refused(`The original run is not over (${run.status}): ${run.url}. It may still write, so nothing is closed.`);
  const read = (run ? `The original run ended ${run.conclusion ?? "with no result"}: ${run.url}.` :
    target.provider === "pipeline" ? "The original run could not be read." : "This provider keeps no run Loki can read.") + share;
  if (a.observed === undefined) return { run, say: `${read} Nothing was changed. After checking ${a.environment}: ${reconcileRunCommand(target.name, a.environment, a.move)} --observed deployed|not-deployed --by NAME --reason TEXT` };
  return withGate(`${shipFile(p.recordDir)}.gate`, (): RunCloseResult => {
    const latest = readShipJournal(p.recordDir);
    if (!latest.complete || changedSince({ ...p, lines: journal.lines }, latest.lines, target.name)) return refused("The deployment history changed meanwhile. Run the command again.");
    const row = appendShip(p.recordDir, { id: newShipId(p.now()), kind: "run_close", at: stamp(p.now()), target: target.name, environment: a.environment, commit: move.commit, by: a.by!,
      data: { move: move.id, observed: a.observed, reason: a.reason, ...(run ? { run } : {}) } });
    return { run, id: row.id, say: `${read} Recorded ${row.id}: ${a.observed}. Nothing was run and the environment is not marked healthy; the next move goes through every check.` };
  });
}

/** The part of a data step that is kept: no SQL and no value, only names, digests, counts and what happened. */
type KeptStep = Omit<DataStep, "migrations">;
const kept = ({ migrations: _sql, ...s }: DataStep): KeptStep => s;

const dbPlace = (p: Place, target: TargetSpec, environment: Environment): DatabasePlace => ({
  ...(target.database?.drain ? { targetCurrent: targetCurrent(p.repoDir, target) } : {}),
  recordDir: p.recordDir, target, environment, secrets: stepSecrets({ recordDir: p.recordDir, target: target.name, environment }, target, "migrations", p.env, p.now()) });
const stamp = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, "Z");

export interface TakenBack { provider_id?: string; automatic_previous_deploy?: string; ok: boolean; commit: string | null; code: DeployResult; data: DataBack; health: AfterDeploy["health"] | null }
const NO_DATA: DataBack = { ok: true, how: "none", note: NO_MIGRATION };

const recoveryCommand = (target: string, environment: Environment): string =>
  `loki deploy recovery --target ${target} --environment ${environment} --on --by "<name>"`;
const targetNames = (policy: ProductionPolicy, target: TargetSpec): string[] => target.approvers ?? policy.approvers.map((x) => x.name);
/** A take-back also reverses the release's applied migrations, so on a production target with a database only a production-data approver turns it on. */
const reversesProductionData = (target: TargetSpec, environment: Environment): boolean => environment === "production" && !!target.database;
const recoveryNames = (policy: ProductionPolicy, target: TargetSpec, environment: Environment): string[] => targetNames(policy, target)
  .filter((name) => !reversesProductionData(target, environment) || approversOf(policy, "production-data").includes(name));
/** On only by the latest signed statement of a person who may still say it, about the target as it is set up now. */
export function recoveryOn(p: Pick<Place, "recordDir" | "policy">, target: TargetSpec, environment: Environment): boolean {
  if (!DEPLOY_ADAPTERS[target.provider]?.recovers?.(target)) return false;
  const said = moveJournal(p.recordDir, target.name, true)?.findLast((l) => l.kind === "recovery" && l.target === target.name && l.environment === environment);
  return !!said?.trusted && said.data["on"] === true && said.data["target_sha256"] === yesTo(target).setup && recoveryNames(p.policy, target, environment).includes(said.by ?? "");
}
/** `loki deploy recovery`: a named person turns automatic take-back on or off for a target whose adapter can check what it replaces. */
export function setRecovery(p: Place, a: { target: string; environment: Environment; on: boolean; by: string }): { refused: string } | { say: string } {
  const refused = (why: string) => ({ refused: why });
  const session = sessionProblem(p.env);
  if (session) return refused(session);
  const target = p.policy.targets.find((t) => t.name === a.target);
  if (!target || !target.environments.includes(a.environment)) return refused(`${a.target} in ${a.environment} is not on the allow list in .loki/policies.json`);
  if (a.on && !DEPLOY_ADAPTERS[target.provider]?.recovers?.(target)) return refused(canGuardRollback(target)
    ? `${target.name} already takes back a failed release through its provider. There is nothing to turn on.`
    : `${target.provider} cannot check what it replaces on this target, so it stays manual.${target.provider === "command" ? " Name a serving command in the target's command block." : ""}`);
  if (!a.by.trim() || personOf(a.by, p.env) !== a.by) return refused("Name the person who decides: --by NAME.");
  const data = a.on && reversesProductionData(target, a.environment);
  const may = a.on ? recoveryNames(p.policy, target, a.environment) : targetNames(p.policy, target);
  const why = data ? " Turning it on also lets migrations on the production database be reversed, so it takes a production-data approver." : "";
  if (!may.includes(a.by)) return refused(may.length ? `${a.by} may not decide this. ${may.join(" or ")} may.${why}`
    : data ? `Nobody is named both for ${target.name} and for production data. Name one person in the target's approvers and under the production-data class in production.approvers in .loki/policies.json.`
    : `Nobody is named for ${target.name}. Add "approvers" to the target or production.approvers in .loki/policies.json.`);
  const word = `automatic recovery turned ${a.on ? "on" : "off"}`;
  withGate(`${shipFile(p.recordDir)}.gate`, () => void appendShip(p.recordDir, { id: newShipId(p.now()), kind: "recovery", at: stamp(p.now()), target: target.name,
    environment: a.environment, commit: null, by: a.by, data: { on: a.on, target_sha256: yesTo(target).setup, reason: word } }));
  return { say: `${word} for ${target.name} in ${a.environment} by ${a.by}.${a.on ? " A release the checks say should not stay is replaced by the earlier build, after the adapter confirms what it replaces." : ""}${a.on && target.database ? " That also reverses the release's applied migrations on the database, by down migration or snapshot restore, without asking again." : ""}` };
}

/** Puts the earlier version back, then the data: the old code first, so new code never runs on an old schema. When the code cannot go back the data
 *  stays as it is, because the code that is still there needs it. The same when nobody sees the earlier version run (unseen): that data waits for the person
 *  who accepts the rollback. A build that never arrived needs none of its own data. */
async function takeBack(p: Place, target: TargetSpec, environment: Environment, id: string, bad: Installation & { invocation?: string; commit: string; step: DataStep | null; owner: "current" | "new" | "absent"; deliveryOn?: (reservation?: string) => boolean; rollbackCurrent?: () => boolean }): Promise<TakenBack> {
  const { to, since } = earlier(p.lines, target, environment, bad.commit);
  // every schema change since that build, newest first: a build can go back over one that was held, or over an earlier deploy of itself
  const all = [{ id, step: bad.step }, ...since.map((l) => ({ id: l.id, step: stepOf(p, l) }))].filter((s): s is { id: string; step: DataStep } => s.step?.applied === true);
  const steps = all.map((s) => s.step);
  const noWay = (note: string): TakenBack => ({ ok: false, commit: null, code: { ok: false, ref: null, url: null, note }, data: steps.length ? { ok: false, how: "none", note: "no migration reversal ran because the new build may still be running" } : NO_DATA, health: null });
  if (!to?.commit) return noWay(`there is no earlier healthy version of ${target.name} in ${environment} to go back to`);
  let secrets: Record<string, string>;
  try {
    secrets = stepSecrets({ recordDir: p.recordDir, target: target.name, environment }, target, "deploy", p.env, p.now());
  } catch (e) {
    return noWay((e as Error).message);
  }
  const dest = { target: target.name, environment };
  let imageCurrent = () => true;
  if (signedImage(target)?.image_signer) {
    const build = await receiptForTarget(p, target, to.commit);
    // only a GitOps move records which receipt signed its image
    if ("why" in build || !to.image_digest || (target.provider === "gitops" && to.deploys.at(-1)?.data.image_receipt_sha256 !== build.sha256))
      return noWay("The original signed image and build receipt for this rollback are unavailable.");
    imageCurrent = () => imagePin(p, target, to.commit, build) === to.image_digest;
    if (!imageCurrent()) return noWay("The rollback image changed since the earlier deployment.");
  }
  const owns = () => reserved(p, target, environment, id, bad.commit, bad.owner === "current" ? "rollback" : "deploy");
  // An immediate safety compensation belongs to its reserved deployment.
  // A later rollback spends its own grant only at a guarded provider write.
  const permitted = () => {
    try {
      return owns() && (bad.owner !== "current" || (bad.deliveryOn?.(id) !== false &&
        bad.rollbackCurrent?.() === true && bad.deliveryOn?.(id) !== false && owns()));
    } catch { return false; }
  };
  const localOwner = () => bad.owner === "new" ? siteMatches(p, dest, id, bad.commit)
    : rehearsalMatches(p, dest, standing(p.lines, target.name, environment), false);
  const guard = target.provider === "rehearsal" ? { rehearsalGuard: () => localOwner() && permitted() && localOwner() } : {};
  const provider = DEPLOY_ADAPTERS[target.provider]!;
  const current = standing(p.lines, target.name, environment);
  const source = bad.owner === "current" ? current?.provider_id ?? current?.deploy : id;
  // A provider failure is not proof that our candidate ever owned the target.
  const recovery = bad.owner !== "current" && !canGuardRollback(target) && recoveryOn(p, target, environment);
  if (bad.owner !== "current" && !canGuardRollback(target) && !recovery) return noWay(provider.recovers?.(target)
    ? `${unguarded(target)} A named person can turn automatic recovery on for later moves: ${recoveryCommand(target.name, environment)}` : unguarded(target));
  if (!source || (bad.owner === "absent" && !provider.rehearsal) || !owns()) return noWay(OWNER_CHANGED);
  // An immediate rollback must never watch the successful deploy's workflow as its own.
  const immediate = bad.owner === "new" && !provider.rehearsal;
  const operation = immediate ? newShipId(p.now()) : id;
  if (immediate && (operation === id || p.lines.some(l => l.id === operation)))
    return noWay("The rollback requires a unique installation ID.");
  const lateCluster = target.provider === "kubernetes" && bad.owner === "current" &&
    (!!bad.deliveryOn || !!current?.template_sha256);
  const kubernetesGuard = lateCluster ? { kubernetesRollbackCurrent: permitted } : {};
  if (target.provider !== "rehearsal" && target.provider !== "gitops" && !lateCluster && !permitted()) return noWay(OWNER_CHANGED);
  const gitopsGuard = target.provider === "gitops"
    ? gitopsIntent(p, target, environment, id, bad.commit, "rollback", () => bad.owner === "current" &&
      imageCurrent() && permitted() && imageCurrent()) : {};
  const code = await provider.rollback({ ...guard, ...kubernetesGuard, ...(recovery ? { recovery: true as const } : {}), id: operation, repoDir: p.repoDir, recordDir: p.recordDir, target, environment,
    ...gitopsGuard,
    ...admissionRecord(p, target, environment, id, bad.commit, bad.owner === "current" ? "rollback" : "deploy", to.commit, operation),
    expectedDeployment: { commit: bad.commit, deploy: bad.owner === "new" && bad.invocation ? bad.invocation : source, ...templateOf(bad.owner === "current" ? current ?? undefined : bad) }, commit: to.commit, image_digest: to.image_digest, secrets, env: p.env });
  // An admitted patch identifies the rollout to recheck even if its health is unknown.
  const destination = { commit: to.commit, ...(operation !== id ? { provider_id: operation } : {}) };
  const admitted = code.template_sha256 ? destination : {};
  if (!code.ok) return { ...noWay(code.note), ...(code.unsure ? admitted : {}), code };
  if (provider.owns && (!await providerMatches(p, target, environment, to.commit, operation, code) || !owns()))
    return { ...noWay(OWNER_CHANGED), ...admitted, code: { ...code, ok: false, unsure: true, note: OWNER_CHANGED } };
  // Automatic recovery turned off while the code went back holds the data for a person.
  const switchedOff = (): string | null => recovery && !recoveryOn(p, target, environment)
    ? "Automatic recovery was turned off during the rollback, so no migration reversal ran." : null;
  if (code.unseen) { // what answers now may still be the build that was taken back, so it waits for a person
    const free = bad.owner !== "absent" ? [] : all.filter((s) => s.id === id), waits = all.filter((s) => !free.includes(s)).map((s) => s.id);
    const done = free.length ? await reverseAll(p, target, environment, free.map((s) => s.step), undefined, switchedOff, { id, commit: bad.commit }) : NO_DATA;
    const data: DataBack = waits.length && done.ok ? { ok: false, how: done.how, note: `${free.length ? `${done.note}. For earlier builds, ` : ""}no migration reversal ran because the new build may still be running. Accepting the rollback will try to reverse the pending migrations`, waits } : done;
    return { ok: false, commit: to.commit,
      code: target.provider === "gitops" && to.image_digest ? { ...code, image_digest: to.image_digest } : code, data, health: null };
  }
  const reversalCurrent = (): string | null => {
    if (!permitted()) return OWNER_CHANGED;
    const off = switchedOff();
    if (off) return off;
    if (target.provider === "rehearsal" && !siteMatches(p, dest, id, to.commit)) return REHEARSAL_CHANGED;
    return null;
  };
  let data = steps.length ? await reverseAll(p, target, environment, steps,
    target.database?.drain ? all.map(s => s.id) : undefined, reversalCurrent, { id, commit: bad.commit }) : NO_DATA;
  if (!data.ok && !target.database?.drain && all.length === 1 && bad.owner === "current") {
    // Keep a direct failure attached to its own rollback. Only a positive
    // before-write refusal may become a request to try the original step.
    const migration = all[0]!.id;
    data = data.blocked_before_write ? { ...data, waits: [migration] } : { ...data, failed_migration_deploy: migration };
  }
  const automatic = !data.ok && bad.owner === "new" && target.provider === "rehearsal" &&
    target.database?.provider === "rehearsal" && all.length === 1 && all[0]?.id === id && bad.step?.proof.names.length === 1 &&
    (target.database.drain
      ? data.blocked_before_write && !data.write_unconfirmed && isDeepStrictEqual(data.waits, [id])
      : data.write_unconfirmed && !data.blocked_before_write && !!bad.step.proof.reversal_preimage) &&
    current?.state === "live" && current.commit === to.commit && current.deploy === to.deploys.at(-1)?.id
    ? current.deploy : null;
  const health = await probeHealth(healthUrl(target, liveUrl(target, environment, code.url ?? to.url)), p.env);
  if (provider.owns && (!await providerMatches(p, target, environment, to.commit, operation, code) || !owns()))
    return { ...destination, ok: false, code: { ...code, ok: false, unsure: true, note: OWNER_CHANGED }, data, health: null };
  if (target.provider === "rehearsal" && (!owns() || !siteMatches(p, dest, id, to.commit)))
    return { ok: false, commit: to.commit, code: { ...code, ok: false, unsure: true, note: REHEARSAL_CHANGED }, data, health: null };
  return { ...destination, ok: data.ok && health.status !== "FAILED_HEALTH" && !code.unhealthy, code, health,
    data: automatic && data.write_unconfirmed ? { ...data, failed_migration_deploy: id } : data,
    ...(automatic ? { automatic_previous_deploy: automatic } : {}) };
}

/** What the ship record keeps of a rollback. */
const backIn = (b: TakenBack): Obj => ({ ...(b.provider_id ? { provider_id: b.provider_id } : {}),
  ...(b.automatic_previous_deploy ? { automatic_previous_deploy: b.automatic_previous_deploy } : {}),
  ok: b.ok, to: b.commit, data: b.data, ...(b.code.unseen ? { unseen: true } : {}) });
/** Where the code of a rollback is now, in words. */
const wentBack = (b: TakenBack, where: string): string => (!b.commit || b.code.unsure ? b.code.note
  : b.code.unseen ? `the files of ${b.commit.slice(0, 12)} are in the repository again; Loki cannot see when they run, so ${where} is held until a person looked`
  : `${b.code.read_back ? `${where} is back at ${b.commit.slice(0, 12)}` : `the rollback command ended, and what serves ${where} is not confirmed (it was asked to go back to ${b.commit.slice(0, 12)})`}${b.code.unhealthy ? ` and is not healthy: ${b.code.note}` : ""}`);

async function reverseAll(p: Place, target: TargetSpec, environment: Environment, steps: readonly DataStep[], ids?: readonly string[], current?: () => string | null, move?: { id: string; commit: string }): Promise<DataBack> {
  const done: DataBack[] = [];
  for (const s of steps) {
    done.push(await reverseData(databaseProvider(target)!, dbPlace(p, target, environment), s, current,
      move && (() => writeIntent(p, target, environment, move, "reversal", s))));
    if (!done.at(-1)!.ok) break;
  }
  // A lost commit reply can never become an invitation to run SQL again.
  const last = done.at(-1);
  if (last?.write_unconfirmed) return { ...last, note: done.map(d => d.note).join("; ") };
  if (done.length === 1 && done[0]?.blocked_before_write && !ids) return done[0];
  const ok = done.every((d) => d.ok);
  return { ok, how: done.at(-1)!.how === "none" ? "none" : done.some((d) => d.how === "snapshot") ? "snapshot" : "reversal",
    note: done.map((d) => d.note).join("; then the one before it: "), ...(!ok && ids && last?.blocked_before_write ? { waits: ids.slice(done.length - 1), blocked_before_write: true as const } : {}) };
}

function after(b: TakenBack, bad: string, previous?: string, failed?: Installation): Now {
  const owner = { ...templateOf(b.code), ...(b.provider_id ? { provider_id: b.provider_id } : {}) };
  if (b.code.unsure) return { ...owner, commit: b.commit ?? bad, state: "unknown", healthy: false, url: null };
  if (!b.commit) return { ...templateOf(failed), commit: bad, state: "held", healthy: false, url: null, ...(previous ? { provider_id: previous } : {}) };
  return { ...owner, commit: b.commit, state: b.ok ? "live" : "held", healthy: b.health?.status === "healthy", url: b.health?.url ?? null };
}

/** A monitor request is scoped to the exact installed build, operator configuration and confirmed inputs. */
export function targetMonitor(p: Place, t: TargetSpec, environment: Environment, seen: (lines: readonly ReadLine[]) => readonly ReadLine[] = (lines) => lines): JourneyMonitor | null {
  const monitor = t.journey_monitor;
  if (!monitor || t.provider === "rehearsal" || !t.environments.includes(environment)) return null;
  const installed = standing(linesFor(p.lines, t), t.name, environment);
  if (!installed?.commit || !installed.healthy || installed.state !== "live" || installed.rehearsal ||
      !atSetup(p.lines, t, installed) || !liveUrl(t, environment, installed.url) ||
      (t.provider === "gitops" && !controllerObservation(p, t, installed))) return null;
  const site = { target: t.name, environment, setup: yesTo(t).setup, deploy: installed.deploy,
    commit: installed.commit, not_before: installed.at, ...(installed.provider_id ? { provider_id: installed.provider_id } : {}) };
  const request = journeyRequest(p.repoDir, site, monitor.max_age_s, p.env, p.recordDir);
  if (!request) return null;
  const current = () => {
    const journal = readShipJournal(p.recordDir);
    const spec = productionPolicy(p.repoDir).targets.find(x => x.name === t.name);
    if (!journal.complete || !spec || yesTo(spec).setup !== site.setup) return false;
    const lines = [...seen(journal.lines)];
    const now = standing(linesFor(lines, spec), t.name, environment);
    return now?.deploy === installed.deploy && now.provider_id === installed.provider_id && now.at === installed.at &&
      now.commit === installed.commit && now.state === "live" && now.healthy && !now.rehearsal &&
      atSetup(lines, spec, now) && !!liveUrl(spec, environment, now.url) &&
      (spec.provider !== "gitops" || !!controllerObservation({ ...p, lines }, spec, now)) &&
      journeyRequest(p.repoDir, site, monitor.max_age_s, p.env, p.recordDir)?.boundary_sha256 === request.boundary_sha256;
  };
  return current() ? { request, public_key: monitor.public_key, current } : null;
}

/** Puts one build in one environment: gate, data, deploy, checks, decision, and back again when the decision says so. */
export async function moveTo(asked: Place, a: { target: string; environment: Environment; commit: string; options?: DeployOpts; /** who asked for it, kept in the record */ by?: string | null; /** signed parent move, never inherited on a later deploy */ program_move?: string; deliveryOn?: (reservation?: string) => boolean;
  /** Reopen the exact queued merge before this attempt effects any change. */
  queueApprovalCurrent?: () => Promise<boolean>;
  deliveryAttempt?: string;
  autoRehearsal?: { record: import("./deliver.ts").DeliveryRecord; observed: string[] } }): Promise<MoveResult> {
  const incidentScopeNow = () => {
    try {
      const scope = paymentIncidentScope(asked.incidentEnrollment?.());
      return scope && productionPolicy(asked.repoDir).team === scope.team &&
        paymentIncidentOrigin(asked.repoDir, scope.host, scope.repo) ? scope : undefined;
    } catch { return undefined; }
  };
  const incidentScope = incidentScopeNow();
  const busy = running(asked.lines, a.target, a.environment, a.program_move);
  if (busy) return refusedMove([busyReason(busy)]);
  // A simulation is a separate decision, never a reusable production yes.
  const automatic = a.autoRehearsal;
  const authorize = automatic && a.environment === "production" && !a.program_move && a.deliveryOn && !a.by &&
    automatic.record.intent?.act === "deploy_production" && automatic.record.intent.key === `deploy_production:${a.target}:${a.commit}`
    ? (await import("./deliver_local.ts")).rehearsalGrant : null;
  const grant = automatic && authorize?.(asked, automatic.record, a.target, a.commit);
  if (automatic && !grant) return refusedMove(["No matching automatic rehearsal policy. Review this build."]);
  const permit = grant && automatic ? { ...grant, observations: [...automatic.observed] } : null;
  const proofCurrent = (own?: string) => {
    if (!permit || !automatic) return true;
    const { lines, complete } = readShipJournal(asked.recordDir);
    const current = { ...asked, lines: own ? lines.filter(l => l.id !== own) : lines, policy: productionPolicy(asked.repoDir) };
    return complete && isDeepStrictEqual(grant, authorize?.(current, automatic.record, a.target, a.commit)) &&
      stagingProofCurrent(asked.repoDir, asked.env, lines, a.target, a.commit, permit.staging, permit.observations);
  };
  if (!proofCurrent()) return refusedMove(["The staging observations do not confirm this rehearsal."]);
  // Pin all policy files before the first asynchronous read. The approval
  // belongs to this move only, regardless of how many writes it requires.
  let policy: ReturnType<typeof movePolicy>;
  try { policy = movePolicy(asked.repoDir, a, asked.env); }
  catch { return refusedMove(["The deployment policy could not be read. Check the project and global policies."]); }
  const verifiedFiles: ReceiptFile[] = [];
  const got = await prepareBuild(asked, a, preflightPolicy, true, !!permit, verifiedFiles);
  if (got.refused.length || !got.target) return refusedMove(got.refused);
  const { target, receipt } = got;
  const receiptCurrent = () => !receipt || receiptFilesCurrent(verifiedFiles);
  const merged = asked.merged;
  const writer = asked.writerArchive && writerArchivePin(asked.writerArchive);
  const writerTree = writer && safeGitSpawn(asked.repoDir, ["rev-parse", "--verify", `${a.commit}^{tree}`], { encoding: "utf8" });
  if (asked.writerArchive && (!writer || !writerArchiveMatches(writer, asked.writerArchive.archive) ||
      !loopbackRehearsal(target) || a.environment === "production" || merged || !a.program_move ||
      !asked.rehearsalParent || !asked.programExpectation || !asked.programCoordinator || !a.deliveryOn ||
      !receipt || got.plan.migrations.length ||
      !writerTree || writerTree.status !== 0 || String(writerTree.stdout).trim() !== writer.tree))
    return refusedMove(["This writer rehearsal needs the authorized archive and exact verified Git tree."]);
  if ((asked.phasedPreview || asked.phaseBuild) && (merged || target.provider !== "rehearsal" || !asked.phaseBuild ||
      (asked.phasedPreview && a.environment !== "staging") ||
      !a.program_move || !a.deliveryOn || !asked.rehearsalParent))
    return refusedMove(["Only its signed local program may move a phased build."]);
  if (merged && (!a.program_move || !a.deliveryOn || target.provider !== "rehearsal" || a.commit !== merged.commit ||
      !receipt || receipt.run_id !== merged.run || receipt.sha256 !== merged.receipt_sha256))
    return refusedMove(["The merged rehearsal must retain its original engine receipt and exact merge commit."]);
  const p: Place = { ...asked, lines: linesFor(asked.lines, target) };
  const programSource = programExpectationAt(p, p.lines, a, target);
  if (programSource === false || (p.programExpectation && (!a.deliveryOn || !p.serviceGate || !programCoordinatorCurrent(p, a))))
    return refusedMove([PROGRAM_EXPECTATION_REQUIRED]);
  const programCurrent = (latest: ReadLine[]) =>
    isDeepStrictEqual(programSource, programExpectationAt(p, linesFor(latest, target), a, target)) &&
    programCoordinatorCurrent(p, a);
  const programBinding = p.programExpectation ? { program_expectation: { ...p.programExpectation },
    program_move: a.program_move,
    ...(writer ? { writer_protected: writer } : {}),
    ...(programSource ? { program_source: programSource } : {}) } : {};
  // All callers share the same predecessor check, including a direct CLI promotion.
  const before = NEEDS[a.environment];
  let evidence: (() => boolean) | undefined;
  let report: string | undefined;
  if (before && target.journey_monitor) {
    const monitor = targetMonitor(p, target, before);
    if (!monitor || monitor.request.commit !== a.commit) return refusedMove(["Check the deployed " + before + " build and its confirmed customer examples."]);
    const result = readJourneyReport(p.repoDir, monitor, p.env);
    if (!result) return refusedMove(["Supply a fresh signed customer report for " + before + " before promotion."]);
    report = result.pin.sha256;
    evidence = () => readJourneyReport(p.repoDir, monitor, p.env)?.pin.sha256 === result.pin.sha256;
    const why = await checkPromotionExamples(p.repoDir, { target: target.name, environment: before,
      deploy: monitor.request.deploy, commit: a.commit, monitor, current: evidence }, p.env);
    if (why) return refusedMove([why]);
  }
  const provider = DEPLOY_ADAPTERS[target.provider]!;
  const id = newShipId(p.now());
  const signedPipeline = target.provider === "pipeline" && !!target.pipeline?.image_signer;
  const pending = pendingPipeline(asked.lines, target.name, a.environment);
  const invocation = pending?.data["pipeline_pending"] ?? id;
  if (typeof invocation !== "string" || (pending && (!signedPipeline || pending.commit !== a.commit ||
      pending.data["target_sha256"] !== yesTo(target).setup || pending.data["pipeline_digest"] !== got.image_digest)))
    return refusedMove([`Reconcile the pending pipeline on its original target and image before another dispatch, or close it after checking the run: ${reconcileRunCommand(target.name, a.environment, pending!.id)}`,
      ...(pending && unrecordedShare(pending) ? [unrecordedShare(pending)!] : [])]);
  const priorRun = pending?.data["pipeline_run"];
  const pipelineRun = typeof priorRun === "string" ? priorRun : undefined;
  // The limited run of a declared exposure has an id of its own, recorded before anything is dispatched.
  const limitId = a.environment === "production" && target.exposure ? newShipId(p.now()) : null;
  const identity = target.provider === "pipeline" ? { pipeline_pending: invocation,
    ...(signedPipeline ? { pipeline_digest: got.image_digest } : {}), ...(pipelineRun ? { pipeline_run: pipelineRun } : {}), ...(limitId ? { limit_id: limitId, limit_percent: target.exposure!.limit_percent } : {}) } : {};
  const started = stamp(p.now());
  const attempt = { ...(a.deliveryAttempt ? { delivery_attempt: a.deliveryAttempt } : {}),
    ...(got.gitops_source_sha256 && got.image_digest && got.receipt ? { image_receipt_sha256: got.receipt.sha256 } : {}),
    ...(got.gitops_source_sha256 ? { gitops_source_sha256: got.gitops_source_sha256 } : {}) };
  const place = { recordDir: p.recordDir, target: target.name, environment: a.environment }, act = { ...actAt(p, a.commit), ...attempt, ...programBinding, target_sha256: yesTo(target).setup, ...(report ? { journey_report_sha256: report } : {}), ...(permit ? { rehearsal_policy: permit } : {}), ...(a.program_move ? { program_move: a.program_move } : {}), ...(merged ? { merged } : {}),
    ...(asked.phaseBuild ? { phased: true } : {}), ...(target.phase_effects ? { phase_effects: true } : {}) };
  const was = standing(p.lines, target.name, a.environment);
  // A declared exposure limit: the production move goes through a limited run first, under the same yes and every check above, or not at all.
  const stage = a.environment === "production" ? limitedStage(target, provider, a.commit, was?.state === "live" ? was.commit : null, p.env) : null;
  if (stage && "refused" in stage) {
    const next = noControl(p.lines, target, was);
    return refusedMove([stage.refused, ...(next ? [next] : [])]);
  }
  const prior = before && standing(p.lines, target.name, before);
  const imageCurrent = () => (!got.image_digest || imagePin(p, target, a.commit, got.receipt) === got.image_digest) &&
    (target.provider !== "gitops" || !before || (!!prior && prior.state === "live" && prior.healthy &&
      prior.commit === a.commit && prior.image_digest === got.image_digest && !!controllerObservation(p, target, prior)));
  if (provider.owns) {
    if (before && (!prior?.commit || !await providerMatches(p, target, before, prior.commit, prior.provider_id ?? prior.deploy, prior))) return refusedMove([OWNER_CHANGED]);
    if (was?.commit && (!atSetup(p.lines, target, was) || !await providerMatches(p, target, a.environment, was.commit, was.provider_id ?? was.deploy, was))) {
      const open = openMove(p.lines, target, a.environment);
      return refusedMove([OWNER_CHANGED, ...(open?.move.id === was.deploy && open.move.data["end"] === "started" ?
        [`Deploy ${was.deploy} of build ${was.commit.slice(0, 12)} to ${a.environment} was interrupted and recorded no result, and that installation is not confirmed. If the change reached the target, run ${deployAgain(target.name, a.environment, a.commit)} again once it is rolled out and healthy. If it never reached the target, no Loki command clears this today.`] : [])]);
    }
  }
  let limited: LimitedRecord | null = null;
  const say: string[] = got.hold_review_unavailable ? [HOLD_REVIEW_UNAVAILABLE] : [];
  if (stage) say.push(exposureWords(target, provider)!);
  const oneWay = stage ? noWayBack(p.lines, target, a.commit) : null;
  if (oneWay) say.push(oneWay);
  const checksSecrets = secretsFor(place, "checks", p.env, p.now());
  let deploySecrets: Record<string, string>;
  try { // read before anything is written: a Secret that cannot be read refuses the move, it never leaves a started line behind
    deploySecrets = stepSecrets(place, target, "deploy", p.env, p.now());
    if (got.plan.migrations.length) dbPlace(p, target, a.environment);
  } catch (e) {
    return refusedMove([(e as Error).message]);
  }
  const errors = await watchErrors(target.errors, checksSecrets);
  const queueChanged = "The original GitHub queue result could not be confirmed immediately before the rollout. Review the queue and signed receipt.";
  const queueCurrent = async () => {
    try { return !a.queueApprovalCurrent || await a.queueApprovalCurrent(); }
    catch { return false; }
  };
  if (a.queueApprovalCurrent && (!a.deliveryOn || !await queueCurrent())) return refusedMove([queueChanged]);
  let step: DataStep | null = null;
  let deployed: DeployResult = { ok: false, ref: null, url: null, note: "not started: the data step did not pass" };
  let checks: AfterDeploy | null = null;
  let decision: AfterDecision | null = null;
  let back: TakenBack | null = null;
  let rollbackUnconfirmed = false;
  let now: Now = was ? { ...templateOf(was), commit: was.commit, state: was.state, healthy: was.healthy, url: was.url } : { commit: null, state: "unknown", healthy: false, url: null };
  let end: MoveEnd = "failed";
  // written before anything changes, and again once the data did: a move that is cut off leaves a line that says so, never a gap
  const begun = (): void => void appendShip(p.recordDir, { id, kind: "deploy", at: stamp(p.now()), target: target.name, environment: a.environment, commit: a.commit, by: got.yes?.by ?? null, data: { ...act, ...identity, ...(a.by ? { asked_by: a.by } : {}), end: "started", pid: process.pid, now: { commit: a.commit, state: "unknown", healthy: false, url: null }, verified: receipt !== null, rehearsal: provider.rehearsal, provider: provider.name, data: step ? kept(step) : null } });
  const overtaken = withGate(`${shipFile(p.recordDir)}.gate`, () => { // read again: preparing can take minutes
    const latest = moveJournal(p.recordDir, a.target, !!p.programExpectation || target.provider === "rehearsal" || target.provider === "kubernetes" || target.provider === "gitops" || signedPipeline || !!target.approvers || !!target.change_windows);
    if (!latest && target.provider === "kubernetes") return OWNER_CHANGED;
    if (!latest || p.rehearsalParent?.() === false) return REHEARSAL_CHANGED;
    if (!programCurrent(latest)) return PROGRAM_EXPECTATION_REQUIRED;
    const other = running(latest, a.target, a.environment, a.program_move);
    if (other) return busyReason(other);
    const unconfirmed = cutOff(linesFor(latest, target), target, a.environment);
    if (unconfirmed) return cutOffSay(unconfirmed);
    if (changedSince(asked, latest, a.target)) return "The deployment policy or record changed during preparation. Read the plan again before moving this build.";
    const independent = phaseRefusal({ ...asked, lines: latest }, target, a, a.commit);
    if (independent) return independent;
    if (!receiptCurrent() || !imageCurrent()) return "The signed build changed during preparation.";
    if (!proofCurrent() || (evidence && !evidence())) return "The signed customer report changed or expired before promotion.";
    if (a.deliveryOn && !a.deliveryOn()) return a.program_move ? "The workspace or its prior rollout changed during preparation. Review the signed program and current checkouts." :
      "Delivery was stopped or its target changed during preparation. Review the delivery status before proceeding.";
    if (target.provider === "rehearsal" && !rehearsalReady({ ...p, lines: linesFor(latest, target) }, a)) return REHEARSAL_CHANGED;
    const issue = databaseProblem({ ...asked, lines: linesFor(latest, target) }, target, a.environment);
    if (issue) return issue;
    if (target.provider === "gitops" && gitopsSource(p.repoDir) !== got.gitops_source_sha256)
      return "The GitOps checkout changed during preparation.";
    if (!windowOpen(target)) return "The change window closed during preparation.";
    begun();
    return null;
  });
  if (overtaken) return refusedMove([overtaken]);
  if (oneWay) p.tell(oneWay); // before anything is dispatched
  const owns = () => reserved(p, target, a.environment, id, a.commit, "deploy");

  if (got.plan.migrations.length) {
    p.tell(`trying ${got.plan.migrations.length} schema change(s) and their reversal on a copy of the data`);
    step = await applyMigrations(databaseProvider(target)!, dbPlace(p, target, a.environment), String(databaseLine(p.lines, target.name, a.environment)!.data["id"]), got.plan.migrations,
      {
        refresh: async () => {
          if (provider.owns && ((before && (!prior?.commit || !await providerMatches(p, target, before, prior.commit, prior.provider_id ?? prior.deploy, prior))) ||
              (was?.commit && !await providerMatches(p, target, a.environment, was.commit, was.provider_id ?? was.deploy, was)))) return OWNER_CHANGED;
          if (receipt) {
            const files: ReceiptFile[] = [];
            const current = await verifiedReceipt(p.repoDir, p.recordDir, a.commit, files,
              { commit: a.commit, run: receipt.run_id, receipt_sha256: receipt.sha256 });
            if ("why" in current || current.sha256 !== receipt.sha256 || current.folder !== receipt.folder || !files.length || !receiptCurrent())
              return "The original verification receipt is unavailable before the live schema write.";
          }
          return a.queueApprovalCurrent && !await queueCurrent() ? queueChanged : null;
        },
        authorize: policy.authorize,
        intent: (written) => writeIntent(p, target, a.environment, { id, commit: a.commit }, "forward", written),
        check: () => {
          if (!windowOpen(target)) return "The change window closed before the live schema write.";
          const lines = moveJournal(p.recordDir, a.target, true)?.filter(row => row.id !== id && !(row.kind === "migration_intent" && row.data["move"] === id));
          if (!lines || !owns() || !programCurrent(lines) || changedSince(asked, lines, target.name))
            return "The deployment reservation, policy or approval changed before the live schema write.";
          const current = { ...p, lines: linesFor(lines, target) };
          const phase = phaseRefusal(current, target, a, a.commit);
          if (phase) return phase;
          if (target.provider === "rehearsal" && !rehearsalReady(current, a)) return REHEARSAL_CHANGED;
          if (!receiptCurrent() || !imageCurrent() || !proofCurrent(id) || (evidence && !evidence()))
            return "The approved build or customer evidence changed before the live schema write.";
          if (a.program_move ? p.serviceGate?.() === false || p.rehearsalAdmission?.() === false : a.deliveryOn?.(id) === false)
            return "Delivery authority changed before the live schema write.";
          return databaseProblem(current, target, a.environment) ?? (windowOpen(target) ? null : "The change window closed before the live schema write.");
        },
      });
    say.push(`data: ${step.note}`);
    if (step.applied) begun();
    if (step.blocked || step.aborted) {
      const ended = withGate(`${shipFile(p.recordDir)}.gate`, () => {
        const latest = moveJournal(p.recordDir, target.name, true), own = latest?.filter(row => row.id === id);
        const start = own?.[0];
        if (!latest || own?.length !== 1 || !start?.trusted || start.kind !== "deploy" || start.target !== a.target ||
            start.environment !== a.environment || start.commit !== a.commit || start.data["end"] !== "started" ||
            start.data["pid"] !== process.pid || start.data["data"] || start.data["provider"] !== provider.name ||
            start.data["target_sha256"] !== act.target_sha256) return false;
        appendShip(p.recordDir, { id, kind: "deploy", at: stamp(p.now()), target: target.name, environment: a.environment,
          commit: a.commit, by: got.yes?.by ?? null, data: { ...act, rehearsal: provider.rehearsal, provider: provider.name,
            end: "withdrawn", schema_write: step!.aborted ? "aborted" : "blocked", retained: was?.deploy ?? null, reason: step!.note } });
        return true;
      });
      if (ended) return { ...refusedMove(say), end: "held" };
      say.push("The reservation could not be closed. Review the signed deployment history before retrying.");
      return { ok: false, refused: [], id, end: "failed", statement: null, say, unsure: true };
    }
  }
  if (step?.left) { // the old build runs on a schema that is half changed
    now = { ...now, state: "held", healthy: false };
    end = "held";
  } else if (!step || step.applied) {
    p.tell(`${provider.name}: putting ${a.commit.slice(0, 12)} in ${a.environment}`);
    let observationChanged = false, deliveryStopped = false, serviceStopped = false;
    const dispatch = (decide: typeof policyRefusal): string | null => {
      try {
        const unchanged = () => {
          const latest = moveJournal(p.recordDir, target.name, !!p.programExpectation || target.provider === "rehearsal" || target.provider === "kubernetes" || target.provider === "gitops" || !!target.approvers || !!target.change_windows);
          const prior = latest?.filter(l => l.id !== id);
          return prior && programCurrent(prior) && !changedSince(asked, prior, target.name);
        };
        if (!unchanged()) return "The deployment policy or approval changed before dispatch.";
        if (!imageCurrent()) return "The signed image changed before dispatch.";
        const refusal = decide(p.repoDir, a, p.env);
        if (refusal) return refusal;
        // The policy subprocess can outlive another service's approval or
        // window. Recheck the entire program after it returns, before dispatch.
        serviceStopped = !!a.program_move && p.serviceGate?.() === false;
        if (serviceStopped)
          return "The program's deployment approval or change window changed before dispatch.";
        if (!a.program_move && target.provider !== "rehearsal" && a.deliveryOn && !a.deliveryOn(id))
          return "Delivery stopped before dispatch.";
        if (!unchanged())
          return "The deployment policy or approval changed before dispatch.";
        if (!receiptCurrent() || !imageCurrent() || !proofCurrent(id) || (evidence && !evidence()))
          return "The approved build or customer evidence changed before dispatch.";
        if ((target.provider === "kubernetes" || target.provider === "gitops") && !owns()) return OWNER_CHANGED;
        return windowOpen(target) ? null : "The change window closed before dispatch.";
      } catch {
        return "The deployment policy or approval could not be verified before dispatch.";
      }
    };
    // Reserve first, then reopen the qualifying remote merge for this attempt.
    // A refusal leaves existing data recovery and any prior pipeline intact.
    const queueRefused = !!a.queueApprovalCurrent && !await queueCurrent();
    // Once the data step used the approval, even a preflight for a new decision
    // would reject it. Only inspect the original use for this reservation.
    const continueMove = policy.started() ? policy.current : null;
    let blocked = queueRefused ? queueChanged : target.provider === "rehearsal" ? null :
      dispatch(continueMove ?? (target.provider === "kubernetes" || target.provider === "gitops" ? preflightPolicy : policy.authorize));
    const refreshQueue = a.queueApprovalCurrent ? async () => {
      if (await queueCurrent() === true) return true;
      blocked = queueChanged;
      return false;
    } : undefined;
    const guard = target.provider === "rehearsal" ? { rehearsalGuard: () => {
      if (!owns() || !rehearsalReady(p, a) || phaseRefusal(p, target, a, a.commit)) {
        if (target.approvers || target.change_windows) blocked = REHEARSAL_CHANGED;
        return false;
      }
      // An operator can withdraw delivery while a provider waits after reservation.
      // Programs recheck their own parent and phase admission, including this pending step.
      deliveryStopped = !a.program_move && (a.deliveryOn?.(id) === false || !proofCurrent(id));
      if (deliveryStopped) return false;
      observationChanged = p.rehearsalAdmission?.() === false;
      if (observationChanged) return false;
      blocked = dispatch(policy.authorize);
      return !blocked;
    } } : target.provider === "kubernetes" ? { kubernetesForward: {
      authorize: () => {
        blocked = dispatch(policy.authorize);
        return !blocked;
      },
      ...(refreshQueue ? { refresh: refreshQueue } : {}),
      current: () => {
        blocked = dispatch(policy.current);
        if (!blocked && !windowOpen(target)) blocked = "The change window closed before dispatch.";
        return !blocked;
      },
    } } : target.provider === "gitops" ? gitopsIntent(p, target, a.environment, id, a.commit, "deploy", () => {
      blocked = dispatch(policy.authorize);
      return !blocked;
    }, refreshQueue) : {};
    const allowed = !blocked;
    const release = async (request: Parameters<DeployProvider["deploy"]>[0]): Promise<DeployResult> => {
      if (!stage) return provider.deploy(request);
      p.tell(`${provider.name}: limited run for at most ${stage.percent}% of users, then ${stage.policy.window_s} seconds of comparison`);
      const got = await limitedRelease(provider, request, stage, limitId!, async () =>
        a.queueApprovalCurrent && !await queueCurrent() ? queueChanged : dispatch(policy.current));
      limited = got.record;
      return got.result;
    };
    if (allowed) deployed = await release({ ...guard, image_digest: got.image_digest,
      ...(asked.writerArchive ? { writerArchive: asked.writerArchive } : {}),
      ...admissionRecord(p, target, a.environment, id, a.commit, "deploy"),
      ...(provider.owns && was?.commit ? { expectedDeployment: { ...templateOf(was), commit: was.commit, deploy: was.provider_id ?? was.deploy } } : {}),
      id: invocation, ...(pending ? { resumePipeline: true, pipelineRun } : {}), repoDir: p.repoDir, recordDir: p.recordDir, target, environment: a.environment, commit: a.commit, secrets: deploySecrets, env: p.env, ...(a.options ? { options: a.options } : {}) });
    const noPatch = refusedBeforePatch(provider, deployed);
    const noPush = refusedBeforePush(provider, deployed);
    if (noPatch || noPush) blocked ??= deployed.note;
    const attempted = allowed && !noPatch && !noPush;
    // Retire only our reservation, with the original owner and pointer still intact.
    const phaseStopped = observationChanged && p.phaseBuild && target.phase_effects && a.program_move && p.rehearsalParent &&
      was?.healthy && was.state === "live";
    const reason = serviceStopped ? "program service approval or window changed before activation" :
      deliveryStopped || blocked ? "delivery stopped before activation" : "application observation changed before activation";
    const adapterRefused = refusedBeforeWrite(provider, deployed);
    const beforeProvider = !!blocked && (!attempted || adapterRefused) && !pending;
    if (blocked) deployed = target.provider === "gitops" && deployed.unsure
      ? { ...deployed, note: blocked + " " + deployed.note } : { ok: false, ref: null, url: null, note: blocked };
    const canWithdraw = beforeProvider || (blocked && provider.rehearsal && !a.program_move);
    if (!step && (canWithdraw || ((deliveryStopped || phaseStopped || serviceStopped) && adapterRefused)) &&
        withGate(`${shipFile(p.recordDir)}.gate`, () => {
          if (beforeProvider) {
            const latest = moveJournal(p.recordDir, target.name, true), own = latest?.filter(l => l.id === id);
            const start = own?.[0];
            if (own?.length !== 1 || !start?.trusted || start.kind !== "deploy" || start.target !== a.target ||
                start.environment !== a.environment || start.commit !== a.commit || start.data["end"] !== "started" ||
                start.data["pid"] !== process.pid || start.data["data"] || start.data["provider"] !== provider.name ||
                start.data["target_sha256"] !== act.target_sha256) return false;
          } else if (blocked) {
            const latest = moveJournal(p.recordDir, target.name, target.provider === "rehearsal" || !!target.approvers || !!target.change_windows);
            if (!latest?.some(l => l.id === id && l.trusted && l.data["end"] === "started" && l.data["pid"] === process.pid)) return false;
          } else if (!owns() || !rehearsalMatches(p, a, was)) return false;
          appendShip(p.recordDir, { id, kind: "deploy", at: stamp(p.now()), target: target.name, environment: a.environment, commit: a.commit, by: got.yes?.by ?? null,
            data: { ...act, rehearsal: provider.rehearsal, provider: provider.name, end: "withdrawn", retained: was?.deploy ?? null,
              reason: beforeProvider ? blocked : reason, ...(beforeProvider ? { provider_write: "blocked" } : {}) } });
          return true;
        })) return refusedMove([blocked ?? (deliveryStopped ? "Delivery stopped before the local write. The installed build did not change." :
          serviceStopped ? "A service approval or window changed before activation. Review the program." :
          "The application observation changed before the local write. The previous deployment still owns this service.")]);
    say.push(deployed.note);
    if (deployed.ok) {
      const live = liveUrl(target, a.environment, deployed.url);
      p.tell(`checking ${live ?? "nothing: no address is set"}${target.errors ? `, then watching errors for ${target.errors.window_s ?? 300} seconds` : ""}`);
      const proof = receipt ? { runDir: receipt.folder, head: receipt.head } : proofAtCommit(p.repoDir, a.commit, p.env);
      checks = await checkAfter({ repoDir: p.repoDir, target, live, proof, logs: linesDir(p.recordDir, id), secrets: checksSecrets, errors, env: p.env });
      if (a.environment === "preview" && target.preview_writes && checks.health.status === "healthy") {
        const approved = yesLine(p.lines, target, "preview", null, true);
        if (!approved?.by) throw new Error("The isolated preview approval is missing.");
        checks.preview_writes = await checkPreviewWrites(p.repoDir, a.commit, target.preview_writes, receipt ? proof : null, approved.by, yesTo(target).setup);
        say.push(checks.preview_writes.note);
      }
      decision = writer ? { action: checks.health.status === "healthy" ? "accept" : "hold",
        reason: "the bound local writer archive requires a healthy rehearsal response", by: "rule" }
        : await decideAfter({ runDir: judgeDir(p.recordDir, id), repoDir: p.repoDir }, checks, p.env);
      if (deployed.unhealthy && decision.action === "accept") decision = { action: "hold", reason: deployed.note, by: "rule" }; // measured by the provider's own check
      if (deployed.unseen && target.provider === "gitops") decision = { action: "hold", reason: "The serving revision is unconfirmed. Check the applied configuration commit and serving image in Argo CD or Flux, then include the full configuration commit in the acceptance reason.", by: "rule" };
      else if (deployed.unseen && decision.action !== "hold") decision = { action: "hold", reason: "Loki cannot see when this build runs, so what answers now may be the one before it: look, then accept it or take it back", by: "rule" };
      const lost = target.provider === "rehearsal" ? !owns() || !siteMatches(p, a, id, a.commit, false, writer ?? undefined) :
        !!provider.owns && (!await providerMatches(p, target, a.environment, a.commit, id, deployed) || !owns());
      if (lost) decision = { action: "hold", reason: provider.rehearsal ? REHEARSAL_CHANGED : OWNER_CHANGED, by: "rule" };
      // The local adapter can only be asked once the app answers, so it is read here and not by the start.
      const served = target.provider === "local" && !lost ? await servingNow(p, target, a.environment, a.commit, id) : null;
      if (served) say.push(`read back: ${served.note}`);
      if (notThisBuild(served) && decision.action === "accept") decision = { action: "hold", reason: served!.note, by: "rule" };
      say.push(`${decision.action === "accept" ? "accepted" : decision.action === "hold" ? "held for you" : earlier(p.lines, target, a.environment, a.commit).to ? "taking it back" : "this build should not stay"}: ${decision.reason}`);
      // What was not measured is said too: a pass says nothing about what nobody watched.
      for (const note of [checks.errors.state === "watched" ? null : checks.errors.note, ...(checks.numbers ?? []).map((n) => n.note), checks.availability?.note])
        if (note && !decision.reason.includes(note)) say.push(note);
      now = lost ? { commit: a.commit, state: "unknown", healthy: false, url: null } : { commit: a.commit, state: decision.action === "accept" ? "live" : "held", healthy: checks.health.status === "healthy" && !deployed.unseen, url: live };
      end = decision.action === "accept" ? "accepted" : "held";
    }
    const priorKubernetesCurrent = async () => !!was?.commit && !!was.template_sha256 && owns() &&
      await providerMatches(p, target, a.environment, was.commit, was.provider_id ?? was.deploy, was) && owns();
    const partial = (limited as LimitedRecord | null)?.partial ? limited as LimitedRecord | null : null;
    if (partial) { // a share of users may be on it: held, never taken back or called live by itself
      now = { commit: a.commit, state: "held", healthy: false, url: liveUrl(target, a.environment, deployed.url),
        // a rollback names what is installed: the full release has the deploy's own id once it may have written
        provider_id: partial.full === "may have written" ? invocation : partial.loki_id };
      end = "held";
    } else if ((noPatch || target.provider === "gitops" || got.image_digest) && !attempted && step?.applied && owns() &&
        (noPatch ? await priorKubernetesCurrent() : !got.image_digest || !was?.commit || !provider.owns ||
          (await providerMatches(p, target, a.environment, was.commit, was.provider_id ?? was.deploy, was) && owns()))) {
      // Only this move changed the schema. Keep the installed build and its identity.
      const data = await reverseAll(p, target, a.environment, [step], undefined, undefined, { id, commit: a.commit });
      const provider_id = was?.commit ? was.provider_id ?? was.deploy : undefined;
      back = { ok: data.ok, commit: now.commit, code: { ok: true, ref: null, url: now.url, note: deployed.note },
        data, health: null, ...(provider_id ? { provider_id } : {}) };
      say.push(data.note);
      if (provider_id) now.provider_id = provider_id;
      if (!data.ok) now = { ...now, state: "held", healthy: false };
      end = data.ok ? "rolled back" : "held";
      if (noPatch && (!data.ok || !await priorKubernetesCurrent())) {
        rollbackUnconfirmed = true;
        now = { commit: a.commit, state: "unknown", healthy: false, url: null };
        end = "held";
        say.push(data.ok ? "the prior Kubernetes installation could not be confirmed after migration recovery" :
          "the Kubernetes patch was blocked, but migration recovery could not be confirmed");
      }
    } else if (!deployed.ok && (noPatch || deployed.unsure || target.provider === "gitops" || (got.image_digest && !attempted)) && step?.applied) {
      // A failed GitOps write cannot establish which build the cluster is running.
      // Preserve applied migrations and require an explicit recovery before acceptance.
      say.push(noPatch ? "no migration reversal ran because the prior installation or deployment reservation could not be confirmed" :
        "no migration reversal ran because the new build may still arrive");
      rollbackUnconfirmed = noPatch;
      now = { commit: a.commit, state: "unknown", healthy: false, url: null };
      end = "held";
    } else if (decision?.action === "roll_back" || (!deployed.ok && step?.applied)) {
      back = await takeBack(p, target, a.environment, id, { ...templateOf(deployed), invocation, commit: a.commit, step, owner: deployed.ok ? "new" : "absent" });
      say.push(`${wentBack(back, `${a.environment} of ${target.name}`)}. Data: ${back.data.note}`, ROLLBACK_LIMITS);
      now = after(back, a.commit, undefined, deployed);
      end = back.ok ? "rolled back" : "held";
    } else if (!deployed.ok && deployed.unsure && target.provider === "gitops") {
      now = { commit: a.commit, state: "unknown", healthy: false, url: null };
      end = "held";
    } else if (!deployed.ok && deployed.unsure && !deployed.rejected && provider.owns) {
      // Even a first installation may have reached the cluster. Future attempts must
      // check this exact installation before replacing it.
      now = { commit: a.commit, state: "unknown", healthy: false, url: null };
    } else if (!deployed.ok) {
      // A failed pre-write read does not assign the old build a new provider identity.
      const retained = provider.owns && was?.commit && (!deployed.unsure || deployed.rejected) ? was.provider_id ?? was.deploy : null;
      now = { ...now, state: "unknown", healthy: false, ...(retained ? { provider_id: retained } : {}) };
    }
  }

  // Carry the admitted fingerprint even if the final rollout read was inconclusive.
  // A compensation has its own installation and fingerprint from after().
  if (!back && deployed.template_sha256) Object.assign(now, templateOf(deployed));
  if (target.provider === "gitops" && !back && deployed.ok && got.image_digest) now.image_digest = got.image_digest;
  if (signedPipeline && !back && deployed.ok) {
    now.image_digest = got.image_digest;
    now.provider_id = invocation;
  }
  // A run that is over blocks no later dispatch, even when what it wrote is unknown.
  const unresolved = target.provider === "pipeline" && ((deployed.unsure && !deployed.ended) || (pending && !deployed.ok && !deployed.ref));
  const configuration = back ? back.code.configuration_commit : deployed.configuration_commit;
  const attemptedConfiguration = deployed.configuration_attempt ? { configuration_attempt: deployed.configuration_attempt } : {};
  const unproven = !receipt;
  // Hub evidence must stay scoped to this change, even after deployment. A general copy would survive trust withdrawal.
  if (receipt && !receipt.queue) copyTree(receipt.folder, join(ensureSub(p.recordDir, "runs"), receipt.run_id));
  const finished = stamp(p.now());
  const incident = end === "accepted" && !provider.rehearsal && incidentScope &&
    isDeepStrictEqual(incidentScope, incidentScopeNow()) ? { incident_scope: incidentScope } : {};
  const statement = writeStatement(p.recordDir, id, {
    kind: "deploy", id, ...attempt, ...programBinding, ...incident, ...(merged ? { merged } : {}), ...(permit ? { rehearsal_policy: permit } : {}), target_sha256: act.target_sha256, receipt_sha256: receipt?.sha256 ?? "", authorizing_run_id: receipt?.run_id ?? "", head_sha: a.commit, anchor_sha: a.commit, tree_sha: safeGit(p.repoDir, ["rev-parse", `${a.commit}^{tree}`]).trim(),
    target: target.name, destination: a.environment, provider: provider.name, rehearsal: provider.rehearsal, label: receipt ? "VERIFIED build" : a.environment === "preview" ? UNPROVEN : "unproven build",
    started_at: started, finished_at: finished, recorded_at: finished, command: `${provider.name} deploy`, exit_code: deployed.ok ? 0 : 1, provider_ref: deployed.ref, ...templateOf(deployed),
    ...(target.provider === "gitops" && got.image_digest && deployed.ok ? { image_digest: got.image_digest } : {}), ...attemptedConfiguration, ...(deployed.configuration_commit ? { configuration_commit: deployed.configuration_commit } : {}), note: deployed.note, deployed_url: deployed.url ?? "",
    health_status: checks?.health.status ?? "unchecked", health_url: checks?.health.url ?? "", health_http_code: checks?.health.http ?? null, app_proof_lines: checks?.lines ?? null, read_only_checks: checks?.scripts ?? [], errors_after: checks?.errors ?? null,
    preview_writes: checks?.preview_writes ?? null, ...(limited ? { limited } : {}), decision, data: step ? kept(step) : null, said_yes: got.yes ? { by: got.yes.by, at: got.yes.at } : null, holds: got.holds, ...(got.hold_review_unavailable ? { hold_review_unavailable: true } : {}),
    rollback_attempted: back !== null, rollback_exit: back ? (back.ok ? 0 : 1) : null, post_rollback_health: back?.health?.status ?? "unchecked", rollback: back, end,
  });
  appendShip(p.recordDir, { id, kind: "deploy", at: finished, target: target.name, environment: a.environment, commit: a.commit, by: got.yes?.by ?? null, data: { ...act, ...incident, ...(unresolved ? { ...identity, ...(deployed.ref ? { pipeline_run: deployed.ref } : {}) } : {}), ...(a.by ? { asked_by: a.by } : {}), ...attemptedConfiguration, ...(configuration ? { configuration_commit: configuration } : {}), end, now, verified: !unproven, rehearsal: provider.rehearsal, provider: provider.name, statement: `deploys/${id}.json`, ...(limited ? { limited } : {}), checks, decision, data: step ? kept(step) : null, rolled_back: back ? backIn(back) : null } });
  if (!writer) await onItsChange(p, statement);
  if (unproven) say.unshift(a.environment === "preview" ? `this is a ${UNPROVEN}` : "this build is not proven");
  if (provider.rehearsal) say.unshift("rehearsal: nothing left this machine");
  if (step?.left) say.push(SCHEMA_RECONCILE);
  else if (back?.automatic_previous_deploy && back.data.write_unconfirmed) say.push(`The automatic migration reversal is unconfirmed. Review the original SQLite database with loki deploy reconcile-data --automatic --target ${target.name} --environment ${a.environment} --expected-deploy ${id} --by NAME --reason TEXT before considering a separate application acceptance.`);
  else if ((limited as LimitedRecord | null)?.partial) {
    const run = limited as unknown as LimitedRecord;
    say.push(`it waits for a named person to take it back: loki deploy rollback --target ${target.name} --environment ${a.environment} --expected-deploy ${id} --by NAME --reason TEXT`);
    if (run.full === "may have written")
      say.push(`Loki cannot tell whether ${invocation} or the limited run's ${run.loki_id} is installed. The rollback names ${invocation}; if your pipeline refuses it, roll back to ${run.prior.slice(0, 12)} in the pipeline yourself.`);
  }
  else if (now.state === "held" && now.commit) say.push(`it waits for a named person: ${acceptCommand(target.name, a.environment, id)}`);
  if (deployed.ok && !provider.rehearsal && a.environment !== "preview")
    say.push(got.image_digest ? `image ${got.image_digest}` : "Image bytes were not compared between environments: this environment was deployed from the commit.");
  if (end === "accepted" && !a.program_move && !a.deliveryOn && !p.merged && !p.phaseBuild) say.push(...nextStage(target, a.environment, a.commit));
  // Last, so no decision or way back waits for it. It reports only.
  if (checks && checks.health.status === "healthy" && end !== "rolled back") {
    // What answers may still be the build before, and its pages must not be filed under this commit.
    say.push(...(deployed.unseen ? [PAGES_UNSEEN] : await pagesSaid(p, target, a.environment, a.commit, id, deployed.url,
      receipt ? { runDir: receipt.folder, head: receipt.head } : proofAtCommit(p.repoDir, a.commit, p.env))));
  }
  const uncertain = deployed.unsure && (end === "failed" || target.provider === "gitops");
  return { ok: end === "accepted", refused: [], id, end, statement, say, ...(deployed.exit === undefined ? {} : { exit: deployed.exit }), ...(rollbackUnconfirmed || step?.left || uncertain || back?.code.unsure ? { unsure: true as const } : {}) };
}

const PAGES_UNSEEN = "accessibility not checked: Loki cannot see that this build is the one answering. It is read when the held build is accepted.";

/** The accessibility of the live pages as lines for a person. A report only: it never changes what happens to a build. */
async function pagesSaid(p: Place, target: TargetSpec, environment: Environment, commit: string, id: string, url: string | null, proof: ProofAt | null): Promise<string[]> {
  try {
    return accessibilityLines(await checkLivePages({ repoDir: p.repoDir, target, environment, live: liveUrl(target, environment, url), proof, logs: linesDir(p.recordDir, id), build: commit, env: p.env }));
  } catch (e) {
    return [`accessibility not checked: ${(e as Error).message}`];
  }
}

/** The command that takes an accepted build one environment further; none past production. */
const nextStage = (target: TargetSpec, environment: Environment, commit: string): string[] =>
  target.environments.filter((e) => NEEDS[e] === environment).map((e) => `next: ${deployAgain(target.name, e, commit)}`);

/** Puts the statement on its Change in the Hub when delivery recording is on (integrations/delivery.ts), and the act in its trace when traces are sent anywhere
 *  (trace/send.ts); it says nothing and stops nothing otherwise. */
async function onItsChange(p: Place, statement: string): Promise<void> {
  await sendShip([p.recordDir], p.env);
  const { recordPerformedDeploy } = await import("../integrations/delivery.ts");
  await recordPerformedDeploy(p.repoDir, statement, p.env);
}

/** The data step of an earlier deploy, with its SQL read again from the commit it shipped and checked against the proof. */
function stepOf(p: Place, l: ReadLine): DataStep | null {
  const left = closeOf(p.lines, l.id);
  const recorded = (l.data["data"] as KeptStep | null | undefined) ?? closedStep(p.lines, l.id);
  const s = recorded && left?.data["direction"] === "forward" && settledAs(left.data["observed"], "forward") === "complete" ? { ...recorded, applied: true } : recorded;
  if (!s || !s.applied || !l.commit || reversedSnapshots(p.lines).has(s.snapshot)) return null;
  const read = readAt(p.repoDir, l.commit);
  const files = s.proof.names.map((path) => ({ path, status: "added" as const, added: "", removed: "" }));
  const { migrations } = migrationsOf({ base: null, head: l.commit, files }, read);
  const same = migrationsSha(migrations) === s.proof.sha256;
  return { ...s, proof: { ...s.proof, proven: s.proof.proven && same && !handRepaired(p.lines).has(s.snapshot) }, migrations };
}

export type WriteClose = Destination & { intent: string; previewSha256?: string; observed?: string; by?: string; reason?: string };
export interface WritePreview { intent: string; move: string; direction: string; migrations: string[]; snapshot: string; current: DatabaseFacts; at_snapshot: DatabaseFacts; current_matches: "before" | "after" | "both" | "neither"; preview_sha256: string; /** what the provider says a restore did, for a reversal it can read back */ readback?: Readback }
export const readbackSay = (r: Readback): string => `The provider's readback of the restore: ${r.effect}.${r.next ? ` Next: ${r.next}` : ""}`;
export type WriteCloseResult = { refused: string } | { preview: WritePreview } | { id: string; observed: string; hold: "closed" | "kept" };

/** Preview, then close, an interrupted schema write. It reads the database and runs no SQL; nothing is replayed and nothing is marked healthy. */
export async function reconcileWrite(p: Place, a: WriteClose): Promise<WriteCloseResult> {
  const refused = (why: string) => ({ refused: why });
  const session = sessionProblem(p.env);
  if (session) return refused(session);
  const target = p.policy.targets.find((t) => t.name === a.target);
  if (!target || !target.environments.includes(a.environment)) return refused(`${a.target} in ${a.environment} is not on the allow list in .loki/policies.json`);
  const journal = readShipJournal(p.recordDir);
  if (!journal.complete) return refused("The signed deployment history is missing or incomplete.");
  const lines = linesFor(journal.lines, target);
  const provider = databaseProvider(target);
  const intent = lines.find((l) => l.id === a.intent && l.kind === "migration_intent" && l.target === target.name && l.environment === a.environment);
  // A move that recorded its own result as unknown is named by the move. A rehearsal database has its own reviews.
  const unknownOf = !intent && provider && !provider.rehearsal ? unknownResult(lines, a.intent) : null;
  const unknown = unknownOf && unknownOf.write.target === target.name && unknownOf.write.environment === a.environment ? unknownOf : null;
  const w = intent ?? unknown?.write;
  if (!w?.trusted) return refused("No signed schema write of this target and environment has that intent ID. The message that holds the environment names it.");
  if (a.previewSha256 !== undefined) {
    if (!a.by?.trim() || personOf(a.by, p.env) !== a.by) return refused("Name the person who looked: --by NAME.");
    if (!["unchanged", "complete", "partial", "repaired-applied", "repaired-removed"].includes(a.observed ?? "")) return refused("Say what you observed: --observed unchanged, complete or partial. After a repair by hand: repaired-applied or repaired-removed.");
    if (!a.reason?.trim() || a.reason.length > 1000) return refused("Give the reason for this statement in up to 1000 characters: --reason TEXT.");
    const data = a.environment === "production" ? approversOf(p.policy, "production-data") : null;
    const may = data ? data.filter((n) => !target.approvers || target.approvers.includes(n)) : target.approvers ?? [];
    if (!may.length) return refused(data ? "Nobody is named to answer for production data. Name an approver for the production-data class under production.approvers in .loki/policies.json." :
      `Target ${target.name} names no approver. Add "approvers": ["NAME"] to this target in .loki/policies.json.`);
    if (!may.includes(a.by)) return refused(`${a.by} may not close this hold. ${may.join(" or ")} may.`);
    // A lost reply is asked again: the same statement returns the same record.
    const same = lines.find((l) => l.kind === "migration_close" && l.trusted && l.data["intent"] === w.id && l.by === a.by &&
      l.data["observed"] === a.observed && l.data["reason"] === a.reason && l.data["preview_sha256"] === a.previewSha256);
    if (same) return { id: same.id, observed: a.observed!, hold: a.observed === "partial" ? "kept" : "closed" };
    if (closeOf(lines, w.id)) return refused("This write was already closed with a different statement. Inspect loki deploy history --json.");
  }
  if (unknown ? closeOf(lines, w.id) : recordedWrite(lines, w) || established(lines, w))
    return refused("This write already has a result. There is no hold to close for it. If its move recorded the result as unknown, name the move ID.");
  if (!unknown && lines.some((l) => l.id === w.data["move"] && l.data["end"] === "started" && alive(l.data["pid"]))) return refused("The move that started this write is still running.");
  const step = w.data["step"] as KeptStep | undefined;
  if (!step?.proof.before || !step.proof.after || !provider || databaseLine(lines, target.name, a.environment)?.data["id"] !== step.database)
    return refused("The recorded proof or the database of this write is not the one this target has now. The hold stays.");
  let current: DatabaseFacts, atSnapshot: DatabaseFacts, catalog: string | null = null, readback: Readback | undefined;
  try {
    const place = dbPlace(p, target, a.environment);
    // Only a reversal restores. The readback is shown and decides nothing: a close still needs the recorded facts.
    if (w.data["direction"] === "reversal" && provider.readback) readback = await provider.readback(place, step.database, step.snapshot).catch(() => undefined);
    current = await provider.facts(place, step.database);
    atSnapshot = await provider.facts(place, step.snapshot);
    catalog = provider.catalog ? await provider.catalog(place, step.database) : null;
  } catch (e) {
    return refused(`The current facts of the database or its snapshot could not be read, so the hold stays: ${redactSecrets((e as Error).message.split("\n", 1)[0]!)}${readback ? `. ${readbackSay(readback)}` : ""}`);
  }
  const live = digest(current);
  const before = live === step.proof.before && (catalog === null || catalog === step.proof.catalog?.before);
  const after = live === step.proof.after && (catalog === null || catalog === step.proof.catalog?.after);
  const preview_sha256 = digest({ intent: w.id, direction: w.data["direction"], migrations: step.proof.sha256, snapshot: step.snapshot, current: live, at_snapshot: digest(atSnapshot), catalog });
  if (a.previewSha256 === undefined) return { preview: { intent: w.id, move: String(w.data["move"]), direction: String(w.data["direction"]), migrations: step.proof.names,
    snapshot: step.snapshot, ...(readback ? { readback } : {}), current, at_snapshot: atSnapshot, current_matches: before && after ? "both" : before ? "before" : after ? "after" : "neither", preview_sha256 } };
  if (a.previewSha256 !== preview_sha256) return refused("The database facts or the write differ from the preview you name. Preview again.");
  const forward = w.data["direction"] === "forward";
  if (a.observed!.startsWith("repaired-")) {
    // A repair by hand is for what the recorded facts cannot settle: rows written since, or facts that are the same before and after.
    if (before !== after) return refused(`The current facts already show this write. Use --observed ${before === forward ? "unchanged" : "complete"}.`);
    // Where the schema can tell, it has to agree with what the person says the database holds.
    const was = step.proof.catalog?.before, is = step.proof.catalog?.after;
    if (catalog !== null && was && is && was !== is && catalog !== (a.observed === "repaired-applied" ? is : was))
      return refused(`The schema does not agree that the migration is ${a.observed === "repaired-applied" ? "applied" : "removed"}. Finish the repair, then preview again. The hold stays.`);
  } else if (a.observed !== "partial") {
    // Unchanged means the write never happened: before a forward write, still after it for a reversal. Complete is the other end.
    const agrees = (a.observed === "unchanged") === forward ? before : after;
    if (!agrees) return refused(`The current facts do not agree that the ${forward ? "forward" : "reversal"} write is ${a.observed}. The hold stays.`);
    if (step.proof.before === step.proof.after && !(forward && a.observed === "complete"))
      return refused("The recorded facts are the same before and after this migration, so they cannot show this, and acting on it would run SQL again. The hold stays.");
  }
  return withGate(`${shipFile(p.recordDir)}.gate`, (): WriteCloseResult => {
    const latest = readShipJournal(p.recordDir);
    if (!latest.complete || changedSince({ ...p, lines: journal.lines }, latest.lines, target.name)) return refused("The deployment history changed while the database was read. Preview again.");
    const row = appendShip(p.recordDir, { id: newShipId(p.now()), kind: "migration_close", at: stamp(p.now()), target: target.name, environment: a.environment, commit: w.commit, by: a.by!,
      data: { intent: w.id, move: w.data["move"], direction: w.data["direction"], observed: a.observed, reason: a.reason, preview_sha256, current_facts: live, snapshot: step.snapshot,
        ...(unknown ? { migration_deploy: unknown.migration } : {}), snapshot_facts: digest(atSnapshot) } });
    return { id: row.id, observed: a.observed!, hold: a.observed === "partial" ? "kept" : "closed" };
  });
}

type ReversalRequest = Destination & {
  expectedDeploy: string; acceptance?: string; migrationDeploy: string; automatic?: true; by: string; reason: string;
};

// One interrupted application decision may own several ordered reversals.
// Only results signed after the database adapter returned can close it. An
// intent, the current schema or a healthy application cannot fill a gap.
function readReversedSteps(root: string, lines: readonly ReadLine[], target: TargetSpec, start: ReadLine) {
  const environment = start.environment, deployment = start.data.accepts;
  if (!environment || start.kind !== "accept" || !start.trusted || start.target !== target.name ||
      start.data.end !== "started" || !start.by || !start.commit || !SHIP_ID.test(start.id) ||
      typeof deployment !== "string" || !SHIP_ID.test(deployment) ||
      !Number.isSafeInteger(start.data.pid) || Number(start.data.pid) < 1 ||
      start.data.provider !== target.provider || start.data.target_sha256 !== yesTo(target).setup ||
      start.data.rehearsal !== DEPLOY_ADAPTERS[target.provider]?.rehearsal) return null;
  const index = lines.indexOf(start);
  if (index < 0) return null;
  const prior = lines.slice(0, index), original = completed(prior, deployment);
  const database = databaseLine(prior, target.name, environment);
  const current = standing(prior, target.name, environment);
  if (!original || !current || current.deploy !== deployment ||
      current.state !== "held" || current.commit !== start.commit || original.target !== target.name ||
      original.environment !== environment || original.data.target_sha256 !== start.data.target_sha256 ||
      original.data.gitops_source_sha256 !== start.data.gitops_source_sha256 ||
      original.data.image_receipt_sha256 !== start.data.image_receipt_sha256 ||
      !database || databaseStatus(prior, target, environment) !== "bound" ||
      !isDeepStrictEqual(database, databaseLine(lines, target.name, environment))) return null;
  if (original.kind === "deploy") {
    if (!target.database?.drain || !automaticInputs(prior, original, root, true)) return null;
  } else {
    const from = original.data.rolled_back_deploy;
    const deployed = typeof from === "string" ? completed(prior, from) : null;
    if (original.kind !== "rollback" || !deployed || prior.indexOf(deployed) >= prior.indexOf(original) ||
        !moveStatement(root, deployed) || (!decisionStatement(root, original, deployed) &&
          heldMigrationDecision(root, original, deployed) !== "before_write")) return null;
  }
  const waits = dataWaits(prior, target, environment);
  if (!waits.length || new Set(waits).size !== waits.length || !isDeepStrictEqual(waits, start.data.pending_migrations)) return null;
  const effects = lines.filter(l => l.kind === "migration_effect" && l.data.acceptance === start.id);
  const sequence = lines.slice(index + 1).filter(l => l.target === target.name && l.environment === environment &&
    (isMove(l) || l.kind === "migration_effect" || l.kind === "database" || l.kind === "migration_review"));
  if (effects.length !== waits.length || !isDeepStrictEqual(sequence.slice(0, waits.length), effects)) return null;
  for (const [i, effect] of effects.entries()) {
    const migration = completed(prior, waits[i]!);
    const step = migration?.data.data as KeptStep | undefined;
    if (!migration || migration.kind !== "deploy" || migration.target !== target.name || migration.environment !== environment ||
        migration.data.target_sha256 !== start.data.target_sha256 || migration.data.gitops_source_sha256 !== start.data.gitops_source_sha256 ||
        !step?.applied || step.left || !step.proof?.proven || step.database !== database.data.id ||
        prior.indexOf(database) >= prior.indexOf(migration) ||
        (original.kind === "deploy" ? migration !== original : prior.indexOf(migration) >= prior.indexOf(original)) ||
        !isDeepStrictEqual(moveStatement(root, migration)?.data, step) ||
        !effect.trusted || !SHIP_ID.test(effect.id) || lines.filter(l => l.id === effect.id).length !== 1 ||
        effect.by !== start.by || effect.commit !== start.commit || effect.target !== start.target || effect.environment !== environment ||
        effect.data.target_sha256 !== start.data.target_sha256 || effect.data.expected_deploy !== original.id ||
        effect.data.migration_deploy !== migration.id || effect.data.position !== i || effect.data.outcome !== "reversed" ||
        (effect.data.how !== "reversal" && effect.data.how !== "snapshot") ||
        effect.data.inputs_sha256 !== reversalInputs(database, migration, original, start, ...effects.slice(0, i))) return null;
  }
  return { start, original, waits, effects, effects_sha256: reversalInputs(...effects),
    pins: { deployment, acceptance: start.id, migration: waits.at(-1)!,
      ...(original.kind === "deploy" ? { automatic: true as const } : {}) } };
}

function interruptedSteps(root: string, lines: readonly ReadLine[], target: TargetSpec, environment: Environment) {
  const scoped = linesFor(lines, target);
  const pending = scoped.filter(l => l.kind === "accept" && l.target === target.name && l.environment === environment &&
    l.data.end === "started" && !completed(scoped, l.id));
  const start = pending[0];
  if (!start || pending.length !== 1 || scoped.filter(l => l.id === start.id).length !== 1 ||
      !Number.isSafeInteger(start.data.pid) || Number(start.data.pid) < 1 || alive(start.data.pid) ||
      running(scoped, target.name, environment) || scoped.some(l => !l.trusted) ||
      scoped.findLast(l => isMove(l) && l.target === target.name && l.environment === environment) !== start) return null;
  const proof = readReversedSteps(root, scoped, target, start);
  if (!proof || lstatSync(join(root, "deploys", start.id + ".json"), { throwIfNoEntry: false })) return null;
  return proof;
}

/** A review hint only. The owner command reopens every input under the gate. */
export function interruptedReversal(root: string, lines: readonly ReadLine[], target: TargetSpec, environment: Environment) {
  try {
    const journal = readShipJournal(root);
    return journal.complete && isDeepStrictEqual(journal.lines, lines)
      ? interruptedSteps(root, lines, target, environment)?.pins ?? null : null;
  } catch { return null; }
}

export function signedReconciledAcceptance(root: string, lines: readonly ReadLine[], target: TargetSpec, finish: ReadLine): boolean {
  try {
    const scoped = linesFor(lines, target), rows = scoped.filter(l => l.id === finish.id);
    const start = rows[0], review = finish.data.reconciliation as Obj | undefined;
    if (!start || rows.length !== 2 || rows[1] !== finish || finish.data.application_hold !== "reversal_reconciled" ||
        !review || finish.by !== start.by || finish.commit !== start.commit || finish.data.reason !== start.data.reason ||
        !isDeepStrictEqual(finish.data.accepts, start.data.accepts) || finish.data.target_sha256 !== start.data.target_sha256) return false;
    const restored = readReversedSteps(root, scoped, target, start);
    return !!restored && scoped.indexOf(finish) > scoped.indexOf(restored.effects.at(-1)!) &&
      review.effects_sha256 === restored.effects_sha256 && finish.data.effects_sha256 === restored.effects_sha256 &&
      moveStatement(root, finish)?.effects_sha256 === restored.effects_sha256 && review.migration_deploy === restored.pins.migration &&
      heldMigrationDecision(root, finish, restored.original, restored.waits) === "application_held";
  } catch { return false; }
}

// Only an original, completed effect sequence can replace the missing
// finish with a hold. A separate application decision still has to recheck
// the running installation. This path never calls a deployment or DB adapter.
function recoverInterruptedAcceptance(p: Place, target: TargetSpec, a: ReversalRequest, current: Standing): MoveResult {
  const deny = () => refusedMove(["The original reversal results or acceptance could not be confirmed. Leave this deployment held. Do not repeat the migration."]);
  if (!a.acceptance || (a.automatic === true) !== (a.expectedDeploy === a.migrationDeploy) ||
      !current.commit || current.deploy !== a.expectedDeploy ||
      current.state !== "held" || !atSetup(p.lines, target, current) || !windowOpen(target)) return deny();
  const scope = { target: a.target, environment: a.environment, commit: current.commit };
  const originCurrent = () => {
    if (target.provider !== "gitops") return true;
    const origin = gitopsSource(p.repoDir);
    const move = completed(p.lines, a.expectedDeploy);
    return !!origin && !!move && move.data.gitops_source_sha256 === origin &&
      gitopsReadback(p.lines.filter(l => l.id !== a.acceptance), origin).current(current);
  };
  const authorized = () => originCurrent() && !preflightPolicy(p.repoDir, scope, p.env) && originCurrent() && windowOpen(target);
  if (!authorized()) return deny();
  const lines = linesFor(p.lines, target);
  const existing = completed(lines, a.acceptance);
  if (existing) {
    const review = existing.data.reconciliation as Obj | undefined;
    if (existing.target !== a.target || existing.environment !== a.environment || existing.data.accepts !== current.deploy ||
        review?.by !== a.by || review.reason !== a.reason || review.migration_deploy !== a.migrationDeploy ||
        !signedReconciledAcceptance(p.recordDir, lines, target, existing) ||
        lines.findLast(l => isMove(l) && l.target === a.target && l.environment === a.environment) !== existing) return deny();
    return { ok: true, id: existing.id, end: "held", statement: null, refused: [],
      say: ["The original reversal review is already recorded. The application remains held."] };
  }
  const read = interruptedSteps(p.recordDir, lines, target, a.environment);
  if (!read || read.pins.automatic !== a.automatic || read.pins.deployment !== a.expectedDeploy || read.pins.acceptance !== a.acceptance ||
      read.pins.migration !== a.migrationDeploy || read.start.commit !== current.commit ||
      (target.provider === "gitops" && gitopsSource(p.repoDir) !== read.start.data.gitops_source_sha256)) return deny();
  const { start, waits, effects, effects_sha256 } = read;
  const last = readShipJournal(p.recordDir);
  if (!last.complete || !isDeepStrictEqual(last.lines, p.lines) || changedSince(p, last.lines, a.target) || !authorized()) return deny();
  const fresh = readShipJournal(p.recordDir);
  if (!fresh.complete || !isDeepStrictEqual(fresh.lines, p.lines) || changedSince(p, fresh.lines, a.target) ||
      interruptedSteps(p.recordDir, fresh.lines, target, a.environment)?.effects_sha256 !== effects_sha256 ||
      !originCurrent() || !windowOpen(target)) return deny();
  const id = start.id, at = stamp(p.now());
  const { provider, rehearsal, target_sha256, reason, held_for, gitops_source_sha256, image_receipt_sha256,
    operator_reported_configuration } = start.data;
  const evidence = { provider, rehearsal, target_sha256, reason, held_for, gitops_source_sha256,
    image_receipt_sha256, operator_reported_configuration, accepts: current.deploy,
    application_hold: "reversal_reconciled", effects_sha256,
    reconciliation: { by: a.by, reason: a.reason, effects_sha256, migration_deploy: a.migrationDeploy },
    data_back: { ok: true, how: effects.some(e => e.data.how === "snapshot") ? "snapshot" : "reversal",
      note: "Reopened the recorded reversal results. Current database state was not measured.", ids: waits, tried: waits } };
  const statement = writeStatement(p.recordDir, id, {
    kind: "accept", id, head_sha: current.commit, anchor_sha: current.commit, target: a.target, destination: a.environment,
    started_at: start.at, finished_at: at, recorded_at: at, exit_code: 1, asked_by: start.by,
    command: "reconciled the recorded reversals of an interrupted acceptance", health_status: "unchecked", ...evidence });
  appendShip(p.recordDir, { id, kind: "accept", target: a.target, environment: a.environment, at, commit: current.commit,
    by: start.by, data: { ...actAt(p, current.commit), ...evidence, end: "held", statement: `deploys/${id}.json`,
      now: { ...nowOf(start), state: "held", healthy: false } } });
  const saved = readShipJournal(p.recordDir), held = completed(saved.lines, id);
  if (!saved.complete || !held || !signedReconciledAcceptance(p.recordDir, saved.lines, target, held)) return deny();
  return { ok: true, id, statement, end: "held", refused: [],
    say: ["Reopened every signed migration result from the original acceptance. Check the current database and application separately before a fresh decision."] };
}

// Reopen the original decision, application rollback, and migration. The
// database adapter may only inspect existing files and returns no row data.
function observeReversal(p: Place, target: TargetSpec, environment: Environment, finish: ReadLine) {
  const pins = reversalPins(finish);
  const db = databaseProvider(target);
  if (!pins || !db?.reversalState || target.database?.drain) return null;
  const lines = linesFor(p.lines, target), setup = yesTo(target).setup;
  const migration = completed(lines, pins.migration);
  if (!migration || migration.kind !== "deploy" || migration.data.target_sha256 !== setup) return null;
  const step = stepOf(p, migration), binding = databaseLine(lines, target.name, environment);
  if (!step || !binding || binding.data.id !== step.database || binding.data.target_sha256 !== setup ||
      lines.indexOf(binding) >= lines.indexOf(migration) || step.left || databaseProblem(p, target, environment)) return null;
  const observe = (inputs_sha256: string) => {
    const preimage = readReversalPreimage(db, { target, recordDir: p.recordDir, environment, secrets: {} }, step);
    return preimage ? { inputs_sha256, preimage } : null;
  };
  if (pins.automatic) {
    const current = standing(lines, target.name, environment);
    const inputs = automaticInputs(lines, finish, p.recordDir);
    if (!inputs || target.provider !== "rehearsal" || target.database?.provider !== "rehearsal" ||
        migration !== finish || !current || current.deploy !== finish.id || current.state !== "held" ||
        !rehearsalMatches(p, { target: target.name, environment }, current)) return null;
    return observe(inputs);
  }
  const inputs = manualInputs(lines, finish, p.recordDir);
  const origin = target.provider === "gitops" ? gitopsSource(p.repoDir) : undefined;
  if (!inputs || origin === null || finish.target !== target.name || finish.environment !== environment ||
      finish.data.provider !== target.provider || finish.data.gitops_source_sha256 !== origin ||
      finish.data.rehearsal !== DEPLOY_ADAPTERS[target.provider]?.rehearsal) return null;
  if (pins.acceptance === null) {
    const current = standing(lines, target.name, environment);
    if (!current || current.deploy !== finish.id || current.state !== "held" || nowOf(finish)?.commit !== current.commit ||
        !rehearsalMatches(p, { target: target.name, environment }, current)) return null;
  }
  return observe(inputs);
}

// Reopen the historical operation without consulting today's installation.
// The owner command additionally checks the current pointer, policy and DB.
function manualInputs(lines: readonly ReadLine[], finish: ReadLine, root?: string): string | null {
  const pins = reversalPins(finish);
  if (!pins || pins.automatic || !finish.target || !finish.environment) return null;
  const migration = completed(lines, pins.migration), rollback = completed(lines, pins.deployment);
  const step = migration?.data.data as KeptStep | undefined;
  if (!migration || migration.kind !== "deploy" || !step?.applied || step.left || !step.proof?.proven ||
      step.proof.drain || !step.proof.reversal_preimage || !Array.isArray(step.proof.names) || step.proof.names.length !== 1) return null;
  const start = lines.filter(l => l.id === finish.id && l.data.end === "started");
  const original = rollback && typeof rollback.data.rolled_back_deploy === "string"
    ? completed(lines, rollback.data.rolled_back_deploy) : null;
  if (!original || !rollback || rollback.kind !== "rollback" || rollback.data.end !== "held" ||
      start.length !== 1 || !finish.by || start[0]!.by !== finish.by ||
      start[0]!.kind !== finish.kind || start[0]!.commit !== finish.commit || !finish.commit ||
      completed(lines, finish.id) !== finish || lines.indexOf(migration) >= lines.indexOf(rollback) ||
      lines.indexOf(start[0]!) >= lines.indexOf(finish) || nowOf(finish)?.state !== "held") return null;
  if (start[0]!.data.reason !== finish.data.reason ||
      ![migration, rollback, start[0]!].every(l => l.trusted && l.target === finish.target &&
        l.environment === finish.environment && l.data.target_sha256 === finish.data.target_sha256 &&
        l.data.gitops_source_sha256 === finish.data.gitops_source_sha256 &&
        l.data.provider === finish.data.provider && l.data.rehearsal === finish.data.rehearsal)) return null;
  const direct = pins.acceptance === null;
  if (direct) {
    const binding = databaseLine(lines.slice(0, lines.indexOf(migration)), finish.target, finish.environment);
    if (finish.data.provider !== "rehearsal" || finish.data.rehearsal !== true || original !== migration ||
        finish.data.gitops_source_sha256 !== undefined || !binding || binding.data.end === "started" ||
        binding.data.provider !== "rehearsal" || binding.data.rehearsal !== true ||
        typeof step.database !== "string" || !step.database || binding.data.id !== step.database ||
        binding.data.target_sha256 !== finish.data.target_sha256 ||
        rollback !== finish || migration.commit !== rollback.commit || migration.data.end !== "accepted" ||
        nowOf(migration)?.state !== "live" || nowOf(migration)?.commit !== migration.commit ||
        start[0]!.data.rolled_back_deploy !== migration.id || lines.indexOf(migration) >= lines.indexOf(start[0]!)) return null;
  } else if (start[0]!.data.accepts !== pins.deployment || finish.commit !== nowOf(rollback)?.commit ||
      lines.indexOf(rollback) >= lines.indexOf(start[0]!)) return null;
  const inputs = reversalInputs(migration, rollback, finish);
  if (root === undefined) return inputs;
  if (heldMigrationDecision(root, finish, direct ? original : rollback) !== "unconfirmed") return null;
  const deployed = moveStatement(root, migration), statement = moveStatement(root, finish);
  if (!deployed || !isDeepStrictEqual(deployed.data, migration.data.data) || !statement ||
      statement.asked_by !== finish.by || statement.reason !== finish.data.reason) return null;
  if (direct) {
    // A direct rollback has no later acceptance record. Validate the code
    // move and database result independently, without inventing a decision.
    const back = statement.rollback as TakenBack | undefined;
    if (deployed.end !== "accepted" || deployed.exit_code !== 0 || statement.started_at !== start[0]!.at ||
        statement.rolled_back_deploy !== migration.id || statement.exit_code !== 0 || statement.rollback_exit !== 1 ||
        back?.ok !== false || back.code.ok !== true || back.code.unseen || back.code.unsure || back.data.ok !== false ||
        !isDeepStrictEqual(backIn(back), rollback.data.rolled_back) || back.commit !== nowOf(finish)?.commit)
      return null;
  } else if (!decisionStatement(root, rollback, original) ||
      statement.exit_code !== 1 || statement.accepts !== rollback.id ||
      !isDeepStrictEqual(statement.data_back, finish.data.data_back)) return null;
  return inputs;
}

export const signedReversal = (root: string, lines: readonly ReadLine[], finish: ReadLine): boolean =>
  finish.kind === "deploy" ? signedAutomaticReversal(root, lines, finish) : manualInputs(lines, finish, root) !== null;

/** Record the matching pre-migration state once. No SQL, deployment decision
 * or provider action is retried. An unknown observation cannot clear a hold. */
export async function reconcileReversal(asked: Place, a: ReversalRequest): Promise<MoveResult> {
  const deny = (why: string) => refusedMove([why]);
  const session = sessionProblem(asked.env);
  if (session) return deny(session);
  const target = asked.policy.targets.find(t => t.name === a.target);
  const ids = [a.expectedDeploy, a.migrationDeploy, ...(a.acceptance === undefined ? [] : [a.acceptance])];
  if (!target || !target.environments.includes(a.environment) || !ids.every(id => typeof id === "string" && SHIP_ID.test(id)) ||
      (a.automatic === undefined ? new Set(ids).size !== ids.length :
        a.automatic !== true || a.acceptance === a.expectedDeploy || a.expectedDeploy !== a.migrationDeploy ||
        (a.acceptance !== undefined && !target.database?.drain)) ||
      !a.by?.trim() || personOf(a.by, asked.env) !== a.by || !a.reason?.trim() || a.reason.length > 1000 ||
      !approversOf(asked.policy, "production-data").includes(a.by) || (target.approvers && !target.approvers.includes(a.by)))
    return deny("A named production-data reviewer, reason and exact rollback, migration and applicable acceptance are required.");
  const unknown = "The original migration, database or matching prior state could not be confirmed. Keep the rollback held.";
  try {
    return withGate(`${shipFile(asked.recordDir)}.gate`, (): MoveResult => {
      const journal = readShipJournal(asked.recordDir);
      if (!journal.complete || changedSince(asked, journal.lines, a.target)) return deny(OWNER_CHANGED);
      const p = { ...asked, lines: journal.lines };
      const lines = linesFor(p.lines, target), cur = standing(lines, a.target, a.environment);
      const finishId = a.acceptance ?? a.expectedDeploy;
      const finish = completed(lines, finishId);
      if (cur && a.acceptance && (!finish || finish.data.application_hold === "reversal_reconciled"))
        return recoverInterruptedAcceptance(p, target, a, cur);
      if (a.automatic && a.acceptance) return deny(unknown);
      const pins = { deployment: a.expectedDeploy, acceptance: a.acceptance ?? null, migration: a.migrationDeploy,
        ...(a.automatic ? { automatic: true } : {}) };
      if (!cur?.commit || cur.deploy !== a.expectedDeploy || cur.state !== "held" || !atSetup(lines, target, cur) ||
          running(lines, a.target, a.environment) || !finish || nowOf(finish)?.commit !== cur.commit ||
          !isDeepStrictEqual(reversalPins(finish), pins) ||
          !isDeepStrictEqual(lines.findLast(l => isMove(l) && l.target === a.target && l.environment === a.environment), finish))
        return deny(unknown);
      const scope = { target: a.target, environment: a.environment, commit: cur.commit };
      const previous = reviewedReversal(lines, finish);
      if (!previous && (lines.some(l => l.kind === "migration_review" && l.data.acceptance === pins.acceptance &&
          l.data.expected_deploy === a.expectedDeploy) || !isDeepStrictEqual(pendingReversal(lines, a.target, a.environment), pins) ||
          (a.acceptance !== undefined && dataWaits(lines, target, a.environment)[0] !== a.migrationDeploy))) return deny(unknown);
      const denied = preflightPolicy(p.repoDir, scope, p.env);
      if (denied || !windowOpen(target)) return deny(denied ?? "The change window is closed.");
      const observed = observeReversal(p, target, a.environment, finish);
      if (!observed) return deny(unknown);
      const latest = readShipJournal(p.recordDir);
      if (!latest.complete || changedSince(p, latest.lines, a.target) ||
          preflightPolicy(p.repoDir, scope, p.env) || !windowOpen(target)) return deny(OWNER_CHANGED);
      const data = { observation: "matches_before", acceptance: pins.acceptance, migration_deploy: a.migrationDeploy,
        expected_deploy: a.expectedDeploy, ...(a.automatic ? { automatic: true } : {}),
        target_sha256: yesTo(target).setup, reason: a.reason, ...observed };
      if (previous && (previous.by !== a.by || !isDeepStrictEqual(previous.data, data)))
        return deny("A different review is already recorded. Inspect the original entry.");
      const id = previous?.id ?? newShipId(p.now());
      if (!previous) {
        if (latest.lines.some(l => l.id === id)) return deny(OWNER_CHANGED);
        appendShip(p.recordDir, { kind: "migration_review", id, target: a.target, environment: a.environment,
          commit: cur.commit, by: a.by, at: stamp(p.now()), data });
      }
      const saved = readShipJournal(p.recordDir);
      const held = completed(saved.lines, finishId);
      if (!saved.complete || !held || reviewedReversal(saved.lines, held)?.id !== id) return deny(unknown);
      return { ok: true, id, end: "held", refused: [], statement: null,
        say: ["The database matches its recorded pre-migration state. The deployment remains held. Review it separately before acceptance."] };
    });
  } catch { return deny(unknown); }
}

const acceptCommand = (target: string, environment: Environment, id?: string): string =>
  `loki deploy accept --target ${target} --environment ${environment} --by "<name>" --reason "<why>"${id ? " --expected-deploy " + id : ""}`;
/** `loki deploy accept`: a named person takes the build that is held in an environment, with a reason. The app is asked once more whether it answers, and one that
 *  does not is not accepted. Data that waited for this yes (a rollback nobody could see) goes back first: the person says the earlier build is the one that runs.
 *  Nothing that was measured is changed: the deploy's own statement stays as it is, and this one names it. */
export async function acceptHeld(asked: Place, a: { target: string; environment: Environment; by: string; reason: string; expectedDeploy?: string }): Promise<MoveResult> {
  const target = asked.policy.targets.find((t) => t.name === a.target);
  if (!target) return refusedMove([`no target ${a.target} is set up in .loki/policies.json`]);
  const unusable = adapterRefusal("deploy", target.provider, asked.env);
  if (unusable) return refusedMove([unusable]);
  const independent = phaseRefusal(asked, target, a);
  if (independent) return refusedMove([independent]);
  const lines = linesFor(asked.lines, target);
  const interrupted = unfinishedAcceptance(lines, a.target, a.environment, true);
  if (interrupted) return refusedMove([interrupted]);
  const cur = standing(lines, a.target, a.environment);
  if (!cur?.commit) return refusedMove([`nothing Loki put there is in ${a.environment} of ${a.target}`]);
  if (a.expectedDeploy !== undefined && a.expectedDeploy !== cur.deploy)
    return refusedMove(["The deployment changed since you reviewed it. Reopen the current deployment."]);
  if (completed(lines, cur.deploy)?.data["writer_protected"])
    return refusedMove(["Review the protected writer rollout through its original Hub assignment."]);
  if (a.expectedDeploy === undefined && lines.some(l => l.trusted && l.kind === "migration_review" &&
      l.data.automatic === true && l.data.expected_deploy === cur.deploy))
    return refusedMove(["Name the original held deployment with --expected-deploy before accepting the reviewed application."]);
  if ((completed(lines, cur.deploy)?.data["limited"] as LimitedRecord | undefined)?.partial)
    return refusedMove(["This build was confirmed for a limited share of users at most, so it cannot be accepted as live for everyone. Take it back with loki deploy rollback."]);
  if (cur.state !== "held") return refusedMove([cur.state === "live" ? `build ${cur.commit.slice(0, 12)} in ${a.environment} of ${a.target} is not held` : `what is in ${a.environment} of ${a.target} is not known, so there is nothing to accept: deploy it again: ${deployAgain(a.target, a.environment, cur.commit)}`]);
  if (!atSetup(lines, target, cur)) return refusedMove(["The held deployment's target changed or its configuration is unknown. Restore the original configuration or deploy again before accepting."]);
  if (!rehearsalMatches(asked, a, cur, false)) return refusedMove([REHEARSAL_CHANGED]);
  let reportedConfiguration: string | undefined;
  const gitopsOrigin = target.provider === "gitops" ? gitopsSource(asked.repoDir) : null;
  const reviewed = target.provider === "gitops" ? completed(asked.lines, cur.deploy) : null;
  if (target.provider === "gitops") {
    // A later signed row cannot disambiguate two terminal outcomes for one move.
    const journal = moveJournal(asked.recordDir, a.target, true);
    const move = journal && completed(journal, cur.deploy);
    const config = move?.data.configuration_commit;
    if (!journal || !move || !isDeepStrictEqual(reviewed, move) || changedSince(asked, journal, a.target) ||
        !gitopsOrigin || !gitopsReadback(journal, gitopsOrigin).current(cur) ||
        nowOf(move)?.state !== "held" || nowOf(move)?.commit !== cur.commit ||
        move.target !== a.target || move.environment !== a.environment ||
        move.data["provider"] !== "gitops" || move.data["end"] !== "held" ||
        move.data["configuration_attempt"] !== undefined || !configurationOid(config) ||
        (move.kind === "deploy" ? move.commit : move.kind === "rollback" ? (move.data["rolled_back"] as { to?: string } | null)?.to : null) !== cur.commit)
      return refusedMove(["The original GitOps configuration revision is unconfirmed. Confirm it in the controller and record a fresh deployment of that configuration before accepting."]);
    if (!a.reason.match(/[0-9a-f]+/gi)?.some(word => word === config))
      return refusedMove([`Check that configuration commit ${config} is applied and build ${cur.commit} is serving in Argo CD or Flux. Include the full configuration commit in your acceptance reason.`]);
    if (target.gitops?.controller_signer && !controllerObservation(asked, target, cur)) return refusedMove([CONTROLLER_HOLD]);
    reportedConfiguration = config;
  }
  const issue = databaseProblem(asked, target, a.environment);
  if (issue) return refusedMove([issue]);
  const recovered = lines.findLast(l => l.kind === "accept" && l.target === a.target && l.environment === a.environment &&
    l.data.accepts === cur.deploy && l.data.application_hold === "reversal_reconciled");
  if (recovered && (a.expectedDeploy !== cur.deploy || !signedReconciledAcceptance(asked.recordDir, lines, target, recovered)))
    return refusedMove(["Reopen the original reversal evidence and name the held deployment before accepting it."]);
  const scope = { target: a.target, environment: a.environment, commit: cur.commit };
  // Reading the receipt, probing the application and inspecting a database
  // are eligibility checks. Do not spend a grant until the move is current.
  let acceptancePolicy: ReturnType<typeof movePolicy>;
  try { acceptancePolicy = movePolicy(asked.repoDir, scope, asked.env); }
  catch { return refusedMove(["The application acceptance policy could not be confirmed."]); }
  const refusal = preflightPolicy(asked.repoDir, scope, asked.env);
  if (refusal) return refusedMove([refusal]);
  const url = liveUrl(target, a.environment, cur.url);
  const waits = dataWaits(lines, target, a.environment);
  // A review cannot authorize a stale database. Reopen the latest recorded
  // observation before acceptance or the first outstanding earlier step.
  const latestReview = lines.findLast(l => l.kind === "migration_review" && l.trusted &&
    l.target === a.target && l.environment === a.environment && l.data.expected_deploy === cur.deploy);
  const reviewRefusal = (): string | null => {
    if (!latestReview) return null;
    const hold = "The database or reviewer authority changed since reconciliation. Leave this rollback held.";
    try {
      const finishId = latestReview.data.acceptance ?? latestReview.data.expected_deploy;
      const finish = typeof finishId === "string" && completed(lines, finishId);
      if (!finish || reviewedReversal(lines, finish) !== latestReview ||
          !approversOf(asked.policy, "production-data").includes(latestReview.by ?? "") ||
          (target.approvers && !target.approvers.includes(latestReview.by ?? ""))) return hold;
      // Signed older steps reversed by a later acceptance supersede this
      // snapshot. Never read their preimages as evidence for this one.
      const later = lines.slice(lines.indexOf(latestReview) + 1).some(l => l.trusted && l.kind === "accept" &&
        l.data.accepts === cur.deploy && !!(l.data.data_back as DataLater | undefined)?.ids?.length);
      if (later) return null;
      const observed = observeReversal(asked, target, a.environment, finish);
      return observed && observed.inputs_sha256 === latestReview.data.inputs_sha256 &&
        isDeepStrictEqual(observed.preimage, latestReview.data.preimage) ? null : hold;
    } catch { return hold; }
  };
  const stale = reviewRefusal();
  if (stale) return refusedMove([stale]);
  let health = waits.length ? null : await probeHealth(healthUrl(target, url), asked.env); // with data waiting the app may answer only once that is back
  if (health?.status === "FAILED_HEALTH") return refusedMove([`the app ${health.note} at ${health.url}, and a build that does not answer cannot be accepted: loki deploy rollback --target ${a.target} --environment ${a.environment} --expected-deploy ${cur.deploy} --by "<name>" --reason "<why>"`]);
  const receipt = await receiptForTarget(asked, target, cur.commit);
  if (signedImage(target)?.image_signer && ("why" in receipt || !cur.image_digest || imagePin(asked, target, cur.commit, receipt) !== cur.image_digest))
    return refusedMove(["The installed image no longer matches its signed build evidence."]);
  const deployed = settled(lines).findLast((l) => l.id === cur.deploy);
  const why = deployed?.data as { decision?: AfterDecision | null; rolled_back?: { data?: DataBack } | null; data?: { note?: string } | null } | undefined;
  const heldFor = why?.decision?.reason ?? why?.rolled_back?.data?.note ?? why?.data?.note ?? "no reason was recorded";
  const id = newShipId(asked.now());
  const at = stamp(asked.now());
  const provider = DEPLOY_ADAPTERS[target.provider]!;
  const said = { accepts: cur.deploy, held_for: heldFor, reason: a.reason, target_sha256: yesTo(target).setup,
    ...(reportedConfiguration ? { operator_reported_configuration: reportedConfiguration, gitops_source_sha256: gitopsOrigin,
      ...(reviewed?.data.image_receipt_sha256 ? { image_receipt_sha256: reviewed.data.image_receipt_sha256 } : {}) } : {}) };
  // read again under the gate: the yes is to the build that was looked at, not to one that came meanwhile
  let reservation: ReadLine | undefined;
  const effects: ReadLine[] = [];
  const own = (l: ReadLine) => l.id === id || (l.kind === "migration_effect" && l.data.acceptance === id);
  const ownsAcceptance = (journal: readonly ReadLine[]) => {
    const expected = reservation ? [reservation, ...effects] : [];
    if (!isDeepStrictEqual(journal.filter(own), expected)) return false;
    if (!reservation) return true;
    const since = journal.slice(journal.findIndex(l => l.id === id)).filter(l =>
      l.target === a.target && l.environment === a.environment &&
      (isMove(l) || l.kind === "migration_effect" || l.kind === "database" || l.kind === "migration_review"));
    return isDeepStrictEqual(since, expected);
  };
  const ownerRefusal = (): MoveResult | null => {
    const journal = moveJournal(asked.recordDir, a.target, target.provider === "rehearsal" || target.provider === "kubernetes" || target.provider === "gitops");
    if (journal && !ownsAcceptance(journal)) return refusedMove([OWNER_CHANGED]);
    const read = reservation ? journal?.filter(l => !own(l)) : journal;
    if (!read && (target.provider === "kubernetes" || target.provider === "gitops")) return refusedMove([OWNER_CHANGED]);
    if (!read) return refusedMove([REHEARSAL_CHANGED]);
    if (changedSince(asked, read, a.target)) return refusedMove(["The deployment policy or record changed while this build was being checked. Review the held build again."]);
    const latest = linesFor(read, target);
    const there = standing(latest, a.target, a.environment);
    if ((a.expectedDeploy !== undefined && a.expectedDeploy !== there?.deploy) ||
        (gitopsOrigin && (gitopsSource(asked.repoDir) !== gitopsOrigin ||
          !isDeepStrictEqual(completed(read, cur.deploy), reviewed)))) return refusedMove([OWNER_CHANGED]);
    if (!rehearsalMatches({ ...asked, lines: read }, a, cur, false)) return refusedMove([REHEARSAL_CHANGED]);
    if (running(latest, a.target, a.environment) || there?.deploy !== cur.deploy || there.state !== "held")
      return refusedMove([`what is in ${a.environment} of ${a.target} changed while it was looked at: look at it again with loki deploy environments`]);
    if (recovered) {
      const pinned = completed(latest, recovered.id);
      if (!pinned || !signedReconciledAcceptance(asked.recordDir, latest, target, pinned))
        return refusedMove([OWNER_CHANGED]);
    }
    if (latestReview && (!reservation || !waits.length)) {
      const changedReview = reviewRefusal();
      if (changedReview) return refusedMove([changedReview]);
    }
    if (target.gitops?.controller_signer && !observedController(asked, target, cur, read))
      return refusedMove([CONTROLLER_HOLD]);
    if (reservation) {
      // A late policy refusal can close only this exact pending operation.
      // No foreign move, unsigned row or replaced database may inherit it.
      const retained = readShipJournal(asked.recordDir);
      if (!retained.complete || !isDeepStrictEqual(retained.lines, journal) ||
          !isDeepStrictEqual(dataWaits(latest, target, a.environment), waits) ||
          databaseProblem({ ...asked, lines: latest }, target, a.environment))
        return refusedMove([OWNER_CHANGED]);
    }
    return null;
  };
  const authorityRefusal = (): MoveResult | null => {
    const closed = "The change window closed before application acceptance.";
    if (!windowOpen(target)) return refusedMove([closed]);
    // The first call is under the journal gate. Reversals, snapshot restores
    // and final acceptance must retain that same decision, including on retry.
    try {
      const denied = acceptancePolicy.authorize();
      if (denied) return refusedMove([denied]);
    } catch { return refusedMove(["The application acceptance policy could not be confirmed."]); }
    if (!windowOpen(target)) return refusedMove([closed]);
    return null;
  };
  const changed = () => ownerRefusal() ?? authorityRefusal() ?? ownerRefusal();
  const line = (end: string, state: "live" | "held", more: Obj, recordedAt = stamp(asked.now())) => appendShip(asked.recordDir, { id, kind: "accept", at: recordedAt, target: a.target, environment: a.environment, commit: cur.commit, by: a.by, data: { ...actAt(asked, cur.commit), end, now: { ...templateOf(cur), ...(cur.provider_id ? { provider_id: cur.provider_id } : {}), commit: cur.commit, state, healthy: health?.status === "healthy", url }, rehearsal: provider.rehearsal, provider: provider.name, ...more, ...said } });
  let dataBack: DataLater | null = null;
  if (waits.length) {
    const here = { ...asked, lines };
    let steps: { id: string; step: DataStep }[];
    try { // read before anything is written, as a deploy's is
      dbPlace(here, target, a.environment);
      steps = waits.flatMap(w => {
        const l = completed(lines, w);
        if (!l || l.kind !== "deploy" || l.target !== a.target || l.environment !== a.environment ||
            l.data.target_sha256 !== yesTo(target).setup || (gitopsOrigin && l.data.gitops_source_sha256 !== gitopsOrigin)) return [];
        const step = stepOf(here, l);
        return step?.applied ? [{ id: w, step }] : [];
      });
    } catch (e) {
      return refusedMove([(e as Error).message]);
    }
    if (new Set(waits).size !== waits.length || steps.length !== waits.length)
      return refusedMove([target.database?.drain ? "The pending guarded migration proof could not be confirmed. Reconcile the rehearsal before accepting." :
        "The original pending migration could not be confirmed. Reconcile its signed deployment before accepting."]);
    const other = withGate(`${shipFile(asked.recordDir)}.gate`, () => {
      const why = changed();
      if (!why) {
        const written = line("started", "held", { pid: process.pid, pending_migrations: waits });
        reservation = { ...JSON.parse(JSON.stringify(written)), trusted: true };
      }
      return why;
    });
    if (other) return other;
    asked.tell("trying to reverse pending migrations");
    const ids: string[] = [], tried: string[] = [];
    let got: DataBack = NO_DATA;
    const notes: string[] = [];
    const guard = () => {
      const hold = changed();
      return hold ? hold.refused[0] ?? OWNER_CHANGED : null;
    };
    for (const s of steps) {
      try { got = await reverseAll(here, target, a.environment, [s.step], undefined, guard); } catch (e) { got = { ok: false, how: "none", note: (e as Error).message.split("\n")[0]! }; }
      notes.push(got.note);
      // Retain an unattempted reversal. Fresh consent is needed to try it,
      // and a partial or uncertain write is never repeated automatically.
      if (!got.blocked_before_write) tried.push(s.id);
      if (!got.ok) break;
      // Record the adapter's completed reversal before any further SQL,
      // health probe or installation check. This proves a past observation
      // only. A missing result cannot authorize a retry or a deployment.
      const recorded = withGate(`${shipFile(asked.recordDir)}.gate`, () => {
        const retained = readShipJournal(asked.recordDir);
        if (!reservation || !retained.complete || !ownsAcceptance(retained.lines) || got.write_unconfirmed ||
            got.blocked_before_write || (got.how !== "reversal" && got.how !== "snapshot")) return false;
        const migration = completed(retained.lines, s.id), original = completed(retained.lines, cur.deploy);
        const database = databaseLine(retained.lines, a.target, a.environment);
        if (!migration || !original || !database || s.step.database !== database.data.id ||
            !isDeepStrictEqual(migration, completed(lines, s.id)) ||
            !isDeepStrictEqual(original, completed(lines, cur.deploy)) ||
            !isDeepStrictEqual(database, databaseLine(lines, a.target, a.environment))) return false;
        const effect = newShipId(asked.now());
        if (retained.lines.some(l => l.id === effect)) return false;
        const row = appendShip(asked.recordDir, { kind: "migration_effect", id: effect,
          target: a.target, environment: a.environment, commit: cur.commit, by: a.by, at: stamp(asked.now()),
          data: { acceptance: id, expected_deploy: cur.deploy, migration_deploy: s.id, position: ids.length,
            target_sha256: said.target_sha256, inputs_sha256: reversalInputs(database, migration, original, reservation, ...effects),
            outcome: "reversed", how: got.how } });
        effects.push({ ...row, trusted: true });
        const saved = readShipJournal(asked.recordDir);
        return saved.complete && ownsAcceptance(saved.lines);
      });
      if (!recorded) return refusedMove(["The signed migration result could not be confirmed. Keep this acceptance held and do not repeat the write."]);
      ids.push(s.id);
    }
    dataBack = { ok: got.ok, how: got.how, note: notes.join("; then the one before it: ") || got.note, ids, tried,
      ...(got.blocked_before_write ? { blocked_before_write: true as const } : {}),
      ...(got.write_unconfirmed ? { write_unconfirmed: true as const } : {}) };
    health = await probeHealth(healthUrl(target, url), asked.env);
  }
  // A named person is deciding. Where the target cannot be read back, say so instead of claiming it was confirmed.
  const observable = canObserveOwner(target);
  if (observable && !await providerMatches(asked, target, a.environment, cur.commit, cur.provider_id ?? cur.deploy, cur))
    return refusedMove([OWNER_CHANGED]);
  const served = observable ? null : await servingNow(asked, target, a.environment, cur.commit, cur.provider_id ?? cur.deploy, cur);
  if (notThisBuild(served) && !waits.length) return refusedMove([`what serves ${a.environment} is not build ${cur.commit.slice(0, 12)}: ${served!.note}`]);
  const well = health!;
  const taken = withGate(`${shipFile(asked.recordDir)}.gate`, (): MoveResult => {
    const lost = ownerRefusal();
    if (lost) return lost;
    if (dataBack?.ok && (!reservation || !waits.length || dataBack.blocked_before_write || dataBack.write_unconfirmed ||
        !isDeepStrictEqual(dataBack.ids, waits) || !isDeepStrictEqual(dataBack.tried, waits))) return refusedMove([OWNER_CHANGED]);
    const unhealthy = well.status === "FAILED_HEALTH" || notThisBuild(served);
    const heldForData = !!dataBack && !dataBack.ok;
    const denied = heldForData || unhealthy ? null : authorityRefusal();
    if (denied && !dataBack) return denied;
    // A policy decision does not establish continued ownership. Reopen after
    // the policy subprocess before writing either terminal record. An
    // ambiguous reservation must stay unfinished even on the refusal path.
    const replaced = ownerRefusal();
    if (replaced) return replaced;
    const held = heldForData || unhealthy || !!denied;
    const observed = held && dataBack?.ok ? { application_hold: unhealthy ? "application_unhealthy" : "authority_changed" } : {};
    const outcome = { ...observed, ...(dataBack ? { data_back: dataBack, effects_sha256: reversalInputs(...effects) } : {}) };
    const finished = stamp(asked.now());
    const statement = writeStatement(asked.recordDir, id, {
      kind: "accept", id, receipt_sha256: "why" in receipt ? "" : receipt.sha256, authorizing_run_id: "why" in receipt ? "" : receipt.run_id,
      head_sha: cur.commit, anchor_sha: cur.commit, target: a.target, destination: a.environment, provider: provider.name, rehearsal: provider.rehearsal,
      started_at: at, finished_at: finished, recorded_at: finished, health_status: well.status, health_url: well.url ?? "", health_http_code: well.http,
      ...(held ? { command: "a person reviewed a held rollback and it stays held", exit_code: 1, asked_by: a.by }
        : { command: "a person accepted a held deploy", exit_code: 0, accepted_by: a.by }), ...outcome, ...said,
    });
    line(held ? "held" : "accepted", held ? "held" : "live", { statement: `deploys/${id}.json`, ...outcome }, finished);
    const details = [...(dataBack ? [`data: ${dataBack.note}`] : []), `health: ${well.note}`,
      ...(served ? [`read back: ${served.note}`] : []),
      ...(observable || provider.rehearsal || served?.confirmed ? [] : [`${provider.name} cannot be read back, so what is installed rests on the ship record. Check ${a.environment} of ${a.target}`])];
    if (!held) return { ok: true, refused: [], id, end: "accepted", statement,
      say: [`${a.by} accepted build ${cur.commit!.slice(0, 12)}, which was held: ${heldFor}`, ...details, ...nextStage(target, a.environment, cur.commit!)] };
    const message = dataBack?.ok
      ? `Migration reversal finished. The application stays held because ${notThisBuild(served) ? "another build is what serves" : unhealthy ? "it did not answer" : "acceptance authority changed"}. Review it before accepting again. The completed migrations will not be repeated.`
      : dataBack?.blocked_before_write
        ? "The pending reversal was blocked before that step wrote data. Review the original deployment and renew its authority first."
        : "The migration reversal is unconfirmed. Reconcile the original database and signed records before any further change. No migration will be retried.";
    return { ok: false, refused: [], id, end: "held", statement, say: [...details, ...(denied?.refused ?? []), message] };
  });
  await sendShip([asked.recordDir], asked.env);
  // These adapters cannot see their build run, so the deploy read no pages. A person has now said which build answers.
  if (taken.ok && (target.provider === "gitops" || target.provider === "package"))
    taken.say.push(...await pagesSaid(asked, target, a.environment, cur.commit!, id, cur.url,
      "why" in receipt ? proofAtCommit(asked.repoDir, cur.commit!, asked.env) : { runDir: receipt.folder, head: receipt.head }));
  return taken;
}

/** `loki deploy rollback`: requests the earlier healthy build, then attempts to reverse applicable migrations. */
export async function rollBack(asked: Place, a: { target: string; environment: Environment; by: string; reason: string; expectedDeploy?: string; classification?: "policy" | "defect" | "unknown"; program_move?: string; deliveryOn?: (reservation?: string) => boolean }): Promise<MoveResult> {
  const target = asked.policy.targets.find((t) => t.name === a.target);
  if (!target) return refusedMove([`no target ${a.target} is set up in .loki/policies.json`]);
  const waiting = pendingPipeline(asked.lines, target.name, a.environment);
  if (waiting) return refusedMove([`Reconcile the pending pipeline before rollback: ${reconcileRunCommand(target.name, a.environment, waiting.id)}`,
    ...(unrecordedShare(waiting) ? [unrecordedShare(waiting)!] : [])]);
  const lost = cutOff(asked.lines, target, a.environment);
  if (lost) return refusedMove([cutOffSay(lost)]);
  const unusable = adapterRefusal("deploy", target.provider, asked.env);
  if (unusable) return refusedMove([unusable]);
  const independent = phaseRefusal(asked, target, a);
  if (independent) return refusedMove([independent]);
  if (asked.phaseBuild && (!a.program_move || !asked.rehearsalParent || target.provider !== "rehearsal" || a.environment === "production"))
    return refusedMove(["Only its signed local program may reverse a phased build."]);
  const p: Place = { ...asked, lines: linesFor(asked.lines, target) };
  const interrupted = unfinishedAcceptance(p.lines, a.target, a.environment);
  if (interrupted) return refusedMove([interrupted]);
  const busy = running(p.lines, a.target, a.environment, a.program_move);
  if (busy) return refusedMove([busyReason(busy)]);
  const cur = standing(p.lines, a.target, a.environment);
  if (!cur?.commit) return refusedMove([`nothing Loki put there is in ${a.environment} of ${a.target}`]);
  if (a.expectedDeploy !== undefined && (cur.deploy !== a.expectedDeploy || !completed(asked.lines, cur.deploy))) {
    const open = openMove(p.lines, target, a.environment);
    if (cur.deploy !== a.expectedDeploy || open?.move.id !== cur.deploy || open.move.data["end"] !== "started")
      return refusedMove(["The deployment changed since you reviewed it. Reopen the current deployment."]);
    const to = earlier(p.lines, target, a.environment, cur.commit).to?.commit, share = unrecordedShare(open.move);
    return refusedMove([`Deployment ${cur.deploy} was interrupted and has no recorded result, so it cannot be rolled back by that ID. Nothing was changed.`,
      ...(share ? [share] : []),
      !to ? `There is no earlier healthy version of ${target.name} in ${a.environment} with this configuration to go back to.` :
        target.exposure && a.environment === "production" ? `Put ${to.slice(0, 12)} back in your pipeline.` :
        `To put the earlier build back, deploy it again: ${deployAgain(target.name, a.environment, to)}. It passes the same checks as any deploy and says what is missing.`]);
  }
  if (completed(p.lines, cur.deploy)?.data["writer_protected"])
    return refusedMove(["A protected writer rollback needs authority for the exact previous archive. Review the original Hub assignment."]);
  if (!atSetup(p.lines, target, cur)) return refusedMove(["The deployment target changed or its configuration is unknown. Review the earlier target before rolling back."]);
  const issue = databaseProblem(asked, target, a.environment);
  if (issue) return refusedMove([issue]);
  const found = earlier(p.lines, target, a.environment, cur.commit).to;
  if (!found) return refusedMove([`There is no earlier healthy version of ${target.name} in ${a.environment} with this configuration to go back to. The current deployment was left in place.`]);
  const rollbackOrigin = target.provider === "gitops" ? gitopsSource(p.repoDir) : null;
  let destinationImageReceipt: string | undefined;
  if (target.provider === "gitops") {
    const { to, since } = earlier(p.lines, target, a.environment, cur.commit);
    const history = gitopsReadback(p.lines, rollbackOrigin), destination = to?.deploys.at(-1);
    if (!rollbackOrigin || completed(p.lines, cur.deploy)?.data["gitops_source_sha256"] !== rollbackOrigin ||
        (cur.state !== "unknown" && !history.current(cur)) ||
        !destination || !history.confirmation(destination) ||
        since.some(l => !history.matches(l) || l.data["gitops_source_sha256"] !== rollbackOrigin))
      return refusedMove(["The original GitOps checkout for this rollback could not be confirmed."]);
    if (target.gitops?.image_signer) {
      const pin = destination.data.image_receipt_sha256;
      if (!to || typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin) || !to.image_digest)
        return refusedMove(["The previous GitOps image requires its original signed build receipt."]);
      destinationImageReceipt = pin;
    }
  }
  // Refused before anything starts: a refusal found later records the build that still serves as held.
  else if (signedImage(target)?.image_signer) {
    const to = earlier(p.lines, target, a.environment, cur.commit).to!;
    const build = await receiptForTarget(p, target, to.commit!);
    if ("why" in build || !to.image_digest || imagePin(p, target, to.commit!, build) !== to.image_digest)
      return refusedMove(["The original signed image and build receipt for this rollback are unavailable."]);
  }
  const rollbackScope = { target: a.target, environment: a.environment, commit: cur.commit };
  let rollbackPolicy: ReturnType<typeof movePolicy>;
  try { rollbackPolicy = movePolicy(p.repoDir, rollbackScope, p.env); }
  catch { return refusedMove(["The rollback policy could not be confirmed."]); }
  if (target.provider === "gitops" && !windowOpen(target))
    return refusedMove(["The change window is closed for this GitOps rollback."]);
  const refusal = preflightPolicy(p.repoDir, rollbackScope, p.env);
  if (refusal) return refusedMove([refusal]);
  const id = newShipId(p.now());
  const started = stamp(p.now()), act = { ...actAt(p, cur.commit), target_sha256: yesTo(target).setup, classification: a.classification ?? "unknown",
    ...(a.program_move ? { program_move: a.program_move } : {}), rolled_back_deploy: cur.deploy,
    ...(rollbackOrigin ? { gitops_source_sha256: rollbackOrigin } : {}),
    ...(destinationImageReceipt ? { image_receipt_sha256: destinationImageReceipt } : {}),
    ...(asked.phaseBuild ? { phased: true } : {}), ...(target.phase_effects ? { phase_effects: true } : {}) };
  const provider = DEPLOY_ADAPTERS[target.provider]!;
  if (a.deliveryOn && !canGuardRollback(target)) return refusedMove([unguarded(target)]);
  const disabled = "Review delivery status. This target is no longer enabled for automatic rollback.";
  if (a.deliveryOn && target.provider === "kubernetes") {
    // A replacement controller can preserve both installation markers.
    // Check before reserving a rollback. The adapter checks again at patch time.
    if (cur.state === "unknown") return refusedMove([OWNER_CHANGED]);
    if (typeof cur.template_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(cur.template_sha256))
      return refusedMove(["Automatic rollback needs the original Kubernetes Pod template fingerprint. Review the active installation before rolling back manually."]);
    if (!a.deliveryOn()) return refusedMove([disabled]);
    if (!await providerMatches(p, target, a.environment, cur.commit, cur.provider_id ?? cur.deploy, cur))
      return refusedMove([OWNER_CHANGED]);
  }
  // written before anything changes, as a deploy's is: no move starts meanwhile, and a rollback that is cut off never reads as the build still being live
  const overtaken = withGate(`${shipFile(p.recordDir)}.gate`, () => {
    const latest = moveJournal(p.recordDir, a.target, target.provider === "rehearsal" || target.provider === "kubernetes" || target.provider === "gitops");
    if (!latest && target.provider === "kubernetes") return OWNER_CHANGED;
    if (!latest || p.rehearsalParent?.() === false) return REHEARSAL_CHANGED;
    const other = running(latest, a.target, a.environment, a.program_move);
    if (other) return busyReason(other);
    if (a.expectedDeploy && !isDeepStrictEqual(completed(latest, a.expectedDeploy), completed(asked.lines, a.expectedDeploy))) return OWNER_CHANGED;
    if (changedSince(asked, latest, a.target)) return "The deployment policy or record changed during preparation. Review what is running before rolling back.";
    const unrecorded = openWrite(latest, a.target, a.environment);
    if (unrecorded) return unrecorded;
    if (!rehearsalMatches({ ...asked, lines: latest }, a, cur, false)) return REHEARSAL_CHANGED;
    if (a.deliveryOn && !a.deliveryOn()) return disabled;
    appendShip(p.recordDir, { id, kind: "rollback", at: started, target: a.target, environment: a.environment, commit: cur.commit, by: a.by, data: { ...act, end: "started", pid: process.pid, now: { commit: cur.commit, state: "unknown", healthy: false, url: cur.url }, rehearsal: provider.rehearsal, provider: provider.name, reason: a.reason } });
    return null;
  });
  if (overtaken) return refusedMove([overtaken]);
  const back = await takeBack(p, target, a.environment, id, { commit: cur.commit, step: null, owner: "current", deliveryOn: a.deliveryOn,
    rollbackCurrent: () => rollbackPolicy.authorize() === null });
  const receipt = await receiptForTarget(p, target, cur.commit, p.phaseBuild ?? p.expectedBuild ?? p.merged);
  const finished = stamp(p.now());
  const now = after(back, cur.commit, provider.guardedRollback?.(target) ? cur.provider_id ?? cur.deploy : undefined, cur);
  const statement = writeStatement(p.recordDir, id, {
    kind: "rollback", id, receipt_sha256: "why" in receipt ? "" : receipt.sha256, head_sha: cur.commit, anchor_sha: cur.commit, target: a.target, destination: a.environment, provider: provider.name, rehearsal: provider.rehearsal, started_at: started, finished_at: finished, recorded_at: finished,
    command: `${provider.name} rollback`, exit_code: back.code.ok ? 0 : 1, health_status: back.health?.status ?? "unchecked", health_url: back.health?.url ?? "", rollback_attempted: true, rollback_exit: back.ok ? 0 : 1, post_rollback_health: back.health?.status ?? "unchecked",
    asked_by: a.by, reason: a.reason, classification: act.classification, rolled_back_deploy: cur.deploy, target_sha256: act.target_sha256,
    ...(rollbackOrigin ? { gitops_source_sha256: rollbackOrigin } : {}),
    ...(destinationImageReceipt ? { image_receipt_sha256: destinationImageReceipt } : {}), rollback: back,
  });
  appendShip(p.recordDir, { id, kind: "rollback", at: finished, target: a.target, environment: a.environment, commit: cur.commit, by: a.by, data: { ...act, end: back.ok ? "rolled back" : "held", now, rehearsal: provider.rehearsal, provider: provider.name, statement: `deploys/${id}.json`, ...(back.code.configuration_attempt ? { configuration_attempt: back.code.configuration_attempt } : {}), ...(back.code.configuration_commit ? { configuration_commit: back.code.configuration_commit } : {}), reason: a.reason, rolled_back: backIn(back) } });
  await onItsChange(p, statement);
  const unmeasured = found.live ? [] : [`health of ${found.commit.slice(0, 12)} was not measured: it is a way back only because ${found.released} accepted it`];
  return { ok: back.ok, ...(back.code.unsure ? { unsure: true as const } : {}), refused: [], id, end: back.ok ? "rolled back" : "held", statement, say: [wentBack(back, `${a.environment} of ${a.target}`), ...unmeasured, `data: ${back.data.note}`, ...(back.health ? [`health: ${back.health.note}`] : []), ROLLBACK_LIMITS, ...(back.code.unseen ? [`when the earlier build runs, say so: ${acceptCommand(a.target, a.environment, id)}`] : [])] };
}
