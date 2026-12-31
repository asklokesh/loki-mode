// The real parts of the delivery line: the code host, the deploy targets, the app and the record on this machine. New file: no module holds the real deps
// of the line, as wide/local_deps.ts does for wide. ship/deliver.ts decides what happens; nothing here decides, it asks or does one thing.
import { createHash, randomBytes, createPublicKey, verify } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { basename, isAbsolute, join } from "node:path";
import { asideNow, endLeftClones, followUpPass, stopPass, type FollowState } from "../commands/issues_watch.ts";
import { applyUndo } from "../commands/undo_apply.ts";
import { readEvents } from "../engine10/events.ts";
import { STATUS_NAME, RECEIPT_CHANGED, answeredFor, customerHold, deliverLine, deliverOff, deliverSay, deliverState, lastSwitch, historyHold, mergeAnswer, originalQueueGrant, queueAuthority, queueGrant, queueHeadProof, queuePolicyIdentity, takeBackAlone, trustedApp, type DeliverState, type HeadChecks } from "./merge_policy.ts";
import { STAND_IN_APP_ID, type StandInForge } from "../integrations/git_plain.ts";
import { codeHost } from "../integrations/code_hosts.ts";
import { unsupported, type AdapterResult, type GitHubQueueState, type SourceControlAdapter } from "../integrations/adapter.ts";
import { appendDeliveryEvent, originRepo } from "../integrations/delivery.ts";
import { sendShip } from "../trace/send.ts";
import { appProbe, stopApp } from "../util/app_probe.ts";
import { appAnswers } from "../features/app_proof.ts";
import { mergeState } from "../util/base_guard.ts";
import { runCost } from "../util/child_ledger.ts";
import { parseOnce, signDeployRecord, signedRecordProblem } from "../util/receipt_signer.ts";
import { isLokiPrBranch } from "../util/pr_lessons.ts";
import { cleanQuoted, redactSecrets } from "../util/redact.ts";
import { rawHostId } from "../util/outbox.ts";
import type { MergeTarget } from "../util/sealed_head.ts";
import { outcomeRows, prRefOf } from "../util/receipt_record.ts";
import { createExclusive, ensureSub, holderLive, keepHostId, listRuns, recordDir, recordedHostId, repoId, withGate, writeAtomic } from "../util/repo_record.ts";
import { processStartTime, runOwnerAlive } from "../util/run_pid.ts";
import { safeGit } from "../util/safe_git.ts";
import { ownersSince, pinOwners, recoveryHold } from "./last_moment.ts";
import { ownersIn } from "../knowledge/edges.ts";
import { declaredNames } from "../util/check_result.ts";
import { liveUrl } from "./after_deploy.ts";
import { canObserveOwner, controllerObservation, providerMatches, workerScope, type WorkerReceipt, NEEDS, actAt, atSetup, goesBackTo, linesFor, moveTo, placeOf, targetMonitor, rehearsalMatches, rollBack, mergeEvidence, verifiedReceipt, yesLine, yesTo, canGuardRollback, type Place } from "./environments.ts";
import { judgeOff } from "../features/opus_consult.ts";
import { productionPolicy, distinctRehearsals, type TargetSpec } from "./targets.ts";
import { appendShip, liveBefore, newShipId, privateReport, queueHold, queueJournal, type QueueRequest, readShipJournal, shipFile, shipRecordDir, standings, type Environment, type Standing } from "./ledger.ts";
import { AUTO_OVER, AUTO_REHEARSAL, BY_PERSON, JOURNEYS_EVERY, approvedArm, deliveryReview, type DeliveryHold, automaticArms, automaticRequests, deliveryJournal, UNREADABLE_DELIVERIES, ended, endUnknown, liveFails, lookedSay, mayBeArmed, mayKey, needsCancellation, pendingGitHubQueue, withdrawQueue, newRecord, notAllBack, placedOn, programMergeTurn, type ProgramActIds, type ProgramPull, readRecords, rehearsalOnly, stateSay, step, undoOf, writeRecord, type DeliverDeps, type DeliverStep, type DeliverStateName, type DeliveryRecord, type JourneysAsked, type LiveLook, type LiveFail } from "./deliver.ts";
import { OWNER_CHANGED, NONE_CONFIRMED, checkBuildJourneys, checkJourneys, checkPromotionExamples, journeysAnswer, journeysState, readJourneyReport, livedOn, passedIn, type JourneyResult } from "./journeys.ts";

const no = (reason: string, unsure = false): { ok: false; reason: string; retryable: boolean; unsure?: true } => ({ ok: false, reason, retryable: true, ...(unsure ? { unsure: true as const } : {}) });
/** Refused for good: asking again changes nothing. */
const never = (reason: string): { ok: false; reason: string; retryable: boolean } => ({ ok: false, reason, retryable: false });
const yes = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
const done: { ok: true; value: undefined } = { ok: true, value: undefined };
const OFF = "Delivery is off for this repository, so nothing was sent.";
/** The sentence may be posted on the pull request, so no folder of this machine is in it, and it is the same sentence each time. */
const said = (e: unknown): string => {
  const line = redactSecrets((e as Error).message).split("\n")[0]!;
  if (/^Command failed: git\b/.test(line)) return "a git command could not finish on this machine";
  return line.replace(/(?<![:\w/])\/(?:[^\s'"`:,;()/]+\/)+[^\s'"`:,;()]*/g, "a folder on this machine").slice(0, 300);
};

const git = (repoDir: string, ...args: string[]): string => safeGit(repoDir, args).trim();
const tryGit = (repoDir: string, ...args: string[]): string | null => {
  try {
    return git(repoDir, ...args);
  } catch {
    return null;
  }
};
/** A commit the host named may not be here yet. A name that is not a branch or a full commit is never handed to git. */
export const fetched = (repoDir: string, ref: string): void => {
  if (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(ref)) tryGit(repoDir, "fetch", "--quiet", "origin", ref);
};
/** A cached tracking ref cannot attest to the target after a failed fetch. Ask for the branch, never a tag of the same name. */
function currentBase(repoDir: string, branch: string): string | null {
  if (!/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch)) return null;
  if (tryGit(repoDir, "fetch", "--quiet", "--no-tags", "origin", `refs/heads/${branch}`) === null) return null;
  const tip = tryGit(repoDir, "rev-parse", "--verify", "FETCH_HEAD^{commit}");
  return tip && tip === tryGit(repoDir, "rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`) ? tip : null;
}
/** A fast-forward merge has no commit of its own: git on this machine, not the host, says the head was once the tip of the base. A head that came in under a merge
 *  commit is in the base too, but that build never was the base, so being an ancestor is not enough. */
const wasTip = (repoDir: string, head: string, base: string): boolean => {
  if (tryGit(repoDir, "merge-base", "--is-ancestor", head, base) === null) return false;
  const since = tryGit(repoDir, "rev-list", "--first-parent", "--parents", `${head}..${base}`);
  if (since === null) return false;
  return since === "" || since.split("\n").at(-1)!.split(" ")[1] === head;
};
/** Whether a queue's merge still stands on its branch: it is the tip, or it was (first parents, so a later queue member only landed on top) and no commit
 *  since changed a path this change did, which could be a revert. `base`: the approved tip the change merged onto. */
export function mergeStands(repoDir: string, branch: string, base: string, final: string): "stands" | "touched" | "gone" | "unread" {
  const tip = currentBase(repoDir, branch);
  if (!tip) return "unread";
  if (tip === final) return "stands";
  if (!wasTip(repoDir, final, tip)) return "gone";
  const ours = tryGit(repoDir, "diff", "--name-only", "--no-renames", base, final);
  const later = tryGit(repoDir, "log", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=", `${final}..${tip}`);
  if (!ours || later === null) return "touched";
  const mine = new Set(ours.split("\n"));
  return later.split("\n").some(f => mine.has(f)) ? "touched" : "stands";
}
/** Whether build `big` holds commit `small`; null when either is not here to be asked. */
const holds = (repoDir: string, big: string, small: string): boolean | null => {
  if (big === small) return true;
  const here = (c: string): boolean => tryGit(repoDir, "cat-file", "-e", `${c}^{commit}`) !== null;
  for (const c of [big, small]) {
    if (here(c)) continue;
    fetched(repoDir, c);
    if (!here(c)) return null;
  }
  return tryGit(repoDir, "merge-base", "--is-ancestor", small, big) !== null;
};
/** What is in a place, as the record counts for the target the way it is set up now: a rehearsal put nothing in a real place. */
const thereIn = (p: Pick<Place, "repoDir" | "recordDir" | "lines">, t: TargetSpec, environment: Environment): Standing | undefined => {
  const there = standings(linesFor(p.lines, t)).find(s => s.target === t.name && s.environment === environment && atSetup(p.lines, t, s));
  return t.provider === "gitops" && there?.state === "live" && !controllerObservation(p, t, there)
    ? { ...there, state: "unknown", healthy: false, verified: false, url: null } : there;
};
/** The place runs this commit: this very build, or a later healthy one that contains it. One yes for a batch covers every change in the build it names. */
const carries = (repoDir: string, there: Standing | undefined, commit: string): boolean =>
  there?.state === "live" && !!there.commit && (there.commit === commit || (there.healthy && holds(repoDir, there.commit, commit) === true));
const originOf = (repoDir: string): string => tryGit(repoDir, "config", "--get", "remote.origin.url") ?? "";

/** The app of exactly one commit, started from a detached checkout under the record folder, and stopped and removed however `use` ends. */
export async function withAppAt<T>(repoDir: string, commit: string, env: NodeJS.ProcessEnv, use: (url: string) => Promise<T>): Promise<AdapterResult<T>> {
  if (!/^[0-9a-f]{40}$/.test(commit)) return no("a full commit is needed to start the app", true);
  const dir = join(ensureSub(shipRecordDir(repoDir, env), "deliver"), `app-${commit.slice(0, 12)}-${randomBytes(3).toString("hex")}`);
  const ownProject = `loki-deliver-${randomBytes(6).toString("hex")}`;
  try {
    fetched(repoDir, commit);
    git(repoDir, "worktree", "add", "--quiet", "--detach", dir, commit);
    const until = Date.now() + 180_000;
    const probe = await appProbe(dir, join(dir, ".loki"), { skipStop: true, ownProject, timeoutMs: 180_000 });
    const booted = probe.checks.find((c) => c.name === "app boot")?.result === "pass";
    if (!booted || !probe.url) return no("the app of this commit could not be started here", true);
    // The runner's own health check gives up early: an app still starting keeps the rest of the start limit, while its process lives.
    while (probe.pid && probe.checks.find((c) => c.name === "http probe")?.result !== "pass" && Date.now() < until && !(await appAnswers(probe.url))) {
      try { process.kill(probe.pid, 0); } catch { break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    return yes(await use(probe.url));
  } catch (e) {
    return no(said(e), true);
  } finally {
    if (existsSync(dir)) {
      stopApp(dir, { ownProject });
      tryGit(repoDir, "worktree", "remove", "--force", dir);
    }
  }
}

/** The switch has to precede the signed request. Turning it on again cannot retroactively approve a staged build.
 * A second staging deployment, even of the same SHA, or a prior production attempt requires a fresh review. */
export function rehearsalGrant(p: Place, r: DeliveryRecord, target: string, commit: string) {
  const state = deliverState(p.repoDir, p.env), t = p.policy.targets.find(x => x.name === target);
  if (!state.auto_rehearse || !state.by || state.targets.length !== 1 || state.targets[0] !== target ||
      !p.policy.approvers.some(x => x.name === state.auto_rehearse?.by) || !distinctRehearsals(t) || !judgeOff(p.env) ||
      p.merged || p.phaseBuild || p.phasedPreview || r.state !== "waiting_for_yes" || r.merge_commit !== commit ||
      !r.receipt_pin || !r.customer_pin || r.repo !== repoId(p.repoDir).key || !isDeepStrictEqual(r.targets, [target])) return null;
  // This opt-in covers one change. An earlier merge can still need its own review even when its
  // files are in this build. Read the other records again at reservation and before installation.
  const records = readRecords(p.recordDir);
  if (records.unreadable || records.some(other => {
    const sha = other.merge_commit;
    if (other.change === r.change || ended(other) || !sha || !other.targets.includes(target) ||
        other.done.includes(`deploy_production:${target}:${sha}`)) return false;
    // Unknown ancestry cannot authorize a move. Keep the policy check local even if a commit is missing.
    const base = /^[a-f0-9]{40,64}$/.test(sha) ? tryGit(p.repoDir, "merge-base", commit, sha) : null;
    return !base || base === sha;
  })) return null;
  const on = lastSwitch(p.lines), arm = automaticRequests(p.lines).get(r.change);
  if (!on?.trusted || on.id !== state.auto_rehearse.switch_id || !arm || !approvedArm(arm, r)) return null;
  const decision = p.lines.find(l => l.id === state.auto_rehearse?.decision_id);
  if (!decision?.trusted || p.lines.indexOf(decision) <= p.lines.indexOf(on)) return null;
  const since = p.lines.slice(p.lines.indexOf(decision) + 1);
  const request = since.findLast(l => l.kind === "deliver" && l.data["act"] === "arm_request" && l.data["change"] === r.change);
  if (!request || !approvedArm(request, r, "arm_request") || since.indexOf(arm) <= since.indexOf(request)) return null;
  const stage = thereIn(p, t, "staging");
  if (!stage?.healthy || !stage.rehearsal || !stage.verified || stage.state !== "live" || stage.commit !== commit ||
      !rehearsalMatches(p, { target, environment: "staging" }, stage)) return null;
  const moved = since.slice(since.indexOf(arm) + 1).filter(l => l.target === target && l.commit === commit && l.kind === "deploy");
  const staging = moved.filter(l => l.environment === "staging");
  if (moved.some(l => l.environment === "production") || staging.length !== 2 ||
      staging.some(l => !l.trusted || l.id !== stage.deploy || l.data["program_move"] || l.data["target_sha256"] !== yesTo(t).setup) ||
      staging[0]?.data["end"] !== "started" || staging[1]?.data["end"] !== "accepted") return null;
  return { switch_id: on.id, decision_id: decision.id, authorized_by: state.auto_rehearse.by, request: request.id, arm: arm.id, change: r.change,
    receipt_pin: r.receipt_pin, customer_pin: r.customer_pin, staging: stage.deploy };
}

/** Only a configured rehearsal can receive extra customer examples. Recheck its signed deployment across every read. */
function deploymentGuard(p: Place, t: TargetSpec, environment: Environment, there: Standing | undefined, url: string) {
  const setup = yesTo(t).setup;
  return (): boolean => {
    if (!there?.deploy || !there.commit || there.state !== "live" || !there.healthy ||
        (t.provider === "rehearsal" ? !there.rehearsal || t.url?.[environment] !== url : there.rehearsal)) return false;
    const journal = readShipJournal(p.recordDir);
    if (!journal.complete) return false;
    const latest = { ...p, lines: journal.lines, policy: productionPolicy(p.repoDir) };
    const spec = latest.policy.targets.find(x => x.name === t.name);
    if (!spec || yesTo(spec).setup !== setup) return false;
    const now = thereIn(latest, spec, environment);
    return now?.deploy === there.deploy && now.commit === there.commit && now.state === "live" && now.healthy &&
      liveUrl(spec, environment, now.url) === url &&
      rehearsalMatches(latest, { target: t.name, environment }, now);
  };
}

export function targetJourneys(p: Place, t: TargetSpec, environment: Environment, observations?: Map<string, JourneyResult>) {
  const there = thereIn(p, t, environment);
  const url = liveUrl(t, environment, there?.url ?? null);
  if (!url) return null;
  const setup = yesTo(t).setup, rehearsal = t.provider === "rehearsal";
  const matches = deploymentGuard(p, t, environment, there, url);
  const currentDeployment = () => matches() && (!observations || deliverState(p.repoDir, p.env).targets.includes(t.name));
  const monitor = t.journey_monitor ? targetMonitor(p, t, environment) : undefined;
  // A scoped hosted preview can retain payment recovery evidence. Manual staging and production checks display results only.
  return checkJourneys(p.repoDir, { at: "live", url, target: t.name, environment, setup, rehearsal, currentDeployment,
    ...(monitor !== undefined ? { monitor } : {}),
    ...(canObserveOwner(t) ? { confirmOwner: async () => !!there?.commit && currentDeployment() &&
      await providerMatches(p, t, environment, there.commit, there.provider_id ?? there.deploy, there) && currentDeployment() } : {}),
    observations: observations ?? new Map(), deploy: there?.deploy,
    build: observations || (environment === "preview" && monitor) ? there?.commit : null }, p.env);
}

// An old single-pass failure cannot form a rollback pair with a repeated observation.
const OBSERVATION_SCHEMA = "loki.journey-observation/3";

function checksOf(repoDir: string, env: NodeJS.ProcessEnv, journeys = journeysState(repoDir, env).journeys): string {
  const rows = journeys.map(j => [j.id, j.confirmation, j.state, j.counts]);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/** Runs the journeys on what is live in each target. A check that could not tell is never read as a failure, and a failure never as cannot tell. A failure counts
 *  only for a journey that passed on a commit the live build holds: one of a feature that is still on its way takes nothing back.
 *  first: asked before a production deploy, so an empty place and a feature that is not there yet do not hold it. */
async function journeysLive(repoDir: string, env: NodeJS.ProcessEnv, first = false, watching: readonly string[] = []): Promise<AdapterResult<JourneysAsked>> {
  const p = placeOf(repoDir, env);
  const names = deliverState(repoDir, env).targets;
  const targets = names.flatMap((n) => p.policy.targets.find((t) => t.name === n) ?? []);
  if (targets.length !== names.length) return no("A delivery target changed. Check the installed builds again.", true);
  if (!targets.length) return no("no target of delivery is in the policy file", true);
  if (watching.some(name => !targets.some(t => t.name === name && t.environments.includes("production"))))
    return no("The rollout targets changed. Review the installed builds before continuing.", true);
  const failing: string[] = [], fails: LiveFail[] = [];
  let looked_at = new Date().toISOString();
  const reports = new Map<string, string>();
  const valid = new Array<() => boolean>();
  const checks = checksOf(repoDir, env);
  const deployments: NonNullable<JourneysAsked["deployments"]> = [];
  let unsure: string | null = null;
  const installations = targets.map(t => {
    const where: Environment = t.environments.includes("production") ? "production" : "staging";
    return { t, where, there: thereIn(p, t, where) };
  });
  for (const { t, where, there } of installations) {
    const pending = first && !watching.includes(t.name);
    if (pending && where === "production" && (there === undefined || there.state === "empty")) continue; // the first build of this target: a person's yes decides
    const observations = new Map<string, JourneyResult>();
    const answer = await targetJourneys(p, t, where, observations);
    if (!answer) {
      unsure = `${t.name} has no live address`;
      continue;
    }
    if (answer.reasons.includes(OWNER_CHANGED)) return no(OWNER_CHANGED, true);
    if (t.journey_monitor) {
      if (!answer.report) return no(answer.reasons[0] ?? "The independent observation is unavailable.", true);
      reports.set(t.name, answer.report.sha256);
      const monitor = targetMonitor(p, t, where);
      valid.push(() => !!monitor && readJourneyReport(repoDir, monitor, env)?.pin.sha256 === answer.report!.sha256);
    }
    const build = there?.commit ?? null;
    const site = { target: t.name, environment: where, setup: yesTo(t).setup, rehearsal: t.provider === "rehearsal" };
    if (build && there?.deploy) deployments.push({ target: t.name, environment: where, setup: site.setup, build, deploy: there.deploy });
    if (answer.reasons.length === 1 && answer.reasons[0] === NONE_CONFIRMED) {
      unsure = `No journey counts here, so Loki cannot tell whether ${t.name} works. Confirm one with: loki journeys confirm ID --by NAME`;
      continue;
    }
    // a squash leaves another commit on the base than the one the journeys ran on, and the record knows both
    const merged = readRecords(shipRecordDir(repoDir, env));
    const inBuild = (c: string): boolean => build !== null && (holds(repoDir, build, c) === true || merged.some((r) => r.head === c && r.merge_commit !== null && holds(repoDir, build, r.merge_commit) === true));
    const counting = journeysState(repoDir, env).journeys.filter((j) => j.state === "confirmed" && j.counts && !j.flaky);
    const failed = counting.filter((j) => j.confirmation && observations.get(j.confirmation)?.ok === false);
    const bad = failed.filter((j) => passedIn(repoDir, j.id, inBuild, env, site));
    const early = failed.filter((j) => !bad.includes(j));
    if (bad.length && (answer.reasons.length > failed.length || early.length))
      unsure = "Some live journeys could not be attributed to this deployment.";
    if (bad.length) {
      if (!fails.length && answer.report) looked_at = answer.report.observed_at;
      const fail = blamable(repoDir, env, p, t, where, build!, bad.map((j) => j.id), new Set(bad.filter((j) => observations.get(j.confirmation!)?.dropped).map((j) => j.id)));
      // Reusing a commit or journey name after its deployment or checks changed starts a new pair of observations.
      if (there?.deploy) fail.scope = createHash("sha256").update(JSON.stringify([
        OBSERVATION_SCHEMA, yesTo(t).setup, there.deploy, counting.map((j) => [j.id, j.confirmation, !!j.coverage,
          observations.get(j.confirmation!)?.mismatch ?? null]),
      ])).digest("hex");
      fails.push(fail);
    }
    if (bad.length) failing.push(`On ${t.name}, where build ${build!.slice(0, 12)} is live, this fails: ${bad.map((j) => j.words.replace(/[.\s]+$/, "")).join("; ")}.`); // not the words of the script: they change, and the sentence is posted
    else if (early.length && !pending) unsure = `${early[0]!.words}: fails on ${t.name}, and it never passed on a build that is there, so Loki cannot tell whether something broke`;
    else if (answer.reasons.length > early.length) unsure = answer.reasons.find((x) => x !== NONE_CONFIRMED && !early.some((j) => x.startsWith(`${j.words}: fails`))) ?? `the journeys on ${t.name} could not all be told`;
  }
  // A later sibling's probes can outlive an earlier installation. Recheck external
  // owners before the final synchronous comparison, including targets without reports.
  if (installations.length > 1) for (const { t, where, there } of installations) {
    if (there?.commit && canObserveOwner(t) &&
        !await providerMatches(p, t, where, there.commit, there.provider_id ?? there.deploy, there)) return no(OWNER_CHANGED, true);
  }
  const journal = readShipJournal(p.recordDir);
  const latest = { ...p, policy: productionPolicy(repoDir), lines: journal.lines };
  if (!journal.complete || !isDeepStrictEqual(deliverState(repoDir, env).targets, names) || !valid.every(check => check()) ||
      installations.some(({ t, where, there }) => {
        const spec = latest.policy.targets.find(x => x.name === t.name);
        return !spec || yesTo(spec).setup !== yesTo(t).setup || !isDeepStrictEqual(thereIn(latest, spec, where), there);
      }))
    return no("The customer observation changed during the watch.", true);
  if (checksOf(repoDir, env) !== checks) return no("The confirmed journeys changed during observation. Check again.", true);
  if (failing.length) {
    for (const fail of fails) if (fail.scope)
      fail.scope = createHash("sha256").update(JSON.stringify([fail.scope, checks, deployments])).digest("hex");
    if (targets.some(t => t.journey_monitor?.auto_rollback === false))
      unsure = "The target policy requires a person to review this regression.";
    for (const d of deployments) if (reports.has(d.target)) d.report_sha256 = reports.get(d.target)!;
    return yes({ may: false, reasons: unsure ? [...failing, unsure] : failing, fails: unsure ? [] : fails, looked_at, checks, deployments });
  }
  if (unsure) return no(unsure, true);
  for (const d of deployments) if (reports.has(d.target)) d.report_sha256 = reports.get(d.target)!;
  return yes({ may: true, reasons: [], looked_at, ...(reports.size || watching.length ? { deployments } : {}) });
}

/** Which failing journeys a live build can be blamed for: the build before it is known, is its first parent (so nothing else arrived with it), the journey passed
 *  there while it was live, and it never passed on this build or one that holds it. */
function blamable(repoDir: string, env: NodeJS.ProcessEnv, p: Place, t: TargetSpec, environment: Environment, build: string, failing: string[], dropped: ReadonlySet<string>): LiveFail {
  const not = (why: string): LiveFail => ({ target: t.name, environment, build, ids: [], why });
  if (t.provider === "gitops") return not("The earlier controller-observed revision cannot be confirmed for this comparison.");
  const current = thereIn(p, t, environment);
  const prior = current?.commit === build ? liveBefore(linesFor(p.lines, t), t.name, environment, current.deploy) : null;
  const before = prior?.commit;
  if (!prior || !before) return not(`No build was live on ${t.name} before this one.`);
  if (tryGit(repoDir, "rev-parse", "--verify", "--quiet", `${build}^1`) !== before) return not(`More than this change arrived on ${t.name} with this build.`);
  const site = { target: t.name, environment, setup: yesTo(t).setup, rehearsal: t.provider === "rehearsal", previous: { commit: before, deploy: prior.deploy } };
  const lived = failing.map((id) => ({ id, on: livedOn(repoDir, id, site, env) }));
  const passedBefore = lived.filter((j) => j.on.includes(before));
  if (!passedBefore.length) return not(`It never passed on the build that was live on ${t.name} before.`);
  const ids = passedBefore.filter((j) => !j.on.some((c) => holds(repoDir, c, build) !== false)).map((j) => j.id);
  const wrong = ids.filter((id) => !dropped.has(id)); // a wrong answer counts by itself; only dropped connections are marked
  return ids.length ? { target: t.name, environment, build, ids: wrong.length ? wrong : ids, why: null, ...(wrong.length ? {} : { dropped: true as const }) } : not("It passed on this build earlier.");
}

/** Takes one change's build out of a place, for Loki or for a person. A later build that holds it is taken back too; a build that does not hold it is left
 *  alone, and nothing goes back to an earlier build that still holds it. */
export async function takeBackBuild(repoDir: string, env: NodeJS.ProcessEnv, a: { environment: Environment; target: string; commit: string; by: string; reason: string; deliveryOn?: () => boolean }): Promise<AdapterResult<{ say: string; moved?: false }>> {
  const p = placeOf(repoDir, env);
  const where = `${a.environment} of ${a.target}`;
  const t = p.policy.targets.find((x) => x.name === a.target);
  if (!t) return never(`no target ${a.target} is set up in .loki/policies.json`);
  const there = thereIn(p, t, a.environment);
  if (!there?.commit) return never(`nothing Loki put there is in ${where}`);
  const held = holds(repoDir, there.commit, a.commit);
  if (held === false) return yes({ say: `This change is not in ${where} any more, so nothing was moved.`, moved: false });
  if (held === null) return never(`Loki cannot tell whether this change is in ${where}, so a person takes it back`);
  const to = goesBackTo(p.lines, t, a.environment);
  if (to !== null && holds(repoDir, to, a.commit) !== false) return never(`the earlier build of ${where} may hold this change too, so a person takes it back`);
  const m = await rollBack(p, { target: a.target, environment: a.environment, by: a.by, reason: a.reason, ...(a.deliveryOn ? { deliveryOn: a.deliveryOn } : {}) });
  const say = [...m.refused, ...m.say].join("; ");
  if (m.ok) return yes({ say });
  // A held or unconfirmed rollback must not advance to the revert and repair steps.
  if (a.deliveryOn) return no(say, !!m.id || !!m.unsure);
  if (m.refused.length) return / is moving a build to /.test(say) ? no(say) : never(say);
  return m.unsure ? no(say, true) : never(say);
}

/** The revert pull request of a merged change: applyUndo makes the branch, the host opens it. Never a revert of a revert. */
export async function revertPull(repoDir: string, r: DeliveryRecord, env: NodeJS.ProcessEnv): Promise<AdapterResult<{ pr_url: string }>> {
  if (r.branch.startsWith("loki/undo-") || /^revert\b/i.test(r.title)) return never("this change is itself a revert, and Loki does not revert a revert");
  if (!r.merge_commit) return never("this change has no merge commit, so there is nothing to revert");
  try {
    fetched(repoDir, r.base);
    fetched(repoDir, r.merge_commit);
    const parents = git(repoDir, "rev-list", "--parents", "-n", "1", r.merge_commit).split(" ").slice(1);
    let shas = [r.merge_commit];
    if (parents.length > 1) shas = git(repoDir, "rev-list", "--no-merges", `${parents[0]}..${parents[1]}`).split("\n").filter(Boolean);
    else if (r.head === r.merge_commit) {
      // a fast forward: only the trailer of the run says which commits were this change's
      const rows = git(repoDir, "log", "-n", "200", "--format=%H%x09%(trailers:key=Loki-Run,valueonly,separator=%x2c)", r.merge_commit).split("\n").map((l) => l.split("\t"));
      const end = rows.findIndex((x) => x[1] !== r.run_id);
      shas = rows.slice(0, end < 0 ? rows.length : end).map((x) => x[0]!);
      if (!r.run_id || !shas.length) return never("Loki cannot tell which commits this change added, so a person reverts it");
    } else if (r.head) {
      // a rebase left each of the change's commits on the base; a squash left one
      fetched(repoDir, r.head);
      const log = (...args: string[]): string => tryGit(repoDir, "log", "--format=%s%x00%an%x00%at", ...args) ?? "";
      const own = log(`${r.merge_commit}..${r.head}`, "--no-merges", `^${parents[0]}`);
      const count = own ? own.split("\n").length : 1;
      if (count > 1 && log("-n", String(count), r.merge_commit) === own) shas = git(repoDir, "rev-list", "-n", String(count), r.merge_commit).split("\n");
    }
    const id = `deliver-${r.change}`;
    const branch = `loki/undo-${id}`;
    const dir = ensureSub(shipRecordDir(repoDir, env), "deliver");
    const made = tryGit(repoDir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    // a branch that adds nothing is what a process left that died before it wrote the revert
    const empty = made !== null && tryGit(repoDir, "rev-list", "--count", `origin/${r.base}..${branch}`) === "0";
    if (empty) git(repoDir, "update-ref", "-d", `refs/heads/${branch}`, made!);
    if (made === null || empty) {
      const out: string[] = [];
      const code = await applyUndo(
        { run_id: id, verdict: "UNCHECKED" as never, base_sha: parents[0]!, head_sha: r.merge_commit, branch: r.branch, branch_local: false, remote_branches: [], default_branch: `origin/${r.base}`, pr_url: r.pr_url, commits: shas.map((sha) => ({ sha, subject: r.title, state: "on-default" as const })), excluded_other_runs: 0, branch_extra_commits: 0, actions: [`revert ${r.pr_url}`], warnings: [] },
        { repoDir, undoDir: dir, yes: true, closePr: false, out: (s) => void out.push(s), err: (s) => void out.push(s) } as Parameters<typeof applyUndo>[1],
      );
      if (code !== 0) return never(`the revert could not be made: ${redactSecrets(out.join(" ")).replace(/\s+/g, " ").slice(-300)}`);
    }
    const bodyFile = join(dir, `${r.change}.revert.md`);
    writeFileSync(bodyFile, `Reverts ${r.pr_url}.\n`, { mode: 0o600 });
    const pinnedOrigin = originOf(repoDir);
    const opened = await codeHost(pinnedOrigin, env).openOrUpdatePr({ repoDir, branch, title: `Revert: ${redactSecrets(r.title).slice(0, 200)}`, bodyFile, draft: false, pinnedOrigin, base: r.base, env });
    if (!opened.ok) return opened;
    writeFileSync(join(dir, `${r.change}.revert-url`), opened.value.url, { mode: 0o600 });
    return yes({ pr_url: opened.value.url });
  } catch (e) {
    return no(said(e));
  }
}

/** The revert pull request that is open for a change, from what was kept here or from the host. */
async function revertOpen(repoDir: string, r: DeliveryRecord, env: NodeJS.ProcessEnv): Promise<AdapterResult<{ pr_url: string } | null>> {
  const kept = revertUrl(shipRecordDir(repoDir, env), r.change);
  if (kept) return yes({ pr_url: kept });
  const pinnedOrigin = originOf(repoDir);
  const open = await codeHost(pinnedOrigin, env).listChanges({ repoDir, pinnedOrigin, env, branchPrefix: "loki/undo-" });
  if (!open.ok) return open;
  const url = open.value.find((c) => c.head === `loki/undo-deliver-${r.change}` && !c.fork)?.url;
  return yes(url ? { pr_url: url } : null);
}
const revertUrl = (record: string, change: string): string | null => {
  try {
    return readFileSync(join(record, "deliver", `${change}.revert-url`), "utf8").trim() || null;
  } catch {
    return null;
  }
};

/** What one run cost, agent sessions and judge calls together: the total it wrote when it ended, or for a run that was cut off what its log shows so far. */
function wholeCost(log: string): number | null {
  const events = readEvents(log), end = events.filter((e) => e.type === "run.completed").at(-1);
  if (end && "cost_usd" in end.data) return typeof end.data["cost_usd"] === "number" ? end.data["cost_usd"] : null;
  return runCost(events.map((e) => (e.type === "model.call" ? { ...e, type: "cost" } : e)) as Parameters<typeof runCost>[0]).usd;
}
/** What the address runs that were kept under `root` since `before` cost; null when one of them has no measured cost. A run in a worktree of its own has its log in the record. */
export function addressCost(record: string, root: string, before: ReadonlySet<string>): number | null {
  const kept = join(root, "kept");
  let usd = 0;
  for (const clone of existsSync(kept) ? readdirSync(kept) : []) {
    const runs = join(kept, clone, "runs");
    if (before.has(clone) || !existsSync(runs)) continue;
    for (const id of readdirSync(runs)) {
      const log = [join(runs, id, "events.jsonl"), join(record, "runs", id, "events.jsonl")].find((f) => existsSync(f));
      if (!log) continue; // it stopped before it began
      const one = wholeCost(log);
      if (one === null) return null;
      usd += one;
    }
  }
  return usd;
}

// ---------- merge one: a person's yes for one change at one commit ----------

/** The arm is over without anybody taking it back: the change merged or closed, or the host refused. */
const ARM_OVER = "by_person_over";
const UNCHECKED = "This pull request has commits that Loki did not check, so it is not merged by this press. Look at them, or let Loki run on it again.";
/** The changes a person armed and nobody took back, each with the commit the yes was for, who signed it and when. */
export function pendingArms(record: string) {
  const out = new Map<string, { head: string; by: string | null; at: string; target?: MergeTarget }>();
  for (const l of deliveryJournal(record).lines) {
    const change = l.data["change"], head = l.data["head"];
    if (l.kind !== "deliver" || !l.trusted || typeof change !== "string" || (l.data["about"] !== BY_PERSON && l.data["about"] !== ARM_OVER)) continue;
    if (l.data["act"] === "arm" && typeof head === "string") {
      const branch = l.data["base"], sha = l.data["target_sha"];
      out.set(change, { head, by: l.by, at: l.at, ...(typeof branch === "string" && typeof sha === "string" ? { target: { branch, sha } } : {}) });
    } else out.delete(change);
  }
  return out;
}

export function personArms(record: string): Map<string, string> {
  return new Map([...pendingArms(record)].map(([change, arm]) => [change, arm.head]));
}

const TARGET_CHANGED = "The pull request target changed or could not be confirmed. Verify the change against the current branch before merging.";

/** What Loki's own record says of this pull request: why nothing is armed, or whether Loki checked this very commit. It reads a verdict and writes none. */
async function checkedByLoki(repoDir: string, change: string, head: string, env: NodeJS.ProcessEnv): Promise<{ refuse: string } | { checked: false } | { checked: true; target: MergeTarget }> {
  const unreadable = (why: string) => ({ refuse: `Loki's record of this repository could not be read (${why}), so nothing was armed.` });
  try {
    const rec = await outcomeRows(repoDir, env);
    const id = repoId(repoDir);
    if (id.local || id.segments.length !== 2) return { checked: false };
    const dir = recordDir(id, env);
    // outcomeRows and listRuns both swallow a read error, which must not pass for "Loki never ran here"
    if (existsSync(join(dir, "runs.jsonl"))) readFileSync(join(dir, "runs.jsonl"));
    if (!rec) return existsSync(join(dir, "record.json")) ? unreadable("a file in it is damaged or closed to you") : { checked: false };
    // oldest first by the time in the run id: a run read in from another machine is written down later than it ran
    const when = (p: { start: { run_id: string; started_at: string } }): string => /^e10-(\d{8}T\d{6})Z/.exec(p.start.run_id)?.[1] ?? p.start.started_at.replace(/[-:]/g, "").slice(0, 15);
    const all = listRuns(rec.dir).sort((a, b) => when(a).localeCompare(when(b)));
    // the number alone: this is the record of one repository, and one that was renamed has its older address in it
    const onThis = (url: string | null | undefined): boolean => (url ? prRefOf(url)?.number === Number(change) : false);
    const mine = all.filter((p) => onThis(p.end?.pr_url));
    // a run still going has no address yet: it is this pull request's by its branch or its issue
    const same = (p: (typeof all)[number]): boolean => mine.some((m) => m.start.branch === p.start.branch || (m.start.issue !== null && m.start.issue === p.start.issue));
    // a run that died wrote no end and pushes nothing more: the run before it speaks, and only for the commit it sealed
    const going = (p: (typeof all)[number]): boolean => !p.end && (p.start.host_id !== rawHostId() || runOwnerAlive(join(p.start.path, ".loki", "runs", p.start.run_id)));
    const run = [...all].reverse().find((p) => onThis(p.end?.pr_url) || (going(p) && same(p)));
    if (!run) return { checked: false };
    if (!run.end) return { refuse: "Loki is still working on this pull request, so nothing was armed." };
    if (run.end.verdict !== "VERIFIED") return { refuse: `Loki's last run on this pull request ended ${run.end.verdict ?? "with no verdict"}, not VERIFIED, so nothing was armed. Merge it on the code host yourself if you have checked it.` };
    const { sealedHeadIn, headCovered } = await import("../util/sealed_head.ts");
    const idOfRun = run.start.run_id;
    if (!run.end.copy && !run.start.path) return unreadable("missing run location");
    if (run.end.copy && run.end.copy !== `runs/${idOfRun}`) return unreadable("unexpected run location");
    const runs = run.end.copy ? join(rec.dir, "runs") : join(run.start.path, ".loki", "runs");
    const sealed = sealedHeadIn(runs, idOfRun, null);
    if ("error" in sealed) return unreadable(sealed.error);
    if (!(await headCovered(run.end.copy ? repoDir : run.start.path, idOfRun, sealed, head, run.start.path))) return { refuse: `Loki checked commit ${sealed.head.slice(0, 7)}. The pull request is now at ${head.slice(0, 7)}. Run it again, or merge it on the code host yourself.` };
    if (!sealed.target) return { refuse: TARGET_CHANGED };
    return { checked: true, target: sealed.target };
  } catch (e) {
    return unreadable(said(e));
  }
}

/** Why this pull request may not be asked to merge now because of its workspace goal; member false for any other pull request. */
async function workspaceMerge(repoDir: string, change: string, head: string, env: NodeJS.ProcessEnv, host: SourceControlAdapter) {
  const { workspaceMergeHold } = await import("./program_deploy.ts");
  return workspaceMergeHold(repoDir, change, head, env, {
    host: (dir) => ({ origin: originOf(dir), adapter: dir === repoDir ? host : codeHost(originOf(dir), env) }),
    baseTip: currentBase,
  });
}

/** The code host is asked to merge this one change at this one commit when the branch's rules pass. Delivery need not be on; Loki never merges itself. */
export async function armByPerson(repoDir: string, change: string, head: string, by: string, env: NodeJS.ProcessEnv = process.env, expected?: MergeTarget): Promise<{ ok: boolean; say: string }> {
  const refused = (say: string) => ({ ok: false, say });
  const record = shipRecordDir(repoDir, env);
  if (readRecords(record).unreadable) return refused(UNREADABLE_DELIVERIES);
  const { stopMarkerPath } = await import("../commands/control.ts");
  if (existsSync(stopMarkerPath(env))) return refused("Stop everything is in force on this machine, so nothing was armed. Lift it with: loki control unattended resume");
  const pinnedOrigin = originOf(repoDir);
  const host = codeHost(pinnedOrigin, env);
  const can = (await host.can(pinnedOrigin, env))["armMerge"];
  if (can !== true || typeof host.armMerge !== "function") return refused(String(can ?? "This repository has no code host Loki can ask to merge."));
  const ask = { repoDir, pinnedOrigin, env, change };
  const seen = await host.mergeState(ask);
  if (!seen.ok) return refused(seen.reason);
  if (seen.value.state !== "open") return refused(`This pull request is ${seen.value.state}, so there is nothing to arm.`);
  if (seen.value.draft) return refused("This pull request is a draft. Mark it ready before arming a merge.");
  if (seen.value.head !== head) return refused(UNCHECKED);
  const loki = await checkedByLoki(repoDir, change, head, env);
  if ("refuse" in loki) return refused(loki.refuse);
  const checks = await headChecks(repoDir, change, env); // a branch with no rules merges at once, so a red check is asked for here too; a host that does not answer is left to its rules
  if (checks.ok && checks.value.red.length) return refused(`A check is red: ${checks.value.red[0]!.split(/[\r\n]/)[0]}. Do not merge yet.`);
  const target = loki.checked ? loki.target : expected;
  if (target) {
    if ((expected && (target.sha !== expected.sha || target.branch !== expected.branch)) ||
        seen.value.base !== target.branch || originOf(repoDir) !== pinnedOrigin ||
        currentBase(repoDir, target.branch) !== target.sha) return refused(TARGET_CHANGED);
    // The pull request may have been retargeted while checks and the fetch ran.
    const latest = await host.mergeState(ask);
    if (!latest.ok || latest.value.state !== "open" || latest.value.draft || latest.value.head !== head ||
        latest.value.base !== target.branch || originOf(repoDir) !== pinnedOrigin) return refused(TARGET_CHANGED);
  }
  // a pressed merge on a queued branch enters the queue, where Take back cannot reach it
  const rules = seen.value.base && typeof host.branchRules === "function" ? await host.branchRules({ ...ask, branch: target?.branch ?? seen.value.base }) : null;
  if (!rules?.ok || rules.value.merge_queue === true || (host.system === "github" && rules.value.merge_queue !== false))
    return refused(`${rules?.ok ? "This branch requires a merge queue" : "The rules of this branch could not be read"}, so nothing was armed: a pressed merge could not be taken back. Use the signed queue path (delivery on with a signed queue grant), or merge it on the code host yourself.`);
  const other = otherRepository(repoDir, env, rules.value.host_repo_id);
  if (other) return refused(`${other} Nothing was armed.`);
  const order = await workspaceMerge(repoDir, change, head, env, host);
  if (order.hold) return refused(order.hold);
  if (existsSync(stopMarkerPath(env))) return refused("Stop everything is in force. Nothing was armed.");
  const unchecked = target ? "" : " Loki did not build or check this pull request.";
  if (readRecords(record).unreadable) return refused(UNREADABLE_DELIVERIES);
  const had = pendingArms(record).get(change);
  if (had && (had.head !== head || had.target?.branch !== target?.branch || had.target?.sha !== target?.sha))
    return refused("A different merge request is still pending. Take that request back before approving another version.");
  const over = (): void => deliverLine(repoDir, "Loki", { act: "disarm", change, head, about: ARM_OVER }, env);
  // written before the host is asked: when this process dies, or the answer is cut off, Stop everything and a later push still find the merge
  deliverLine(repoDir, by, { act: "arm", change, head, about: BY_PERSON, ...(target ? { base: target.branch, target_sha: target.sha } : {}) }, env);
  const got = await host.armMerge({ ...ask, head });
  if (!got.ok && "unsure" in got && got.unsure) return refused(got.reason);
  if (!got.ok || !got.value.armed) {
    if (!had) over();
    return refused(got.ok ? "the host did not arm the merge" : got.reason);
  }
  const damaged = readRecords(record).unreadable;
  if (damaged || personArms(record).get(change) !== head || existsSync(stopMarkerPath(env))) {
    const back = await disarmByPerson(repoDir, change, "Loki", env);
    return refused(`${damaged ? UNREADABLE_DELIVERIES : "This was stopped or taken back while the code host was being asked."} ${back.say}`);
  }
  const now = await host.mergeState(ask);
  if (now.ok && now.value.state === "merged") {
    over();
    if (target && (now.value.base !== target.branch || now.value.head !== head))
      return refused("The host reports a merge, but its head or branch differs from the request. Inspect the merged change on the host.");
    return { ok: true, say: `Change ${change} is merged at ${head.slice(0, 12)}: no rule of the branch was left to wait for.${unchecked}` };
  }
  if (target && (!now.ok || now.value.state !== "open" || now.value.head !== head || now.value.base !== target.branch ||
      now.value.draft || currentBase(repoDir, target.branch) !== target.sha)) {
    const back = await disarmByPerson(repoDir, change, "Loki", env);
    return refused(`${TARGET_CHANGED} ${back.say}`);
  }
  if (order.member) { // the order was read before the host was asked; a move during the request takes it back
    const again = await workspaceMerge(repoDir, change, head, env, host);
    if (again.hold) {
      const back = await disarmByPerson(repoDir, change, "Loki", env);
      return refused(`${again.hold} ${back.say}`);
    }
  }
  const watched = deliverState(repoDir, env).on && readRecords(record).some((r) => r.change === change && !ended(r));
  return { ok: true, say: `The code host merges change ${change} at ${head.slice(0, 12)} when the rules of the branch pass. ${watched ? "If delivery sees a later push before then, it takes this back." : "A later push is checked by the rules of the branch, not by Loki."}${unchecked}` };
}

/** Why nothing may merge when the host's repository under this name is not the one the record was made for (renamed away, another created); else null. */
function otherRepository(repoDir: string, env: NodeJS.ProcessEnv, now: string | undefined): string | null {
  const was = recordedHostId(repoDir, env);
  if (!was && now) keepHostId(repoDir, now, env);
  return !was || !now || was === now ? null
    : `The code host has a different repository under this name than the one Loki recorded (record.json in ${recordDir(repoId(repoDir), env)}). A repository maintainer checks which one is meant.`;
}

/** Takes the arm back. Nothing but the host itself can refuse this. */
export async function disarmByPerson(repoDir: string, change: string, by: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string; over?: true }> {
  const pinnedOrigin = originOf(repoDir);
  const host = codeHost(pinnedOrigin, env);
  if (typeof host.disarmMerge !== "function") return { ok: false, say: `${host.title ?? host.system} cannot disarm a merge.` };
  const ask = { repoDir, pinnedOrigin, env, change };
  const got = await host.disarmMerge(ask);
  if (!got.ok) {
    const now = await host.mergeState(ask);
    if (!now.ok || (now.value.state !== "merged" && now.value.state !== "closed")) return { ok: false, say: got.reason };
    const record = shipRecordDir(repoDir, env);
    if (personArms(record).has(change)) deliverLine(repoDir, "Loki", { act: "disarm", change, about: ARM_OVER }, env);
    if (automaticArms(deliveryJournal(record).lines).has(change)) deliverLine(repoDir, "Loki", { act: "disarm", change, about: AUTO_OVER }, env);
    return { ok: false, over: true, say: `Change ${change} is ${now.value.state} already, so there is nothing to take back.` };
  }
  deliverLine(repoDir, by, { act: "disarm", change, about: BY_PERSON }, env);
  return { ok: true, say: `Taken back: the code host will not merge change ${change} by itself.` };
}

/** Turning delivery off and Stop everything take back every merge a person armed too. Returns a sentence for each one that may still merge. */
export async function disarmAllByPerson(repoDir: string, by: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const failed: string[] = [];
  for (const change of personArms(shipRecordDir(repoDir, env)).keys()) {
    try {
      const got = await disarmByPerson(repoDir, change, by, env);
      if (!got.ok && !got.over) failed.push(`Change ${change} may still merge by itself, because it could not be disarmed: ${got.say}`);
    } catch (e) {
      failed.push(`Change ${change} may still merge by itself: ${said(e)}`);
    }
  }
  return failed;
}

/** The host's own checks of a change as they are now. Loki's own answer is not one of them. */
export async function headChecks(repoDir: string, change: string, env: NodeJS.ProcessEnv, host?: SourceControlAdapter): Promise<AdapterResult<NonNullable<HeadChecks>>> {
  const pinnedOrigin = originOf(repoDir);
  const seen = await (host ?? codeHost(pinnedOrigin, env)).checks({ repoDir, pinnedOrigin, env, change, ignore: [STATUS_NAME] });
  if (!seen.ok) return seen;
  const { state, red, running } = seen.value;
  const unnamed = "its name was not read"; // a host that gives no names
  return yes({ red: red?.length ? red : state === "red" ? [unnamed] : [], running: running?.length ? running : state === "pending" ? [unnamed] : [] });
}

/** Loki's own statuses on the commit: no failed check to answer. The merge answer (headChecks) leaves out only the first, so a receipt that is not VERIFIED still stops a merge. */
const OWN_STATUSES = [STATUS_NAME, "loki/receipt"];
/** Whether the branch only needs its target merged in. A branch that conflicts with it goes the way of the remarks and checks, where the conflict is resolved. */
export const onlyBehind = (repoDir: string, seen: { behind: boolean; head: string | null }, base: string): boolean =>
  seen.behind && !(seen.head !== null && mergeState(repoDir, seen.head, `origin/${base}`).state === false);

/** Before local admission there is no delivery record yet. Check the same branch rules and signed App binding. */
async function localRules(ask: { repoDir: string; env: NodeJS.ProcessEnv; pinnedOrigin: string }, host: SourceControlAdapter,
    r: DeliveryRecord | Pick<DeliveryRecord, "base" | "repo" | "category">): ReturnType<DeliverDeps["rules"]> {
  const { repoDir, env } = ask;
  const blocked = (say: string) => yes({ requires_status: false, auto_merge: false, say });
  if (r.repo !== repoId(repoDir).key) return blocked("The repository differs from the one reviewed. A person reviews this change.");
  if (typeof host.branchRules !== "function") return unsupported((host.title ?? host.system) + " cannot read branch rules.");
  const b = await host.branchRules({ ...ask, branch: r.base });
  if (!b.ok) return blocked("The repository maintainer must check access to the branch rules and review this pull request on the host.");
  const other = otherRepository(repoDir, env, b.value.host_repo_id);
  if (other) return blocked(other);
  if (b.value.branch !== r.base || !b.value.pull_request) return blocked(`No pull request rule was confirmed for ${r.base}.`);
  if (b.value.required_reviews !== 0 || b.value.review_gate)
    return blocked("A required reviewer must approve the current revision on the host. Follow the branch rules before merging.");
  const grant = queueGrant(repoDir, r.category, env);
  if (grant && (grant.branch !== r.base || host.system !== "github" || host.standIn ||
      !host.queueState || !host.queueVerified || !host.queuePolicyStatus || !host.enqueuePullRequest || b.value.merge_queue !== true || !env.LOKI_MERGE_QUEUE_EVIDENCE_DIR ||
      !isAbsolute(env.LOKI_MERGE_QUEUE_EVIDENCE_DIR) || !b.value.required_statuses.includes("Loki verify")))
    return blocked("Queue-only permission needs the signed branch, combined verification and an independent receipt source.");
  if (b.value.merge_queue && !grant)
    return blocked("A merge queue rule blocked direct approval. A repository maintainer must review the current pull request and combined revision on the host.");
  if (b.value.unexamined_rules || (host.system === "github" &&
      (b.value.merge_queue !== Boolean(grant) || b.value.review_gate !== false || b.value.unexamined_rules !== false)))
    return blocked("A repository maintainer must review the unconfirmed branch rules on the host before merging.");
  if (!b.value.required_statuses.includes(STATUS_NAME)) return blocked(`The rule of ${r.base} does not require the status "${STATUS_NAME}". Preview the rule: loki merge policy rule --branch ${r.base}.`);
  if (!grant && !b.value.strict_statuses?.includes(STATUS_NAME)) return blocked(`The rule for "${STATUS_NAME}" must require an up-to-date branch on ${r.base}.`);
  const app = trustedApp(repoDir, r.category, env);
  if (!app) return blocked(`No trusted GitHub App ID is signed for this kind of change. A person reviews and merges it. For Loki to merge the next ones: loki merge policy allow ${r.category} --by NAME --github-app-id N.`);
  // GitHub's commit status context is case-insensitive. A differently cased second source counts too.
  const pins = b.value.status_sources?.filter((s) => s.context.toLowerCase() === STATUS_NAME.toLowerCase());
  if (!pins?.length || pins.some((s) => s.integration_id !== app)) return blocked(`Every rule for "${STATUS_NAME}" must require GitHub App ${app}. A person reviews this change.`);
  if ("done" in r && r.done.includes(mayKey(r)) && r.status_app_id !== app) return blocked("The previous status was not approved for this GitHub App. A person reviews this change.");
  if (grant) {
    const sources = b.value.status_sources?.filter(s => s.context.toLowerCase() === "loki verify");
    if (!sources?.length || sources.some(s => s.context !== "Loki verify" || s.integration_id !== grant.check_app_id))
      return blocked(`Every Loki verify requirement must name App ${grant.check_app_id}.`);
  }
  if (grant) return yes({ requires_status: true, auto_merge: true, say: "Only the signed queue submission path is eligible." });
  return yes({ requires_status: true, auto_merge: b.value.auto_merge, say: b.value.auto_merge ? `${r.base} merges when its required statuses pass.` : "Auto-merge is off for this repository." });
}

const lookBody = (record: string, r: DeliveryRecord, { signature, ...look }: LiveLook) =>
  ({ schema: OBSERVATION_SCHEMA, record, change: r.change, look, signature });

/** Rollback and the repair brief use the same signed pair, build and confirmed check definitions. */
export function confirmedFailure(repoDir: string, env: NodeJS.ProcessEnv, r: DeliveryRecord): LiveLook | null {
  const look = r.live_fail;
  if (!look?.confirmed_at || look.build !== r.merge_commit ||
      signedRecordProblem(lookBody(shipRecordDir(repoDir, env), r, look), "journey failure")) return null;
  return checksOf(repoDir, env) === look.checks ? look : null;
}

/** Compare only files covered by a failing customer example on the two signed installations.
 * Names are diagnostic clues. A missing declaration by itself establishes neither a cause nor a fix. */
export function repairClues(repoDir: string, env: NodeJS.ProcessEnv, look: LiveLook): string[] {
  const source = look.deployments?.find(d => d.target === look.target && d.environment === look.environment && d.build === look.build);
  if (!source) return [];
  const journal = readShipJournal(shipRecordDir(repoDir, env));
  const back = journal.complete && journal.lines.findLast(l => l.trusted && l.kind === "rollback" && l.by === "Loki" &&
    l.target === look.target && l.environment === look.environment && l.commit === look.build &&
    l.data["rolled_back_deploy"] === source.deploy && l.data["target_sha256"] === source.setup && l.data["end"] === "rolled back");
  const prior = back && (back.data["now"] as { commit?: string } | undefined)?.commit;
  if (!prior || ![prior, look.build].every(c => /^[a-f0-9]{40}$/.test(c))) return [];
  const journeys = journeysState(repoDir, env).journeys;
  if (checksOf(repoDir, env, journeys) !== look.checks) return [];
  const paths = journeys.filter(j => j.state === "confirmed" && j.counts && look.ids.includes(j.id)).flatMap(j => j.coverage?.files ?? []);
  const clues: string[] = [];
  for (const path of [...new Set(paths)].slice(0, 4)) {
    if (!/^[a-zA-Z0-9_./-]{1,180}$/.test(path)) continue;
    try {
      const names = (commit: string) => declaredNames(path, safeGit(repoDir, ["cat-file", "blob", commit + ":" + path],
        { env, maxBuffer: 131072, timeout: 1000 }));
      const before = names(prior), after = names(look.build);
      const missing = [...before].filter(n => /^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(n) && !after.has(n)).slice(0, 6);
      if (missing.length) clues.push(`Declarations in ${path} on restored build ${prior} missing from the failed build: ${missing.map(n => "`" + n + "`").join(", ")}.`);
    } catch { /* Without both files there is no comparison to report. */ }
  }
  return clues;
}

const GROUP_APPROVAL = "Combined checks passed for the approved base, single member and source tree.";
const groupApproval = (q: QueueRequest) => `Combined checks passed for queue request ${q.request}.`;
const approvedGroup = (q: QueueRequest, description: string) =>
  description === groupApproval(q) || description === GROUP_APPROVAL; // previously issued status
const changedQueue = () => ({ wait: "The signed permission, required checks or queue identity changed. Review the request on GitHub.", revoke: true });

/** Apply the same identity and review checks on the first read and the last
 * read before reporting a combined success. */
export function queueEligible(pr: GitHubQueueState, head: string, base: string, pull?: string): boolean {
  return pr.head === head && pr.base === base && (!pull || pr.pullRequestId === pull) &&
    pr.draft === false && pr.autoMerge === false && (pr.state === "open" || pr.state === "merged") && pr.entryState !== "UNMERGEABLE" &&
    (pr.reviewDecision === null || pr.reviewDecision === "APPROVED");
}

/** ReviewDecision is often null when GitHub does not require reviews.
 * Read the per-reviewer history as well, without requiring any approval. */
export function queueReviewsClear(result: Awaited<ReturnType<SourceControlAdapter["reviews"]>> | null): boolean {
  if (!result?.ok || !Array.isArray(result.value)) return false;
  const latest = new Map<string, "approved" | "changes">();
  for (const review of result.value) {
    if (!review || !["approved", "changes", "comment"].includes(review.state)) return false;
    // Dismissed reviews are returned by the adapter as comments. Neither
    // dismissal data nor an ordinary comment is an affirmative approval.
    if (review.state === "comment") continue;
    const reviewer = review.by?.trim().toLowerCase();
    if (!reviewer) return false;
    latest.set(reviewer, review.state);
  }
  return ![...latest.values()].includes("changes");
}

/** A merged PR is not sufficient if the branch now points to another revision. */
export function queueFinalMatches(pr: GitHubQueueState, q: QueueRequest, final: string): boolean {
  return !!q.github && /^[a-f0-9]{40}$/.test(final) && queueEligible(pr, q.head, q.base, q.github.pull) &&
    pr.state === "merged" && pr.mergeCommit === final && pr.branchTip === final && (!q.final || q.final === final);
}

/** The signed request is the durable dispatch boundary. A lost response,
 * interrupted save or competing worker can only lead to observation. */
export async function submitQueueRequest(record: string, r: DeliveryRecord, request: QueueRequest,
    authorize: () => boolean, sign: () => void,
    submit: () => ReturnType<NonNullable<SourceControlAdapter["enqueuePullRequest"]>>) {
  const won = withGate(join(record, "queue-request.gate"), () => {
    if (!authorize() || queueJournal(record, request)) return false;
    sign();
    queueJournal(record, request, true);
    return true;
  });
  if (!won) return null;
  r.queue_request = request;
  const result = await submit().catch(() => null);
  if (result?.ok && result.value.request === request.request) {
    const accepted = { ...request, entry: result.value.entry };
    withGate(join(record, "queue-request.gate"), () => queueJournal(record, accepted, true));
    r.queue_request = accepted;
  }
  return result;
}

type QueueCheck = "current" | "changed" | "unconfirmed" | "rebuilt";

/** Evidence on the proposed revision must survive the policy write. The
 * caller reserves that exact revision before sending so an uncertain reply
 * can only be looked up. */
export async function checkedQueueWrite(
    verify: (posted: boolean) => Promise<QueueCheck>, reserve: () => boolean, current: () => boolean,
    write: () => Promise<AdapterResult>) {
  const check = (posted: boolean) => verify(posted).catch(() => "unconfirmed" as const);
  const before = await check(false);
  if (!current()) return { state: "changed" as const };
  if (before !== "current") return { state: before };
  if (!reserve()) return { state: "unconfirmed" as const };
  if (!current()) return { state: "changed" as const };
  const result = await write();
  const after = await check(true);
  if (!current()) return { state: "changed" as const };
  return after === "current" ? { state: "posted" as const, result } : { state: after };
}

/** A missing queue entry or status is no reason to keep a revoked approval green. */
export async function queueWait(message: string, recheck: () => Promise<boolean>) {
  return await recheck().catch(() => false) ? { wait: message, revoke: false } : changedQueue();
}

/** Never reuse cached withdrawal flags. A later status can supersede a
 * successful write, including one that arrived after a client timeout. */
export async function withdrawPolicyPair(q: QueueRequest, category: string | null, current: (sha: string) => boolean,
    observe: (revision: string) => Promise<AdapterResult<{ state: string; description: string } | null>>,
    post: (sha: string, message: string) => Promise<AdapterResult>,
    lookup: () => Promise<AdapterResult<GitHubQueueState>>): Promise<GitHubQueueState | null> {
  const revisions = [q.head];
  if (q.github?.policy_source === "worker" && q.group) revisions.push(q.group);
  const message = `Loki withdrew queue approval ${q.request}.`;
  let uncertain = false;
  for (const sha of revisions) {
    const status = await observe(sha).catch(() => null);
    if (!status?.ok || !current(sha)) { uncertain = true; continue; }
    if (status.value?.state === "failure" && status.value.description === message) continue;
    if (status.value?.state !== "success" || !(sha === q.head
      ? status.value.description === `${category}: VERIFIED, no reviewer needed`
      : approvedGroup(q, status.value.description))) { uncertain = true; continue; }
    const written = await post(sha, message).catch(() => null);
    if (!written?.ok) uncertain = true;
  }
  const result = await lookup().catch(() => null);
  if (!result?.ok || result.value.pullRequestId !== q.github?.pull || result.value.head !== q.head ||
      result.value.base !== q.base || result.value.entry !== null) return null;
  const statuses = await Promise.all(revisions.map(sha => observe(sha).catch(() => null)));
  return !uncertain && revisions.every(current) && statuses.every(s => s?.ok && s.value?.state === "failure" && s.value.description === message)
    ? result.value : null;
}

/** Read the exact, independently signed transition of the original queue entry. */
function queueEntryEvidence(q: QueueRequest, key: string, entry: string, env: NodeJS.ProcessEnv, heldAt?: string): string | null {
  const dir = env.LOKI_MERGE_QUEUE_EVIDENCE_DIR;
  if (!q.github || q.final || (q.entry && q.entry !== entry) ||
      !/^[A-Za-z0-9_+.=:/-]{1,256}$/.test(entry) || !dir || !isAbsolute(dir) || !/^[a-f0-9]{32}$/.test(q.request)) return null;
  const kind = heldAt === undefined ? "accepted" : "removed";
  try {
    const x = parseOnce(privateReport(join(dir, q.request + "." + kind + ".json"), 8192).toString("utf8"), "queue entry evidence") as
      { entry?: unknown; observed_at?: unknown; signature?: unknown } | null;
    if (!x || Object.keys(x).length !== 3 || x.entry !== entry || typeof x.observed_at !== "string" ||
        typeof x.signature !== "string" || !/^[a-f0-9]{128}$/.test(x.signature)) return null;
    const observed = Date.parse(x.observed_at), now = Date.now();
    if (!(Date.parse(q.github.requested_at) <= observed && (heldAt === undefined || Date.parse(heldAt) <= observed) && observed <= now &&
        now - observed <= 900_000) || new Date(observed).toISOString() !== x.observed_at) return null;
    const message = JSON.stringify([`loki.github.queue.${kind}.v1`, q.repo, q.change, q.github.pull, q.base, q.github.tip,
      q.head, q.request, entry, ...(kind === "removed" ? [q.group ?? null] : []), kind, x.observed_at]);
    const pub = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key, "hex").toString("base64url") } });
    return verify(null, Buffer.from(message), pub, Buffer.from(x.signature, "hex")) ? createHash("sha256").update(message).digest("hex") : null;
  } catch { return null; }
}

/** An open PR without an entry can mean the original enqueue is still in flight. */
export function removalEvidence(q: QueueRequest, key: string, heldAt: string, env: NodeJS.ProcessEnv): string | null {
  return q.entry ? queueEntryEvidence(q, key, q.entry, env, heldAt) : null;
}

/** After a lost response, a matching PR alone cannot identify the writer that enqueued it. */
export function acceptedQueueEntry(q: QueueRequest, key: string, entry: string, env: NodeJS.ProcessEnv): boolean {
  return Boolean(queueEntryEvidence(q, key, entry, env));
}

export function localDeps(repoDir: string, env: NodeJS.ProcessEnv = process.env, host = codeHost(originOf(repoDir), env),
  /** The signed workspace order of a pull request. Only the file-only rehearsal reads it from another checkout. */
  orderOf = (change: string, head: string) => workspaceMerge(repoDir, change, head, env, host)): DeliverDeps {
  const pinnedOrigin = originOf(repoDir);
  const ask = { repoDir, pinnedOrigin, env };
  const record = shipRecordDir(repoDir, env);
  const on = (): boolean => deliverState(repoDir, env).on && !readRecords(record).unreadable; // recheck before an outside act
  // The pull request says who may say yes and where. Nothing for a target a standing local rehearsal answers for itself.
  const whoSaysYes = (r: DeliveryRecord): string[] => {
    const commit = r.merge_commit;
    if (!commit) return [];
    try {
      const p = placeOf(repoDir, env);
      return r.targets.flatMap((name) => {
        const t = p.policy.targets.find((x) => x.name === name);
        if (!t?.environments.includes("production") || r.done.includes(`deploy_production:${name}:${commit}`) || r.done.includes(`no_production:${name}`)) return [];
        if (r.targets.length === 1 && deliverState(repoDir, env).auto_rehearse && rehearsalGrant(p, r, name, commit)) return [];
        const listed = p.policy.approvers.map((x) => x.name), names = t.approvers ?? listed;
        const command = `\`loki deploy yes --target ${name} --environment production --commit ${commit.slice(0, 12)} --by NAME\``;
        if (!names.length) return [`Nobody is named to say yes for ${name} in .loki/policies.json, so a person records it with ${command}.`];
        const hub = names.some((n) => listed.includes(n)) ? "in the Hub under Needs you, or " : "";
        return [`For ${name}, ${names.join(" or ")} may say yes: ${hub}with ${command}.`];
      });
    } catch {
      return ["Who may say yes could not be read from .loki/policies.json."];
    }
  };
  const trustedLook = (r: DeliveryRecord, look: LiveLook) => !signedRecordProblem(lookBody(record, r, look), "journey failure");
  const recoveryProof = (r: DeliveryRecord) => confirmedFailure(repoDir, env, r);
  // A missing change does not prove a rollback. The exact previous installation
  // must have been replaced by the signed reversal, including after a restart.
  const reversal: NonNullable<DeliverDeps["reversal"]> = (r, { target, environment }) => {
    const source = recoveryProof(r)?.deployments?.find(d => d.target === target && d.environment === environment);
    const p = placeOf(repoDir, env), t = p.policy.targets.find(x => x.name === target);
    if (!source || source.build !== r.merge_commit || !t || source.setup !== yesTo(t).setup) return "unknown";
    const journal = readShipJournal(record);
    if (!journal.complete) return "unknown";
    const here = thereIn({ ...p, lines: journal.lines }, t, environment);
    if (!here?.commit || here.state !== "live" || !here.healthy) return "unknown";
    if (here.deploy === source.deploy && here.commit === source.build) return "not";
    const row = journal.lines.findLast(l => l.id === here.deploy);
    return row?.kind === "rollback" && row.target === target && row.environment === environment && row.by === "Loki" &&
      row.commit === source.build && row.data["end"] === "rolled back" && row.data["rolled_back_deploy"] === source.deploy &&
      row.data["target_sha256"] === source.setup && holds(repoDir, here.commit, source.build) === false ? "done" : "unknown";
  };
  // An external rollout can replace the failing sibling while the next target still matches.
  // Recheck all observable owners before a reversal and before recording recovery.
  const ownersCurrent = async (r: DeliveryRecord): Promise<boolean> => {
    const p = placeOf(repoDir, env);
    if (!p.policy.targets.some(canObserveOwner)) return true;
    const proof = recoveryProof(r);
    if (!proof?.deployments?.length) return false;
    for (const d of proof.deployments) {
      const t = p.policy.targets.find(x => x.name === d.target);
      if (!t || yesTo(t).setup !== d.setup) return false;
      if (!canObserveOwner(t)) continue;
      const site = thereIn(p, t, d.environment);
      if (!site?.commit || site.state !== "live") return false;
      if (site.deploy !== d.deploy && reversal(r, d) !== "done") return false;
      if (!await providerMatches(p, t, d.environment, site.commit, site.provider_id ?? site.deploy, site)) return false;
    }
    return true;
  };
  const stillObserved = (d: NonNullable<JourneysAsked["deployments"]>[number], reversing = false, reservation?: string) => {
    const p = placeOf(repoDir, env), t = p.policy.targets.find(x => x.name === d.target);
    // The provider has checked ownership. Compare the prior live site behind only our own signed reservation.
    if (reservation) {
      const { complete, lines } = readShipJournal(record);
      if (!complete) return false;
      p.lines = lines.filter(l => !(l.id === reservation && l.kind === "deploy" && l.target === d.target &&
        l.environment === d.environment && l.data["end"] === "started"));
    }
    if (!t || yesTo(t).setup !== d.setup) return false;
    const installed = thereIn(p, t, d.environment);
    if (installed?.state !== "live" || installed.commit !== d.build || installed.deploy !== d.deploy) return false;
    if (!t.journey_monitor) return !d.report_sha256;
    if (reversing && !t.journey_monitor.auto_rollback) return false;
    const monitor = targetMonitor(p, t, d.environment);
    return !!monitor && !!d.report_sha256 && readJourneyReport(repoDir, monitor, env)?.pin.sha256 === d.report_sha256;
  };
  const noConflict = (matches: (other: DeliveryRecord) => boolean): boolean => {
    const rows = readRecords(record);
    return !rows.unreadable && !rows.some(matches);
  };
  const lacks = (call: "armMerge" | "disarmMerge", words: string) => (typeof host[call] === "function" ? null : unsupported(`${host.title ?? host.system} cannot ${words}.`));
  const comment = async (change: string, marker: string, body: string): Promise<void> => void (await host.comment({ ...ask, change, marker, body: cleanQuoted(body, 2000) }));
  const mismatch = "The code host could not confirm the merged pull request against its approved head, target branch and merge commit. Delivery is waiting.";
  const look: DeliverDeps["look"] = async (r) => {
    const m = await host.mergeState({ ...ask, change: r.change });
    if (!m.ok) return m;
    // Withdraw stale personal approval before unrelated CI, review or fetch
    // failures can end this pass. A missing target cannot attest to the pair.
    let armed = m.value.armed === true;
    const theirs = armed && m.value.state === "open" && r.armed_head === null ? pendingArms(record).get(r.change) : undefined;
    const observed = theirs?.target && m.value.base === theirs.target.branch ? currentBase(repoDir, m.value.base) : undefined;
    if (theirs && (m.value.head !== theirs.head || (theirs.target && observed !== theirs.target.sha))) {
      const back = typeof host.disarmMerge === "function" ? await host.disarmMerge({ ...ask, change: r.change }) : null;
      if (!back?.ok) return back ?? unsupported(`${host.title ?? host.system} cannot disarm a merge.`);
      deliverLine(repoDir, "Loki", { act: "disarm", change: r.change, head: m.value.head, about: BY_PERSON }, env);
      armed = false;
    }
    if (m.value.state === "open" && (host.system === "github" || host.system === "stand-in")) {
      if (m.value.draft) return no("This pull request is a draft. Loki waits for it to be ready.");
      if (m.value.fork) return no("This branch belongs to another repository. A person reviews it there.");
      if (!m.value.base || m.value.draft !== false || m.value.fork !== false) return no("The target, draft status or source repository of this pull request could not be confirmed.");
    }
    // A merged response still has to identify the request we authorized. Do not
    // persist a different commit on a transient or incomplete host response.
    if (m.value.state === "merged" && r.receipt_pin &&
        (!r.head || m.value.head !== r.head || m.value.base !== r.base || m.value.fork !== false || m.value.draft !== false))
      return no(mismatch);
    const [checks, reviews] = [await host.checks({ ...ask, change: r.change, ignore: OWN_STATUSES }), await host.reviews({ ...ask, change: r.change })];
    if (m.value.state === "open" && !checks.ok) {
      // Only resume a known active request. A person may have cancelled it.
      if (r.done.includes(mayKey(r)) && (!r.armed_head || m.value.armed === true)) r.recheck_host = true;
      return checks;
    }
    if (m.value.state === "open" && !reviews.ok) return reviews;
    const base = m.value.base ?? r.base;
    const tip = observed === undefined ? currentBase(repoDir, base) : observed;
    if (m.value.state === "open" && !tip) return no(`The latest commit of the target branch ${base} could not be read.`);
    fetched(repoDir, r.branch);
    const last = new Map<string, string>();
    for (const v of reviews.ok ? reviews.value : []) if (v.state !== "comment") last.set(v.by, v.state);
    const forward = m.value.state === "merged" && !m.value.merge_commit && m.value.head !== null && tip !== null && wasTip(repoDir, m.value.head, tip);
    const commit = forward ? m.value.head : (m.value.merge_commit ?? null);
    if (m.value.state === "merged" && r.receipt_pin && commit && (!tip || !wasTip(repoDir, commit, tip))) return no(mismatch);
    const behind = m.value.state === "open" && m.value.head !== null && tip !== null && tryGit(repoDir, "merge-base", "--is-ancestor", tip, m.value.head) === null;
    return yes({ state: m.value.state, head: m.value.head, merge_commit: commit, merged_by: r.armed_head !== null ? null : (m.value.merged_by ?? null) /* an armed merge is the host's: GitHub names the account that armed it */, checks: checks.ok ? checks.value.state : "none", behind, open_remarks: [...last.values()].filter((s) => s === "changes").length, armed, base });
  };
  const rules: DeliverDeps["rules"] = r => localRules(ask, host, r);
  const post = async (sha: string, state: "success" | "failure", description: string): Promise<AdapterResult> => {
    try { return await host.setStatus({ ...ask, sha, state, context: STATUS_NAME, description: description.slice(0, 139) }); }
    catch (e) { return no(said(e), true); }
  };
  const withdrawStatus = async (head: string) => {
    const last = await post(head, "failure", "The automatic merge approval could not be confirmed. A person reviews this change.");
    return last.ok ? done : no(last.reason, true);
  };
  // A separate process lock spans the asynchronous status write. The short
  // queue-request gate alone only serializes changes to the signed journal.
  const claimPolicy = () => claimDeliveryLock(join(ensureSub(record, "deliver"), "queue-policy.pid"));
  const queueTerminal: NonNullable<DeliverDeps["queueTerminal"]> = async (r) => {
    const saved = r.queue_request;
    if (!saved?.github || !host.queueState || !host.queuePolicyStatus || host.system !== "github" || host.standIn ||
        saved.repo !== repoId(repoDir).key || saved.repo !== r.repo || saved.change !== r.change ||
        saved.base !== r.base || saved.head !== r.head) return null;
    const pinned = withGate(join(record, "queue-request.gate"), () => {
      const journal = deliveryJournal(record), q = queueJournal(record, saved);
      if (!journal.complete || !q?.github || q.final || saved.request !== q.request || q.head !== saved.head ||
          q.base !== saved.base || !isDeepStrictEqual(saved.github, q.github) || !/^[a-f0-9]{32}$/.test(q.request)) return null;
      // A withdrawal may have begun with an older record, before the worker
      // journaled the group. Always withdraw the newest signed pair.
      r.queue_request = q;
      const grant = originalQueueGrant(journal.lines, r);
      if (!grant) return null;
      const held = queueHold(journal.lines, q.change);
      if (!held) {
        const at = new Date();
        appendShip(record, { id: newShipId(at), kind: "deliver", at: at.toISOString(), target: null, environment: null,
          commit: q.head, by: null, data: { act: "queue_hold", repo: q.repo, change: q.change, request: q.request,
            pull: q.github.pull, base: q.base, authority: q.github.authority } });
      }
      const hold = queueHold(deliveryJournal(record).lines, q.change);
      if (!hold || hold.commit !== q.head || hold.data.repo !== q.repo || hold.data.request !== q.request ||
          hold.data.pull !== q.github.pull || hold.data.authority !== q.github.authority) return null;
      return { q, grant, hold };
    });
    if (!pinned) return null;
    const { q, grant, hold } = pinned, gh = q.github!;
    const bound = { ...ask, change: q.change, head: q.head, base: q.base };
    const current = () => {
      const log = deliveryJournal(record);
      return log.complete && repoId(repoDir).key === q.repo && queueHold(log.lines, q.change)?.id === hold.id &&
        isDeepStrictEqual(queueJournal(record, q), q) && isDeepStrictEqual(originalQueueGrant(log.lines, r), grant);
    };
    const owns = (sha: string) => {
      const rows = readRecords(record);
      return current() && !rows.unreadable && !rows.some(other => other.change !== q.change && !ended(other) &&
        (other.armed_head === sha || other.queue_request?.group === sha || (other.head === sha &&
          (other.intent?.act === "post_answer" || other.done.includes(mayKey(other)) || pendingGitHubQueue(other)))));
    };
    const leave = claimPolicy();
    if (!leave) return null;
    try {
      if (!current()) return null;
      // The signed journal identifies the old pair even after a force push
      // or replacement. Never use the current PR to choose a write target.
      const result = await withdrawPolicyPair(q, r.category, owns,
        revision => host.queuePolicyStatus!({ ...ask, revision, context: STATUS_NAME }),
        (sha, message) => post(sha, "failure", message), () => host.queueState!(bound));
      if (!result) return null;
      const state = result.state === "open" ? "removed" : result.state;
      if (state === "removed" && (result.branchTip !== gh.tip || result.autoMerge !== false)) return null;
      return withGate(join(record, "queue-request.gate"), () => {
        if (!current()) return null;
        const proof = state === "removed" ? removalEvidence(q, grant.public_key, hold.at, env) : null;
        if (state === "removed" && !proof) return null;
        const at = new Date();
        appendShip(record, { id: newShipId(at), kind: "deliver", at: at.toISOString(), target: null, environment: null,
          commit: q.head, by: null, data: { act: "queue_terminal", repo: q.repo, change: q.change, request: q.request,
            pull: gh.pull, state, entry: q.entry ?? null, group: q.group ?? null, base: q.base, tip: gh.tip, proof } });
        return state;
      });
    } finally { leave(); }
  };
  // Repair discovery ignores Loki's own reports. A merge must still respect a
  // later verification failure, including one arriving during a host write.
  const pendingChecks = "The checks on the code host are still running.";
  const unreadableChecks = "The current checks on the code host could not be confirmed.";
  type CheckHold = { why: string; retry: boolean };
  const checkHold = async (change: string): Promise<CheckHold | null> => {
    try {
      const seen = await headChecks(repoDir, change, env, host);
      if (!seen.ok) return { why: unreadableChecks, retry: true };
      if (seen.value.red.length) return { why: "A host check failed. Review the pull request before merging.", retry: false };
      return seen.value.running.length ? { why: pendingChecks, retry: true } : null;
    } catch { return { why: unreadableChecks, retry: true }; }
  };
  const suspend = (r: DeliveryRecord, why: string) => {
    r.recheck_host = true;
    r.withdraw_status = true;
    return no(why);
  };
  // A missing approval (including an older cached answer) or another valid receipt cannot inherit the status.
  const approvedProof = async (base: string, head: string, pin?: string) => {
    if (!pin) return null;
    try {
      const proof = await mergeEvidence(repoDir, record, base, head);
      return proof.pin && proof.pin === pin && proof.current() ? proof : null;
    } catch { return null; }
  };
  // The request may still be pending when the host replies. A removed
  // branch rule, changed status sender or lost history invalidates it now.
  const armAuthority = async (r: DeliveryRecord): Promise<CheckHold | null> => {
    try {
      const gate = await rules(r);
      if (!gate.ok) return { why: gate.reason, retry: true };
      if (!gate.value.requires_status || !gate.value.auto_merge) return { why: gate.value.say, retry: false };
      const hold = await historyHold(repoDir, r.category, env);
      return hold ? { why: hold, retry: false } : null;
    } catch {
      return { why: "The branch rules or merge history could not be confirmed.", retry: true };
    }
  };
  // Observation alone can veto delivery. An enrolled queue instead needs
  // the original signed request and fresh independent confirmation at each gate.
  const queueGuard = async (r: DeliveryRecord): Promise<string | null> => {
    const blocked = "The GitHub queue entry and combined revision are unconfirmed. Review the queue on GitHub before a separate deployment.";
    const journal = deliveryJournal(record);
    if (!journal.complete || queueHold(journal.lines, r.change)) return blocked;
    if (r.queue_request?.github || journal.lines.some(l => l.kind === "deliver" && l.data.act === "queue_request" && l.data.change === r.change)) {
      if (!r.merge_commit) return blocked;
      const result = await githubQueue(r, false);
      if (result && "final" in result) return result.final === r.merge_commit ? null : blocked;
      // A wait that keeps the approval says what holds delivery; anything else gets the general advice.
      return result && !result.revoke ? result.wait : blocked;
    }
    const inspect = env.LOKI_GITHUB_QUEUE_OBSERVE === "1";
    const automatic = !!r.receipt_pin || !!r.status_app_id || r.done.includes(mayKey(r)) || mayBeArmed(r);
    if (!inspect && (!automatic || !r.merge_commit)) return null;
    if (!automatic) return "The queue observation needs a current signed merge decision. Review the pull request on GitHub.";
    if (r.repo !== repoId(repoDir).key || !r.head || !/^[a-f0-9]{40}$/.test(r.head) || !r.base) return blocked;
    const authority = queueAuthority(repoDir, env, r);
    if (!authority || !on()) return "The current signed delivery and merge permissions could not be confirmed.";
    const rules = await host.branchRules({ ...ask, branch: r.base });
    if (!rules.ok || rules.value.branch !== r.base || typeof rules.value.merge_queue !== "boolean" ||
        queueAuthority(repoDir, env, r) !== authority || !on()) return blocked;
    if (!rules.value.merge_queue) return null;
    // Persist the veto before any further lookup. Removing the environment
    // setting or losing a host reply cannot make this PR eligible again.
    withGate(join(record, "queue-request.gate"), () => {
      const before = deliveryJournal(record);
      if (!before.complete || queueAuthority(repoDir, env, r) !== authority) throw new Error(blocked);
      if (queueHold(before.lines, r.change)) return;
      const at = new Date();
      appendShip(record, { id: newShipId(at), kind: "deliver", at: at.toISOString(), by: null,
        target: null, environment: null, commit: r.head,
        data: { act: "queue_hold", repo: r.repo, change: r.change, base: r.base, authority } });
    });
    const rule = rules.value;
    const pins = rule.status_sources?.filter(s => s.context.toLowerCase() === STATUS_NAME.toLowerCase());
    if (!rule.pull_request || rule.required_reviews !== 0 || rule.review_gate !== false || rule.unexamined_rules !== false ||
        !rule.required_statuses.includes(STATUS_NAME) || !pins?.length || pins.some(p => p.integration_id !== r.status_app_id))
      return "The current branch rules or the trusted GitHub App require a maintainer's review.";
    const pr = await host.mergeState({ ...ask, change: r.change });
    if (!pr.ok || pr.value.state !== "open" || pr.value.head !== r.head || pr.value.base !== r.base ||
        pr.value.draft !== false || pr.value.fork !== false || pr.value.armed !== false ||
        currentBase(repoDir, r.base) !== r.customer_base) return blocked;
    const checks = await host.checks({ ...ask, change: r.change, ignore: [STATUS_NAME] });
    if (!checks.ok || checks.value.state !== "green" || checks.value.red?.length || checks.value.running?.length) return blocked;
    const answer = await mergeAnswer(placeOf(repoDir, env), r.customer_base!, r.head, { red: [], running: [] });
    if (!answer.may || answer.category !== r.category || answer.receipt_pin !== r.receipt_pin ||
        answer.customer_pin !== r.customer_pin || queueAuthority(repoDir, env, r) !== authority)
      return "The approved head or the signed merge permission changed. Review the pull request on GitHub.";
    return blocked;
  };
  const directQueueBlocked = (r: DeliveryRecord) => {
    const journal = deliveryJournal(record);
    return !journal.complete || !!r.queue_request || !!r.queue_approval || !!queueGrant(repoDir, r.category, env) || !!queueHold(journal.lines, r.change) ||
      journal.lines.some(l => l.kind === "deliver" && l.data.act === "queue_request" && l.data.change === r.change);
  };
  const prepareArm = async (r: DeliveryRecord, head: string) => {
    if (directQueueBlocked(r)) return no("The queue record or signed permission does not authorize direct merge.");
    if (r.head !== head || r.withdraw_status || !r.done.includes(mayKey(r)))
      return no("This revision has no current automatic merge approval. Review the pull request on the host.");
    if (!on()) return no(OFF);
    const lack = lacks("armMerge", "arm a merge");
    if (lack) return lack;
    // Re-read after the policy calculation. The host also needs to match this exact head and enforce the current base when it merges.
    const now = await look(r);
    if (!now.ok) {
      r.withdraw_status = true;
      return no(now.reason);
    }
    if (now.value.checks === "pending") return suspend(r, pendingChecks);
    if (now.value.state !== "open" || now.value.head !== head || now.value.base !== r.base || now.value.behind || now.value.open_remarks || now.value.checks === "red") {
      r.withdraw_status = true;
      return no("The pull request changed before arming. Nothing was armed.");
    }
    const hold = await armAuthority(r);
    if (hold) {
      r.withdraw_status = true;
      return hold.retry ? suspend(r, hold.why) : no(hold.why);
    }
    if (!r.status_app_id || trustedApp(repoDir, r.category, env) !== r.status_app_id) return no("The GitHub App trusted for this change could not be confirmed. A person reviews it.");
    if (!on()) return no(OFF);
    const changed = await checkHold(r.change);
    if (changed?.retry) return suspend(r, changed.why);
    const base = currentBase(repoDir, r.base);
    if (changed || !base || r.customer_base !== base || !await approvedProof(base, head, r.receipt_pin)) {
      const why = changed?.why ?? RECEIPT_CHANGED;
      const last = await post(head, "failure", why);
      if (!last.ok) r.withdraw_status = true;
      return no(last.ok ? why : last.reason);
    }
    if (!on()) return no(OFF);
    if (trustedApp(repoDir, r.category, env) !== r.status_app_id) return no("The trusted GitHub App changed before arming. A person reviews this change.");
    const customer = customerHold(repoDir, base, head, r.customer_pin, env);
    if (customer) return no(customer);
    return yes(base);
  };
  const approvalHold = (delivery: DeliveryRecord, target: string) => {
    return deliveryReview(record, delivery, target).hold?.say ?? null;
  };
  const signArm = (r: DeliveryRecord, act: "arm_request" | "arm") => {
    const before = deliveryJournal(record);
    const prior = automaticRequests(before.lines).get(r.change);
    if (!before.complete || r.repo !== repoId(repoDir).key || !r.receipt_pin || !r.status_app_id || !r.customer_base || !r.head ||
        (act === "arm" && (!prior || !approvedArm(prior, r, "arm_request"))))
      throw new Error("The signed automatic merge request is missing or changed.");
    deliverLine(repoDir, null, { act, change: r.change, run_id: r.run_id, repo: r.repo, base: r.base, branch: r.branch, head: r.head,
      ids: r.ids, trace_id: r.trace_id, receipt_pin: r.receipt_pin, customer_base: r.customer_base,
      status_app_id: r.status_app_id, targets: r.targets, ...(r.customer_pin ? { customer_pin: r.customer_pin } : {}) }, env);
    const after = deliveryJournal(record);
    const saved = automaticRequests(after.lines).get(r.change);
    if (!after.complete || !saved || !approvedArm(saved, r, act))
      throw new Error("The automatic merge request could not be recorded.");
  };
  // The queue receipt comes from the operator's independent integration, not
  // a PR comment, a local task or GitHub's synthetic queue entry head.
  const confirmedGroup = (q: QueueRequest, key: string, final: string): { entry: string; group: string } | null => {
    const dir = env.LOKI_MERGE_QUEUE_EVIDENCE_DIR;
    if (!q.github || !dir || !isAbsolute(dir) || !/^[a-f0-9]{32}$/.test(q.request)) return null;
    try {
      const x = parseOnce(privateReport(join(dir, q.request + ".json"), 8192).toString("utf8"), "queue group evidence") as
        { entry?: unknown; group?: unknown; observed_at?: unknown; signature?: unknown } | null;
      if (!x || typeof x.entry !== "string" || !/^[A-Za-z0-9_+.=:/-]{1,256}$/.test(x.entry) ||
          typeof x.group !== "string" || !/^[a-f0-9]{40}$/.test(x.group) ||
          typeof x.signature !== "string" || !/^[a-f0-9]{128}$/.test(x.signature) ||
          typeof x.observed_at !== "string" || (q.entry && q.entry !== x.entry) || (q.group && q.group !== x.group) ||
          (q.final && q.final !== final)) return null;
      const observed = Date.parse(x.observed_at), now = Date.now();
      if (!(Date.parse(q.github.requested_at) <= observed && observed <= now && now - observed <= 900_000) ||
          new Date(observed).toISOString() !== x.observed_at) return null;
      const message = JSON.stringify(["loki.github.queue.v1", q.repo, q.change, q.github.pull, q.base, q.github.tip,
        q.head, q.request, x.entry, x.group, final, "verified", x.observed_at]);
      const pub = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key, "hex").toString("base64url") } });
      return verify(null, Buffer.from(message), pub, Buffer.from(x.signature, "hex")) ? { entry: x.entry, group: x.group } : null;
    } catch { return null; }
  };
  /** queueFinalMatches, also once later members have landed on top of the merge: the branch still holds it on its first-parent line. */
  const landedAs = (now: GitHubQueueState, q: QueueRequest, final: string): boolean => {
    currentBase(repoDir, q.base); // the newer tip has to be here to be asked
    return queueFinalMatches({ ...now, branchTip: final }, q, final) && wasTip(repoDir, final, now.branchTip);
  };
  const githubQueue: NonNullable<DeliverDeps["githubQueue"]> = async (r, maySubmit) => {
    const wait = (message: string, revoke = false) => ({ wait: message, revoke });
    const changed = changedQueue;
    const uncertain = () => wait("Confirm the original GitHub queue request. Loki will only look it up.");
    const journal = deliveryJournal(record);
    const existing = journal.lines.findLast(l => l.kind === "deliver" && l.data.act === "queue_request" && l.data.change === r.change);
    const grant = queueGrant(repoDir, r.category, env);
    if (!grant && !existing && !r.queue_request && !r.queue_approval) return null;
    const rechecking = !maySubmit && !!existing && !!r.merge_commit && !!r.intent &&
      ["deploy_preview", "deploy_staging", "deploy_production"].includes(r.intent.act);
    if (!journal.complete || queueHold(journal.lines, r.change) || !grant || grant.branch !== r.base ||
        !host.queueState || !host.queueVerified || !host.queuePolicyStatus || !host.enqueuePullRequest || !r.head || !r.customer_base || !r.receipt_pin ||
        r.repo !== repoId(repoDir).key || r.armed_head || r.worker_proof || (r.intent && !rechecking) || r.withdraw_status) return changed();
    const authority = queueAuthority(repoDir, env, r);
    const current = () => {
      const log = deliveryJournal(record);
      const permission = queueGrant(repoDir, r.category, env);
      return log.complete && !queueHold(log.lines, r.change) && permission?.branch === grant.branch &&
        permission.policy_source === grant.policy_source && permission.check_app_id === grant.check_app_id && permission.public_key === grant.public_key && !!authority && on() && queueAuthority(repoDir, env, r) === authority;
    };
    if (!authority || !current()) return changed();
    const bound = { ...ask, change: r.change, head: r.head, base: r.base };
    const head = r.head, tip = r.customer_base;
    const approvedHeadStatus = async () => {
      const status = await host.queuePolicyStatus!({ ...ask, revision: head, context: STATUS_NAME }).catch(() => null);
      return status?.ok === true && status.value?.state === "success" &&
        status.value.description === `${r.category}: VERIFIED, no reviewer needed`;
    };
    const reviewsClear = () => host.reviews({ ...ask, change: r.change })
      .then(queueReviewsClear, () => false);
    const request: QueueRequest = { repo: r.repo, change: r.change, head, base: r.base, request: randomBytes(16).toString("hex") };
    let q = queueJournal(record, request);
    if ((existing && !q) || (r.queue_request && q?.request !== r.queue_request.request) ||
        (q && (q.head !== head || q.base !== r.base || q.github?.tip !== tip || q.github.authority !== authority || q.github.policy_source !== grant.policy_source))) return changed();
    const signed = () => automaticRequests(deliveryJournal(record).lines).get(r.change);
    const validArm = () => {
      const line = signed();
      return !!line && (approvedArm(line, r, "arm_request") || approvedArm(line, r));
    };
    if (q && !validArm()) return changed();
    // This request's own merge moves the tip, and so does each later queue member. That alone does not take the approval back.
    const tipHeld = async (): Promise<boolean> => {
      if (currentBase(repoDir, r.base) === tip) return true;
      const now = await host.queueState!(bound);
      if (!now.ok || now.value.state !== "merged" || !now.value.mergeCommit || !queueEligible(now.value, head, r.base!, q?.github?.pull)) return false;
      const stands = mergeStands(repoDir, r.base, tip, now.value.mergeCommit);
      return stands === "stands" || stands === "touched";
    };
    const recheck = async () => {
      if (!current() || !validArm() || !host.queueVerified || !r.receipt_pin) return false;
      const [authorityHold, checks, verified, combined, headStatus, reviews] = await Promise.all([armAuthority(r), checkHold(r.change),
        host.queueVerified({ ...ask, revision: head, app: grant.check_app_id }),
        q?.group && grant.policy_source === "worker"
          ? host.queueVerified({ ...ask, revision: q.group, app: grant.check_app_id, member: { head, base: tip } }) : null,
        approvedHeadStatus(), reviewsClear()]);
      if (authorityHold || checks || !reviews || !verified.ok || !headStatus || (combined && !combined.ok) || !await tipHeld()) return false;
      const answer = await mergeAnswer(placeOf(repoDir, env), tip, head, { red: [], running: [] }, r.base);
      return answer.may && answer.category === r.category && answer.receipt_pin === r.receipt_pin &&
        answer.customer_pin === r.customer_pin && current() && validArm();
    };
    const gate = await rules(r);
    if (!gate.ok || !gate.value.requires_status || !gate.value.auto_merge || !current()) return changed();
    const state = await host.queueState(bound).catch(() => null);
    if (!state?.ok) {
      if (!q || r.merge_commit) return uncertain();
      // queueState also refuses changed heads. Never treat a refusal as
      // evidence that the approved revision is still the current PR.
      const identity = await host.mergeState({ ...ask, change: r.change }).catch(() => null);
      if (!identity?.ok || identity.value.state !== "open" || identity.value.head !== head ||
          identity.value.base !== r.base || identity.value.fork !== false || identity.value.draft !== false) return changed();
      return queueWait(uncertain().wait, recheck);
    }
    const pr = state.value;
    if (!current() || !queueEligible(pr, head, r.base, q?.github?.pull)) return changed();
    const persist = (next: QueueRequest) => {
      withGate(join(record, "queue-request.gate"), () => {
        if (!current() || !validArm()) throw new Error("Queue permission changed.");
        queueJournal(record, next, true);
      });
      r.queue_request = next;
    };
    if (!q) {
      if (pr.state !== "open" || pr.entry || pr.branchTip !== tip || r.merge_commit || signed()) return changed();
      if (!maySubmit) return wait("Another change of this repository merges first.");
      const dir = env.LOKI_MERGE_QUEUE_EVIDENCE_DIR;
      if (!dir || !isAbsolute(dir) || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
        return wait("Configure an independent queue evidence directory before submission.");
      const view = await look(r);
      if (!view.ok || view.value.state !== "open" || view.value.base !== r.base || view.value.head !== head ||
          view.value.armed || view.value.behind || view.value.checks !== "green" || !await reviewsClear() ||
          currentBase(repoDir, r.base) !== tip || await checkHold(r.change) || !await approvedProof(tip, head, r.receipt_pin)) return changed();
      const verified = await host.queueVerified({ ...ask, revision: head, app: grant.check_app_id });
      if (!verified.ok) return wait(verified.reason);
      if (!await approvedHeadStatus()) return changed();
      const answer = await mergeAnswer(placeOf(repoDir, env), tip, head, { red: [], running: [] }, r.base);
      if (!answer.may || answer.receipt_pin !== r.receipt_pin || answer.customer_pin !== r.customer_pin || answer.category !== r.category ||
          !current() || await armAuthority(r)) return changed();
      const order = await orderOf(r.change, head);
      if (order.hold) return wait(order.hold, true);
      request.github = { pull: pr.pullRequestId, tip, authority, policy_source: grant.policy_source, requested_at: new Date().toISOString() };
      const leave = claimPolicy();
      if (!leave) return uncertain();
      try {
        const result = await submitQueueRequest(record, r, request, () => current() && !signed(),
          () => signArm(r, "arm_request"), () => host.enqueuePullRequest!({ ...bound, pullRequestId: pr.pullRequestId, branchTip: tip,
            request: request.request,
            recheck: async () => {
              if (!await recheck()) return false;
              const latest = await host.queueState!(bound);
              return latest.ok && queueEligible(latest.value, head, r.base, pr.pullRequestId) &&
                latest.value.state === "open" && latest.value.entry === null && latest.value.branchTip === tip;
            },
            authorized: () => current() && validArm() && queueJournal(record, request)?.request === request.request }));
        if (!result) return queueWait(uncertain().wait, recheck);
        if (!result.ok || result.value.request !== request.request)
          return !result.ok && !result.unsure ? changed() : queueWait(uncertain().wait, recheck);
        if (!await reviewsClear() || !current() || !validArm()) return changed();
        return wait("GitHub accepted the request. Waiting for combined checks and the final branch update.");
      } finally { leave(); }
    }
    r.queue_request = q;
    if (pr.state === "open") {
      if (pr.branchTip !== tip || (q.entry && pr.entry && q.entry !== pr.entry) || q.final) return changed();
      if (!pr.entry) return queueWait(uncertain().wait, recheck);
      if (!q.entry && acceptedQueueEntry(q, grant.public_key, pr.entry, env)) {
        q = { ...q, entry: pr.entry }; persist(q);
      }
      if (grant.policy_source === "external") return queueWait("Waiting for independent checks and the policy App on the combined revision.", recheck);
      if (!q.entry)
        return queueWait("Confirm that the original enqueue request created this entry before Loki reports combined success.", recheck);
      // The queue head is only a candidate. A single-member group must have
      // exactly the approved parents and tree, plus its own successful check.
      if (q.group && pr.entryHead && q.group !== pr.entryHead) return changed();
      if (q.group) {
        if (pr.entryHead !== q.group || pr.entryBase !== tip || !host.queuePolicyStatus) return changed();
        const status = await host.queuePolicyStatus({ ...ask, revision: q.group, context: STATUS_NAME }).catch(() => null);
        if (!status?.ok || !status.value) return queueWait("Confirm the original combined status on GitHub. It will not be posted twice.", recheck);
        if (status.value.state !== "success" || status.value.description !== groupApproval(q)) return changed();
        return queueWait("GitHub is checking the original combined revision.", async () => {
          if (!await recheck()) return false;
          const latest = await host.queueState!(bound);
          if (!latest.ok || !queueEligible(latest.value, head, r.base, pr.pullRequestId)) return false;
          const currentEntry = latest.value;
          if (currentEntry.state === "merged")
            return !!currentEntry.mergeCommit && landedAs(currentEntry, q!, currentEntry.mergeCommit) && current() && validArm();
          return currentEntry.state === "open" && currentEntry.entry === q!.entry && currentEntry.entryHead === q!.group &&
            currentEntry.entryBase === tip && currentEntry.branchTip === tip && current() && validArm();
        });
      }
      const group = pr.entryHead;
      if (!group || pr.entryBase !== tip || group === head || group === tip)
        return queueWait("Waiting for a single-member combined revision at the approved base.", recheck);
      const verifyGroup = () => host.queueVerified!({ ...ask, revision: group, app: grant.check_app_id, member: { head, base: tip } });
      const checked = await verifyGroup();
      if (!checked.ok) return queueWait(checked.reason, recheck);
      // Journal once before the remote write. An ambiguous response needs
      // reconciliation, never a second green status from a stale worker.
      const leave = claimPolicy();
      if (!leave) return uncertain();
      try {
        if (!await recheck()) return changed();
        const policy = await checkedQueueWrite(async (posted) => {
          const proof = await verifyGroup();
          const [now, authorityHold, headStatus, reviews, checks] = await Promise.all([
            host.queueState!(bound), armAuthority(r), approvedHeadStatus(), reviewsClear(), checkHold(r.change)]);
          if (authorityHold || !headStatus || !reviews || checks) return "changed";
          if (!now.ok) return "unconfirmed";
          const latest = now.value;
          if (!queueEligible(latest, head, r.base, pr.pullRequestId)) return "changed";
          if (posted && latest.state === "merged") return proof.ok && latest.mergeCommit &&
            landedAs(latest, q!, latest.mergeCommit) ? "current" : "changed";
          if (latest.state !== "open" || latest.entry !== q!.entry || latest.entryBase !== tip ||
              latest.branchTip !== tip) return "changed";
          if (latest.entryHead !== group) return !posted && latest.entryHead && latest.entryHead !== head &&
            latest.entryHead !== tip ? "rebuilt" : "changed";
          return proof.ok ? "current" : "changed";
        }, () =>
          withGate(join(record, "queue-request.gate"), () => {
            const original = queueJournal(record, q!);
            if (!current() || !validArm() || original?.request !== q!.request || original.group || original.entry !== pr.entry) return false;
            r.queue_request = { ...original, group };
            queueJournal(record, r.queue_request, true);
            return true;
          }), () => current() && validArm(), () => post(group, "success", groupApproval(q!)));
        if (policy.state !== "posted") {
          if (policy.state === "rebuilt") return wait("The queue rebuilt its combined revision. Waiting for fresh checks.");
          return policy.state === "changed" ? changed() : uncertain();
        }
        return wait(policy.result.ok ? "Waiting for GitHub to confirm the resulting commit." : "Confirm the original combined policy status on GitHub.");
      } finally { leave(); }
    }
    const final = pr.mergeCommit;
    if (!final || !pr.branchTip || !queueFinalMatches({ ...pr, branchTip: final }, q, final) || !current() || !validArm() || (r.merge_commit && r.merge_commit !== final)) return changed();
    // A merged request is never revoked for waiting: a later member on top is the queue at work.
    const passed = "GitHub merged this change. A later commit on the branch changed a file it also changed, so part of it may be undone. Loki does not deploy it. Check those files on the branch, then deploy it yourself or open a new change.";
    const unread = "GitHub merged this change, but the target branch could not be read. Loki looks again before it delivers.";
    const landed = mergeStands(repoDir, r.base, q.github!.tip, final);
    if (landed !== "stands") return landed === "gone" ? changed() : wait(landed === "touched" ? passed : unread);
    if (grant.policy_source === "worker") {
      if (!q.group || !host.queuePolicyStatus) return changed();
      const policy = await host.queuePolicyStatus({ ...ask, revision: q.group, context: STATUS_NAME });
      if (!policy.ok || policy.value?.state !== "success" || policy.value.description !== groupApproval(q)) return changed();
    }
    const proof = confirmedGroup(q, grant.public_key, final);
    if (!proof) return wait("Waiting for independent evidence of the queue entry, group and resulting branch update.");
    const [seen, receipt] = await Promise.all([look(r), approvedProof(tip, head, r.receipt_pin)]);
    if (!seen.ok || seen.value.state !== "merged" || seen.value.head !== head || seen.value.merge_commit !== final ||
        seen.value.base !== r.base || !receipt) return changed();
    // Matching trees alone do not prove the group included the approved PR
    // and target. This applies even when the policy status came from an App.
    const [authorityHold, policy, verified, headStatus] = await Promise.all([
      armAuthority(r), grant.policy_source === "worker" && q.group
        ? host.queuePolicyStatus({ ...ask, revision: q.group, context: STATUS_NAME }) : null,
      host.queueVerified({ ...ask, revision: proof.group, app: grant.check_app_id, final, member: { head, base: tip } }),
      approvedHeadStatus(),
    ]);
    const [latest, reviews, checks] = await Promise.all([host.queueState(bound), reviewsClear(), checkHold(r.change)]);
    const proofNow = confirmedGroup(q, grant.public_key, final);
    const still = mergeStands(repoDir, r.base, tip, final);
    if (!latest.ok || !landedAs(latest.value, q, final) || still === "gone" || authorityHold || !headStatus || !reviews || checks ||
        (grant.policy_source === "worker" && (!policy?.ok || policy.value?.state !== "success" || policy.value.description !== groupApproval(q))) ||
        proofNow?.entry !== proof.entry || proofNow?.group !== proof.group ||
        !receipt.current() || customerHold(repoDir, tip, head, r.customer_pin, env) || !current() || !validArm()) return changed();
    if (still !== "stands") return wait(still === "touched" ? passed : unread);
    if (!verified.ok) return wait(verified.reason);
    if (!q.group) { q = { ...q, ...proof }; persist(q); }
    if (!q.final) persist({ ...q, final });
    const line = signed();
    if (!line || !current()) return changed();
    if (approvedArm(line, r, "arm_request")) signArm(r, "arm");
    else if (!approvedArm(line, r)) return changed();
    return { final };
  };
  return {
    withdrawStatus, approvalHold, queueTerminal,
    ...(host.system === "github" && !host.standIn ? { queueGuard, githubQueue } : {}),
    confirmArm: r => {
      // A restart can find the confirmation already signed and the old intent still on disk.
      const journal = deliveryJournal(record), existing = automaticRequests(journal.lines).get(r.change);
      if (journal.complete && existing && approvedArm(existing, r)) return;
      signArm(r, "arm");
    },
    now: () => new Date(),
    state: () => deliverState(repoDir, env),
    ownersPin: (r, head) => {
      const tip = currentBase(repoDir, r.base);
      if (!tip) return null;
      fetched(repoDir, head);
      return pinOwners(repoDir, tip, head, ownersIn);
    },
    ownersMoved: (r) => {
      const tip = r.owners_pin && currentBase(repoDir, r.base);
      if (!r.owners_pin || !tip) return "unread";
      fetched(repoDir, r.owners_pin.head);
      return ownersSince(repoDir, tip, r.owners_pin, r.merge_commit !== null, ownersIn);
    },
    recovery: (_r, environment, target, commit) => {
      if (environment !== "production") return null;
      try {
        const p = placeOf(repoDir, env), t = p.policy.targets.find((x) => x.name === target);
        if (!t || !t.environments.includes(environment)) return null; // the deploy itself says what is missing
        // A build recorded under an older configuration is still what runs there, so it is judged, not read as an empty place.
        const there = thereIn(p, t, environment) ?? standings(linesFor(p.lines, t)).find((s) => s.target === t.name && s.environment === environment);
        return recoveryHold(p, t, environment, there, commit, canGuardRollback(t));
      } catch (e) {
        return `The way back from ${environment} of ${target} could not be read: ${said(e)}`;
      }
    },
    save: (r) => {
      const rows = readRecords(record), kept = rows.find((x) => x.change === r.change);
      if (rows.unreadable && !kept) throw new Error(UNREADABLE_DELIVERIES);
      // a disarm written while this pass held an older copy (needReviewer takes no pass lock): the step and the no that came with it stay
      const missed = kept?.steps.filter((s) => s.act === "disarm" && !r.steps.some((x) => x.at === s.at && x.act === s.act)) ?? [];
      if (missed.length && mayBeArmed(r) && !r.steps.some((s) => s.act === "arm" && s.ok && s.at > missed.at(-1)!.at)) {
        // the host no longer holds it armed by Loki: kept armed, the next pass would read it as a person's disarm and never arm that commit again
        Object.assign(r, { armed_head: kept!.armed_head, intent: kept!.intent, state: kept!.state, waits: kept!.waits });
        r.steps.push(...missed.map((s, i) => ({ ...s, n: r.steps.length + i + 1 })));
        r.done = r.done.filter((k) => k !== mayKey(r));
      }
      // a person's undo or off wrote a step meanwhile: theirs stands, unless the merge may be armed, which has to stay known until it is disarmed
      if (!mayBeArmed(r) && kept?.intent?.press && !r.intent?.press) throw new Error("a person is undoing a step of this delivery, so this step was dropped");
      if (!mayBeArmed(r) && kept?.steps.some((s, i) => r.steps[i]?.at !== s.at || r.steps[i]?.by !== s.by)) throw new Error("a person changed this delivery meanwhile, so this step was dropped");
      writeRecord(record, r);
    },
    emit: (r, s) => {
      appendDeliveryEvent(repoDir, { repo: r.repo, change: r.change, pr_url: r.pr_url, state: s.state, act: s.act, by: s.by, say: s.say, ok: s.ok, n: s.n, ids: s.ids, trace_id: s.trace_id }, () => new Date(), "delivery.step");
      if (s.ok && (s.act === "disarm" || s.act === "answer" || s.act === "revert"))
        deliverLine(repoDir, s.by, { act: s.act, change: r.change, head: r.head, ids: s.ids, trace_id: s.trace_id }, env);
    },
    // two changes that are both answered would hold each other for ever: the one opened first goes first
    mergeOrder: async (r, head) => (await orderOf(r.change, head)).hold ?? null,
    mergeTurn: (r) => noConflict((o) => o.repo === r.repo && o.change !== r.change && (o.state === "armed" || (o.state === "answered" && `${o.opened_at} ${o.change}` < `${r.opened_at} ${r.change}`))),
    signLook: (r, look) => {
      const signed = signDeployRecord(lookBody(record, r, look));
      return signed ? { ...look, signature: signed["signature"] } : null;
    },
    trustedLook, reversal, ownersCurrent,
    recovered: async (r, places) => {
      const proof = recoveryProof(r);
      if (!proof || !places.length || !r.merge_commit || !on()) return false;
      const guards: (() => boolean)[] = [];
      for (const { target, environment } of places) {
        const p = placeOf(repoDir, env), t = p.policy.targets.find(x => x.name === target);
        if (!t || !deliverState(repoDir, env).targets.includes(target)) return false;
        const restored = thereIn(p, t, environment);
        if (!restored?.commit || holds(repoDir, restored.commit, r.merge_commit) !== false) return false;
        if (reversal(r, { target, environment }) !== "done") return false;
        const url = liveUrl(t, environment, restored.url);
        if (!url) return false;
        const guard = deploymentGuard(p, t, environment, restored, url);
        if (!guard()) return false;
        guards.push(guard);
        // Bypass the pre-deployment and watch caches. A healthy endpoint can still return the wrong amount.
        const answer = await targetJourneys(p, t, environment, new Map());
        if (!answer?.may || !answer.confirmed || answer.passing !== answer.confirmed) return false;
        if (t.journey_monitor) {
          const monitor = targetMonitor(p, t, environment);
          guards.push(() => !!monitor && !!answer.report && readJourneyReport(repoDir, monitor, env)?.pin.sha256 === answer.report.sha256);
        }
      }
      // Never report a full recovery if a sibling changed while the other sites were being restored.
      const untouched = proof.deployments?.filter(d => !places.some(p => p.target === d.target && p.environment === d.environment));
      return await ownersCurrent(r) && on() && !!recoveryProof(r) && guards.every(current => current()) && !!untouched?.every(d =>
        d.environment === "production" && holds(repoDir, d.build, r.merge_commit!) === false && stillObserved(d, true));
    },
    newest: (r) => noConflict((o) => o.repo === r.repo && o.change !== r.change && (o.state === "live" || o.state === "watching" || (o.state === "waiting_for_yes" && placedOn(o, "production").length > 0)) && `${o.merged_at ?? ""} ${o.change}` > `${r.merged_at ?? ""} ${r.change}`),
    look,
    rules,
    answer: async (r) => {
      if (!on()) return no(OFF);
      const slug = originRepo(repoDir);
      if (!slug) return unsupported(`Loki does not answer remarks or failed checks on ${host.title ?? host.system} yet. Answer them there; delivery goes on when the change is merged.`);
      if (!r.head) return no("the head of the pull request is not known", true);
      const now = await look(r);
      if (!now.ok) return now;
      const held = asideNow(slug, Number(r.change), env); // read before every run: a person may put the label on at any time
      if ("why" in held) return no(`the labels of the pull request could not be read (${held.why}), so no run starts`);
      if (held.line) return no(held.line); // not done and no failed try: asked again on the next pass
      const root = join(ensureSub(record, "deliver"), "address");
      const before = new Set(existsSync(join(root, "kept")) ? readdirSync(join(root, "kept")) : []);
      const number = Number(r.change);
      const ctl: FollowState["ctl"] = { stopping: false, child: null };
      // delivery off and Stop everything end the run they find, not only the next one
      let told: FollowState["ctl"]["child"] = null;
      const still = setInterval(() => {
        if (!ctl.stopping && on()) return;
        ctl.stopping = true;
        if (ctl.child === told) return;
        told = ctl.child;
        stopPass(told);
      }, 2000);
      const st: FollowState = { lastPrint: new Map(), tries: new Map(), say: (s) => void process.stderr.write(`${redactSecrets(s)}\n`), ctl, out: 2, update: onlyBehind(repoDir, now.value, now.value.base ?? r.base) /* an update answers nothing else, so remarks and checks are the next run */ };
      const code = await followUpPass({ slug, dir: root }, [{ number, head: r.branch, oid: r.head, print: `${r.head} ${Date.now()}` }], st, true, root).finally(() => clearInterval(still));
      const after = await look(r);
      const usd = addressCost(record, root, before); // the run is over and its cost counts, however it ended
      const moved = after.ok && after.value.head !== r.head;
      if (code !== 0 && !moved) return yes({ head: null, usd, left: 1, unfinished: { tried: st.ran === true && !ctl.stopping } });
      if (!after.ok) return yes({ head: null, usd, left: 1 }); // the next step looks again
      return yes({ head: after.value.head, usd, left: after.value.open_remarks + (after.value.behind ? 1 : 0) + (after.value.checks === "red" ? 1 : 0) });
    },
    sealed: async (commit, expectedRun) => {
      try {
        fetched(repoDir, commit);
        const got = await verifiedReceipt(repoDir, record, commit);
        if (expectedRun && !("why" in got) && (got.head !== commit || got.run_id !== expectedRun))
          return yes({ verified: false, why: "Waiting for the proof of this run on the exact pull request commit." });
        const queue = !("why" in got) && got.head === commit && got.queue?.repo === repoId(repoDir).key
          ? { run: got.run_id, work: got.queue.work, trace: got.queue.trace } : null;
        return yes({ verified: !("why" in got), why: "why" in got ? got.why : null, ...(queue ? { queue } : {}) });
      } catch (e) {
        return no(said(e), true);
      }
    },
    journeys: async (at, first, watching) => {
      if (at === "live") return journeysLive(repoDir, env, first, watching);
      if (journeysState(repoDir, env).confirmed === 0) {
        const none = journeysAnswer(repoDir, at, env); // nothing to run, so the app is not started
        return yes({ may: none.may, reasons: none.reasons });
      }
      const ran = await checkBuildJourneys(repoDir, at, env);
      return ran.ok ? yes({ may: ran.value.may, reasons: ran.value.reasons }) : ran;
    },
    mergeAnswer: async (r, head) => {
      const cached = r.done.includes(mayKey(r));
      let green = cached;
      const withdraw = async (why: string) => {
        const last = await post(head, "failure", why);
        if (!last.ok) r.withdraw_status = true;
        return last;
      };
      // A missing or pending answer is temporary. If an earlier yes was posted,
      // revoke it and restart verification after disarming, without a manual veto.
      const retry = (why: string) => green ? suspend(r, why) : no(why);
      if (r.worker_proof && !workerScope.getStore()?.evidence?.dir)
        return retry("The Hub cannot confirm this worker run. Check its permission and proof before merging.");
      try {
        const base = currentBase(repoDir, r.base);
        if (!base) return retry(`The latest commit of the target branch ${r.base} could not be read.`);
        fetched(repoDir, head);
        const checks = await headChecks(repoDir, r.change, env, host);
        if (!checks.ok) return retry(unreadableChecks);
        if (checks.value.running.length && !checks.value.red.length) return retry(pendingChecks);
        const a = await mergeAnswer(placeOf(repoDir, env), base, head, { red: checks.value.red, running: [] }, r.worker_proof ? undefined : r.base);
        if (!on()) return retry(OFF);
        if (a.may && cached && (r.receipt_pin !== a.receipt_pin || r.customer_base !== base)) {
          a.may = false;
          a.reasons.push(RECEIPT_CHANGED);
        }
        if (a.may && cached && r.customer_pin !== a.customer_pin) {
          a.may = false;
          a.reasons.push("The confirmed customer examples changed after the merge status. A person reviews this change.");
        }
        const app = a.may ? trustedApp(repoDir, a.category, env) : null;
        const grant = a.may ? queueGrant(repoDir, a.category, env) : null;
        const policyScope = { repo: r.repo, category: a.category, status_app_id: app ?? undefined, targets: r.targets };
        const queueApproval = grant ? queuePolicyIdentity(repoDir, env, policyScope) : null;
        const sameQueuePolicy = () => grant
          ? !!queueApproval && queuePolicyIdentity(repoDir, env, policyScope) === queueApproval
          : !queueGrant(repoDir, a.category, env);
        const answer = { may: a.may, category: a.category as string, reasons: a.reasons, ...(a.may ? { receipt_pin: a.receipt_pin, customer_base: base } : {}), ...(a.customer_pin ? { customer_pin: a.customer_pin } : {}), ...(app ? { status_app_id: app } : {}),
          ...(queueApproval ? { queue_approval: queueApproval } : {}) };
        const manual = (why: string) => yes({ may: false, category: a.category, reasons: [why] });
        // The status is scoped to a commit. Never let a cached yes or an in-flight post transfer to a new sender, target or head.
        const changed = async (): Promise<string | CheckHold | null> => {
          if (!sameQueuePolicy() || (cached && (r.queue_approval !== (queueApproval ?? undefined) ||
              (queueApproval && queueAuthority(repoDir, env, r) !== queueApproval))))
            return "The signed merge queue permission changed. Approve this revision under the current policy.";
          const gate = await rules({ ...r, category: a.category });
          if (!gate.ok) return "The host's branch rules could not be confirmed. A person reviews this change.";
          if (!gate.value.requires_status || !gate.value.auto_merge) return gate.value.say;
          const pr = await host.mergeState({ ...ask, change: r.change });
          if (!pr.ok || pr.value.state !== "open" || pr.value.head !== head || pr.value.base !== r.base || pr.value.fork !== false || pr.value.draft !== false || currentBase(repoDir, r.base) !== base)
            return "The pull request changed or could not be confirmed while checking the merge status.";
          const grant = queueGrant(repoDir, a.category, env);
          if (grant) {
            const check = await host.queueVerified?.({ ...ask, revision: head, app: grant.check_app_id });
            if (!check?.ok) return { why: "A successful Loki verify check from the signed App is required on this head.", retry: true };
          }
          const hold = await historyHold(repoDir, a.category, env);
          if (hold) return hold;
          const checks = await checkHold(r.change);
          if (checks) return checks;
          if (!await approvedProof(base, head, a.receipt_pin)) return RECEIPT_CHANGED;
          if (!app || trustedApp(repoDir, a.category, env) !== app || !sameQueuePolicy()) return againSay(a.category);
          return on() ? customerHold(repoDir, base, head, a.customer_pin, env) : OFF;
        };
        const revoke = async (hold: string | CheckHold) => {
          if (typeof hold !== "string" && hold.retry) return retry(hold.why);
          const why = typeof hold === "string" ? hold : hold.why;
          if (!green) return manual(why);
          const last = await withdraw(why);
          return last.ok ? manual(why) : no(last.reason, true);
        };
        const leave = (a.may || cached) && host.system === "github" && !host.standIn ? claimPolicy() : () => {};
        if (!leave) return retry("A queue policy write is still pending.");
        try {
          if (a.may) {
            const why = await changed();
            if (why) return await revoke(why);
            if (cached) return yes(answer);
          }
          if (a.may && (!on() || trustedApp(repoDir, a.category, env) !== app || !sameQueuePolicy() || queueHold(deliveryJournal(record).lines, r.change)))
            return manual(againSay(a.category));
          const told = await post(head, a.may ? "success" : "failure", a.may ? `${a.category}: VERIFIED, no reviewer needed` : a.reasons[0]!);
          if (!told.ok && told.unsupported && a.may) return manual("This code host cannot post the merge policy check. A person reviews and merges this change.");
          if (!told.ok && a.may) {
            green = true; // the host may have accepted the post before the reply was lost
            return await revoke(told.reason);
          }
          if (!told.ok && cached) {
            r.withdraw_status = true;
            return no(told.reason, true);
          }
          if (!told.ok && !told.unsupported) return no(told.reason);
          green = a.may;
          const why = a.may ? await changed() : null;
          if (why) return await revoke(why);
          if (a.may && queueApproval) {
            const at = new Date();
            const receipt = queueHeadProof({ ...r, head, category: a.category, receipt_pin: a.receipt_pin, customer_pin: a.customer_pin,
              customer_base: base, status_app_id: app ?? undefined }, queueApproval);
            appendShip(record, { id: newShipId(at), kind: "deliver", target: null, environment: null, commit: head,
              at: at.toISOString(), by: null, data: receipt });
          }
          return yes(answer);
        } finally { leave(); }
      } catch (e) {
        return retry(said(e));
      }
    },
    arm: async (r, head) => {
      // Before dispatch, a lost read cannot mean an arm was sent. Returning
      // an uncertain arm here could cancel a person's independent request.
      const ready = await prepareArm(r, head).catch(() => suspend(r, unreadableChecks));
      if (!ready.ok) return ready;
      const base = ready.value;
      const order = await orderOf(r.change, head);
      if (order.hold) return no(order.hold);
      if (!r.status_app_id || trustedApp(repoDir, r.category, env) !== r.status_app_id || directQueueBlocked(r))
        return suspend(r, "The direct merge permission changed before dispatch.");
      signArm(r, "arm_request");
      if (!on()) {
        deliverLine(repoDir, "Loki", { act: "disarm", change: r.change, head, about: AUTO_OVER }, env);
        return no(OFF);
      }
      const got = await host.armMerge({ ...ask, change: r.change, head }).catch(e => no(said(e), true));
      if (got.ok ? !got.value.armed : !got.unsure) {
        deliverLine(repoDir, "Loki", { act: "disarm", change: r.change, head, about: AUTO_OVER }, env);
        return got.ok ? no("the host did not arm the merge") : got;
      }
      // An accepted or uncertain arm must be cancelled, even if the failure status cannot be posted.
      const observed = await host.mergeState({ ...ask, change: r.change }).catch(e => no(said(e), true));
      const unchanged = observed.ok && observed.value.head === head && observed.value.base === r.base &&
        (observed.value.state === "merged" || (observed.value.state === "open" && observed.value.draft === false &&
          observed.value.fork === false && currentBase(repoDir, r.base) === base));
      const after = await armAuthority(r) ?? await checkHold(r.change);
      if (after || !unchanged || !await approvedProof(base, head, r.receipt_pin) ||
          queueGrant(repoDir, r.category, env) || trustedApp(repoDir, r.category, env) !== r.status_app_id || customerHold(repoDir, base, head, r.customer_pin, env)) {
        r.withdraw_status = true;
        if (after?.retry && unchanged && observed.ok && observed.value.state === "open" && observed.value.armed === true)
          r.recheck_host = true;
        return no(after?.why ?? RECEIPT_CHANGED, true);
      }
      return got.ok ? done : got;
    },
    disarm: async (r) => {
      const lack = lacks("disarmMerge", "disarm a merge");
      if (lack) return lack;
      const got = await host.disarmMerge({ ...ask, change: r.change });
      return got.ok ? done : got;
    },
    autoRehearse: (r, target) => !r.waits && !!r.merge_commit && !!deliverState(repoDir, env).auto_rehearse &&
      !!rehearsalGrant(placeOf(repoDir, env), r, target, r.merge_commit),
    deploy: async (environment, target, commit, delivery, live) => {
      try {
        const now = deliverState(repoDir, env);
        if (!now.on) return no(deliverSay(repoDir, env));
        if (!now.targets.includes(target)) return no(`${target} is not a target of delivery any more`);
        fetched(repoDir, commit);
        const p = placeOf(repoDir, env);
        const t = p.policy.targets.find((x) => x.name === target);
        if (!t) return no(`no target ${target} is set up in .loki/policies.json`);
        if (!t.environments.includes(environment)) return unsupported(`${target} has no ${environment}.`);
        const there = thereIn(p, t, environment);
        if (t.provider === "gitops" && there?.state === "unknown" &&
            standings(linesFor(p.lines, t)).some(s => s.deploy === there.deploy && s.state === "live"))
          return no("The earlier GitOps operator report needs current controller evidence before another automatic delivery.");
        const needsYes = environment === "production" && !carries(repoDir, there, commit) && !yesLine(p.lines, t, "production", commit, false, t.approvers); // a build already there installs nothing
        const local = needsYes && delivery ? rehearsalGrant(p, delivery, target, commit) : null;
        if (needsYes && !local) return no(`production needs a yes for ${target} and build ${commit.slice(0, 12)} from a named person`);
        const proof = delivery?.receipt_pin && delivery.head && delivery.customer_base
          ? await approvedProof(delivery.customer_base, delivery.head, delivery.receipt_pin) : null;
        if (proof && delivery) p.deliveryBuild = { commit, run: proof.run, receipt_sha256: proof.receipt_sha256,
          ids: { ...delivery.ids, run: proof.run }, trace_id: delivery.trace_id };
        const customer = (): string | null => {
          if (!delivery) return null;
          const denied = approvalHold(delivery, target);
          if (denied) return denied;
          if (delivery.receipt_pin && !proof?.current()) return RECEIPT_CHANGED;
          if (!delivery.receipt_pin && !delivery.status_app_id && !delivery.done.includes(mayKey(delivery))) return null; // a manual release
          const head = delivery.head, parent = tryGit(repoDir, "rev-parse", "--verify", commit + "^1");
          const base = delivery.customer_base ?? parent;
          if (!head || !base || !holds(repoDir, head, base) || (commit !== head && parent !== base) ||
              tryGit(repoDir, "rev-parse", commit + "^{tree}") !== tryGit(repoDir, "rev-parse", head + "^{tree}"))
            return "This build does not match the approved customer checks.";
          return customerHold(repoDir, base, head, delivery.customer_pin, env);
        };
        const stale = customer();
        if (stale) return no(stale);
        const confirmMerge = async () => {
          if (delivery && host.system === "github" && !host.standIn && await queueGuard(delivery)) return false;
          if (!delivery?.receipt_pin) return true;
          if (delivery.repo !== repoId(repoDir).key) return false;
          const seen = await host.mergeState({ ...ask, change: delivery.change });
          if (!seen.ok || seen.value.state !== "merged" || seen.value.head !== delivery.head ||
              seen.value.base !== delivery.base || seen.value.draft !== false || seen.value.fork !== false ||
              delivery.merge_commit !== commit || (seen.value.merge_commit ?? seen.value.head) !== commit) return false;
          const tip = currentBase(repoDir, delivery.base);
          return !!tip && wasTip(repoDir, commit, tip);
        };
        if (!await confirmMerge()) return no(mismatch);
        const queue = delivery?.queue_request?.github ? structuredClone(delivery.queue_request) : null;
        const queueLocalCurrent = () => {
          if (!queue) return true;
          if (!delivery || !queue.github || queue.final !== commit || !queue.entry || !queue.group) return false;
          try {
            const journal = deliveryJournal(record), arm = automaticRequests(journal.lines).get(queue.change);
            const grant = queueGrant(repoDir, delivery.category, env);
            return journal.complete && repoId(repoDir).key === queue.repo && !queueHold(journal.lines, queue.change) && !!arm && approvedArm(arm, delivery) &&
              isDeepStrictEqual(queueJournal(record, queue), queue) && queueAuthority(repoDir, env, delivery) === queue.github.authority &&
              !!grant && !!confirmedGroup(queue, grant.public_key, commit);
          } catch { return false; }
        };
        if (carries(repoDir, there, commit)) {
          if (!there?.commit || (canObserveOwner(t) && !await providerMatches(p, t, environment, there.commit, there.provider_id ?? there.deploy, there))) return no(OWNER_CHANGED);
          if (t.provider === "gitops") {
            const fresh = placeOf(repoDir, env), spec = fresh.policy.targets.find(s => s.name === target);
            const current = spec && thereIn(fresh, spec, environment);
            if (!spec || yesTo(spec).setup !== yesTo(t).setup || current?.deploy !== there.deploy ||
                current.commit !== there.commit || current.image_digest !== there.image_digest || !carries(repoDir, current, commit))
              return no("The GitOps deployment or its controller report changed while delivery was checked. Review the current serving revision.");
          }
          const unread = canObserveOwner(t) || t.provider === "rehearsal" ? "" : ` This rests on the ship record: ${t.provider} cannot be read back.`;
          return yes({ end: "accepted" as const, say: `${commit.slice(0, 12)} is already in ${environment} of ${target}.${unread}` });
        }
        // A queue's merge can be behind the branch by now: never put it over a build that holds it, healthy or not.
        if (queue && there?.commit && there.commit !== commit && holds(repoDir, there.commit, commit) !== false)
          return no(`${target} already runs a later build, or one that cannot be compared, so ${commit.slice(0, 12)} is not put over it.`);
        const before = NEEDS[environment];
        const observed: string[] = [];
        const original = lastSwitch(p.lines)?.id;
        // The previous environment is not covered by the destination's
        // reservation. Reopen its controller observation before each effect.
        const predecessorObserved = (): boolean => {
          if (!before || t.provider !== "gitops") return true;
          const fresh = placeOf(repoDir, env), spec = fresh.policy.targets.find(s => s.name === target);
          const prior = spec && thereIn(fresh, spec, before);
          return !!spec && yesTo(spec).setup === yesTo(t).setup && prior?.state === "live" && prior.healthy;
        };
        let stillDeployed: (() => boolean) | undefined;
        const deliveryOn = (reservation?: string) => !!original && deliverState(repoDir, env, new Date(), original).targets.includes(target) &&
          (!!delivery || !readRecords(record).unreadable) &&
          queueLocalCurrent() && !customer() && predecessorObserved() && (!stillDeployed || stillDeployed()) &&
          (!live || live.every(d => stillObserved(d, false, d.target === target && d.environment === environment ? reservation : undefined)));
        if (!predecessorObserved()) return no(`Confirm the serving revision with the GitOps controller in ${before} before continuing.`);
        if (!deliveryOn()) return no("Review delivery status. This target is no longer enabled.");
        if (before && delivery?.customer_pin && t.provider === "rehearsal") {
          const prior = thereIn(p, t, before), url = t.url?.[before];
          if (!url || prior?.commit !== commit || !prior.deploy || !prior.healthy || prior.state !== "live")
            return no(`The approved build needs a healthy ${before} rehearsal with a local address before promotion.`);
          stillDeployed = deploymentGuard(p, t, before, prior, url);
          const why = await checkPromotionExamples(repoDir, { target, environment: before, deploy: prior.deploy,
            commit, url, current: deliveryOn, observed }, env);
          if (why) return no(why);
          if (!await confirmMerge()) return no(mismatch);
          if (!deliveryOn()) return no("The approved rehearsal changed during the customer checks.");
        }
        const m = await moveTo(p, { target, environment, commit, by: null, deliveryOn,
          ...(queue ? { queueApprovalCurrent: async () => queueLocalCurrent() && await confirmMerge() && queueLocalCurrent() } : {}),
          deliveryAttempt: delivery?.intent?.attempt,
          ...(local && delivery ? { autoRehearsal: { record: delivery, observed } } : {}) });
        if (m.refused.length || !m.end) return no(m.refused.join("; ") || "the deploy did not start");
        if (m.unsure) return no(m.say.join("; "), true);
        return yes({ end: m.end, say: m.say.join("; "), ...(m.id && (m.end === "accepted" || m.end === "held") ? { deploy: m.id } : {}) });
      } catch (e) {
        return no(said(e), true);
      }
    },
    rehearsed: (environment, target, commit) => {
      const p = placeOf(repoDir, env);
      const t = p.policy.targets.find((x) => x.name === target);
      const there = t && thereIn(p, t, environment);
      return there?.rehearsal === true && carries(repoDir, there, commit);
    },
    yes: (target, commit) => {
      const p = placeOf(repoDir, env);
      const t = p.policy.targets.find((x) => x.name === target);
      if (!t) return no(`no target ${target} is set up in .loki/policies.json`);
      if (!t.environments.includes("production")) return unsupported(`${target} has no production.`);
      const there = thereIn(p, t, "production");
      const line = yesLine(p.lines, t, "production", commit, false, t.approvers) ?? (carries(repoDir, there, commit) ? yesLine(p.lines, t, "production", there!.commit, false, t.approvers) : null);
      return yes(line?.by ? { by: line.by } : null);
    },
    takeBack: async (environment, target, commit, why, delivery) => {
      try {
        if (!on()) return no(OFF);
        const enabled = () => deliverState(repoDir, env).targets.includes(target) && !readRecords(record).unreadable;
        if (!enabled()) return no(`${target} is not a target of delivery any more`);
        // Re-read the exact installation at reservation. A newer version may contain
        // this commit, and reinstalling the same commit still changes the owner.
        const deliveryOn = () => {
          const proof = delivery && recoveryProof(delivery);
          const source = proof?.deployments?.find(d => d.target === target && d.environment === environment);
          if (!proof?.confirmed_at || !source || source.build !== commit || !enabled()) return false;
          const age = Date.now() - Date.parse(proof.confirmed_at);
          if (age < 0 || age >= JOURNEYS_EVERY * 60_000 || !readShipJournal(record).complete) return false;
          // A recovered sibling can invalidate the trigger even when the first target is unchanged.
          const active = deliverState(repoDir, env).targets;
          return !!proof.deployments?.every(d => {
            if (!active.includes(d.target) || !delivery.targets.includes(d.target)) return false;
            // A sibling awaiting promotion is evidence of the observed rollout, never authority to move it.
            if (!delivery.done.includes(`deploy_${d.environment}:${d.target}:${commit}`))
              return d.environment === "production" && d.target !== target && holds(repoDir, d.build, commit) === false && stillObserved(d, true);
            return d.build === commit && (delivery.done.includes(`take_back:${d.environment}:${d.target}:${commit}`) ?
              reversal(delivery, d) === "done" : stillObserved(d, true));
          });
        };
        if (!deliveryOn() || !await ownersCurrent(delivery)) {
          const reason = "The deployment or its observations changed. Check the current version before rolling back.";
          return no(reason, delivery?.done.some(k => k.startsWith("take_back:")));
        }
        return await takeBackBuild(repoDir, env, { environment, target, commit, by: "Loki", reason: why.slice(0, 300), deliveryOn });
      } catch (e) {
        return no(said(e), true);
      }
    },
    installed: async (environment, target, commit, attempt) => {
      const p = placeOf(repoDir, env);
      const t = p.policy.targets.find(x => x.name === target);
      const journal = readShipJournal(record);
      if (!t || !journal.complete) return null;
      const latest = { ...p, lines: journal.lines };
      const current = thereIn(latest, t, environment);
      if (!current?.healthy || current.state !== "live" || current.commit !== commit ||
          !rehearsalMatches(latest, { target, environment }, current)) return null;
      const rows = journal.lines.filter(l => l.data["delivery_attempt"] === attempt);
      const setup = yesTo(t).setup;
      const accepted = rows.length >= 2 && rows.every((l, i) => l.trusted && l.kind === "deploy" && l.id === current.deploy &&
        l.target === target && l.environment === environment && l.commit === commit && l.data["target_sha256"] === setup &&
        l.data["end"] === (i === rows.length - 1 ? "accepted" : "started"));
      // A cut-off or failed attempt is also answered by a later accepted deployment of the same commit to the same place.
      const last = journal.lines.findLastIndex(l => l.data["delivery_attempt"] === attempt);
      const later = accepted || last < 0 ? undefined : journal.lines.slice(last + 1).find(l => l.trusted && l.target === target &&
        l.environment === environment && l.commit === commit && l.data["end"] === "accepted" && l.data["target_sha256"] === setup &&
        (l.kind === "deploy" ? l.id === current.deploy : l.kind === "accept" && l.data["accepts"] === current.deploy));
      if (!accepted && !later) return null;
      if (canObserveOwner(t)) {
        if (!await providerMatches(latest, t, environment, commit, current.provider_id ?? current.deploy, current)) return null;
        const fresh = placeOf(repoDir, env), spec = fresh.policy.targets.find(x => x.name === target);
        if (!spec || yesTo(spec).setup !== setup || !readShipJournal(record).complete ||
            thereIn(fresh, spec, environment)?.deploy !== current.deploy) return null;
      }
      return { by: (later ?? rows.at(-1)!).by, deploy: current.deploy };
    },
    held: (h) => {
      const p = placeOf(repoDir, env), t = p.policy.targets.find(x => x.name === h.target);
      const journal = readShipJournal(record);
      if (!t || !journal.complete) return "waiting";
      const there = thereIn({ ...p, lines: journal.lines }, t, h.environment);
      if (there?.state !== "live" || !there.commit) return "waiting";
      if (there.commit === h.commit && there.deploy === h.deploy)
        return journal.lines.some(l => l.trusted && l.kind === "accept" && l.data["accepts"] === h.deploy && l.data["end"] === "accepted") ? "accepted" : "waiting";
      if (carries(repoDir, there, h.commit)) return "carried";
      return holds(repoDir, there.commit, h.commit) === false ? "gone" : "waiting";
    },
    there: (environment, target, commit) => {
      const p = placeOf(repoDir, env);
      const t = p.policy.targets.find((x) => x.name === target);
      const s = t && thereIn(p, t, environment);
      if (s?.state !== "live" || !s.commit) return null;
      return carries(repoDir, s, commit) ? true : holds(repoDir, s.commit, commit) === false ? false : null;
    },
    revert: async (r) => (on() ? revertPull(repoDir, r, env) : no(OFF)),
    reverted: (r) => revertOpen(repoDir, r, env),
    takeKindBack: async (r, why) => {
      if (!r.category) return done;
      const got = await takeBackAlone(repoDir, r.category, { by: null, why, pr_url: r.pr_url }, env);
      // Report uncertain cancellation, but do not keep retrying the policy instead of pausing.
      if (got.reach_complete === false) return { ok: false, reason: got.say, retryable: false };
      return got.ok || / already needs a reviewer\./.test(got.say) ? done : no(got.say);
    },
    pause: (why, delivery) => {
      const recovery = delivery?.recovery?.ok && delivery.intent?.act === "pause" ? {
        repo: delivery.repo, change: delivery.change, commit: delivery.merge_commit, run_id: delivery.run_id,
        at: delivery.recovery.at, intent_at: delivery.intent.at,
      } : undefined;
      const got = deliverOff(repoDir, { by: null, why, act: "pause", recovery }, env);
      return got.ok ? done : no(got.say);
    },
    spent: (usd, about) => deliverLine(repoDir, null, { act: "spent", usd, about }, env),
    tell: async (r, said) => {
      const sentence = r.state === "waiting_for_yes" && !r.waits ? [said, ...whoSaysYes(r)].join(" ") : said;
      if (on()) await comment(r.change, `loki-delivery-${r.state}-${(r.head ?? "").slice(0, 12)}-${createHash("sha256").update(sentence).digest("hex").slice(0, 8)}`, sentence);
    },
  };
}

const againSay = (category: string): string => `${category} changes need a reviewer again, so a person merges this one.`;
/** A kind of change was taken back. For every open change of it that Loki said yes to: the no goes on the commit first, because that is what the code host obeys,
 *  then the merge is disarmed, then the yes is dropped. Works while delivery is off. Returns a sentence for each thing that could not be done. */
export async function needReviewer(repoDir: string, category: string, by: string | null, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const record = shipRecordDir(repoDir, env);
  const rows = readRecords(record), failed: string[] = rows.unreadable ? [UNREADABLE_DELIVERIES] : [];
  const due = rows.filter((r) => !ended(r) && r.category === category &&
    (pendingGitHubQueue(r) || (r.merge_commit === null && (mayBeArmed(r) || r.done.includes(mayKey(r))))));
  if (!due.length) return failed;
  const deps = localDeps(repoDir, env), pinnedOrigin = originOf(repoDir), host = codeHost(pinnedOrigin, env);
  const why = againSay(category);
  const because = (reason: string): string => redactSecrets(reason).replace(/\.$/, "");
  for (const r of due) {
    try {
      if (pendingGitHubQueue(r)) {
        const after = await withdrawQueue(r, deps, why);
        if (!ended(after)) failed.push(`${r.pr_url}: ${after.waits}`);
        continue;
      }
      let told = true;
      for (const sha of new Set([r.head, r.armed_head])) {
        if (sha === null) continue;
        try {
          const post = await host.setStatus({ repoDir, sha, state: "failure", context: STATUS_NAME, description: why.slice(0, 139), pinnedOrigin, env });
          if (!post.ok) { told = false; failed.push(`The code host was not told about ${r.pr_url}: ${because(post.reason)}.`); }
        } catch (e) {
          told = false;
          failed.push(`The code host was not told about ${r.pr_url}: ${said(e)}.`); // still attempt the disarm
        }
      }
      const off = mayBeArmed(r) ? await deps.disarm(r) : null;
      if (off && !off.ok) {
        const seen = await host.mergeState({ repoDir, pinnedOrigin, env, change: r.change }).catch(() => null);
        const over = seen?.ok && (seen.value.state === "merged" || seen.value.state === "closed") ? seen.value.state : null;
        failed.push(over ? `${r.pr_url} is ${over} already, so there was no merge to disarm.`
          : `${r.pr_url} may still merge by itself, because it could not be disarmed: ${because(off.reason)}. Disarm it on the code host.`);
      }
      const current = readRecords(record); // the host took a while, and a pass may have gone on meanwhile
      if (current.unreadable && !failed.includes(UNREADABLE_DELIVERIES)) failed.push(UNREADABLE_DELIVERIES);
      const now = current.find((x) => x.change === r.change);
      if (!now || ended(now) || now.merge_commit !== null) continue;
      now.done = now.done.filter((k) => k !== mayKey(now)); // with no yes the next pass disarms what could not be disarmed here
      if (!told) { now.withdraw_status = true; now.withdraw_reason ??= why; } // the yes may still be on the commit, so a pass posts the no again
      if (off?.ok) {
        now.armed_head = null;
        now.intent = null;
        now.state = "waiting_for_merge";
        now.steps.push({ n: now.steps.length + 1, at: new Date().toISOString(), state: now.state, act: "disarm", by, say: why, ok: true, undo: null, undone: false, ids: now.ids, trace_id: now.trace_id });
      }
      if (now.state === "waiting_for_merge" || now.state === "answered") now.waits = why;
      writeRecord(record, now);
      if (off?.ok) deps.emit(now, now.steps.at(-1)!);
    } catch (e) {
      failed.push(`${r.pr_url}: ${said(e)}.`);
    }
  }
  return failed;
}

/** held: an act of Loki's own whose end is not known, kept under a person's press so that it is looked at afterwards. */
type Pressed = NonNullable<DeliveryRecord["intent"]> & { held?: DeliveryRecord["intent"] };
/** The process of a person's undo is still there. pid 0: the press waits for the next pass and nobody holds it. */
const pressLive = (i: NonNullable<DeliveryRecord["intent"]>): boolean => !!i.press && i.press.pid !== 0 && holderLive(i.press.host, i.press.pid, i.press.start, !(Date.now() - Date.parse(i.at) < 3_600_000));
const UNDO_ACT = { disarm: "disarm", revert: "revert", take_back_preview: "take_back", take_back_staging: "take_back", take_back_production: "take_back" } as const;
/** A person's own undo of one step. It only takes back, so it also works while delivery is off. The press is written down before the act: when this process dies the next
 *  pass finishes it (finish), and that pass acts again only when a look shows that it did not happen. */
export async function undoStep(repoDir: string, env: NodeJS.ProcessEnv, a: { change: string; n: number; by: string; finish?: boolean }): Promise<{ ok: boolean; say: string; record: DeliveryRecord | null }> {
  const record = shipRecordDir(repoDir, env);
  const refuse = (say: string): { ok: boolean; say: string; record: null } => ({ ok: false, say, record: null });
  const r = readRecords(record).find((x) => x.change === a.change);
  if (!r) return refuse(`There is no delivery of change ${a.change} here.`);
  const undo = undoOf(r, a.n);
  const target = r.steps.find((s) => s.n === a.n);
  const was: Pressed | null = r.intent;
  const held = was?.press ? (was.held ?? null) : was;
  if (was && pressLive(was)) return refuse(`${was.press!.by} is undoing a step of change ${a.change} right now. Try again when that has ended.`);
  if (!undo || !target || target.undone) {
    if (a.finish) writeRecord(record, { ...r, intent: held }); // what was pressed cannot be undone any more
    return refuse(`Step ${a.n} of change ${a.change} cannot be undone.`);
  }
  if (!a.finish && was !== null && passRuns(record)) return refuse(`Loki is in the middle of an act on change ${a.change} (${was.act.replace(/_/g, " ")}). Try again when it has ended, or turn delivery off first.`);
  const act = UNDO_ACT[undo], where = act === "take_back" ? (undo.slice("take_back_".length) as Environment) : null, commit = r.merge_commit;
  if (where && commit === null) return refuse(`The merged commit of change ${a.change} is not known, so nothing was moved.`);
  const placesIn = (e: Environment): string[] => r.targets.filter((x) => r.done.includes(`deploy_${e}:${x}:${commit}`) && !r.done.includes(`no_${e}:${x}`));
  const places = where ? placesIn(where) : [];
  if (where && !places.length) {
    if (a.finish) writeRecord(record, { ...r, intent: held });
    return refuse(`Nothing of change ${a.change} is in ${where} any more.`);
  }
  // an undo ends the record only when it undoes where the change is now: taking back an earlier place leaves the change running further on
  const furthest = (["production", "staging", "preview"] as const).find((e) => placesIn(e).length);
  const ends = where === null || where === "production" || (where === furthest && held === null);
  const deps = localDeps(repoDir, env);
  const wait = (why: string): { ok: boolean; say: string; record: DeliveryRecord } => {
    r.waits = why;
    writeRecord(record, r);
    return { ok: false, say: why, record: r };
  };
  let open: { pr_url: string } | null = null;
  if (a.finish && where && places.some((t) => deps.there(where, t, commit!) === null)) return wait(endUnknown(act));
  if (a.finish && act === "revert") {
    const seen = await deps.reverted(r);
    if (!seen.ok) return wait(seen.reason);
    open = seen.value;
  }
  const pressed: Pressed = { key: `undo:${a.n}`, act, at: new Date().toISOString(), press: { by: a.by, n: a.n, host: rawHostId(), pid: process.pid, start: processStartTime(process.pid) ?? "" }, held };
  r.intent = pressed;
  writeRecord(record, r);
  let ok = true, again = false, say = "";
  try {
    if (act === "disarm") {
      const got = await deps.disarm(r);
      ok = got.ok;
      again = !got.ok && got.retryable;
      say = got.ok ? `${a.by} disarmed the merge.` : got.reason;
    } else if (act === "revert") {
      const got: AdapterResult<{ pr_url: string }> = open ? yes(open) : await revertPull(repoDir, r, env);
      ok = got.ok;
      again = !got.ok && got.retryable;
      say = got.ok ? `${a.by} opened a revert pull request: ${got.value.pr_url}` : got.reason;
    } else {
      const heard: string[] = [];
      let moved = false;
      for (const t of places) {
        const m = await takeBackBuild(repoDir, env, { target: t, environment: where!, commit: commit!, by: a.by, reason: "undone by a person" });
        ok &&= m.ok;
        again ||= !m.ok && m.retryable && !m.unsure;
        moved ||= m.ok && m.value.moved !== false;
        heard.push(m.ok ? m.value.say : m.reason);
      }
      say = [...(!ok ? [`${where} could not be taken back.`] : moved ? [`${a.by} took ${where} back.`] : []), heard.join("; ")].join(" ");
    }
  } catch (e) {
    r.intent = held;
    writeRecord(record, r);
    throw e;
  }
  if (a.finish && !ok && again) {
    pressed.press!.pid = 0;
    return wait(say); // the press stays, and the next pass tries again
  }
  const state: DeliverStateName = !ok || !ends ? r.state : undo === "take_back_production" ? "taken_back" : "stopped";
  const s: DeliverStep = { n: r.steps.length + 1, at: new Date().toISOString(), state, act, by: a.by, say, ok, undo: null, undone: false, ids: r.ids, trace_id: r.trace_id };
  r.steps.push(s);
  r.intent = ok && ends ? null : held;
  if (ok) target.undone = true;
  if (ok && !ends && was?.press) r.waits = null; // why the press had to wait is over
  if (ok && ends) {
    r.state = state;
    r.waits = say;
    r.armed_head = null;
    r.ended_at = s.at;
  }
  writeRecord(record, r);
  deps.emit(r, s);
  return { ok, say, record: r };
}

export type PassStep = DeliverStep & { change: string; pr_url: string };

/** New open pull requests of Loki's get a record. */
async function takeIn(repoDir: string, env: NodeJS.ProcessEnv, record: string, host: SourceControlAdapter): Promise<string | null> {
  const pinnedOrigin = originOf(repoDir);
  const open = await host.listChanges({ repoDir, pinnedOrigin, env, branchPrefix: "loki/" });
  if (!open.ok) return open.reason;
  const rows = readRecords(record);
  if (rows.unreadable) return UNREADABLE_DELIVERIES;
  const known = new Set(rows.map((r) => r.change));
  const base = (tryGit(repoDir, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD") ?? "origin/main").replace(/^origin\//, "");
  const p = placeOf(repoDir, env);
  for (const c of open.value) {
    if (known.has(c.change) || c.fork || !isLokiPrBranch(c.head) || !c.url) continue;
    const state = await host.mergeState({ repoDir, pinnedOrigin, env, change: c.change });
    if (!state.ok || !state.value.head) continue;
    if (readRecords(record).unreadable) return UNREADABLE_DELIVERIES;
    fetched(repoDir, c.head);
    const branchRun = c.head.startsWith("loki/e10-") ? c.head.slice("loki/".length) : null;
    const found = actAt(p, state.value.head);
    const act = branchRun && found.ids.run !== branchRun
      ? { ids: { goal: null, work: null, run: null, session: null }, trace_id: null } : found;
    writeRecord(record, newRecord({ repo: repoId(repoDir).key, change: c.change, pr_url: c.url, branch: c.head, base: state.value.base ?? base, title: c.title, head: state.value.head, run_id: act.ids.run ?? branchRun, ids: act.ids, trace_id: act.trace_id, targets: deliverState(repoDir, env).targets, now: new Date() }), "create");
    known.add(c.change);
  }
  return null;
}

const lockOf = (record: string): string => join(ensureSub(record, "deliver"), "step.pid");
/** A pass of this repository is running: its process is there and is the one that took the lock. */
export function passRuns(record: string): boolean { return lockRunning(lockOf(record)); }
function lockRunning(lock: string): boolean {
  try {
    const h = JSON.parse(readFileSync(lock, "utf8")) as { host: string; pid: number; start: string; at: number };
    return holderLive(h.host, h.pid, h.start, !(Date.now() - h.at < 6 * 3_600_000));
  } catch {
    return false; // no lock, or not one a pass wrote
  }
}

/** The journeys make real requests on the live app and a pass comes every minute, so one look holds for JOURNEYS_EVERY minutes; LOKI_JOURNEYS_EVERY=0 looks at each pass.
 *  The journeys on what is live are asked again only when the time is over, or when a build, a target or a journey changed. An answer that could not tell is not kept. */
export function liveNowAndThen(repoDir: string, env: NodeJS.ProcessEnv, record: string, ask: DeliverDeps["journeys"]): DeliverDeps["journeys"] {
  const file = join(record, "deliver", "live.seen"); // not .json: those are the changes
  const raw = (env["LOKI_JOURNEYS_EVERY"] ?? "").trim();
  const every = (/^\d{1,5}$/.test(raw) ? Number(raw) : JOURNEYS_EVERY) * 60_000;
  type Kept = Record<string, { schema: string; key: string; at: number; answer: Awaited<ReturnType<DeliverDeps["journeys"]>> }>;
  const read = (): Kept => {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as Kept;
      return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    } catch {
      return {};
    }
  };
  return async (at, first, watching) => {
    if (at !== "live" || every === 0) return ask(at, first, watching);
    const slot = first ? "before" : "watch";
    const p = placeOf(repoDir, env);
    // A replacement or expired report can change the decision even without a new build.
    if (p.policy.targets.some(t => t.journey_monitor || canObserveOwner(t))) return ask(at, first, watching);
    const builds = deliverState(repoDir, env).targets.map((n) => {
      const t = p.policy.targets.find((x) => x.name === n);
      if (!t) return [n, null];
      const there = thereIn(p, t, t.environments.includes("production") ? "production" : "staging");
      return [n, yesTo(t).setup, there?.commit ?? null, there?.deploy ?? null];
    });
    // A watch and a pre-deployment check have different rules, even for the same build.
    const key = createHash("sha256").update(JSON.stringify([p.recordDir, slot, watching ?? [], builds,
      checksOf(repoDir, env)])).digest("hex");
    const had = read()[slot];
    const age = had ? Date.now() - had.at : -1;
    // A cached failure must expire before it could masquerade as the second independent observation.
    const ttl = had?.answer?.ok && had.answer.value?.may === false ? Math.min(every, JOURNEYS_EVERY * 60_000) : every;
    if (had?.schema === OBSERVATION_SCHEMA && had.key === key && age >= 0 && age < ttl &&
        had.answer?.ok === true && !signedRecordProblem(had, "journey observation") && readShipJournal(p.recordDir).complete) return had.answer;
    const answer = await ask(at, first, watching);
    if (answer.ok) {
      try {
        const signed = signDeployRecord({ schema: OBSERVATION_SCHEMA, key, at: answer.value.looked_at ? Date.parse(answer.value.looked_at) : Date.now(), answer });
        if (signed) writeAtomic(file, JSON.stringify({ ...read(), [slot]: signed }));
      } catch { /* No cache. The next pass must observe the app again. */ }
    }
    return answer;
  };
}

/** Changes that only wait for a person's merge are looked at ten in a pass, in turn, so a long list does not use up what the code host allows in an hour. */
const WAITING_PER_PASS = 10;
export function inTurn(due: readonly DeliveryRecord[], now: number): DeliveryRecord[] {
  const waiting = due.filter((r) => r.state === "waiting_for_merge" && !needsCancellation(r) && r.intent === null);
  if (waiting.length <= WAITING_PER_PASS) return [...due];
  const from = (Math.floor(now / 60_000) * WAITING_PER_PASS) % waiting.length;
  const turn = new Set(Array.from({ length: WAITING_PER_PASS }, (_, i) => waiting[(from + i) % waiting.length]!.change));
  return due.filter((r) => !waiting.includes(r) || turn.has(r.change));
}

const sharedRecord = (r: DeliveryRecord): boolean => !!r.ids && typeof r.ids === "object" && "composite_sha256" in r.ids;
const SHARED_PASS = "A workspace release must check all its pull requests together. Resume the local rehearsal.";
export function claimPass(record: string): (() => void) | null { return claimDeliveryLock(lockOf(record)); }
function claimDeliveryLock(lock: string): (() => void) | null {
  const mine = JSON.stringify({ host: rawHostId(), pid: process.pid, start: processStartTime(process.pid) ?? "", at: Date.now() });
  const taken = withGate(`${lock}.gate`, () => {
    if (lockRunning(lock)) return false;
    rmSync(lock, { force: true });
    return createExclusive(lock, mine);
  });
  return !taken ? null : () => withGate(`${lock}.gate`, () => {
    if (existsSync(lock) && readFileSync(lock, "utf8") === mine) rmSync(lock);
  });
}

/** One disposable, single-writer forge and its dedicated delivery worker. Pins come from
 * the verified program and its recorded publication, never from an unattended watcher. */
export interface LocalRehearsalEntry {
  sourceDir: string; workerDir: string; forge: StandInForge; pin: ProgramPull["pin"];
  branch: string; base: string; head: string; run: string;
}

type LocalRehearsal = import("./program_deploy.ts").LocalHost & {
  /** source: the checkout that built the step. It holds the signed goal record, which a disposable worker clone does not. */
  workers: ReadonlyMap<string, { dir: string; host: SourceControlAdapter; source?: string }>;
};

/** The stand-in must retain the actual successful statuses for a completed merge.
 * Its summary flag alone cannot prove the result or the sender. */
function rehearsalStatuses(data: ReturnType<StandInForge["read"]>, entry: LocalRehearsalEntry, requireAll: boolean) {
  const rules = data.rules[entry.base], required = rules?.required_statuses;
  if (!rules || rules.branch !== entry.base || rules.pull_request !== true || rules.auto_merge !== true ||
      !Array.isArray(required) || !required.includes(STATUS_NAME) || !required.includes("ci") ||
      rules.status_sources?.some(s => !required.includes(s.context) || s.integration_id !== STAND_IN_APP_ID) ||
      new Set(required.map(x => x.toLowerCase())).size !== required.length) return false;
  const statuses = data.statuses.filter(s => s.sha === entry.head);
  const seen = new Set<string>();
  for (const s of statuses) {
    const key = s.context.toLowerCase();
    if (s.context !== s.context.trim() || seen.has(key) || s.state !== "success" || s.integration_id !== STAND_IN_APP_ID ||
        !required.includes(s.context)) return false;
    seen.add(key);
  }
  if (requireAll && !required.every(name => seen.has(name.toLowerCase()))) return false;
  return { app: seen.has(STATUS_NAME.toLowerCase()) ? STAND_IN_APP_ID : null };
}

/** A fresh view for each admission, merge or rollout. Empty observations or an invalid
 * stamp mean stop. Capture the raw journal too, so a broken tail cannot disappear. */
export function localRehearsalHost(queue: readonly LocalRehearsalEntry[], env: NodeJS.ProcessEnv) {
  const workers = new Map(queue.map(({ pin, workerDir: dir, sourceDir: source, forge }) => [pin.name, { dir, source, host: forge.adapter }]));
  // Observation must never register a checkout or initiate a host lookup.
  // A missing worker journal below means the handoff cannot be established.
  const entries = queue.map(e => ({ ...e, pin: { ...e.pin }, record: recordDir(repoId(e.workerDir), env),
    receipt: join(e.workerDir, ".loki", "runs", e.run, "receipt.json") }));
  const digest = (file: string, run?: string) => {
    if (!lstatSync(file).isFile()) throw new Error("Invalid rehearsal file");
    const bytes = readFileSync(file);
    if (run && JSON.parse(bytes.toString("utf8")).run_id !== run) throw new Error("The original worker receipt changed.");
    return createHash("sha256").update(bytes).digest("hex");
  };
  const take = () => entries.map(e => {
    const { pin, workerDir, sourceDir, forge, record } = e, host = workers.get(pin.name)?.host;
    if (!host || host !== forge.adapter || host.system !== "stand-in" || host.standIn !== true ||
        !isAbsolute(forge.bare) || forge.bare !== pin.origin || !host.owns(pin.origin) || !lstatSync(forge.bare).isDirectory() ||
        !isAbsolute(workerDir) || !isAbsolute(sourceDir) || workerDir === sourceDir ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(e.run) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(e.head) ||
        ![e.branch,e.base].every(ref => /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref)) ||
        pin.app !== STAND_IN_APP_ID) throw new Error("Only dedicated local stand-ins can rehearse a merge.");
    const journal = readShipJournal(record), records = readRecords(record);
    if (!journal.complete || !journal.lines.length || records.unreadable) throw new Error("Incomplete worker history");
    const [branch_tip, base_tip] = git(forge.bare, "rev-parse", "refs/heads/"+e.branch, "refs/heads/"+e.base).split("\n");
    const accepted = records[0];
    if (accepted?.done.includes(mayKey(accepted))) {
      const base = accepted.customer_base ?? (accepted.merge_commit ? git(forge.bare,"rev-parse",accepted.merge_commit+"^1") : base_tip);
      if (!base || accepted.head !== e.head || customerHold(workerDir, base, e.head, accepted.customer_pin, env))
        throw new Error("The workspace customer checks could not be confirmed.");
    }
    if (!branch_tip || !base_tip) throw new Error("No local tips");
    return { records, branch_tip, base_tip, receipt_file_sha256: digest(e.receipt, e.run), lines: journal.lines,
      files: [forge.file, shipFile(record), join(workerDir,".git","config"), join(sourceDir,".git","config"),
        join(workerDir,".loki","policies.json")].map(file => digest(file)), pin };
  });
  const snapshot = () => {
    try { return createHash("sha256").update(JSON.stringify(take())).digest("hex"); }
    catch { return ""; }
  };
  const observe = async (): Promise<ProgramPull[]> => {
    try {
      const view = take(), rows: ProgramPull[] = [];
      for (const [i, e] of entries.entries()) {
        const { forge, workerDir, pin, base } = e, host = forge.adapter;
        const { records, branch_tip, base_tip, receipt_file_sha256, lines } = view[i]!;
        const repo = repoId(workerDir).key, pinnedOrigin = originOf(workerDir);
        if (repo !== pin.repo || pinnedOrigin !== "https://" + repo + ".git" || originOf(e.sourceDir) !== pin.origin ||
            ![workerDir,e.sourceDir].every(dir => tryGit(dir,"remote","get-url","--all","origin") === pin.origin &&
              tryGit(dir,"remote","get-url","--push","--all","origin") === pin.origin &&
              tryGit(dir,"config","--get","protocol.allow") === "never" && tryGit(dir,"config","--get","protocol.file.allow") === "always")) return [];
        const ask = { repoDir: workerDir, pinnedOrigin, env };
        const pr = await host.mergeState({ ...ask, change: pin.change });
        const data = forge.read(), c = data.changes[0];
        if (!pr.ok || !c || data.changes.length !== 1 || c.id !== pin.change || c.branch !== e.branch || c.head !== e.head ||
            c.base !== base || c.state !== pr.value.state || data.checks[c.id] !== "green") return [];
        const status = rehearsalStatuses(data, e, c.state === "merged");
        if (!status) return [];
        const r = records[0], category = r?.category ?? "code", on = deliverState(workerDir, env);
        const rules = await localRules(ask, host, r?.category ? r : { repo, base, category });
        const tree = (commit: string) => git(forge.bare,"rev-parse",commit+"^{tree}");
        rows.push({ ...pr.value, pin: { ...pin }, repo, origin: forge.bare, change: c.id, url: "stand-in://" + c.id,
          branch: c.branch, base: pr.value.base ?? null, armed: pr.value.armed === true, base_tip, branch_tip,
          parents: git(forge.bare,"rev-list","--parents","-n1",base_tip).split(" ").slice(1),
          tree: tree(base_tip), head_tree: tree(e.head), receipt_file_sha256, merge_only: on.on && on.targets.length === 0,
          strict: rules.ok && rules.value.requires_status && rules.value.auto_merge, trusted_app: trustedApp(workerDir,category,env),
          status_app: status.app, records, arms: lines.filter(l => l.kind === "deliver" && (l.data["act"] === "arm" || l.data["act"] === "disarm")) });
      }
      return rows;
    } catch { return []; }
  };
  return { observe, snapshot, workers, workerDirs: entries.map(e => e.workerDir) } satisfies LocalRehearsal;
}


export { settleRehearsalPull } from "../integrations/git_plain.ts";

/** The host cannot reuse an arm as permission to merge. Rebuild the whole view
 * under the worker lock and keep the last check synchronous with the Git transaction. */
export async function withRehearsalMerge(home: string, ask: { program: string; composite_sha256: string },
    entries: readonly LocalRehearsalEntry[], expected: ProgramPull["pin"], env: NodeJS.ProcessEnv,
    update: (head: string, base: string, current: () => boolean) => boolean): Promise<{ ok: boolean; why?: string }> {
  const held = (why = SHARED_PASS) => ({ ok: false, why });
  const entry = entries.find(e => e.pin.name === expected.name);
  if (!entry || !isDeepStrictEqual(entry.pin, expected)) return held();
  const { stopMarkerPath } = await import("../commands/control.ts");
  const { readProgramBuilds } = await import("./program_deploy.ts");
  const leave = claimPass(shipRecordDir(entry.workerDir, env));
  if (!leave) return held("Another delivery pass is running.");
  try {
    const local = localRehearsalHost(entries, env);
    const proof = await readProgramBuilds(home, { ...ask, require_workspace_digest: true }, env);
    if (!proof.workspace || proof.refused.length) return held(proof.refused[0]);
    const stamp = local.snapshot(), pulls = await local.observe();
    const turn = programMergeTurn(proof, ask.composite_sha256, proof.workspace.hold(), pulls);
    if (turn.kind !== "wait" || turn.name !== expected.name || turn.change !== expected.change ||
        !/^[a-f0-9]{64}$/.test(stamp) || local.workers.size !== entries.length) return held();
    const pull = pulls.find(p => p.pin.name === turn.name);
    if (!pull || !isDeepStrictEqual(pull.pin, expected) || turn.head !== entry.head ||
        !rehearsalStatuses(entry.forge.read(), entry, true)) return held();
    const denied = await historyHold(entry.workerDir, pull.records[0]!.category, env);
    if (denied) return held(denied);
    const current = () => !proof.workspace!.hold() && stamp === local.snapshot() &&
      entries.every(e => {
        const state = deliverState(e.workerDir, env);
        return state.on && !state.targets.length;
      }) && !existsSync(stopMarkerPath(env));
    return current() && update(turn.head, pull.base_tip, current) ? { ok: true } : held();
  } catch { return held(); }
  finally { leave(); }
}

/** Local workspace coordinator. A trusted fixture supplies the file-only host and its observations.
 * Reconstruct the next turn from the signed workspace and the saved per-service records every time.
 * An admission creates one row. An advance performs at most one worker step. The host owns the merge. */
export async function rehearseMergePass(home: string, ask: { program: string; composite_sha256: string },
    local: LocalRehearsal,
    mode: "plan" | "admit" | "advance", env: NodeJS.ProcessEnv): Promise<ReturnType<typeof programMergeTurn>> {
  const held = (why: string) => ({ kind: "held" as const, why });
  const { readProgramBuilds } = await import("./program_deploy.ts");
  const read = async () => {
    const proof = await readProgramBuilds(home, { ...ask, require_workspace_digest: true }, env);
    const stamp = local.snapshot(), pulls = await local.observe();
    const decide = () => programMergeTurn(proof, ask.composite_sha256, proof.workspace ? proof.workspace.hold() : SHARED_PASS, pulls);
    const current = () => /^[a-f0-9]{64}$/.test(stamp) && stamp === local.snapshot() && !proof.workspace?.hold();
    return { current, pulls, decide };
  };
  try {
    if ([...local.workers.values()].some(w => !w.host.standIn || w.host.system !== "stand-in")) return held("Use only local rehearsal workers.");
    const view = await read(), turn = view.decide();
    if (turn.kind === "held") return turn;
    const fileOnly = (p: ProgramPull) => {
      const worker = local.workers.get(p.pin.name);
      return !!worker && isAbsolute(p.origin) &&
        p.url === "stand-in://" + p.change && worker.host.owns(p.origin) && repoId(worker.dir).key === p.repo &&
        tryGit(worker.dir, "remote", "get-url", "origin") === p.origin && tryGit(worker.dir, "config", "protocol.allow") === "never";
    };
    if (local.workers.size !== view.pulls.length || !view.pulls.every(fileOnly)) return held("Use a dedicated local host for every service.");
    if (!view.current()) return held(SHARED_PASS);
    if (turn.kind === "complete" || turn.kind === "wait" || mode === "plan" || (mode === "admit" && turn.kind !== "open")) return turn;
    const { host, dir } = local.workers.get(turn.name)!, pull = view.pulls.find(p => p.pin.name === turn.name)!;
    const record = shipRecordDir(dir, env), leave = claimPass(record);
    if (!leave) return held("Another delivery pass is running.");
    try {
      const rows = readRecords(record), before = rows[0];
      if (rows.unreadable || !isDeepStrictEqual(rows, pull.records) || !view.current()) return held(SHARED_PASS);
      if (turn.kind === "open") {
        if (mode !== "admit" || rows.length) return held("Admit this pull request before advancing.");
        const act = actAt(placeOf(dir, env), turn.head);
        if (act.ids.run !== turn.run) return held(SHARED_PASS);
        const ids: ProgramActIds = { ...act.ids, goal: ask.program, composite_sha256: ask.composite_sha256, github_app_id: pull.pin.app, repo: pull.repo };
        if (!view.current()) return held(SHARED_PASS);
        writeRecord(record, newRecord({ repo: pull.repo, change: turn.change, pr_url: pull.url, branch: turn.branch, base: turn.base,
          title: turn.name, head: turn.head, run_id: turn.run, ids, trace_id: act.trace_id, targets: [], now: new Date() }), "create");
        return turn;
      }
      if (mode !== "advance" || !before || !sharedRecord(before)) return held(SHARED_PASS);
      // A persisted unfinished intent is never accepted. Only this step can temporarily own a single in-flight write.
      const check = async (act: "arm" | "post_answer", head: string): Promise<void> => {
        const fresh = await read(), p = fresh.pulls.find(x => x.pin.name === turn.name), row = p?.records[0];
        const key = (act === "arm" ? "arm:" + head : "post_answer:" + head + ":" + before.answers) + ":" + before.steps.length;
        // The step keeps who owns the changed paths before it posts its answer. Only the pin read here again may differ.
        const pin = act === "post_answer" && row ? deps.ownersPin?.(row, head) : undefined;
        if (!row || !p || head !== turn.head || row.intent?.act !== act || row.intent.key !== key || pin === null ||
            !isDeepStrictEqual({ ...row, intent: null }, pin ? { ...before, owners_pin: pin } : before)) throw new Error(SHARED_PASS);
        if (act === "arm" && await historyHold(dir, before.category, env)) throw new Error(SHARED_PASS);
        p.records[0] = before;
        if (!fresh.pulls.every(fileOnly) || !isDeepStrictEqual(fresh.decide(), turn) || !fresh.current()) throw new Error(SHARED_PASS);
      };
      // The goal record is in the checkout that built the step, so the signed order is read there, from the same file-only hosts.
      // A pull request it does not know as a member of the goal is held.
      const { source } = local.workers.get(turn.name)!, rehearsing = { ...env, GIT_ALLOW_PROTOCOL: "file" };
      const orderOf = source === undefined ? undefined : async (change: string, head: string) => {
        const { workspaceMergeHold } = await import("./program_deploy.ts");
        const order = await workspaceMergeHold(source, change, head, rehearsing, {
          host: (at) => {
            const worker = [...local.workers.values()].find(w => w.source === at);
            if (!worker) throw new Error(SHARED_PASS);
            return { origin: originOf(at), adapter: worker.host };
          },
          baseTip: currentBase,
        });
        return order.member ? order : { member: false, hold: SHARED_PASS };
      };
      const deps = localDeps(dir, rehearsing, { ...host,
        setStatus: async a => { await check("post_answer", a.sha); return host.setStatus(a); },
        armMerge: async a => { await check("arm", a.head); return host.armMerge(a); },
      }, orderOf);
      const after = await step(before, { ...deps, answer: async () => never("The reviewed change must be rebuilt.") });
      return after.waits || after.intent ? held(after.waits || SHARED_PASS) : turn;
    } finally { leave(); }
  } catch { return held(SHARED_PASS); }
}

/** One pass at a time per repository; each record that has not ended gets one step. */
export async function stepRepo(repoDir: string, env: NodeJS.ProcessEnv = process.env, host = codeHost(originOf(repoDir), env), receipts: readonly WorkerReceipt[] = []): Promise<{ ok: boolean; say: string; steps: PassStep[] }> {
  const record = shipRecordDir(repoDir, env);
  const initial = readRecords(record);
  if (initial.unreadable && (!initial.length || deliverState(repoDir, env).on)) return { ok: false, say: UNREADABLE_DELIVERIES, steps: [] };
  const leave = claimPass(record);
  if (!leave) return { ok: false, say: "Another delivery pass of this repository is running.", steps: [] };
  const steps: PassStep[] = [];
  const failed: string[] = [];
  try {
    if (deliverState(repoDir, env).on && readRecords(record).some(sharedRecord))
      return { ok: false, say: SHARED_PASS, steps: [] };
    await endLeftClones(join(record, "deliver", "address")); // of a pass whose process died
    const real = localDeps(repoDir, env, host);
    const deps: DeliverDeps = { ...real, journeys: liveNowAndThen(repoDir, env, record, real.journeys) };
    if (deps.state().on) {
      const why = await takeIn(repoDir, env, record, host);
      if (why) failed.push(`The open pull requests could not be read: ${why}`);
    }
    // A damaged queue cannot authorize new work. With delivery off, keep retrying known disarms.
    const pending = (): DeliveryRecord[] => {
      const rows = readRecords(record);
      if (deps.state().on && rows.some(sharedRecord)) {
        if (!failed.includes(SHARED_PASS)) failed.push(SHARED_PASS);
        return [];
      }
      if (!rows.unreadable) return rows;
      if (!failed.some((s) => s.includes(UNREADABLE_DELIVERIES))) failed.push(UNREADABLE_DELIVERIES);
      return deps.state().on ? [] : rows.filter(needsCancellation);
    };
    const named = (after: DeliveryRecord, before: number): PassStep[] => after.steps.slice(before).map((s) => ({ ...s, change: after.change, pr_url: after.pr_url }));
    for (const r of pending()) {
      if (!r.intent?.press || pressLive(r.intent)) continue; // a person's undo whose process died is finished first
      try {
        const got = await undoStep(repoDir, env, { change: r.change, n: r.intent.press.n, by: r.intent.press.by, finish: true });
        if (got.record) steps.push(...named(got.record, r.steps.length));
      } catch (e) {
        failed.push(`${basename(r.pr_url)}: ${said(e)}`);
      }
    }
    // the change merged last goes first: it is the one that speaks about what is live
    const due = inTurn(pending().filter((x) => !ended(x)), Date.now()).sort((a, b) => (b.merged_at ?? "").localeCompare(a.merged_at ?? "") || a.opened_at.localeCompare(b.opened_at)).map((x) => x.change);
    for (const change of due) {
      const r = pending().find((x) => x.change === change); // read again: a pass is long, and a person may have undone it meanwhile
      if (!r || ended(r) || r.intent?.press) continue;
      const before = r.steps.length;
      try {
        const evidence = receipts.find(w => w.repo === r.repo && w.run === r.run_id && w.head === r.head && r.branch === "loki/" + w.run);
        if (evidence) r.worker_proof = true;
        const after = r.worker_proof && r.head
          ? await workerScope.run({ head: r.head, merged: r.merge_commit, evidence: evidence ?? null }, () => step(r, deps))
          : await step(r, deps);
        if (queueHold(deliveryJournal(record).lines, after.change) && !after.withdraw_status)
          failed.push(`${basename(r.pr_url)}: ${after.waits || "Review the queue on GitHub."}`);
        if (after.withdraw_status) failed.push(`${basename(r.pr_url)}: ${after.waits || "The host has not confirmed withdrawal of the merge status."}`);
        steps.push(...named(after, before));
      } catch (e) {
        failed.push(`${basename(r.pr_url)}: ${said(e)}`);
      }
    }
    await sendShip([record], env);
  } finally {
    leave();
  }
  return { ok: failed.length === 0, say: failed.join(" ") || (steps.length ? `${steps.length} step(s) were taken.` : "Nothing was due."), steps };
}

export interface DeliveryChangeView { auto_rehearse?: boolean; change: string; pr_url: string; title: string; state: DeliverStateName; say: string; waits: string | null; run_id: string | null; trace_id: string | null; head?: string | null; armed_head?: string | null; merge_commit?: string | null; merged_at?: string | null; live_at?: string | null; rehearsal?: boolean; steps: (DeliverStep & { can_undo: boolean })[] }
export interface DeliveryView { hold?: DeliveryHold; unreadable?: number; repo: string; state: DeliverState; available_targets?: { name: string; target_sha256: string; rehearsal: boolean }[]; say: string; will: string[]; still_yours: string[]; price: { per_change_usd: number | null; say: string }; limit_say: string; journeys: { confirmed: number; shown_to_fail: number; say: string; reports?: ReturnType<typeof monitorCoverage> }; host: { can_arm: boolean; say: string }; changes: DeliveryChangeView[]; batches: { target: string; commit: string; target_sha256?: string; rehearsal?: boolean; changes: string[]; /** the people whose yes counts, by name */ approvers: string[]; /** who already said a yes to this build that counts; the next delivery pass acts on it */ yes_by?: string; say: string }[]; /** changes that wait for a yes and are in no batch, with why */ waiting?: { change: string; why: string }[]; taken_back: { change: string; pr_url: string; at: string; say: string; revert_url: string | null; /** a person said what they think of it */ answered: boolean }[]; /** a journey fails on what is live: the change that says so, and the step whose undo takes it back */ failing: { change: string; pr_url: string; at: string; say: string; step: number | null }[]; can: ("on" | "off")[] }
/** What delivery asks of a person, read from this machine alone: no code host and no cost of past runs. */
export type DeliveryAsks = Pick<DeliveryView, "hold" | "unreadable" | "repo" | "state" | "available_targets" | "say" | "changes" | "batches" | "waiting" | "taken_back" | "failing" | "can">;

export const WILL: readonly string[] = [
  "Answer review comments and failed checks on the pull requests Loki opened, and keep their branches up to date.",
  "Report on each commit whether it may merge without a reviewer, and ask the code host to merge it when your rules allow that.",
  "Put a merged and VERIFIED build in preview and then staging, and run its journeys on the live app once it is there, about every 10 minutes while the Hub or `loki deliver step` keeps running passes.",
  "Roll back a change across its targets only when a previously passing journey fails twice on the same installation, 10 to 20 minutes apart. A dropped connection or uncertain check cannot authorize rollback.",
  "Check the restored versions against the same journeys and pause delivery. If a check fails or cannot run, ask you to review recovery.",
];
export const STILL_YOURS: readonly string[] = [
  "Saying yes to every production deploy.",
  "Confirming the journeys and allowing which kinds of change may merge without a reviewer.",
  "Reviewing every change your policy does not let merge alone.",
  "Turning delivery off at any time.",
];

const money = (usd: number): string => usd.toFixed(2);
async function priceOf(repoDir: string, env: NodeJS.ProcessEnv): Promise<DeliveryView["price"]> {
  let usd: number[] = [];
  try {
    const { cardParts } = await import("../metrics/scorecard.ts");
    usd = ((await cardParts(repoDir, env, new Date()))?.rows ?? []).flatMap((r) => (r.usd === null ? [] : [r.usd])).sort((a, b) => a - b);
  } catch { /* no past run can be read: not measured */ }
  if (!usd.length) return { per_change_usd: null, say: "Cost per change: not measured here yet." };
  const mid = Math.round(((usd[Math.floor((usd.length - 1) / 2)]! + usd[Math.ceil((usd.length - 1) / 2)]!) / 2) * 100) / 100;
  const of = usd.length === 1 ? "that is the one past change with a known cost" : `half of the ${usd.length} past changes with a known cost took less, half took more`;
  return { per_change_usd: mid, say: `A change here has cost about ${money(mid)} USD in model calls: ${of}.` };
}

/** Read the same signed report as the watch without recording a sample or calling the service.
 * A current report can describe a failure. Its presence alone says nothing about health. */
function monitorCoverage(repoDir: string, env: NodeJS.ProcessEnv, state: DeliverState) {
  if (!state.targets.length) return [];
  const p = placeOf(repoDir, env);
  return state.targets.flatMap(name => {
    const t = p.policy.targets.find(target => target.name === name);
    if (!t) throw new Error("Delivery targets changed.");
    if (!t.journey_monitor) return [];
    const environment = t.environments.includes("production") ? "production" : "staging";
    const monitor = targetMonitor(p, t, environment);
    const report = monitor && readJourneyReport(repoDir, monitor, env);
    return [{ target: name, environment, observed_at: report?.pin.observed_at ?? null,
      expires_at: report ? new Date(Date.parse(report.pin.observed_at) + t.journey_monitor.max_age_s * 1000).toISOString() : null }];
  });
}

/** The one view the command and the Hub both show. */
export async function deliveryOf(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<DeliveryView> {
  const asks = deliveryAsks(repoDir, env);
  const state = asks.state;
  const pinnedOrigin = originOf(repoDir);
  let host = { can_arm: false, say: "This repository has no code host Loki can ask to merge." };
  try {
    const h = codeHost(pinnedOrigin, env);
    const can = (await h.can(pinnedOrigin, env))["armMerge"];
    host = { can_arm: can === true, say: can === true ? `${h.title ?? h.system} can be asked to merge when your rules are met.` : String(can ?? host.say) };
  } catch { /* the sentence above stands */ }
  let journeys: DeliveryView["journeys"] = { confirmed: 0, shown_to_fail: 0, say: "The journeys of this repository could not be read." };
  try {
    const j = journeysState(repoDir, env);
    journeys = { confirmed: j.confirmed, shown_to_fail: j.shown_to_fail, say: j.say };
  } catch { /* the sentence above stands */ }
  try {
    const reports = monitorCoverage(repoDir, env, state);
    if (reports.length) {
      journeys.reports = reports;
      journeys.say += " " + reports.map(r => r.observed_at
        ? `${r.target} (${r.environment}) received a signed customer report at ${r.observed_at}, valid until ${r.expires_at}.`
        : `${r.target} (${r.environment}) has no current signed report for this installation. Customer outcomes are unknown. Automatic rollback needs fresh evidence.`).join(" ");
    }
  } catch {
    journeys.say += " Customer reporting coverage could not be confirmed. Check the current installation and refresh.";
  }
  return {
    ...asks,
    will: [...WILL],
    still_yours: [...STILL_YOURS],
    price: await priceOf(repoDir, env),
    limit_say: state.limit_usd === null ? "not set" : `${money(state.limit_usd)} USD, of which ${money(state.spent_usd)} USD is spent`,
    journeys,
    host,
  };
}

export function deliveryAsks(repoDir: string, env: NodeJS.ProcessEnv = process.env): DeliveryAsks {
  const record = shipRecordDir(repoDir, env);
  const state = deliverState(repoDir, env);
  const { rows: records, hold } = deliveryReview(record);
  records.sort((a, b) => b.opened_at.localeCompare(a.opened_at));
  const answered = answeredFor(repoDir, env);
  // Unreadable policy omits the list. An empty list is an explicit, readable repository with no destinations.
  let available: DeliveryView["available_targets"];
  let targets: TargetSpec[] | undefined;
  try {
    targets = productionPolicy(repoDir).targets;
    available = targets.map((t) => ({ name: t.name, target_sha256: yesTo(t).setup, rehearsal: t.provider === "rehearsal" }));
  } catch { /* the operator must repair the policy before enabling delivery */ }
  const automatic = new Set<string>();
  let batches: DeliveryView["batches"] = [];
  const waiting = records.filter((r) => r.state === "waiting_for_yes");
  if (state.on && !hold && waiting.length && !records.some(liveFails)) {
    const p = placeOf(repoDir, env);
    // only what a yes would put live: this target has a production, staging runs the build and is healthy, and the build holds the change
    batches = p.policy.targets.filter((t) => state.targets.includes(t.name) && t.environments.includes("production")).flatMap((t) => {
      const there = thereIn(p, t, "staging");
      if (there?.state !== "live" || !there.healthy || !there.commit) return [];
      for (const r of waiting) {
        if (state.auto_rehearse && !r.waits && !r.intent && rehearsalGrant(p, r, t.name, there.commit) &&
            !yesLine(p.lines, t, "production", there.commit)) automatic.add(r.change);
      }
      const changes = waiting.filter((r) => !automatic.has(r.change) && r.targets.includes(t.name) && r.merge_commit !== null && !r.done.includes(`deploy_production:${t.name}:${r.merge_commit}`) && carries(repoDir, there, r.merge_commit)).map((r) => r.change);
      // A pass acts on a yes for this build only when one of the changes is that build.
      const said = waiting.some((r) => changes.includes(r.change) && r.merge_commit === there.commit) ? yesLine(p.lines, t, "production", there.commit, false, t.approvers)?.by : null;
      // not while a change is held for another reason: the next pass would not put that one live
      const counts = said && !waiting.some((r) => r.waits && changes.includes(r.change)) ? { yes_by: said } : {};
      return changes.length ? [{ target: t.name, commit: there.commit, target_sha256: yesTo(t).setup, rehearsal: there.rehearsal, changes, approvers: p.policy.approvers.map((x) => x.name).filter((n) => !t.approvers || t.approvers.includes(n)), /* never a name whose yes the deploy refuses */ ...counts, say: there.rehearsal ? `The staging rehearsal of ${t.name} passed. A named approval is required for the production rehearsal.` : changes.length === 1 ? `1 change is on staging of ${t.name} and waits for a yes.` : `${changes.length} changes are on staging of ${t.name} and wait for a yes.` }] : [];
    });
  }
  const journal = readShipJournal(record);
  const current = { repoDir, recordDir: record, lines: journal.lines };
  const missingController = (r: DeliveryRecord): boolean => {
    if (!["live", "watching", "stayed"].includes(r.state) || !r.merge_commit) return false;
    const where = placedOn(r, "production").length ? "production" : "staging";
    return placedOn(r, where).some(target => {
      const spec = targets?.find(t => t.name === target);
      const gitops = spec?.provider === "gitops" || current.lines.some(l => l.trusted &&
        l.target === target && l.environment === where && l.data.provider === "gitops");
      if (!gitops) return false;
      if (!journal.complete || spec?.provider !== "gitops") return true;
      const there = thereIn(current, spec, where);
      return there?.state !== "live" || there.commit !== r.merge_commit;
    });
  };
  const unconfirmed = new Set(records.filter(missingController).map(r => r.change));
  const whyNoBatch = (r: DeliveryRecord): string => {
    if (!state.on) return "Delivery is off, so no pass will put it live. Turn delivery on again.";
    if (hold) return hold.say;
    if (records.some(liveFails)) return "A journey fails on what is live, so nothing new goes live until a person has looked.";
    try {
      const p = placeOf(repoDir, env);
      const open = r.targets.filter((name) => !r.done.includes(`deploy_production:${name}:${r.merge_commit}`) && !r.done.includes(`no_production:${name}`));
      const why = open.flatMap((name) => {
        const t = p.policy.targets.find((x) => x.name === name);
        if (!t) return [`${name} is no longer a target in .loki/policies.json.`];
        if (!state.targets.includes(name)) return [`${name} is no longer a target of delivery.`];
        if (!t.environments.includes("production")) return [`${name} has no production.`];
        const there = thereIn(p, t, "staging");
        if (there?.state !== "live" || !there.commit) return [`Staging of ${name} is not confirmed to be running a build.`];
        if (!there.healthy) return [`Staging of ${name} is not confirmed healthy.`];
        if (!r.merge_commit || !carries(repoDir, there, r.merge_commit)) return [`The build on staging of ${name} is not confirmed to contain this change.`];
        return [];
      });
      return why.join(" ") || r.waits || "Loki cannot tell why no build is ready for a yes.";
    } catch {
      return "The policy file could not be read, so no build can be confirmed for a yes.";
    }
  };
  const offered = new Set(batches.flatMap((b) => b.changes));
  const unoffered = waiting.filter((r) => !offered.has(r.change) && !automatic.has(r.change)).map((r) => ({ change: r.change, why: whyNoBatch(r) }));
  return {
    repo: repoId(repoDir).key,
    state,
    say: deliverSay(repoDir, env) + (records.unreadable ? " " + UNREADABLE_DELIVERIES : ""),
    ...(hold ? { hold } : {}),
    ...(records.unreadable ? { unreadable: records.unreadable } : {}),
    ...(available ? { available_targets: available } : {}),
    changes: records.map(r => {
      const held = unconfirmed.has(r.change);
      const say = held ? "The signed GitOps operator report is retained. Confirm the serving revision with the controller." :
        r.state === "watching" && !r.waits ? `${stateSay(r)} ${lookedSay(r)}` : stateSay(r);
      return { change: r.change, pr_url: r.pr_url, title: r.title, state: held ? "merged" as const : r.state,
        ...(automatic.has(r.change) ? { auto_rehearse: true, say: AUTO_REHEARSAL } : { say }),
        waits: r.waits, run_id: r.run_id, trace_id: r.trace_id, head: r.head, armed_head: r.armed_head, merge_commit: r.merge_commit, merged_at: r.merged_at, live_at: held ? null : r.live_at, rehearsal: rehearsalOnly(r), steps: r.steps.map((s) => ({ ...s, can_undo: !held && !s.undone && undoOf(r, s.n) !== null })) };
    }),
    batches,
    ...(unoffered.length ? { waiting: unoffered } : {}),
    taken_back: records.filter((r) => r.state === "taken_back" || notAllBack({ state: r.state, say: r.waits })).map((r) => ({ change: r.change, pr_url: r.pr_url, at: r.ended_at ?? r.opened_at, say: stateSay(r), revert_url: revertUrl(record, r.change), answered: (r.state === "taken_back" && !!r.steps.at(-1)?.by) /* a person took it back themselves */ || answered(r.change, r.ended_at ?? r.opened_at) })),
    failing: records.flatMap((r) => { const f = liveFails(r); return f && !unconfirmed.has(r.change) ? [{ change: r.change, pr_url: r.pr_url, ...f, merged_at: r.merged_at ?? "" }] : []; }).sort((a, b) => b.merged_at.localeCompare(a.merged_at)).slice(0, 1).map(({ merged_at: _, ...f }) => f),
    can: state.on ? ["off"] : hold ? [] : ["on"],
  };
}
