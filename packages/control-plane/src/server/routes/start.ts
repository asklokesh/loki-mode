// CPE-07: POST /v1/runs (and the /v1/start alias) starts a run. Registered on the loopback-only router, so a non-loopback bind never has it.
// Hub multi-issue start: POST /v1/repos/start-issues (plan 2026-12-09 section 10), on the same router and behind the same guards, in the same order.
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseCapUsd } from "../../../../../loki-ts/src/e10ext/budget_cap.ts";
import { captureWorkspaceApproval, delegatedWorkspaceMatches, delegatedWritersMatch, frozenLinesHash, goalResumePin, readGoalResume, type GoalResumePin, hubGoalMatches, hubGoalRequest, hubPlanConsent, matchesHubApproval, outcomeAgreementProblem, outcomeId, outcomeInput, planOutcomeState, programKey, programRecordPath, prospectiveWorkspaceWriters, readProgram, receiverCurrent, singleWriterDigest, workspaceWriterDigest, type HubGoalRequest, type OutcomeExpectation, type ProgramRecord } from "../../../../../loki-ts/src/plan/record.ts";
import { safeGit, safeGitSpawn } from "../../../../../loki-ts/src/util/safe_git.ts";
import { workspaceOf } from "../../../../../loki-ts/src/plan/orders.ts";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { workspaceWriterHeadsDigest, type ProgramComposite } from "../../../../../loki-ts/src/util/composite_seal.ts";
import type { WriterTerminalAuthority, WriterTerminalPin } from "../../../../../loki-ts/src/ship/program_deploy.ts";
import { parseOnce } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { planText, programModelHash, type ProgramDeps } from "../../../../../loki-ts/src/plan/driver.ts";
import { agreementText, makeAgreement } from "../../../../../loki-ts/src/plan/agreement.ts";
import { actorLabel, HUB_SERVICE } from "../actor.ts";
import type { StartPlan } from "../spawn.ts";
import { isLoopbackHost } from "../auth.ts";
import { sameOrigin } from "./session_control.ts";
import { askedOf } from "../answers.ts";
import { dbOf } from "../../db/migrate.ts";
import { audit, recordAction, recordGoalOwnerAction } from "../audit.ts";
import { basename, dirname, join, resolve } from "node:path";
import { parseRemote, writeBatch } from "../../../../../loki-ts/src/util/repo_record.ts";
import { processStartTime } from "../../../../../loki-ts/src/util/run_pid.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { keepRequest, keepsItself, priorStart } from "../../../../../loki-ts/src/wide/local_deps.ts";
import { checkCaps } from "../../db/caps.ts";
import { ownerOrg, tenantOf } from "../../db/tenancy.ts";
import { currentActor } from "../actor.ts";
import { stoppedFor } from "../stopper.ts";
import { syncWork } from "../work_index.ts";
import { checkMany, childEnv, hubEnv, localIssueBatchPin, makeAppFolder, planMany, planStart, registryRepos, runCheck, spawnStart, START_BODY_MAX, spawnWatched, startAnswer, StartRequests, runFlags, type RunOpts, type LocalIssueBatchPin } from "../spawn.ts";
import { accessOf, addRepo, cloneGh, defaultGh, issueKey, liveLease, openLokiPrs, rememberRepo, repoPathsByName, resolveRepo, startFolder, makeRemote, originHasBranch, runFolderOf, webUrl } from "../repos.ts";
import { isAgentActor } from "../agent_actor.ts";
import { readOriginUrl } from "../../../../../loki-ts/src/util/engine_origin.ts";
import { ghHost } from "../../../../../loki-ts/src/util/code_host.ts";
import type { RouteCtx } from "./index.ts";
import { displayedGoalPlan, goalFolder, goalOutcomeView, retainedGoalDecision } from "./programs.ts";
import { acceptedGoalStart, acceptedLeasedGoal, closeGoalPlanning, continueLocalGoal, enqueueHubBrief, goalAssignmentProgress, goalCheckoutPin, goalRecoveryInbox, offerLocalItem, restoreRoundWait, reopenWorkerOutput, hasStartReceipts, hubStart, hubStartIssues, issueBatchScope, keepIssueStartIntent, keepStartReceipt, liveGoalAssignment, localFeedbackProof, localGoalClaimCurrent, localGoalOfferMatches, localGoalStatus, normRepo, queueSettings, reserveStartReceipt, retainedOwnerGoal, savedReceiver, savedWriters, settleGoal, terminalReceiverResult, terminalWriterResult, type GoalAssignment, type QueueResult } from "./queue.ts";

const ISSUE_TARGET = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;

// A worker that already holds a lease can hand its references to exactly one
// local owner start. HTTP parameters alone never create this association.
export type GoalWorker = {
  bin: string; checkout: string; goal: string; provider: string; env: NodeJS.ProcessEnv;
  signal: AbortSignal; inject?: Partial<ProgramDeps>;
};
export type WorkerOutput = { assignment_sha256: string; watch_id: string; claim_sha256: string; plan_revision: string;
  hub_plan_sha256: string; integrated_head: string; composite_sha256: string; receiver_sha256?: string;
  workspace_sha256?: string; heads_sha256?: string };
export type RetainedGoalRefs = { resume_watch: string; plan_revision: string; hub_plan_sha256: string };
export type AcceptedProgram = { watch: string; drive: () => Promise<number>; cancel: () => void; output: () => WorkerOutput | undefined };
type PairedCheckouts = { checkout_identity_sha256: string; receiver_checkout_identity_sha256: string; receiver_checkout_sha256: string };
type WriterCheckouts = { workspace_checkout_sha256: string };

// Separate physical identities from Git heads. A program may advance its own
// refs, but a replacement clone must never inherit an accepted assignment.
function writerCheckouts(checkout: string, env: NodeJS.ProcessEnv) {
  // Only discovers identities. The writer and read-only grants are disjoint.
  const paired = process.env.LOKI_HUB_GOAL_RECEIVER !== undefined;
  if (process.env.LOKI_HUB_GOALS !== "1" || paired === (process.env.LOKI_HUB_GOAL_WRITERS === "1")) return null;
  try {
    // A wider knowledge search root does not grant permission to write.
    const ws = workspaceOf(checkout, { ...env, LOKI_KNOWLEDGE_HOME: "0" }), host = ghHost(env);
    if (!ws || !host || ws.missing.length || ws.outside.length || !ws.repos.length ||
        (paired && ws.repos.length !== 1) || !ws.config.integration?.proof) return null;
    const members: { alias: string; host: string; repo: string }[] = [];
    const dirs = new Map<string, string>(), identities = new Set<string>(), pins: string[][] = [];
    const entries = [{ name: ".", dir: checkout, id: ws.home }, ...ws.repos];
    for (const { name: alias, dir, id: repo } of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (!repo || dirs.has(alias) || members.some(m => m.repo === repo) || !lstatSync(join(dir, ".git")).isDirectory()) return null;
      const pin = goalCheckoutPin(dir, repo, env);
      if (!pin || identities.has(pin.checkout_identity_sha256)) return null;
      identities.add(pin.checkout_identity_sha256);
      members.push({ alias, host, repo });
      dirs.set(alias, dir);
      pins.push([alias, host, repo, pin.checkout_sha256, pin.checkout_identity_sha256]);
    }
    const workspace_checkout_sha256 = createHash("sha256")
      .update(JSON.stringify(["loki.goal.writer-checkouts/1", ws.revision, pins])).digest("hex");
    return { workspace_checkout_sha256, members, dirs, revision: ws.revision };
  } catch { return null; }
}

/** The private checkout paths never leave the server. */
export function goalWorkspaceIdentity(checkout: string, env = process.env) {
  const current = writerCheckouts(checkout, env);
  return current && { workspace_checkout_sha256: current.workspace_checkout_sha256, members: current.members };
}

/** Only before accepting new work. During execution the approved heads advance. */
export function goalWorkspaceCheckoutPin(checkout: string, workspace_sha256: string, env = process.env) {
  const before = goalWorkspaceIdentity(checkout, env);
  if (!before) return null;
  const members = prospectiveWorkspaceWriters(checkout, env);
  if (!members || workspaceWriterDigest(members) !== workspace_sha256 ||
      !isDeepStrictEqual(before.members, members.map(({ alias, host, repo }) => ({ alias, host, repo }))) ||
      !isDeepStrictEqual(before, goalWorkspaceIdentity(checkout, env))) return null;
  return { workspace_checkout_sha256: before.workspace_checkout_sha256, members };
}

// The receiver is cloned separately from intake. Bind the two working checkouts at
// owner acceptance, then reopen those identities even if the worker has restarted.
function assignedCheckouts(sqlite: Database, a: GoalAssignment, checkout: string, env: NodeJS.ProcessEnv,
    mode: "offer" | "new" | "retained"): PairedCheckouts | WriterCheckouts | null {
  try {
    const homePin = goalCheckoutPin(checkout, a.repo, env);
    if (!homePin) return null;
    const rows = sqlite.query("select actor,kind,detail from actions where org_id=? and target=? and kind in ('goal.start','goal.resume') and result='ok' order by id limit 3")
      .all(a.org, a.item) as { actor: string; kind: string; detail: string }[];
    let pins: PairedCheckouts | WriterCheckouts;
    if (a.workspace_sha256) {
      if (a.receiver_sha256 !== undefined || process.env.LOKI_HUB_GOAL_RECEIVER !== undefined) return null;
      const grant = savedWriters(sqlite, a.item);
      if (!grant || grant.workspace_sha256 !== a.workspace_sha256) return null;
      const current = rows.length ? goalWorkspaceIdentity(checkout, env) : goalWorkspaceCheckoutPin(checkout, a.workspace_sha256, env);
      if (!current || current.members[0]?.repo !== a.repo || current.workspace_checkout_sha256 !== grant.workspace_checkout_sha256) return null;
      pins = { workspace_checkout_sha256: current.workspace_checkout_sha256 };
    } else {
      const grant = savedReceiver(sqlite, a.item);
      const queue = sqlite.query("select kind from queue_items where org_id=? and id=? and repo=?")
        .get(a.org, a.item, a.repo) as { kind: string } | null;
      if (queue?.kind === "goal") {
        if (!grant || grant.receiver_sha256 !== a.receiver_sha256 || savedWriters(sqlite, a.item) !== undefined ||
            !localGoalClaimCurrent(sqlite, a)) return null;
        const current = rows.length ? goalWorkspaceIdentity(checkout, env) : goalWorkspaceCheckoutPin(checkout, grant.workspace_sha256, env);
        if (current?.workspace_checkout_sha256 !== grant.workspace_checkout_sha256) return null;
      } else if (queue?.kind !== "start" || grant !== undefined || process.env.LOKI_ENTERPRISE_SIMULATION !== "1") return null;
      const ws = workspaceOf(checkout, grant ? { ...env, LOKI_KNOWLEDGE_HOME: "0" } : env), peer = ws?.repos[0];
      if (!a.receiver_sha256 || !peer?.id || ws?.home !== a.repo || !receiverCurrent(checkout, ws, a.receiver_sha256, env)) return null;
      const peerPin = goalCheckoutPin(peer.dir, peer.id, env);
      if (!peerPin || homePin.checkout_identity_sha256 === peerPin.checkout_identity_sha256) return null;
      pins = { checkout_identity_sha256: homePin.checkout_identity_sha256,
        receiver_checkout_identity_sha256: peerPin.checkout_identity_sha256, receiver_checkout_sha256: peerPin.checkout_sha256 };
    }
    const saved = retainedOwnerGoal(sqlite, a.invocation);
    if (!rows.length) return mode === "retained" || saved || claimedStart(sqlite, a, 0) ? null : pins;
    const request = saved?.goal_request;
    if (mode === "new" || !request?.assignment || !isDeepStrictEqual(saved?.goal_assignment, a) ||
        request.assignment.workspace_sha256 !== a.workspace_sha256 || request.assignment.receiver_sha256 !== a.receiver_sha256 ||
        request.checkout_sha256 !== homePin.checkout_sha256 || rows.length > 2) return null;
    for (const [index, row] of rows.entries()) {
      if (row.actor !== "owner" || row.kind !== (index === 0 ? "goal.start" : "goal.resume")) return null;
      const detail = parseOnce(row.detail, "workspace goal start") as Record<string, unknown>;
      if (detail.request_ref !== a.invocation || detail.assignment_sha256 !== request.assignment.assignment_sha256 ||
          detail.goal_sha256 !== a.goal_sha256 || detail.checkout_sha256 !== homePin.checkout_sha256 ||
          Object.entries(pins).some(([key, value]) => detail[key] !== value)) return null;
    }
    return pins;
  } catch { return null; }
}
/** Retained evidence only. This grants no lease or authority to dispatch. */
export function retainedGoalCheckoutPins(sqlite: Database, a: GoalAssignment, checkout: string, env = process.env): PairedCheckouts | null {
  const pins = assignedCheckouts(sqlite, a, checkout, env, "retained");
  return pins && "receiver_checkout_sha256" in pins ? pins : null;
}
export function retainedGoalCheckouts(sqlite: Database, a: GoalAssignment, checkout: string, env = process.env): boolean {
  return !!assignedCheckouts(sqlite, a, checkout, env, "retained");
}
function matchesWorker(sqlite: Database, details: GoalAssignment, worker: GoalWorker) {
  return localGoalOfferMatches(sqlite, details, { checkout: worker.checkout, goal: worker.goal, provider: worker.provider,
    model: worker.env.LOKI_MODEL_OVERRIDE ?? null });
}
type ApprovedGo = { approval_action: number; plan_revision: string; hub_plan_sha256: string };
type SavedStart = { id: number; ts: string; watch: string };
type AssignedStart = { previous?: SavedStart; consent?: ApprovedGo; checkouts?: PairedCheckouts | WriterCheckouts; details: GoalAssignment; agreement: OutcomeExpectation;
  worker: GoalWorker; plan?: string; work?: AcceptedProgram; consumed: boolean };
function sameCheckouts(sqlite: Database, assigned: AssignedStart, mode: "offer" | "new" | "retained") {
  const { worker, details, checkouts } = assigned;
  return (!details.receiver_sha256 && !details.workspace_sha256) || !!checkouts &&
    isDeepStrictEqual(checkouts, assignedCheckouts(sqlite, details, worker.checkout, worker.env, mode));
}
export type WorkerOffer = (details: GoalAssignment, agreement: OutcomeExpectation, worker: GoalWorker) =>
  ReturnType<typeof registerLeasedGoalWorker>;
const assignedStarts = new WeakMap<Database, Map<string, AssignedStart>>();

/** Local worker rendezvous. Registration grants no owner authority. Only a
 * separate, authenticated owner request can issue a handle. Keep credentials,
 * worker configuration and the handle out of the HTTP response. */
export function registerLeasedGoalWorker(sqlite: Database, details: GoalAssignment, agreement: OutcomeExpectation, worker: GoalWorker) {
  const live = liveGoalAssignment(sqlite, details), goal = programKey(worker.goal);
  const expected = outcomeInput(agreement, goal);
  if (!live || worker.signal.aborted || !expected || goal !== details.goal_sha256 || !matchesWorker(sqlite, details, worker) ||
      outcomeId(expected) !== details.expectation_sha256 || expected.owner !== details.requester ||
      expected.request_ref !== "req-" + details.invocation) return null;
  const key = live.assignment_sha256;
  const slots = assignedStarts.get(sqlite) ?? new Map<string, AssignedStart>();
  if (slots.has(key)) return null;
  const pending: AssignedStart = { details: { ...details }, agreement: structuredClone(expected),
    worker: { ...worker, env: childEnv(worker.env), inject: { ...worker.inject } }, consumed: false };
  if (details.receiver_sha256 || details.workspace_sha256) {
    const pins = assignedCheckouts(sqlite, details, worker.checkout, pending.worker.env, "offer");
    if (!pins) return null;
    pending.checkouts = pins;
  }
  assignedStarts.set(sqlite, slots);
  slots.set(key, pending);
  const close = () => {
    if (slots.get(key) !== pending) return;
    slots.delete(key);
    worker.signal.removeEventListener("abort", close);
    pending.work?.cancel();
  };
  worker.signal.addEventListener("abort", close, { once: true });
  return {
    assignment_sha256: key, close,
    take(watch: string) {
      if (slots.get(key) !== pending || !pending.work || pending.work.watch !== watch || worker.signal.aborted) return;
      const work = pending.work;
      pending.work = undefined;
      close();
      return work;
    },
  };
}

function writerSettings(rec: ProgramRecord, provider: unknown, model: unknown) {
  const settings = rec.constraints;
  return !!settings?.no_pr && !rec.remote && typeof provider === "string" && settings.provider === provider &&
    (model === null || typeof model === "string") &&
    settings.model_sha256 === programModelHash(model === null ? {} : { LOKI_MODEL_OVERRIDE: model });
}

/** Confirm the displayed provider and model against both the approved worker
 * claim and the program that will consume this decision. */
export function writerReviewCurrent(sqlite: Database, rec: ProgramRecord) {
  try {
    const request = rec.hub_request;
    if (!request?.assignment?.workspace_sha256 || !delegatedWritersMatch(rec) || rec.workspace_advances?.length) return false;
    const a = retainedOwnerGoal(sqlite, request.request_ref)?.goal_assignment;
    if (!a || a.workspace_sha256 !== request.assignment.workspace_sha256) return false;
    const phase = goalAssignmentProgress(sqlite, a.item)?.phase;
    if (phase !== "planning" && phase !== "approved") return false;
    const action = latestStart(sqlite, a);
    if (action?.kind !== "goal.start") return false;
    const accepted = parseOnce(action.detail, "writer start") as Record<string, unknown>;
    return writerSettings(rec, accepted.provider, accepted.model);
  } catch { return false; }
}

/** Only a normal leased goal can consume this authorization. The separate
 * synthetic pair has its own admission, approval and finish receipts. */
export function receiverReviewCurrent(sqlite: Database, rec: ProgramRecord) {
  try {
    const request = rec.hub_request, pin = request?.assignment?.receiver_sha256;
    if (!request || !pin || !delegatedWorkspaceMatches(rec) || rec.workspace_advances?.length) return false;
    const a = retainedOwnerGoal(sqlite, request.request_ref)?.goal_assignment;
    if (!a || a.receiver_sha256 !== pin || !acceptedLeasedGoal(sqlite, request, a)) return false;
    const grant = savedReceiver(sqlite, a.item), action = latestStart(sqlite, a);
    if (!grant || grant.receiver_sha256 !== pin || action?.kind !== "goal.start" || action.actor !== "owner" ||
        !isDeepStrictEqual(grant.members, rec.workspace_approval?.members)) return false;
    const accepted = parseOnce(action.detail, "receiver start") as Record<string, unknown>;
    return writerSettings(rec, accepted.provider, accepted.model);
  } catch { return false; }
}

function heldWorkerPlan(worker: Pick<GoalWorker, "checkout" | "goal" | "provider" | "env">,
    program = readGoalResume(worker.checkout, worker.goal)?.program) {
  try {
    if (!program) return null;
    const { rec, path } = program, { plan, frozen } = rec;
    if (rec.wanted !== "held" || !rec.hub_request?.assignment || !plan?.shown?.waits || plan.shown.until != null ||
        !frozen || frozenLinesHash(rec) !== frozen.sha256 || outcomeAgreementProblem(program) ||
        plan.sha256 !== createHash("sha256").update(JSON.stringify([plan.product, plan.technical])).digest("hex") ||
        !isDeepStrictEqual(parseOnce(retainedBytes(path, 16_777_216).toString("utf8"), "held goal"), rec) ||
        retainedBytes(path.replace(/\.json$/, ".plan.md"), 16_777_216).toString("utf8") !== planText(rec) + "\n")
      return null;
    const agreement = planOutcomeState(program);
    if (agreement.state === "invalid" || (agreement.state === "confirmed" &&
        agreement.outcome.id !== rec.hub_request.assignment.expectation_sha256)) return null;
    const { workspace_sha256, receiver_sha256 } = rec.hub_request.assignment;
    if ((workspace_sha256 || (receiver_sha256 && process.env.LOKI_HUB_GOAL_RECEIVER !== undefined)) &&
        (!(workspace_sha256 ? delegatedWritersMatch(rec) : delegatedWorkspaceMatches(rec)) ||
        !writerSettings(rec, worker.provider, worker.env.LOKI_MODEL_OVERRIDE ?? null) ||
        rec.workspace_advances?.length || !isDeepStrictEqual(captureWorkspaceApproval(worker.checkout, rec, worker.env), rec.workspace_approval)))
      return null;
    return rec;
  } catch { return null; }
}

// Compare the original clean checkout to the first waiting plan. A planning
// exit alone cannot establish that nothing advanced.
function planningHead(checkout: string) {
  try {
    const git = (...args: string[]) => safeGit(checkout, ["--no-replace-objects", "--no-optional-locks", ...args]).trim();
    const ref = git("symbolic-ref", "-q", "HEAD"), head = git("rev-parse", "--verify", "HEAD^{commit}");
    if (!ref.startsWith("refs/heads/") || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) ||
        git("status", "--porcelain", "--untracked-files=normal", "--", ".", ":(exclude).loki")) return;
    return { ref, head };
  } catch { return; }
}

export function planningCheckpoint(checkout: string, goal: string, request: HubGoalRequest, provider: string,
    model: string | null, env = childEnv()) {
  try {
    const opened = readGoalResume(checkout, goal);
    if (!opened || !request.assignment || (request.assignment.receiver_sha256 &&
        process.env.LOKI_HUB_GOAL_RECEIVER === undefined)) return;
    const rec = heldWorkerPlan({ checkout, goal, provider, env: { ...env, LOKI_MODEL_OVERRIDE: model ?? undefined } }, opened.program);
    if (!rec || !isDeepStrictEqual(rec.hub_request, request) || !writerSettings(rec, provider, model) ||
        rec.complete || rec.outcome_boundary !== undefined || rec.answers.length || rec.workspace_advances?.length ||
        rec.workspace_result || rec.publish || rec.label_on || rec.waves.length !== 1 ||
        rec.plan?.shown?.on !== "record" || rec.plan.shown.until !== null ||
        rec.asks?.findLast(q => q.kind === "plan")?.answered !== null ||
        planOutcomeState(opened.program).state !== "absent" ||
        existsSync(opened.program.path.replace(/\.json$/, ".composite"))) return;
    const parts = Object.values(rec.waves[0]!.parts);
    if (!parts.length || parts.some(p => p.state !== "planned" || p.attempt || p.run_id !== null || p.worktree !== null ||
        p.started_at !== null || p.result !== null || p.merge || p.branch || p.remote || p.signed_by)) return;
    const base = planningHead(checkout);
    if (!base || base.ref !== "refs/heads/" + rec.base_branch || rec.branch !== "loki/prog-" + opened.pin.program_id ||
        safeGit(checkout, ["--no-replace-objects", "rev-parse", "--verify", "refs/heads/" + rec.branch + "^{commit}"]).trim() !== base.head) return;
    const displayRequest = hubGoalRequest(request, checkout, goal);
    if (!displayRequest) return;
    const shown = displayedGoalPlan(opened.program.path, rec, planText(rec) + "\n", "absent", null, displayRequest, rec.workspace_approval);
    return { plan_revision: shown.revision, record_sha256: opened.pin.revision, base };
  } catch { return; }
}

/** A Go is written for the round after the waves on record, so one given for an earlier round never counts here. */
const goAnswered = (rec: ProgramRecord) => rec.answers.some(a => a.hub_plan_sha256 !== undefined && a.wave === rec.waves.length + 1);

/** A later round of an assigned goal is waiting for its Go. Everything is read from saved rows and the held record, so
 *  the drive that just returned and a Hub that restarted before writing this decide it the same way. Anything inexact
 *  writes nothing and the assignment stays at reconcile. So does a goal pinned to a receiver or a writer set, since
 *  the plan review accepts their Go for the first start only. */
export function recordRoundWait(sqlite: Database, a: GoalAssignment,
    worker: Pick<GoalWorker, "checkout" | "goal" | "provider" | "env">): void {
  if (a.receiver_sha256 || a.workspace_sha256) return;
  try {
    sqlite.transaction(() => {
      const resumed = latestStart(sqlite, a), request = retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
      if (resumed?.kind !== "goal.resume" || resumed.actor !== "owner" || !request?.assignment ||
          !claimedStart(sqlite, a, resumed.id) || !acceptedLeasedGoal(sqlite, request, a)) return;
      if (sqlite.query(`select 1 from actions where org_id=? and ((target=? and (kind='goal.output' or (kind='goal.plan_wait' and id>?))) or
          (target=? and kind='goal.plan' and id>?))`).get(a.org, a.item, resumed.id, "program-" + a.goal_sha256.slice(0, 16), resumed.id)) return;
      const row = sqlite.query("select lease_owner,lease_expires_at from queue_items where org_id=? and id=? and state='leased' and lease_epoch=?")
        .get(a.org, a.item, a.lease_epoch) as { lease_owner: string | null; lease_expires_at: string | null } | null;
      if (!row?.lease_owner || !row.lease_expires_at || !(Date.parse(row.lease_expires_at) > Date.now())) return;
      const opened = readGoalResume(worker.checkout, worker.goal), rec = opened && heldWorkerPlan(worker, opened.program);
      if (!opened || !rec || !isDeepStrictEqual(rec.hub_request, request) || goAnswered(rec) ||
          rec.asks?.findLast(q => q.kind === "plan")?.answered !== null) return;
      // The Go this resume consumed is the latest one, its round has been planned past, and nothing of the new round ran.
      const used = JSON.parse(resumed.detail) as { watch_id?: unknown; plan_revision?: unknown; hub_plan_sha256?: unknown };
      const go = rec.answers.findLast(x => x.hub_plan_sha256 !== undefined);
      if (!go?.wave || go.hub_plan_sha256 !== used.hub_plan_sha256 || go.plan_revision !== used.plan_revision || rec.waves.length < go.wave ||
          Object.values(rec.waves.at(-1)!.parts).some(p => p.state !== "planned" || p.attempt || p.run_id !== null || p.started_at !== null || p.result !== null)) return;
      recordAction(sqlite, { org: a.org, actor: `service:${row.lease_owner}@${a.org}`, kind: "goal.plan_wait", target: a.item, result: "held",
        detail: JSON.stringify({ assignment_sha256: request.assignment.assignment_sha256, accepted_action: resumed.id,
          watch_id: used.watch_id, round: rec.waves.length, record_sha256: opened.pin.revision }) });
    }).immediate();
  } catch { /* no exact evidence: the assignment stays at reconcile */ }
}

function approvedGo(sqlite: Database, request: HubGoalRequest, worker: GoalWorker): ApprovedGo | null {
  const rec = heldWorkerPlan(worker), outcome = request.assignment?.expectation_sha256;
  if (!rec || rec.wanted !== "held" || rec.complete || !outcome || !isDeepStrictEqual(rec.hub_request, request) ||
      hubPlanConsent(rec, outcome) !== "recorded") return null;
  if (request.assignment?.receiver_sha256) {
    const a = retainedOwnerGoal(sqlite, request.request_ref)?.goal_assignment;
    if (!a) return null;
    const grant = savedReceiver(sqlite, a.item);
    if (grant === null || (grant && (grant.receiver_sha256 !== request.assignment.receiver_sha256 ||
        !isDeepStrictEqual(grant.members, rec.workspace_approval?.members)))) return null;
  }
  const go = rec.answers.findLast(a => a.hub_plan_sha256 !== undefined);
  if (!go?.plan_revision || !go.hub_plan_sha256 || go.wave !== rec.waves.length + 1) return null;
  const id = retainedGoalDecision(sqlite, request, go.plan_revision, outcome);
  return id ? { approval_action: id, plan_revision: go.plan_revision, hub_plan_sha256: go.hub_plan_sha256 } : null;
}
function leasedStartDetail(assigned: AssignedStart, goal: HubGoalRequest, watch: string) {
  return JSON.stringify({ assignment_sha256: goal.assignment!.assignment_sha256, request_ref: goal.request_ref,
    goal_sha256: goal.goal_sha256, checkout_sha256: goal.checkout_sha256, watch_id: watch, provider: assigned.worker.provider,
    model: assigned.worker.env.LOKI_MODEL_OVERRIDE ?? null, ...assigned.checkouts, ...assigned.consent });
}
function latestStart(sqlite: Database, a: GoalAssignment) {
  return sqlite.query("select id,ts,actor,kind,detail from actions where org_id=? and target=? and kind in ('goal.start','goal.resume') and result='ok' order by id desc limit 1")
    .get(a.org, a.item) as { id: number; ts: string; actor: string; kind: string; detail: string } | null;
}
function claimedStart(sqlite: Database, a: GoalAssignment, action: number) {
  return !!sqlite.query("select id from actions where org_id=? and target=? and kind='goal.drive' and id>? limit 1").get(a.org, a.item, action);
}
// Retry an undelivered acceptance only before the first drive. A claimed
// start with missing output is uncertain and must never run a second time.
function undrivenStart(sqlite: Database, assigned: AssignedStart): SavedStart | undefined {
  const { details, worker } = assigned, saved = latestStart(sqlite, details);
  if (!saved || saved.actor !== "owner" || claimedStart(sqlite, details, saved.id)) return;
  if (assigned.consent ? saved.kind !== "goal.resume" || saved.id <= assigned.consent.approval_action
      : saved.kind !== "goal.start" || existsSync(programRecordPath(worker.checkout, worker.goal))) return;
  const goal = { request_ref: details.invocation, owner: "owner" as const, goal_sha256: details.goal_sha256,
    checkout_sha256: createHash("sha256").update(realpathSync(worker.checkout)).digest("hex"),
    assignment: liveGoalAssignment(sqlite, details) };
  if (assigned.consent && !isDeepStrictEqual(approvedGo(sqlite, goal, worker), assigned.consent)) return;
  const watch = JSON.parse(saved.detail)?.watch_id;
  if (!goal.assignment || !acceptedLeasedGoal(sqlite, goal, details) || typeof watch !== "string" ||
      !/^rq-[0-9]{14}-[a-f0-9]{8}$/.test(watch) || saved.detail !== leasedStartDetail(assigned, goal, watch)) return;
  return { id: saved.id, ts: saved.ts, watch };
}

function retainedBytes(file: string, max: number) {
  const stat = lstatSync(file);
  if (!stat.isFile() || realpathSync(file) !== file || stat.size < 1 || stat.size > max)
    throw new Error("Goal evidence unavailable");
  return readFileSync(file);
}

// A worker signs the file digest. Delivery uses the canonical statement
// inside those exact bytes. A requester's read must establish the same link.
export function retainedCompositeDigest(checkout: string, program: string, expected: string): string | undefined {
  if (!/^[a-f0-9]{16}$/.test(program)) return undefined;
  const file = retainedBytes(join(checkout, ".loki", "milestones", program + ".composite", "composite.json"), 8_000_000);
  if (createHash("sha256").update(file).digest("hex") !== expected) return undefined;
  const value = (parseOnce(file.toString("utf8"), "goal statement") as Record<string, unknown>).composite_sha256;
  if (typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) return value;
  return undefined;
}

// Match steps by alias. Dependency order in the seal can differ from approval
// order. Only the latter defines the digest of the complete final head set.
function writerHeads(checkout: string, rec: ProgramRecord, composite: ProgramComposite, scope: string) {
  const approved = rec.workspace_approval, current = writerCheckouts(checkout, process.env);
  const digest = workspaceWriterHeadsDigest(scope, approved, composite.workspace, composite.steps);
  if (!digest || !approved || !current || current.revision !== approved.revision || !delegatedWritersMatch(rec) ||
      !isDeepStrictEqual(current.members, approved.members.map(({ alias, host, repo }) => ({ alias, host, repo })))) return null;
  for (const member of approved.members) {
    const { alias, base_ref, base_sha } = member, dir = current.dirs.get(alias);
    const state = alias === "." ? rec : rec.repos?.[alias], step = composite.steps.find(s => s.name === alias);
    if (!state || !step || !dir || (alias !== "." && realpathSync(rec.repos![alias]!.path) !== dir) ||
        state.branch !== rec.branch || step.branch !== state.branch || step.base !== state.base_branch ||
        step.label !== "VERIFIED" || state.label_on?.tree !== step.head || state.label_on.base !== base_sha ||
        rec.workspace_heads?.[alias] !== step.head || step.head === base_sha) return null;
    const tip = (ref: string) => safeGit(dir, ["--no-replace-objects", "rev-parse", "--verify", "-q", ref + "^{commit}"]).trim();
    if (tip("refs/heads/" + step.branch) !== step.head || tip(base_ref) !== base_sha ||
        safeGitSpawn(dir, ["--no-replace-objects", "merge-base", "--is-ancestor", base_sha, step.head]).status !== 0) return null;
  }
  return digest;
}

// No provider, signer or execution handle. Reopen the same owner decision, agreement,
// program branch, original target and the receipt bytes committed by the statement.
function goalOutputSnapshot(sqlite: Database, checkout: string, details: GoalAssignment, goal: string,
    request: HubGoalRequest, refs: RetainedGoalRefs, env = process.env) {
  const binding = request.assignment, saved = retainedOwnerGoal(sqlite, details.invocation);
  if (!binding || !isDeepStrictEqual(saved?.goal_assignment, details) ||
      !isDeepStrictEqual(saved?.goal_request, request) || !hubGoalRequest(request, checkout, goal) ||
      !/^rq-[0-9]{14}-[a-f0-9]{8}$/.test(refs.resume_watch)) return null;
  const approval = retainedGoalDecision(sqlite, request, refs.plan_revision, details.expectation_sha256);
  const latest = latestStart(sqlite, details);
  if (!approval || !latest || latest.id <= approval || latest.actor !== "owner" || latest.kind !== "goal.resume") return null;
  const accepted = parseOnce(latest.detail, "goal resume") as Record<string, unknown>;
  if (accepted.approval_action !== approval || accepted.request_ref !== details.invocation ||
      accepted.assignment_sha256 !== binding.assignment_sha256 || accepted.checkout_sha256 !== request.checkout_sha256 ||
      accepted.goal_sha256 !== details.goal_sha256 || accepted.watch_id !== refs.resume_watch ||
      accepted.plan_revision !== refs.plan_revision || accepted.hub_plan_sha256 !== refs.hub_plan_sha256) return null;
  const path = programRecordPath(checkout, goal), id = details.goal_sha256.slice(0, 16);
  const raw = retainedBytes(path, 16_777_216);
  const program = readProgram(checkout, goal);
  if (!program?.rec.complete || !isDeepStrictEqual(parseOnce(raw.toString("utf8"), "goal record"), program.rec) ||
      !isDeepStrictEqual(program.rec.hub_request, request) || outcomeAgreementProblem(program)) return null;
  const dir = path.replace(/\.json$/, ".composite"), file = join(dir, "composite.json");
  const source = retainedBytes(file, 8_000_000);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(source);
  const composite = parseOnce(text, "goal output") as ProgramComposite;
  const rec = program.rec, writers = details.workspace_sha256;
  const step = composite.steps?.find(s => s.name === ".");
  if (!matchesHubApproval(rec, composite) || composite.verdict !== "VERIFIED" || composite.run_id !== "prog-" + id ||
      binding.workspace_sha256 !== writers || binding.receiver_sha256 !== details.receiver_sha256 ||
      (writers || details.receiver_sha256 ? !retainedGoalCheckouts(sqlite, details, checkout, env) ||
        (!writers && !delegatedWorkspaceMatches(rec)) ||
        !composite.workspace || !isDeepStrictEqual(composite.workspace, rec.workspace_result) :
        !!composite.workspace || !!rec.workspace) ||
      composite.goal_context?.approved_revision !== refs.plan_revision ||
      composite.goal_context.hub_plan_sha256 !== refs.hub_plan_sha256 ||
      composite.expectation_sha256 !== details.expectation_sha256 || (!writers && composite.steps.length !== 1) ||
      !step || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(step.head) || step.head !== rec.label_on?.tree ||
      step.branch !== "loki/prog-" + id || step.branch !== rec.branch || !step.base || step.base !== rec.base_branch ||
      step.origin?.toLowerCase() !== details.repo || !step.proofs.length) return null;
  let multi: Pick<WorkerOutput, "workspace_sha256" | "heads_sha256"> | undefined;
  if (writers) {
    if (!writerSettings(rec, accepted.provider, accepted.model)) return null;
    const heads_sha256 = writerHeads(checkout, rec, composite, writers);
    if (!heads_sha256) return null;
    multi = { workspace_sha256: writers, heads_sha256 };
  } else {
    const tip = (branch: string) => safeGit(checkout, ["--no-replace-objects", "rev-parse", "--verify", "-q",
      "refs/heads/" + branch + "^{commit}"]).trim();
    if (step.head.length !== 40 || tip(step.branch) !== step.head || tip(step.base) !== rec.label_on?.base) return null;
    if (details.receiver_sha256) {
      const grant = savedReceiver(sqlite, details.item);
      if (grant === null) return null;
      if (grant) {
        const workspace = composite.workspace, [home, peer] = grant.members;
        const live = captureWorkspaceApproval(checkout, rec, { ...env, LOKI_KNOWLEDGE_HOME: "0" });
        if (!home || !peer || !workspace || !writerSettings(rec, accepted.provider, accepted.model) ||
            !isDeepStrictEqual(rec.workspace_approval?.members, grant.members) ||
            !isDeepStrictEqual(live?.members, [{ ...home, start_sha: step.head }, peer]) ||
            rec.workspace_heads?.[home.alias] !== step.head || rec.workspace_heads?.[peer.alias] !== peer.start_sha ||
            !isDeepStrictEqual(composite.goal_context.workspace_approval, rec.workspace_approval) ||
            workspace.revision !== rec.workspace_approval?.revision || workspace.pull_requests !== false ||
            !isDeepStrictEqual(workspace.proof?.essential, [home.repo]) || workspace.members.length !== 2 ||
            workspace.members[0]?.id !== home.repo || workspace.members[0]?.head !== step.head ||
            workspace.members[0]?.base !== home.base_sha || workspace.members[1]?.id !== peer.repo ||
            workspace.members[1]?.head !== peer.start_sha || workspace.members[1]?.base !== peer.base_sha ||
            step.label !== "VERIFIED" || home.base_sha !== rec.label_on?.base || step.head === home.base_sha ||
            safeGitSpawn(checkout, ["--no-replace-objects", "merge-base", "--is-ancestor", home.base_sha, step.head]).status !== 0)
          return null;
      }
    }
  }
  const used = new Set<string>();
  for (const proof of composite.steps.flatMap(s => s.proofs)) {
    if ((writers && used.has(proof.receipt)) || !/^receipts\/[a-zA-Z0-9_.-]+\.json$/.test(proof.receipt) ||
        createHash("sha256").update(retainedBytes(join(dir, proof.receipt), 16_777_216)).digest("hex") !== proof.receipt_sha256)
      return null;
    used.add(proof.receipt);
  }
  const output: WorkerOutput = { assignment_sha256: binding.assignment_sha256, watch_id: refs.resume_watch,
    claim_sha256: details.worker_claim_sha256, plan_revision: refs.plan_revision, hub_plan_sha256: refs.hub_plan_sha256,
    integrated_head: step.head, composite_sha256: createHash("sha256").update(source).digest("hex"),
    ...(details.receiver_sha256 ? { receiver_sha256: details.receiver_sha256 } : {}), ...multi };
  return { file, text, record: createHash("sha256").update(raw).digest("hex"), output };
}

/** Reopen the offline pair from the Hub's original checkout. Only fixed sibling
 * files and local Git refs are read. Never run the archived worker or its policy. */
export async function retainedPairedOutput(sqlite: Database, checkout: string, a: GoalAssignment, refs: RetainedGoalRefs,
    pin: { result: string; admission_sha256: string; output_sha256: string; program_sha256: string }, trust: string) {
  const request = retainedOwnerGoal(sqlite, a.invocation)?.goal_request, env = { GH_HOST: "github.enterprise.test" };
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || !a.receiver_sha256 || a.workspace_sha256 ||
      !request?.assignment || !retainedGoalCheckouts(sqlite, a, checkout, env)) return;
  const dir = dirname(checkout), peer = join(dir, "receiver-checkout"), bare = join(dir, "forge/remote.git");
  const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
  const bytes = (name: string, digest: unknown, cap = 512 * 1024) => {
    const path = join(dir, name), raw = retainedBytes(path, cap);
    if (lstatSync(path).nlink !== 1 || hash(raw) !== digest) throw new Error("Paired evidence changed.");
    return raw;
  };
  const json = (raw: Buffer) => parseOnce(raw.toString("utf8"), "paired evidence") as Record<string, unknown>;
  const result = parseOnce(pin.result, "paired result") as Record<string, unknown>;
  const admission = json(bytes("admission.json", pin.admission_sha256)), goal = admission.goal;
  const report = json(bytes("merge-report.json", result.merge_sha256));
  const run = report.program as Record<string, unknown>, receiver = report.receiver as Record<string, unknown>;
  const artifact = report.artifact as Record<string, unknown>;
  if (typeof goal !== "string" || programKey(goal) !== a.goal_sha256 || admission.queue_item_id !== a.item ||
      report.schema !== "loki.enterprise-merge/1" || report.scope !== "private_local_git_rehearsal" ||
      report.host !== env.GH_HOST || report.repo !== a.repo || report.intake_queue_item !== a.item ||
      report.trace_id !== a.trace_id || report.request_sha256 !== a.request_sha256 ||
      report.admission_sha256 !== pin.admission_sha256 || report.worker_claim_sha256 !== a.worker_claim_sha256 ||
      report.program_sha256 !== pin.program_sha256 || hash(JSON.stringify(run)) !== pin.program_sha256 ||
      run.signer_sha256 !== trust || run.goal_sha256 !== a.goal_sha256 || run.expectation_sha256 !== a.expectation_sha256 ||
      run.worker_claim_sha256 !== a.worker_claim_sha256 || run.item_id !== a.item || run.repo !== a.repo ||
      run.receiver_sha256 !== a.receiver_sha256 || receiver.receiver_sha256 !== a.receiver_sha256 ||
      artifact.commit !== result.merge_commit || artifact.archive_sha256 !== result.artifact_sha256 ||
      report.merge_commit !== result.merge_commit || report.merge_tree !== artifact.tree) return;
  const snapshot = () => goalOutputSnapshot(sqlite, checkout, a, goal, request, refs, env);
  const opened = snapshot();
  if (!opened || hash(JSON.stringify(opened.output)) !== pin.output_sha256 ||
      opened.output.composite_sha256 !== run.composite_sha256 || opened.output.integrated_head !== run.integrated_head) return;
  const composite = parseOnce(opened.text, "paired program") as ProgramComposite;
  const proofs = composite.steps[0]?.proofs, members = report.members;
  const child = json(bytes("program-receipt.json", run.receipt_sha256, 4 * 1024 * 1024));
  if (proofs?.length !== 1 || proofs[0]?.receipt !== "receipts/policy.json" || proofs[0].receipt_sha256 !== run.receipt_sha256 ||
      child.run_id !== run.run_id || child.base_sha !== run.base || child.head_sha !== run.head || child.tree !== run.tree ||
      !Array.isArray(members) || members.length !== 2 || members[0] !== run.head ||
      !isDeepStrictEqual(report.ordered_heads, [{ repo: a.repo, head: result.merge_commit }, { repo: receiver.repo, head: receiver.head }])) return;
  const git = (cwd: string, ...args: string[]) => {
    const r = safeGitSpawn(cwd, ["--no-replace-objects", "--no-optional-locks", ...args], {
      env: { PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1" },
      timeout: 3000, maxBuffer: 512 * 1024,
    });
    if (r.status !== 0 || r.error) throw new Error("Paired Git evidence unavailable.");
    return r.stdout;
  };
  const { signedRecordProblem } = await import("../../../../../loki-ts/src/util/receipt_signer.ts");
  const current = () => {
    if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || !isDeepStrictEqual(snapshot(), opened) ||
        realpathSync(bare) !== bare || realpathSync(peer) !== peer ||
        workspaceOf(checkout, env)?.repos[0]?.dir !== peer) return false;
    bytes("admission.json", pin.admission_sha256);
    bytes("merge-report.json", result.merge_sha256);
    bytes("program.pub", trust, 4096);
    bytes("events.jsonl", run.events_sha256, 64 * 1024 * 1024);
    bytes("program-proof.sh", run.proof_sha256, 1024 * 1024);
    bytes("program-plan.json", run.plan_record_sha256);
    bytes("program-outcome.json", run.outcome_sha256, 4096);
    bytes("program-composite/composite.json", run.composite_sha256);
    bytes("program-composite/receipts/policy.json", run.receipt_sha256, 4 * 1024 * 1024);
    bytes("program-receipt.json", run.receipt_sha256, 4 * 1024 * 1024);
    const queueKey = createPublicKey(bytes("journal/queue.pub", report.queue_signer_sha256, 4096));
    const queue = bytes("journal/ship.jsonl", report.queue_journal_sha256).toString("utf8");
    const proof = bytes("group-proof.json", report.group_receipt_sha256);
    const head = "refs/heads/rehearsal/main", refs = "refs/loki/rehearsal/";
    const tips = git(bare, "rev-parse", "--verify", head).toString().trim();
    const { object: approvalObject, ...approval } = report.approval as Record<string, unknown>;
    if (tips !== artifact.commit || git(bare, "rev-parse", head + "^{tree}", refs + "merged", refs + "combined",
        refs + "member-1", refs + "member-2", refs + "program", refs + "program^{tree}",
        refs + "entry", refs + "approval", refs + "proof").toString().trim() !==
          [artifact.tree, tips, tips, ...members, run.integrated_head, run.tree, report.queue_entry,
            approvalObject, report.proof_object].join("\n")) return false;
    // A ref can survive deletion of its loose object. Reopen the actual
    // immutable blobs before trusting a separate report or a queue journal.
    const request = { repo: a.repo, change: a.change, base: "rehearsal/main", head: tips, request: report.queue_request };
    const entry = { request, base: report.base, group: tips, members,
      group_receipt_sha256: report.group_receipt_sha256, paired_sha256: report.paired_sha256 };
    const canonicalBlob = (ref: string, value: unknown) =>
      git(bare, "cat-file", "blob", refs + ref).equals(Buffer.from(JSON.stringify(value) + "\n"));
    if (!canonicalBlob("entry", entry) || !canonicalBlob("approval", approval) ||
        !git(bare, "cat-file", "blob", refs + "proof").equals(proof) ||
        approval.action !== "advance_verified_local_group" || approval.actor !== "fixture-merge-owner" ||
        approval.host !== report.host || approval.repo !== a.repo || approval.base !== report.base ||
        approval.head !== tips || approval.entry !== report.queue_entry ||
        approval.group_receipt_sha256 !== report.group_receipt_sha256 || approval.program_sha256 !== pin.program_sha256 ||
        approval.request_sha256 !== a.request_sha256 || approval.admission_sha256 !== pin.admission_sha256 ||
        approval.worker_claim_sha256 !== a.worker_claim_sha256 || approval.paired_sha256 !== report.paired_sha256 ||
        !isDeepStrictEqual(approval.members, members) || !isDeepStrictEqual(approval.receiver, receiver) ||
        !isDeepStrictEqual(approval.ordered_heads, report.ordered_heads)) return false;
    const enqueued = { ...request, entry: report.queue_entry, group: tips };
    const expected = [request, enqueued, { ...enqueued, final: tips }];
    const lines = queue.endsWith("\n") ? queue.slice(0, -1).split("\n") : [];
    if (queueKey.asymmetricKeyType !== "ed25519" || lines.length !== expected.length ||
        lines.some((line, index) => {
          const row = parseOnce(line, "paired queue record") as Record<string, unknown>;
          const data = row.data as Record<string, unknown> | undefined;
          return signedRecordProblem(row, "paired queue record", queueKey) || row.kind !== "deliver" ||
            row.commit !== tips || data?.act !== "queue_request" || data.repo !== a.repo || data.change !== a.change ||
            !isDeepStrictEqual(data.queue, expected[index]);
        })) return false;
    return git(bare, "archive", "--format=tar", head).equals(bytes("merged-order-policy.tar", result.artifact_sha256)) &&
      git(bare, "show", head + ":customer/order-policy.mjs").equals(bytes("merged-order-policy.mjs", artifact.policy_sha256)) &&
      git(peer, "rev-parse", "HEAD", "HEAD^{tree}").toString().trim() === [receiver.head, receiver.tree].join("\n") &&
      git(peer, "archive", "--format=tar", "HEAD").equals(bytes("receiver-contract.tar", receiver.archive_sha256));
  };
  const pubkey = createPublicKey(bytes("program.pub", trust, 4096));
  if (pubkey.asymmetricKeyType !== "ed25519" || !current()) return;
  const { verifyReceipt } = await import("../../../../../loki-ts/src/engine10/verify_cmd.ts");
  const signed = await verifyReceipt(opened.file, { pubkey, read: () => opened.text });
  const worker = await verifyReceipt(join(dir, "program-receipt.json"), { pubkey, readQueue: true,
    read: () => bytes("program-receipt.json", run.receipt_sha256, 4 * 1024 * 1024).toString("utf8") });
  if (signed.verdict !== "VERIFIED" || signed.programOutcome !== "VERIFIED" || worker.verdict !== "VERIFIED" ||
      worker.inFlight || worker.queueLog !== run.events_sha256 || worker.queue?.item !== a.item ||
      worker.queue.trace !== a.trace_id || worker.queue.repo !== env.GH_HOST + "/" + a.repo ||
      worker.queue.work !== "program-" + a.goal_sha256.slice(0, 16)) return;
  return current;
}

/** Evidence only. The caller checks scope, physical lease and state in its final transaction. */
export async function inspectRetainedGoalOutput(sqlite: Database, checkout: string, details: GoalAssignment, goal: string,
    request: HubGoalRequest, refs: RetainedGoalRefs, verify?: ProgramDeps["verifyReceipt"]): Promise<WorkerOutput | null> {
  try {
    const before = goalOutputSnapshot(sqlite, checkout, details, goal, request, refs);
    if (!before) return null;
    const checked = verify ? await verify(before.file) :
      await (await import("../../../../../loki-ts/src/engine10/verify_cmd.ts")).verifyReceipt(before.file, {
        read: path => {
          if (path !== before.file) throw new Error("Unexpected goal receipt path");
          return before.text;
        },
      });
    return checked.verdict === "VERIFIED" && "programOutcome" in checked && checked.programOutcome === "VERIFIED" &&
      isDeepStrictEqual(before, goalOutputSnapshot(sqlite, checkout, details, goal, request, refs)) ? before.output : null;
  } catch { return null; }
}

/** Compare only against a result returned by inspectRetainedGoalOutput before entering the write transaction. */
export function retainedGoalOutputCurrent(sqlite: Database, checkout: string, details: GoalAssignment, goal: string,
    request: HubGoalRequest, refs: RetainedGoalRefs, verified: WorkerOutput): boolean {
  try {
    return !!verified && isDeepStrictEqual(verified, goalOutputSnapshot(sqlite, checkout, details, goal, request, refs)?.output);
  } catch { return false; }
}

/** A local receiver readback can only corroborate the output already
 * recorded by the verifier. It cannot mint an output or authorize a write. */
export function retainedReceiverBytesMatch(sqlite: Database, checkout: string, details: GoalAssignment, goal: string,
    request: HubGoalRequest, refs: { resume_watch?: string; plan_revision?: string; hub_plan_sha256?: string }, result: string) {
  try {
    const { resume_watch, plan_revision, hub_plan_sha256 } = refs;
    if (!details.receiver_sha256 || !resume_watch || !plan_revision || !hub_plan_sha256 ||
        savedReceiver(sqlite, details.item)?.receiver_sha256 !== details.receiver_sha256) return false;
    const current = goalOutputSnapshot(sqlite, checkout, details, goal, request, { resume_watch, plan_revision, hub_plan_sha256 });
    return !!current && JSON.stringify(current.output) === result;
  } catch { return false; }
}

/** The owner may review a completed local writer assignment. Recheck its
 * original grants and exact terminal evidence at every later boundary.
 * No lease, credential or execution handle is recovered here. */
export async function retainedWriterAuthority(sqlite: Database, checkout: string, program: string) {
  if (currentActor()?.kind !== "owner" || !/^[a-f0-9]{16}$/.test(program) ||
      process.env.LOKI_HUB_GOALS !== "1" || process.env.LOKI_HUB_GOAL_WRITERS !== "1") return null;
  try {
    const path = join(checkout, ".loki", "milestones", program + ".json");
    const recordBytes = retainedBytes(path, 16_777_216);
    const rec = parseOnce(recordBytes.toString("utf8"), "writer record") as ProgramRecord;
    if (rec.complete !== true || typeof rec.goal !== "string" || rec.spec_sha256?.slice(0, 16) !== program) return null;
    const request = hubGoalRequest(rec.hub_request, checkout, rec.goal);
    if (!request?.assignment || request.assignment.receiver_sha256) return null;
    const multi = request.assignment.workspace_sha256 !== undefined;
    if (multi ? !delegatedWritersMatch(rec) :
        !!(rec.workspace || rec.workspace_approval || rec.workspace_result || rec.workspace_heads || rec.workspace_advances)) return null;
    const a = retainedOwnerGoal(sqlite, request.request_ref)?.goal_assignment;
    if (!a || a.requester !== request.assignment.owner || a.goal_sha256 !== rec.spec_sha256 ||
        a.workspace_sha256 !== request.assignment.workspace_sha256) return null;
    const result = terminalWriterResult(sqlite, checkout, a, request);
    if (!result) return null;
    const candidate = parseOnce(result, "terminal writer output") as WorkerOutput;
    const refs = { resume_watch: candidate.watch_id, plan_revision: candidate.plan_revision, hub_plan_sha256: candidate.hub_plan_sha256 };
    const output = await inspectRetainedGoalOutput(sqlite, checkout, a, rec.goal, request, refs);
    if (!output || output.receiver_sha256 || JSON.stringify(output) !== result) return null;
    const host = ghHost(), base = rec.label_on?.base;
    const single = !multi && host && base && rec.base_branch && !output.workspace_sha256 && !output.heads_sha256
      ? Object.freeze({ alias: ".", host, repo: a.repo, base_ref: "refs/heads/" + rec.base_branch,
          base_sha: base, start_sha: base, head: output.integrated_head }) : undefined;
    const single_sha256 = single && singleWriterDigest(single);
    const authorityScope = () => multi ||
      (!!single && single.host === ghHost() && !workspaceOf(checkout, { ...process.env, LOKI_KNOWLEDGE_HOME: "0" }));
    const pin: Readonly<WriterTerminalPin> | undefined = multi && output.workspace_sha256 && output.heads_sha256
      ? Object.freeze({ assignment_sha256: output.assignment_sha256, workspace_sha256: output.workspace_sha256,
          heads_sha256: output.heads_sha256, composite_sha256: output.composite_sha256 })
      : single_sha256 ? Object.freeze({ assignment_sha256: output.assignment_sha256,
          scope_kind: "single_repository" as const, single_sha256, composite_sha256: output.composite_sha256 }) : undefined;
    if (!pin || !authorityScope()) return null;
    const result_sha256 = createHash("sha256").update(result).digest("hex");
    const check: WriterTerminalAuthority = expected => {
      if (currentActor()?.kind !== "owner" || !isDeepStrictEqual(expected, pin)) return null;
      try {
        return sqlite.transaction(() =>
          authorityScope() && retainedBytes(path, 16_777_216).equals(recordBytes) &&
          terminalWriterResult(sqlite, checkout, a, request) === result &&
          retainedGoalOutputCurrent(sqlite, checkout, a, rec.goal, request, refs, output)
            ? { item_id: a.item, result_sha256 } : null)();
      } catch { return null; }
    };
    const canonical = retainedCompositeDigest(checkout, program, pin.composite_sha256);
    if (!canonical || !check(pin)) return null;
    return Object.freeze(Object.assign(check, { pin, canonical, single, org: a.org, item: a.item, repo: a.repo, result_sha256 }));
  } catch { return null; }
}

/** Only the primary can be deployed. The original receiver grant, checkout
 * and signed joint observation remain necessary at every delivery boundary. */
export async function retainedReceiverAuthority(sqlite: Database, checkout: string, program: string) {
  if (currentActor()?.kind !== "owner" || !/^[a-f0-9]{16}$/.test(program) ||
      process.env.LOKI_HUB_GOALS !== "1" || process.env.LOKI_HUB_GOAL_RECEIVER === undefined) return null;
  try {
    const path = join(checkout, ".loki", "milestones", program + ".json");
    const bytes = retainedBytes(path, 16_777_216);
    const rec = parseOnce(bytes.toString("utf8"), "paired goal") as ProgramRecord;
    if (rec.complete !== true || typeof rec.goal !== "string" || rec.spec_sha256?.slice(0, 16) !== program ||
        !delegatedWorkspaceMatches(rec)) return null;
    const request = hubGoalRequest(rec.hub_request, checkout, rec.goal);
    const primary = rec.workspace_approval?.members[0];
    if (!request?.assignment?.receiver_sha256 || request.assignment.workspace_sha256 !== undefined ||
        !primary || primary.alias !== "." || primary.host !== ghHost() || primary.base_sha !== rec.label_on?.base ||
        primary.base_ref !== "refs/heads/" + rec.base_branch) return null;
    const a = retainedOwnerGoal(sqlite, request.request_ref)?.goal_assignment;
    if (!a || a.repo !== primary.repo || a.requester !== request.assignment.owner ||
        a.goal_sha256 !== rec.spec_sha256 || a.receiver_sha256 !== request.assignment.receiver_sha256) return null;
    const terminal = terminalReceiverResult(sqlite, checkout, a, request);
    if (!terminal) return null;
    const { result } = terminal;
    const candidate = parseOnce(result, "terminal receiver output") as WorkerOutput;
    const refs = { resume_watch: candidate.watch_id, plan_revision: candidate.plan_revision, hub_plan_sha256: candidate.hub_plan_sha256 };
    const output = await inspectRetainedGoalOutput(sqlite, checkout, a, rec.goal, request, refs);
    if (!output || output.receiver_sha256 !== request.assignment.receiver_sha256 || JSON.stringify(output) !== result) return null;
    const single = Object.freeze({ ...primary, alias: "." as const, head: output.integrated_head });
    const single_sha256 = singleWriterDigest(single);
    if (!single_sha256) return null;
    const pin = Object.freeze({ scope_kind: "paired_receiver" as const, single_sha256, receiver_sha256: output.receiver_sha256,
      assignment_sha256: output.assignment_sha256, composite_sha256: output.composite_sha256 });
    const result_sha256 = createHash("sha256").update(result).digest("hex");
    const check: WriterTerminalAuthority = expected => {
      if (currentActor()?.kind !== "owner" || !isDeepStrictEqual(expected, pin)) return null;
      try {
        // Both terminal readers reopen the original signed output and all
        // participating checkouts. A local file alone cannot grant authority.
        return retainedBytes(path, 16_777_216).equals(bytes) &&
          isDeepStrictEqual(terminalReceiverResult(sqlite, checkout, a, request), terminal)
          ? { item_id: a.item, result_sha256 } : null;
      } catch { return null; }
    };
    const canonical = retainedCompositeDigest(checkout, program, pin.composite_sha256);
    if (!canonical || !check(pin)) return null;
    return Object.freeze(Object.assign(check, { pin, canonical, single, org: a.org, item: a.item, repo: a.repo, result_sha256 }));
  } catch { return null; }
}

/** Select the original assignment mode once. Never retry a denied receiver
 * as a single writer or infer the mode from caller-supplied scope. */
export async function retainedDeliveryAuthority(sqlite: Database, checkout: string, program: string) {
  if (currentActor()?.kind !== "owner" || !/^[a-f0-9]{16}$/.test(program)) return null;
  try {
    const path = join(checkout, ".loki", "milestones", program + ".json");
    const bytes = retainedBytes(path, 16_777_216);
    const rec = parseOnce(bytes.toString("utf8"), "delivery goal") as ProgramRecord;
    const assignment = rec.hub_request?.assignment;
    if (!assignment) return null;
    const open = assignment.receiver_sha256 === undefined ? retainedWriterAuthority : retainedReceiverAuthority;
    const authority = await open(sqlite, checkout, program);
    return authority && authority.pin.assignment_sha256 === assignment.assignment_sha256 &&
      retainedBytes(path, 16_777_216).equals(bytes) ? authority : null;
  } catch { return null; }
}

function acceptedProgram(sqlite: Database, assigned: AssignedStart, request: HubGoalRequest, watch: string,
    action: number, finish: (code: number) => void): AcceptedProgram {
  const { worker, details } = assigned, { checkout, goal, provider, env, signal, inject } = worker;
  const raw = JSON.stringify(request), detail = leasedStartDetail(assigned, request, watch);
  const current = (input: HubGoalRequest): boolean => {
    if (signal.aborted || !isDeepStrictEqual(input, request) || !hubGoalRequest(input, checkout, goal) ||
        !acceptedLeasedGoal(sqlite, input, details) || !matchesWorker(sqlite, details, worker) ||
        !sameCheckouts(sqlite, assigned, "retained")) return false;
    const latest = latestStart(sqlite, details);
    if (latest?.id !== action || latest.actor !== "owner" || latest.detail !== detail ||
        latest.kind !== (assigned.consent ? "goal.resume" : "goal.start")) return false;
    if (assigned.consent && (assigned.consent.approval_action >= action ||
        retainedGoalDecision(sqlite, input, assigned.consent.plan_revision, details.expectation_sha256) !== assigned.consent.approval_action)) return false;
    return !inject?.assignmentCurrent || inject.assignmentCurrent(structuredClone(input)) === true;
  };
  let output: WorkerOutput | undefined;
  const retainOutput = async (input: HubGoalRequest, ordinary: boolean): Promise<boolean> => {
    const consent = assigned.consent;
    if (!consent || !current(input)) return false;
    const refs = { resume_watch: watch, plan_revision: consent.plan_revision, hub_plan_sha256: consent.hub_plan_sha256 };
    const result = await inspectRetainedGoalOutput(sqlite, checkout, details, goal, request, refs, inject?.verifyReceipt);
    if (!result) return false;
    const stored = sqlite.transaction(() => {
      if (!current(input) || !retainedGoalOutputCurrent(sqlite, checkout, details, goal, request, refs, result) ||
          sqlite.query("select 1 from actions where org_id=? and target=? and kind='goal.output'")
          .get(details.org, details.item)) return false;
      const row = sqlite.query("select lease_owner,lease_expires_at,kind from queue_items where org_id=? and id=? and state='leased' and lease_epoch=?")
        .get(details.org, details.item, details.lease_epoch) as { lease_owner: string; lease_expires_at: string | null; kind: string } | null;
      // The checkout and signature reads can outlast the lease on either route.
      const at = new Date().toISOString();
      if (!row?.lease_owner || row.kind !== (ordinary ? "goal" : "start") ||
          !row.lease_expires_at || !(Date.parse(row.lease_expires_at) > Date.parse(at))) return false;
      recordAction(sqlite, { org: details.org, actor: `service:${row.lease_owner}@${details.org}`, kind: "goal.output", target: details.item,
        ts: at, result: "recorded", detail: JSON.stringify(result) });
      return true;
    }).immediate();
    if (stored) output = result;
    return stored;
  };
  let taken = false;
  const claim = () => {
    if (taken) return false;
    taken = true;
    signal.removeEventListener("abort", cancel);
    return true;
  };
  const cancel = () => { if (claim()) finish(2); };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  return { watch, cancel, output: () => output && { ...output }, async drive() {
    if (!claim()) return 2;
    let code = 2;
    try {
      const { startProgram } = await import("../../../../../loki-ts/src/plan/driver.ts");
      const claimed = sqlite.transaction(() => {
        if (!current(request) || claimedStart(sqlite, details, action)) return false;
        if (assigned.consent ? JSON.stringify(approvedGo(sqlite, request, worker)) !== JSON.stringify(assigned.consent)
            : existsSync(programRecordPath(checkout, goal)) || (details.workspace_sha256 &&
              !goalWorkspaceCheckoutPin(checkout, details.workspace_sha256, env))) return false;
        const row = sqlite.query("select lease_owner,kind from queue_items where org_id=? and id=? and state='leased' and lease_epoch=?")
          .get(details.org, details.item, details.lease_epoch) as { lease_owner: string; kind: string } | null;
        if (!row?.lease_owner) return false;
        if (row.kind === "goal" && details.receiver_sha256 && !assigned.consent) {
          const grant = savedReceiver(sqlite, details.item);
          if (!grant || goalWorkspaceCheckoutPin(checkout, grant.workspace_sha256, env)?.workspace_checkout_sha256 !==
              grant.workspace_checkout_sha256) return false;
        }
        recordAction(sqlite, { org: details.org, actor: `service:${row.lease_owner}@${details.org}`, kind: "goal.drive", target: details.item, result: "ok",
          detail: JSON.stringify({ accepted_action: action, watch_id: watch, assignment_sha256: request.assignment!.assignment_sha256 }) });
        return row;
      }).immediate();
      if (!claimed) return code;
      const ordinary = claimed.kind === "goal";
      const before = !assigned.consent && ordinary ? planningHead(checkout) : undefined;
      code = await startProgram({ repoDir: checkout, goal, provider, explicit: true, parallel: 1, noPr: true, signal,
        env: { ...env, LOKI_PLAN_WAIT: "go", LOKI_HUB_GOAL_REQUEST: raw },
        inject: { ...inject, askPerson: null, assignmentCurrent: current,
          retainAssignedOutput: ordinary && assigned.consent ? input => retainOutput(input, true) : undefined } });
      if (before && code === (await import("../../../../../loki-ts/src/commands/issues_run.ts")).EXIT_WAIT) {
        // Only the original service returning from planning while still
        // authorized can leave this evidence. A restart cannot synthesize it.
        sqlite.transaction(() => {
          const checkpoint = planningCheckpoint(checkout, goal, request, provider, env.LOKI_MODEL_OVERRIDE ?? null, env);
          if (!checkpoint || !isDeepStrictEqual(before, checkpoint.base) || !current(request) ||
              sqlite.query("select 1 from actions where org_id=? and target=? and kind in ('goal.plan_wait','goal.output')")
                .get(details.org, details.item)) return;
          recordAction(sqlite, { org: details.org, actor: `service:${claimed.lease_owner}@${details.org}`, kind: "goal.plan_wait",
            target: details.item, result: "held", detail: JSON.stringify({ assignment_sha256: request.assignment!.assignment_sha256,
              accepted_action: action, start_watch: watch, plan_revision: checkpoint.plan_revision, record_sha256: checkpoint.record_sha256 }) });
        }).immediate();
      }
      // A resumed drive that stopped for the Go of a further round records it while the slot still says running.
      if (assigned.consent && ordinary && code === (await import("../../../../../loki-ts/src/commands/issues_run.ts")).EXIT_WAIT)
        recordRoundWait(sqlite, details, worker);
      if (code === 0 && ordinary) {
        // The ordinary in-process callback must already have recorded output.
        // A successful engine exit supplies no separate recovery authority.
        if (!output) code = 2;
      } else if (code === 0) {
        // The separate paired rehearsal retains its original post-return evidence path.
        code = await retainOutput(request, false) ? 0 : 2;
      }
      return code;
    } finally { finish(code); }
  } };
}
export { issueKey };
/** /v1/start's in-flight keys. A plain task: the folder it runs in. An issue target: its repository in that folder (two issues of one repository
 *  planned from one folder would share that checkout), plus the issue's own key, which start-issues checks too. Every owner/repo#N target is
 *  planned from the same server folder, so keying it by the folder alone made one live start block every other repository. */
export function startKeys(target: string | undefined, cwd: string): string[] {
  const m = target ? ISSUE_TARGET.exec(target.trim()) : null;
  const key = m ? parseRemote(`https://github.com/${m[1]}`)?.key : null;
  return key ? [`cwd:${cwd}|${key}`, issueKey(key, Number(m![2]))] : [`cwd:${cwd}`];
}
/** True when keys clash with a start already in flight. Same key, or one folder twice: a plain task (`cwd:X`) clashes with any issue target planned in
 *  X (`cwd:X|<repo>`) and the other way round, so one folder still runs one Hub start at a time; two issue targets of different repositories in X
 *  do not clash with each other (each holds its own `cwd:X|<repo>`). */
export function startClash(keys: readonly string[], inflight: ReadonlySet<string>): boolean {
  for (const k of keys) {
    if (inflight.has(k)) return true;
    if (!k.startsWith("cwd:")) continue;
    const bar = k.indexOf("|");
    if (bar >= 0) { if (inflight.has(k.slice(0, bar))) return true; }
    else for (const f of inflight) if (f.startsWith(`${k}|`)) return true;
  }
  return false;
}
/** One issue's answer. A leased issue also names the run holding it and when that lease runs out at the latest (the page words it). */
export type IssueAnswer = { number: number; status: "started" | "skipped" | "refused"; reason: string | null; code: string | null; run_id?: string; until?: string; pr_url?: string };

/** A browser always sends Origin on a cross-site POST. Absent is a non-browser client (allowed, the peer check still applies); present must be a loopback http(s) origin. */
export function originOk(origin: string | undefined | null): boolean {
  if (origin === undefined || origin === null) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && isLoopbackHost(u.host);
  } catch { return false; }
}

/** Work asked for in a conversation (routes/chat.ts, routes/talk.ts) on a Hub with no queue. work is the change id it runs under, made from the line that asked: the
 *  same line is the same work, also after a restart. at: when that line was written. */
export interface HereWork { work: string; repo: string; at: string; /** owner/name#N when the issue itself is started, not words about it */ issue?: string }
export const hereWork = (line: string): string => `here-${line}`;
/** The road a yes in a conversation takes on this machine: the Start form's own, after what the person who asks may do. */
export interface StartsHere {
  /** why this person may not start work in this repository here and now, as a sentence with the next step; null when they may */
  why(repo: string): string | null;
  /** a run of this repository is starting or running from this Hub: the one folder rule of every start on this machine */
  busy(repo: string): boolean;
  /** The caller has claimed the line first and calls this in the same breath. Not ok: nothing runs, so the line may wait again. A throw says nothing either way: the claim stays, and ended() finds out. */
  start(w: HereWork & { goal: string; trace: string; url?: string; opts?: RunOpts; startedBy?: string; actor?: string }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** how it ended, once it did; null while it starts or runs */
  ended(w: HereWork): Promise<string | null>;
}
/** Held by the app that spawns (the loopback one), so the second app of the process shares its registry of starts in flight. */
const HERE = new WeakMap<Database, StartsHere>();
/** Null: this Hub starts nothing on its own machine, because other machines reach it by its own address. */
export const startsHere = (sqlite: Database): StartsHere | null => HERE.get(sqlite) ?? null;
export const NO_ROAD = "The queue of this Hub is off and it starts no work on its own machine, so nothing was started. Start the Hub with LOKI_QUEUE=control and a runner.";

/** Why a yes in a conversation could start nothing in this repository on a Hub whose queue is off; null when it can. */
export const hereRefusal = (sqlite: Database, repo: string): string | null => { const h = startsHere(sqlite); return h ? h.why(repo) : NO_ROAD; };

/** True when work can start from this Hub at all: through its queue, or on its own machine. */
export const canStart = (sqlite: Database, queue: boolean): boolean => queue || startsHere(sqlite) !== null;

/** The holder of a queue item that stands for work started on this machine: the queue is off, so no runner holds it, and its lease has no end. */
export const HERE_OWNER = "this-computer";
const BUSY_HERE = "Another run of this repository is starting or running on this computer. Start this again when it has ended.";
/** True while work of this repository runs here: self-started work then waits, because two runs in one checkout would collide. */
export function heldHere(sqlite: Database, queue: boolean, repo: string): boolean {
  const road = queue ? null : startsHere(sqlite);
  return !!road && (road.busy(repo) || !!sqlite.query("select 1 x from queue_items where lease_owner = ? and state = 'leased' and lower(repo) = lower(?)").get(HERE_OWNER, repo));
}
/** The one start of a brief from the Hub. Queue on: a queue item. Queue off: the same item, held by this computer and started here (LOKI_STARTED_BY names it, so
 *  every reader of the queue and of runs sees it). The item is the claim and is written before the start. begun: null once it began, else why it did not; the
 *  item of a start that never began is removed. A crash in between keeps the claim until settleHere looks. */
export function startBrief(sqlite: Database, queue: boolean, s: Parameters<typeof enqueueHubBrief>[1],
    claim?: { current(): boolean; accept(item: string): void }, receipt: string | null = null): QueueResult & { begun?: Promise<string | null> } {
  // The decision and a newly created item must commit together. Attaching to
  // some other open brief cannot satisfy an approval for this proposal.
  const take = (): QueueResult => {
    if (!claim) return enqueueHubBrief(sqlite, s);
    const changed: QueueResult = { status: 409, body: { code: "changed", error: "Review the current proposal and its existing work before starting." } };
    if (!claim.current()) return changed;
    const q = enqueueHubBrief(sqlite, s);
    return q.status === 200 ? changed : q;
  };
  if (queue) return claim ? sqlite.transaction(() => {
    const q = take();
    if (q.status === 201) claim.accept((q.body.item as { id: string }).id);
    return q;
  }).immediate() : enqueueHubBrief(sqlite, s);
  const road = startsHere(sqlite), no = road ? road.why(s.repo) : NO_ROAD;
  if (!road || no) return { status: 409, body: { error: no, code: "not_here" } };
  const at = new Date().toISOString(), drop = (id: string): void => void sqlite.query("delete from queue_items where id = ? and lease_owner = ?").run(id, HERE_OWNER);
  let id = "", trace = "";
  const r = sqlite.transaction((): QueueResult => {
    const q = take();
    if (q.status !== 201) return q;
    id = (q.body.item as { id: string }).id;
    sqlite.query("update queue_items set state = 'leased', lease_owner = ?, leased_at = ?, change_id = ? where id = ?").run(HERE_OWNER, at, hereWork(id), id);
    if (road.busy(s.repo)) { drop(id); id = ""; return { status: 409, body: { error: BUSY_HERE, code: "start_busy" } }; }
    trace = (sqlite.query("select trace_id t from queue_items where id = ?").get(id) as { t: string }).t;
    claim?.accept(id);
    keepStartReceipt(sqlite, receipt, { state: "recorded", mode: "remote", repo: s.repo, item_id: id, work_id: hereWork(id) });
    return { status: 201, body: { item: { id, change_id: hereWork(id) }, deduped: false } };
  }).immediate();
  if (!id) return r;
  const begun = road.start({ work: hereWork(id), repo: s.repo, at, goal: s.brief, trace, opts: s.opts, startedBy: `queue:${id}`, actor: s.by })
    .then((x) => {
      if (x.ok) {
        keepStartReceipt(sqlite, receipt, { state: "accepted", mode: "remote", repo: s.repo, item_id: id, work_id: hereWork(id) });
        return null;
      }
      sqlite.transaction(() => {
        if (claim) reopenUnstartedFeedback(sqlite, id);
        drop(id);
        keepStartReceipt(sqlite, receipt, { state: "refused", mode: "remote", repo: s.repo });
      }).immediate();
      return x.error;
    }, (err: unknown) => {
      if (receipt) throw err;
      return null; // legacy callers still keep the claim on an unknown outcome
    });
  return { ...r, begun };
}
/** Only a definite failure to start releases the claim. An ambiguous start
 * stays linked to its original item. Invalidate the old confirmation on retry. */
function reopenUnstartedFeedback(sqlite: Database, id: string): void {
  sqlite.query(`update proposals set state = 'proposed', item_id = null, decided_at = null, decided_by = null,
    cause = json_set(cause, '$.revision', ?, '$.last_unstarted', ?), updated_at = ?
    where item_id = ? and kind = 'feedback' and state = 'accepted' and json_valid(cause)`)
    .run(randomBytes(16).toString("hex"), id, new Date().toISOString(), id);
}

/** Closes the items of work started here that ended, or never began. The timer's (routes/app.ts). */
export async function settleHere(sqlite: Database): Promise<void> {
  const road = startsHere(sqlite);
  if (!road) return;
  for (const q of sqlite.query(`select id, repo, change_id w, leased_at at, request from queue_items
    where lease_owner = ? and state = 'leased' and lease_token_sha256 is null and lease_expires_at is null and dedupe_key is null`)
    .all(HERE_OWNER) as { id: string; repo: string; w: string; at: string; request: string }[]) {
    const say = await road.ended({ work: q.w, repo: q.repo, at: q.at });
    if (say === null) continue;
    const now = new Date().toISOString(), failed = say.startsWith("No run began");
    sqlite.transaction(() => {
      const result = sqlite.query("update queue_items set state = ?, finished_at = ?, updated_at = ?, last_error = ? where id = ? and state = 'leased' and lease_owner = ? and lease_token_sha256 is null and lease_expires_at is null and dedupe_key is null")
        .run(failed ? "failed" : "done", now, now, failed ? say : null, q.id, HERE_OWNER);
      if (failed && result.changes && q.request.includes("signal:feedback-")) reopenUnstartedFeedback(sqlite, q.id);
    }).immediate();
  }
}
/** An older version queued work of the Hub's own on a Hub whose queue is off, where nothing takes it. Such an item never runs and no longer counts as taken: it
 *  is cancelled, its via renamed so no reader takes it for a start, and what waited for it may be started again. A queue that runners used is never touched. */
function dropUntaken(sqlite: Database): void {
  // where a runner ever took an item the queue is somebody's, off by a wrong start perhaps: it is left as it stands
  if (sqlite.query("select 1 x from queue_items where leased_at is not null and ifnull(lease_owner, '') <> ? union select 1 from runner_runs").get(HERE_OWNER)) return;
  const now = new Date().toISOString();
  const left = sqlite.query("select id, org_id org, json_extract(request, '$.via') via from queue_items where kind = 'start' and state = 'queued' and leased_at is null and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:') and json_valid(request)").all() as { id: string; org: string | null; via: string | null }[];
  for (const q of left) {
    if (!/^(take|repair|finding|signal|playbook|book|point|remark|a2a):|^holes$/.test(q.via ?? "")) continue;
    sqlite.transaction(() => {
      if (q.via!.startsWith("signal:feedback-") && !sqlite.query("select 1 from queue_items where id = ? and lease_epoch = 0 and attempts = 0").get(q.id)) return;
      const cancelled = sqlite.query("update queue_items set state = 'cancelled', finished_at = ?, updated_at = ?, last_error = ?, request = json_set(request, '$.via', ?) where id = ? and state = 'queued' and leased_at is null and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:')")
        .run(now, now, "Never started: the queue of this Hub is off. Start it again.", `was:${q.via}`, q.id);
      if (!cancelled.changes) return;
      if (q.via!.startsWith("signal:feedback-")) reopenUnstartedFeedback(sqlite, q.id);
      sqlite.query("update hole_findings set item_id = null, group_key = null where item_id = ?").run(q.id);
      sqlite.query("update scan_findings set state = 'open', item_id = null where item_id = ? and state = 'fixing'").run(q.id);
      sqlite.query("update book_edits set state = 'proposed', item_id = null where item_id = ?").run(q.id);
      sqlite.query("update preview_points set item_id = null where item_id = ?").run(q.id);
      if (q.via!.startsWith("repair:")) recordAction(sqlite, { actor: "loki", kind: "delivery.repair", target: q.via!.slice("repair:".length), result: "failed", org: q.org ?? "", detail: JSON.stringify({ say: "The repair never started: the queue of this Hub is off. Start it again.", item: null }) });
    })();
  }
}

/** How a piece of work ended, by its change id. ended is when the newest run ended; merged is true when the work index says the piece is merged. */
export interface WorkEnd { say: string; ended: string | null; merged: boolean; /** delivered or in history */ over: boolean; /** the question the newest run is stopped on; the work is not over */ asks: { source: string; run: string; question: string } | null }
/** Undefined: the index has no piece with this change id. Null: it has one and it still runs. */
function endOf(sqlite: Database, org: string, change: string): WorkEnd | null | undefined {
  const row = sqlite.query("select w.bucket bucket, w.state state, w.closed_because because, w.proof_label proof, r.ended_at ended, r.pr_url pr, w.latest_source source, w.latest_run run from work_index w left join runs r on r.source_id = w.latest_source and r.run_id = w.latest_run where w.org_id = ? and w.change_id = ? order by w.updated_at desc limit 1")
    .get(org, change) as { bucket: string; state: string; because: string | null; proof: string; ended: string | null; pr: string | null; source: string; run: string } | null;
  if (!row) return undefined;
  const over = row.bucket === "delivered" || row.bucket === "history";
  if (!over && !(row.bucket === "needs" && row.ended)) return null;
  const asks = over ? null : askedOf(dbOf(sqlite), row.source, row.run);
  const say = `${asks ? "Loki has a question before it can go on." : over ? `The work ended: ${(row.because ?? row.state).replace(/_/g, " ")}.` : `The work ended and waits for a person. Its proof: ${row.proof.replace(/_/g, " ")}.`}${row.pr ? ` Pull request: ${row.pr}` : ""}`;
  return { say, ended: row.ended, merged: row.state === "merged", over, asks };
}
/** An end from before the line that asked is of an earlier run of the same piece (an issue keeps its change id each time it is started): it says nothing about this start. */
export const endedBefore = (end: Pick<WorkEnd, "ended">, asked: string): boolean => end.ended !== null && Date.parse(end.ended) < Date.parse(asked);
/** Null while the piece runs or is not in the index. It reads the index as it stands: the caller brings it up to date (syncWork). */
export const workEndSay = (sqlite: Database, org: string, change: string): WorkEnd | null => endOf(sqlite, org, change) ?? null;

type Planned = { plan: Extract<StartPlan, { ok: true }>; target: string | undefined; body: unknown; resumeGoal?: GoalResumePin };
type Said = { status: 200 | 400 | 409 | 500; body: Record<string, unknown> };

/** Both peers have to be present. The worker can renew its own offer and
 * read its result. Only the machine owner can start or resume a program.
 * Dropping this cache never erases a claim, approval, drive or outcome. */
function mountWorkerInbox(ctx: RouteCtx, submit: (c: Context, body: object, take: (id: string) => boolean) =>
    Response | Promise<Response>) {
  const { act, sqlite } = ctx;
  if (!sqlite || ctx.far || !ctx.loopback || act !== ctx.app) return;
  const enabled = () => !!ctx.queue && !!ctx.tenancy && !!ctx.token && process.env.LOKI_HUB_GOALS === "1";
  const headers = { "cache-control": "no-store" };
  const denied = (c: Context) => c.json({ error: "This assignment is unavailable. Check the original worker and permissions.",
    code: "goal_assignment_unavailable" }, 409, headers);
  const read = async (c: Context) => {
    if (!enabled() || !ctx.local(c) || !ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host")) ||
        !sameOrigin(c) || !originOk(c.req.header("origin"))) return null;
    try {
      const raw = await c.req.text();
      if (raw.length > 2048) return null;
      const data = parseOnce(raw, "worker assignment");
      return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
    } catch { return null; }
  };
  type Bound = NonNullable<ReturnType<typeof offerLocalItem>>;
  type Slot = { bound: Bound; worker: GoalWorker; cancel: AbortController; expiry?: ReturnType<typeof setTimeout>;
    running: boolean; uncertain: boolean };
  const slots = new Map<string, Slot>();
  const remove = (key: string, slot: Slot) => {
    if (slots.get(key) !== slot) return;
    slots.delete(key);
    clearTimeout(slot.expiry);
    slot.cancel.abort();
  };
  ctx.onClose?.(() => { for (const [key, slot] of slots) remove(key, slot); });
  const action = (key: string, slot: Slot, readback?: NonNullable<ReturnType<typeof goalAssignmentProgress>>) => {
    const { assignment: a, goal } = slot.bound;
    const checkout = slot.worker.checkout;
    if (!enabled() || slot.cancel.signal.aborted || !matchesWorker(sqlite,a,slot.worker) ||
        liveGoalAssignment(sqlite,a)?.assignment_sha256 !== key) return;
    const progress = readback ?? goalAssignmentProgress(sqlite, a.item);
    if (!progress || progress.worker_claim_sha256 !== a.worker_claim_sha256) return;
    if (slot.uncertain) return { action: "reconcile" };
    if (slot.running) return { action: "running" };
    const rec = heldWorkerPlan(slot.worker);
    if (!rec) return { action: !existsSync(programRecordPath(checkout,goal)) &&
      (progress.phase === "claimed" || progress.phase === "accepted") ? "accept" : "reconcile" };
    const request = hubGoalRequest(rec.hub_request, checkout, goal);
    if (!request || !acceptedLeasedGoal(sqlite, request, a)) return { action: "reconcile" };
    if (progress.phase === "planning") {
      const ask = rec.asks?.findLast(q => q.kind === "plan");
      return { action: ask && !ask.answered && !goAnswered(rec) ? "review" : "reconcile" };
    }
    const go = approvedGo(sqlite, request, slot.worker);
    if (go && (progress.phase === "approved" || (progress.phase === "resuming" &&
        progress.hub_plan_sha256 === go.hub_plan_sha256)) && progress.plan_revision === go.plan_revision)
      return { action: "resume", approved_revision: go.plan_revision };
    return { action: "reconcile" };
  };
  act.get("/v1/programs/assignments", (c) => {
    if (currentActor()?.kind !== "owner" || !ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host")) ||
        !sameOrigin(c) || !originOk(c.req.header("origin"))) return denied(c);
    const [query, extra] = new URL(c.req.url).searchParams;
    if (query && (extra || query[0] !== "item" || !/^q-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(query[1])))
      return c.json({ code: "bad_assignment_query", error: "Use one exact queue item ID." }, 400, headers);
    const item = query?.[1];
    const offers = [];
    if (enabled()) for (const [key, slot] of slots) {
      if (item !== undefined && slot.bound.assignment.item !== item) continue;
      try {
        const state = action(key, slot);
        if (!state) { remove(key, slot); continue; }
        const { assignment: a, worker, lease_expires_at, provider, model, goal, agreement } = slot.bound;
        const view = goalOutcomeView({ ...agreement, observation: "pending", id: a.expectation_sha256 },a.goal_sha256);
        if (!view) continue;
        const grant = a.workspace_sha256 ? savedWriters(sqlite, a.item) : undefined;
        if (a.workspace_sha256 && grant?.workspace_sha256 !== a.workspace_sha256) continue;
        const receiver = a.receiver_sha256 ? savedReceiver(sqlite, a.item) : undefined;
        if (a.receiver_sha256 && (grant || receiver?.receiver_sha256 !== a.receiver_sha256 ||
            !assignedCheckouts(sqlite, a, slot.worker.checkout, slot.worker.env, "offer"))) continue;
        offers.push({ assignment_sha256: key, repo: a.repo, item_id: a.item, request_ref: "req-" + a.invocation,
          operator: a.requester, worker, lease_epoch: a.lease_epoch, expires_at: lease_expires_at,
          ...(grant ? { workspace: { workspace_sha256: grant.workspace_sha256, members: grant.members } } : {}),
          ...(receiver ? { receiver: { receiver_sha256: receiver.receiver_sha256, members: receiver.members } } : {}),
          goal, provider, model, program_id: a.goal_sha256.slice(0,16), agreement: view, ...state });
      } catch { return denied(c); }
    }
    if (item !== undefined && offers.length > 1) return denied(c);
    const pending = goalRecoveryInbox(sqlite, new Set(offers.map(offer => offer.item_id)), enabled() ? ctx.repoDir : undefined, item);
    return c.json({ enabled: enabled(), offers, ...pending, ...(item !== undefined ? { lookup_item: item } : {}) }, 200, headers);
  });
  const settlement = async (c: Context, readOnly: boolean, planning = false) => {
    const body = await read(c);
    if (!body || currentActor()?.kind !== "owner" || !ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host")) ||
        Object.keys(body).length !== 2 || typeof body.item_id !== "string" || typeof body.review_sha256 !== "string") return denied(c);
    const key = c.req.param("id");
    if (!key) return denied(c);
    if (planning && slots.get(key)?.running) return denied(c);
    const receipt = planning ? closeGoalPlanning(sqlite, ctx.repoDir, key, body.item_id, body.review_sha256, readOnly) :
      await settleGoal(sqlite, ctx.repoDir, key, body.item_id, body.review_sha256, readOnly);
    return receipt ? c.json(receipt, 200, headers) : denied(c);
  };
  act.post("/v1/programs/assignments/:id/settle", c => settlement(c, false));
  act.post("/v1/programs/assignments/:id/settlement", c => settlement(c, true));
  act.post("/v1/programs/assignments/:id/close-planning", c => settlement(c, false, true));
  act.post("/v1/programs/assignments/:id/planning-closure", c => settlement(c, true, true));
  act.post("/v1/programs/assignments/:id/start", async (c) => {
    const body = await read(c);
    const key = c.req.param("id"), slot = slots.get(key);
    if (!body || currentActor()?.kind !== "owner" || !slot ||
        Object.keys(body).some(k => k !== "action" && k !== "approved_revision")) return denied(c);
    const state = action(key,slot);
    if (!state || (state.action !== "accept" && state.action !== "resume") ||
        state.action !== body.action || state.approved_revision !== body.approved_revision) return denied(c);
    const { assignment: a, agreement, goal, provider } = slot.bound;
    const offer = registerLeasedGoalWorker(sqlite, a, agreement, slot.worker);
    if (offer?.assignment_sha256 !== key) { offer?.close(); return denied(c); }
    try {
      return await submit(c, { target: goal, repo: slot.worker.checkout, program: true, provider,
        leased_goal: { assignment_sha256: key, approved_revision: state.approved_revision },
        ...(state.action === "accept" ? { request_id: a.invocation } : {}) }, (id) => {
          const work = offer.take(id);
          if (!work) return false;
          slot.running = true;
          void work.drive().then(async code => {
            if (code === 0 && work.output()) return;
            const { EXIT_WAIT } = await import("../../../../../loki-ts/src/commands/issues_run.ts");
            if (code !== EXIT_WAIT) slot.uncertain = true;
          }).catch(() => { slot.uncertain = true; }).finally(() => { slot.running = false; });
          return true;
        });
    } finally { offer.close(); }
  });
  // Worker credentials are accepted only over a direct host connection.
  // Browser operators have a different inbox and cannot renew a worker.
  const workerHere = (c: Context) => ctx.peerIsLoopback(c) && isLoopbackHost(c.req.header("host")) &&
    c.req.header("origin") === undefined;
  // A Hub that stopped between a round's hold and its wait record writes it on the worker's next request.
  const restoreWait = (item: string) => {
    if (![...slots.values()].some(slot => slot.running && slot.bound.assignment.item === item)) restoreRoundWait(sqlite, item, ctx.repoDir);
  };
  act.post("/v1/queue/items/:id/goal/status", async (c) => {
    if (!workerHere(c)) return denied(c);
    const body = await read(c);
    restoreWait(c.req.param("id"));
    const status = body && localGoalStatus(sqlite, c.req.param("id"), body, ctx.repoDir);
    return status ? c.json(status, 200, headers) : denied(c);
  });
  act.post("/v1/queue/items/:id/goal/continue", async (c) => {
    if (!workerHere(c)) return denied(c);
    const body = await read(c);
    const lease = body && continueLocalGoal(sqlite, c.req.param("id"), body, ctx.repoDir);
    return lease ? c.json(lease, 200, headers) : denied(c);
  });
  act.post("/v1/queue/items/:id/goal", async (c) => {
    if (!workerHere(c)) return denied(c);
    const body = await read(c), actor = currentActor();
    if (!body || actor?.kind !== "service" || actor.role !== "worker" || !actor.scopes.includes("queue:work") ||
        Object.keys(body).some(k => k !== "lease_token" && k !== "lease_epoch") ||
        typeof body.lease_token !== "string" || typeof body.lease_epoch !== "number" || !Number.isSafeInteger(body.lease_epoch))
      return denied(c);
    const checkout = realpathSync(ctx.repoDir);
    const bound = offerLocalItem(sqlite,c.req.param("id"),{ lease_token: body.lease_token, lease_epoch: body.lease_epoch },checkout);
    if (!bound) return denied(c);
    const a = bound.assignment, key = liveGoalAssignment(sqlite,a)?.assignment_sha256;
    if (!key) return denied(c);
    restoreWait(a.item);
    const opened = reopenWorkerOutput(sqlite,a);
    const reply = { item_id: a.item, lease_epoch: a.lease_epoch, assignment_sha256: key };
    let slot = slots.get(key);
    if (opened && "output" in opened && opened.output) {
      if (slot) remove(key,slot);
      const request = retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
      const recorded = opened.output;
      const refs = { resume_watch: recorded.watch_id, plan_revision: recorded.plan_revision, hub_plan_sha256: recorded.hub_plan_sha256 };
      const verified = request && await inspectRetainedGoalOutput(sqlite, checkout, a, bound.goal, request, refs,
        ctx.localGoalInject?.verifyReceipt);
      if (request && verified && isDeepStrictEqual(verified, recorded)) {
        // The lease may have expired, rotated or been revoked while the seal was being verified.
        const live = offerLocalItem(sqlite, a.item, { lease_token: body.lease_token, lease_epoch: body.lease_epoch }, checkout);
        const current = live && isDeepStrictEqual(live.assignment, a) && reopenWorkerOutput(sqlite, a);
        if (current && "output" in current && isDeepStrictEqual(current.output, verified) &&
            retainedGoalOutputCurrent(sqlite, checkout, a, bound.goal, request, refs, verified))
          return c.json({ ...reply, state: "output", output: verified }, 200, headers);
      }
      return c.json({ ...reply, state: "reconcile" }, 200, headers);
    }
    if (!opened || (!slot?.running && opened.phase === "executing")) {
      if (slot) remove(key,slot);
      return c.json({ ...reply, state: "reconcile" }, 200, headers);
    }
    if (!slot) {
      const cancel = new AbortController();
      // Only the host supplies the binary, checkout and execution environment.
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER,
        LANG: process.env.LANG, TMPDIR: process.env.TMPDIR, GH_HOST: ghHost() ?? undefined,
        ...(a.workspace_sha256 || a.receiver_sha256 ? { LOKI_WORKSPACES: process.env.LOKI_WORKSPACES, LOKI_KNOWLEDGE_HOME: "0" }
          : process.env.LOKI_WORKSPACES === "0" ? { LOKI_WORKSPACES: "0", LOKI_KNOWLEDGE_HOME: "0" } : {}),
        LOKI_NO_BROWSER: "1", LOKI_TRACE_ID: a.trace_id, LOKI_STARTED_BY: "queue:" + a.item,
        LOKI_PROVIDER: bound.provider, ...(bound.model ? { LOKI_MODEL_OVERRIDE: bound.model } : {}) };
      const worker = { checkout, bin: ctx.startBin ?? "loki", goal: bound.goal, provider: bound.provider, env, signal: cancel.signal,
        inject: { ...ctx.localGoalInject, localHubOriginItem: a.item } };
      slot = { bound, worker, cancel, running: false, uncertain: false };
      slots.set(key,slot);
    }
    slot.bound = bound;
    const expires = Date.parse(bound.lease_expires_at) - Date.now();
    if (!(expires > 0)) { remove(key,slot); return denied(c); }
    clearTimeout(slot.expiry);
    const current = slot;
    slot.expiry = setTimeout(() => remove(key,current), expires);
    const next = action(key, slot, opened.refs);
    if (!next || next.action === "reconcile") {
      remove(key, slot);
      return c.json({ ...reply, state: "reconcile" },200,headers);
    }
    return c.json({ ...reply, state: next.action === "running" ? "running" : "waiting" },200,headers);
  });
}

export function mount(ctx: RouteCtx): void {
  const { act, db, repoDir, local } = ctx;
  // one registry for every Hub start (this file, control.ts retry and resume, and the issues list's "starting now" mark): routes/index.ts makes it
  const inflight = ctx.inflight ?? new Set<string>();
  const requests = ctx.requests ?? new StartRequests(null), watch = { requests, spawnImpl: ctx.spawnImpl ?? spawnStart, watchMs: ctx.startWatchMs ?? 0 };
  // The guards and planning both routes share: loopback JSON only, same-origin, a bounded body, a validated plan. A Response is a refusal.
  // HUB-QUEUE: after the loopback and origin guards, a start the queue takes (routes/queue.ts hubQueues) is enqueued, audited, and answered queued.
  const queued = async (c: Context, kind: string, f: (b: unknown) => QueueResult | null): Promise<Response | null> => {
    if (!ctx.queue || !local(c) || !originOk(c.req.header("origin"))) return null;
    const text = await c.req.text();
    let body: unknown;
    try { body = JSON.parse(text); } catch { return null; }
    const r = text.length > START_BODY_MAX ? null : f(body);
    if (!r) return null;
    audit(db, { kind, target: typeof (body as { target?: unknown; repo?: unknown } | null)?.target === "string" ? (body as { target: string }).target : String((body as { repo?: unknown } | null)?.repo ?? ""), result: r.status === 200 ? "queued" : "refused", detail: JSON.stringify(r.body).slice(0, 500) });
    return c.json(r.body, r.status);
  };
  const prepare = async (c: Context, kind: string): Promise<Planned | Response> => {
    if (!local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return c.json({ error: "body too large" }, 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return c.json({ error: "invalid JSON" }, 400); }
    if ((body as { local_goal?: unknown } | null)?.local_goal !== undefined)
      return c.json({ error: "An assigned goal needs the signed-in operator's intake route.", code: "goal_intake_required" }, 409);
    const p = planHere(body, kind);
    return "plan" in p ? p : c.json(p.body, p.status);
  };
  const resumeChanged = (kind: string, target: string | undefined): Said => {
    const error = "The saved goal or checkout changed. Refresh the goal before continuing.";
    audit(db, { kind, target, result: "refused", detail: error });
    return { status: 409, body: { error, code: "goal_resume_changed" } };
  };
  /** The plan of one start on this machine, whichever road asks: the repository is one this Hub knows, the folder one a run may start in, and every option valid. */
  const planHere = (body: unknown, kind: string, folder?: string): Planned | Said => {
    const target = typeof (body as { target?: unknown } | null)?.target === "string" ? (body as { target: string }).target : undefined;
    // The dashboard sends the repository's name as it shows it (the GitHub name). When no known folder has that name, the name is resolved through the
    // checkouts Loki has seen and the origins their runs recorded; one match becomes the path, several stay ambiguous, none is refused as before.
    const b = body as (RunOpts & { repo?: unknown; new_app?: unknown; resume_goal?: unknown; request_id?: unknown; leased_goal?: unknown; make_repo?: unknown; no_limit?: unknown }) | null, known = [repoDir, ...registryRepos(), ...(folder ? [folder] : [])];
    // a goal that is continued goes on in the folder that holds its record, also when two folders share that name (the Goals page then sends x/good) or the Hub has not listed it yet
    let resumeGoal: GoalResumePin | undefined;
    if (b?.resume_goal !== undefined) {
      const pin = goalResumePin(b.resume_goal);
      if (!pin || b.program !== true || b.hub === true || b.new_app !== undefined || b.make_repo !== undefined ||
          b.request_id !== undefined || b.leased_goal !== undefined || typeof b.repo !== "string" || !b.repo || !target)
        return resumeChanged(kind, target);
      const at = goalFolder(db, repoDir, b.repo, target);
      if (!at || !isDeepStrictEqual(readGoalResume(at, target)?.pin, pin)) return resumeChanged(kind, target);
      resumeGoal = pin;
      known.push(at);
      b.repo = at;
    } else if (b?.program === true && typeof b.repo === "string" && b.repo !== "" && target) { const at = goalFolder(db, repoDir, b.repo, target); if (at) { known.push(at); b.repo = at; } }
    if (b && typeof b.repo === "string" && b.repo !== "" && !b.repo.includes("/") && !known.some((k) => basename(resolve(k)) === b.repo)) {
      const hits = repoPathsByName(db, b.repo);
      if (hits.length === 1) { known.push(hits[0]!); b.repo = hits[0]!; }
      else if (hits.length > 1) { audit(db, { kind, target, result: "refused", detail: `${hits.length} checkouts match ${b.repo}` }); return { status: 400, body: { error: `${hits.length} checkouts on this machine belong to ${b.repo}; start the run from the one you mean with loki start` } }; }
    }
    const plan = planStart(body, known, ctx.startBin);
    if (!plan.ok) { audit(db, { kind, target, result: "refused", detail: plan.error }); return { status: plan.status ?? 400, body: { error: plan.error } }; }
    // "Go on with no limit": the goal's record keeps the limit a person set, so lifting it is said out loud. A limit this Hub itself was started under stays.
    if (resumeGoal && b?.no_limit === true && b.budget === undefined && parseCapUsd(process.env.LOKI_BUDGET_LIMIT) === null && !(Number(process.env.LOKI_BUDGET_LIMIT) > 0)) plan.env = { ...plan.env, LOKI_BUDGET_LIMIT: "0" };
    return { plan, target, body, resumeGoal };
  };
  type Refusal = { status: 403 | 409; code: "agent_refused" | "not_local" | "stopped"; error: string };
  /** Why nothing of this repository starts here now: a stop of everything or of its organisation, or a halted queue. Every start in this file asks this. */
  const stopHere = (repo: string | null): Refusal | null => {
    const sqlite = ctx.sqlite ?? (db as unknown as { $client: Database }).$client;
    if (!stoppedFor(sqlite, { org: tenantOf(db, repo) }) && !queueSettings(sqlite).halted) return null;
    return { status: 409, code: "stopped", error: "Everything on this Hub is stopped, so nothing starts until a person lifts the stop." };
  };
  /** Why this caller may not make a repository for the folder of this name now; null when they may. */
  const mayMake = (name: string): Refusal | null => {
    const a = currentActor(), org = ownerOrg(db);
    if (a && (isAgentActor(a) || a.kind === "service")) return { status: 403, code: "agent_refused", error: "An agent cannot do this for a person." };
    if (tenantOf(db, name) !== org || (a && a.kind !== "owner" && (a.orgId !== org || (a.repos !== null && !a.repos.includes(name.toLowerCase()))))) return { status: 403, code: "not_local", error: "You may not start work in this repository." };
    return stopHere(name);
  };
  /** One start on this machine, from its plan to the first true answer: the registry of starts in flight, the folder of a new app, the request and its log, the spawn and the audit row.
   *  POST /v1/start and a yes in a conversation both come through here. kept: the start is written down before its process exists, so a restart of this Hub finds it. */
  const begin = async (p: Planned, url: string | undefined, kept?: { work: string; starts: string | null; env: Record<string, string>; opened: (id: string) => void },
      transport?: { id: string; client: string }, leased?: AssignedStart): Promise<Said> => {
    const { plan, target } = p;
    const keys = startKeys(target, plan.cwd), free = () => { for (const k of keys) inflight.delete(k); };
    if (leased?.details.workspace_sha256) {
      const roster = writerCheckouts(plan.cwd, leased.worker.env);
      if (!roster || !leased.checkouts || !("workspace_checkout_sha256" in leased.checkouts) ||
          leased.checkouts.workspace_checkout_sha256 !== roster.workspace_checkout_sha256)
        return { status: 409, body: { error: "The approved writer checkouts changed.", code: "goal_assignment_unavailable" } };
      for (const [alias, dir] of roster.dirs) if (alias !== ".") keys.push(...startKeys(undefined, dir));
    } else if (leased?.details.receiver_sha256) {
      const sqlite = ctx.sqlite;
      if (!sqlite) return { status: 409, body: { error: "The assignment is unavailable.", code: "goal_assignment_unavailable" } };
      const grant = savedReceiver(sqlite, leased.details.item);
      if (grant !== undefined) {
        const roster = writerCheckouts(plan.cwd, leased.worker.env);
        if (!grant || !roster || roster.workspace_checkout_sha256 !== grant.workspace_checkout_sha256 ||
            !sameCheckouts(sqlite, leased, "offer"))
          return { status: 409, body: { error: "The approved receiver changed.", code: "goal_assignment_unavailable" } };
        for (const [alias, dir] of roster.dirs) if (alias !== ".") keys.push(...startKeys(undefined, dir));
      }
    }
    if (startClash(keys, inflight)) { audit(db, { kind: "run.start", target, result: "conflict", detail: "start already in flight" }); return { status: 409, body: { error: keys.length > 1 ? "a run of this repository is already starting or running from this folder, or this issue is already starting from this Hub" : "a run is already starting or running in this repo", code: "start_busy", retry_after_s: 20 } }; }
    for (const k of keys) inflight.add(k); // before the folder is made, so two presses at once cannot both start in it
    const resumed = p.resumeGoal && target ? readGoalResume(plan.cwd, target) : null;
    if (p.resumeGoal && (!isDeepStrictEqual(resumed?.pin, p.resumeGoal) || plan.newApp || transport || leased)) {
      free();
      return resumeChanged("run.start", target);
    }
    let repo: { repo_url: string; repo_say: string } | null = null;
    if (plan.newApp) {
      const wanted = (p.body as { make_repo?: unknown } | null)?.make_repo === true;
      const no = wanted ? mayMake(plan.newApp) : null;
      if (no) { free(); audit(db, { kind: "run.start", target, result: "refused", detail: no.error }); return { status: 409, body: { error: no.error, code: no.code } }; }
      const made = await makeAppFolder(plan.cwd);
      if (!made.ok) { free(); audit(db, { kind: "run.start", target, result: "refused", detail: made.error }); return { status: 409, body: { error: made.error } }; }
      rememberRepo(db, plan.cwd);
      if (wanted) { // before the run, so its work ends as a pull request; a failure starts nothing and leaves the folder free for the next start
        const r = await makeRemote(db, ctx.ghImpl ?? cloneGh, plan.cwd, plan.newApp);
        // a folder nobody used yet that has its repository: an earlier press made it and its run never began
        const there = !r.ok && r.code === "has_remote" && !!r.url;
        // a stop may have come while the code host answered
        const late = mayMake(plan.newApp);
        if (late || !(there || (r.ok && r.pushed))) { free(); const error = late?.error ?? (r.ok ? r.say : r.error); audit(db, { kind: "run.start", target, result: "refused", detail: error.slice(0, 500) }); return { status: 409, body: { error, ...(late ? { code: late.code } : {}) } }; }
        repo = { repo_url: r.url!, repo_say: r.ok ? r.say : r.error };
      }
    }
    const issueM = target ? ISSUE_TARGET.exec(target.trim()) : null;
    const b = p.body as RunOpts;
    let request: HubGoalRequest | undefined;
    if (b.program === true && target) {
      const refuseGoal = (error: string): Said => {
        free();
        audit(db, { kind: "run.start", target, result: "refused", detail: error });
        return { status: 409, body: { error, code: "goal_request_unconfirmed" } };
      };
      try {
        const existing = resumed?.program ?? readProgram(plan.cwd, target);
        if (existing?.rec.hub_request !== undefined) {
          if (b.hub === true) return refuseGoal("This goal belongs to a local request. Continue it here without remote runners.");
          const original = hubGoalRequest(existing.rec.hub_request, plan.cwd, target);
          if (!original || !acceptedGoalStart(ctx.sqlite, original, plan.cwd))
            return refuseGoal("The original Hub request for this goal could not be confirmed. Check its start receipt before continuing.");
          if (transport && original.request_ref !== transport.client)
            return refuseGoal("This goal already has a request. Continue the original goal from Goals.");
          request = original;
        } else if ((transport || leased?.previous) && b.hub !== true) {
          if (existing || existsSync(programRecordPath(plan.cwd, target)))
            return refuseGoal("An earlier goal uses these words. Open it in Goals or describe a different goal.");
          if (currentActor()?.kind !== "owner" || !hasStartReceipts(ctx.sqlite))
            return refuseGoal("A linked goal needs the machine owner and a Hub that can retain its start receipt.");
          request = { request_ref: transport?.client ?? leased!.details.invocation, owner: "owner", goal_sha256: programKey(target),
            checkout_sha256: createHash("sha256").update(realpathSync(plan.cwd)).digest("hex") };
        }
        if (leased) {
          const assignment = ctx.sqlite && liveGoalAssignment(ctx.sqlite, leased.details);
          if (!request || !assignment || request.request_ref !== leased.details.invocation ||
              (existing && (!request.assignment || request.assignment.assignment_sha256 !== assignment.assignment_sha256)) ||
              !hubGoalMatches({ ...request, assignment }, leased.agreement))
            return refuseGoal("This operator request and assignment could not be confirmed. Reopen the original work.");
          request.assignment = assignment;
          if (existing) {
            if (transport || leased.previous) return refuseGoal("Resume this worker through its approved plan.");
            const consent = ctx.sqlite && approvedGo(ctx.sqlite, request, leased.worker);
            if (!consent || leased.plan !== consent.plan_revision)
              return refuseGoal("Review and approve this exact plan in the Hub before continuing.");
            leased.consent = consent;
            if (ctx.sqlite) {
              const latest = latestStart(ctx.sqlite, leased.details);
              if (!latest) return refuseGoal("The original start is unavailable.");
              if (latest.id >= consent.approval_action) {
                const previous = undrivenStart(ctx.sqlite, leased);
                if (!previous) return refuseGoal("This approval was already used. Check the original worker before retrying.");
                leased.previous = previous;
              }
            }
          } else if (leased.plan !== undefined) return refuseGoal("Only a recorded approval can resume a plan.");
        } else if (request?.assignment) return refuseGoal("Resume the original worker assignment to continue this plan.");
      } catch {
        return refuseGoal("This checkout or its original request is unavailable. Refresh the goal before continuing.");
      }
    }
    if (leased) {
      const sqlite = ctx.sqlite, assignment = request?.assignment;
      if (!sqlite || !request || !assignment || !target || leased.work) {
        free();
        return { status: 409, body: { error: "This start needs the original active assignment.", code: "goal_assignment_unavailable" } };
      }
      const goal = request, { details, previous } = leased, ts = previous?.ts ?? new Date().toISOString();
      const kind = leased.consent ? "goal.resume" : "goal.start";
      const req = requests.open({ kind, target, cwd: plan.cwd }, previous?.watch);
      req.command = plan.argv.slice(1).join(" ");
      const finish = (code: number) => { try { requests.exited(req, code, null); } finally { free(); } };
      try {
        const action = sqlite.transaction(() => {
          if (liveGoalAssignment(sqlite, details)?.assignment_sha256 !== assignment.assignment_sha256 ||
              !sameCheckouts(sqlite, leased, transport ? "new" : "retained"))
            throw new Error("assignment changed");
          if (transport) keepStartReceipt(sqlite, transport.id, { mode: "local", state: "accepted",
            goal_request: goal, goal_assignment: details, goal_expectation: leased.agreement });
          if (!acceptedGoalStart(sqlite, goal, plan.cwd)) throw new Error("receipt missing");
          if (previous) {
            if (undrivenStart(sqlite, leased)?.id !== previous.id) throw new Error("start already claimed");
            return previous.id;
          }
          if (leased.consent) {
            const latest = latestStart(sqlite, details);
            if (!latest || latest.id >= leased.consent.approval_action ||
                !isDeepStrictEqual(approvedGo(sqlite, goal, leased.worker), leased.consent)) throw new Error("decision changed");
          }
          return recordGoalOwnerAction(sqlite, { org: details.org, kind, target: details.item, ts, result: "ok",
            detail: leasedStartDetail(leased, goal, req.id) });
        }).immediate();
        leased.work = acceptedProgram(sqlite, leased, goal, req.id, action, finish);
        return startAnswer(requests.view(req), { goal_accepted_at: ts, execution: "in_process",
          ...(kind === "goal.start" ? { client_request_id: goal.request_ref } : {}) });
      } catch {
        if (leased.work) leased.work.cancel(); else finish(2);
        return { status: 500, body: { error: "The worker assignment could not be confirmed. Check the original work before retrying.", code: "goal_start_unconfirmed" } };
      }
    }
    const req = requests.open({ kind: "run.start", target: target ?? null, cwd: plan.cwd, issues: issueM ? [Number(issueM[2])] : [], opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles } });
    const at = kept?.starts ? { starts: kept.starts } : null, lost = kept && at ? keepRequest(at, kept.work, req.id) : null;
    if (lost !== null) { free(); audit(db, { kind: "run.start", target, result: "error", detail: lost }); return { status: 500, body: { error: lost } }; }
    kept?.opened(req.id);
    const spawnImpl = at && !ctx.spawnImpl ? ((argv: string[], ...rest) => spawnStart(keepsItself(at, req.id, argv), ...rest)) as typeof spawnStart : watch.spawnImpl;
    const r = await spawnWatched({ ...watch, spawnImpl }, req, plan.argv, plan.cwd, { ...plan.env, ...hubEnv(url), ...kept?.env,
      ...(request ? { LOKI_HUB_GOAL_REQUEST: JSON.stringify(request) } : {}),
      ...(p.resumeGoal ? { LOKI_HUB_GOAL_RESUME: JSON.stringify(p.resumeGoal) } : {}) }, free);
    if ("error" in r) { free(); audit(db, { kind: "run.start", target, result: "error", detail: r.error }); return { status: 500, body: { error: r.error } }; }
    const a = startAnswer(r.view, plan.newApp ? { folder: plan.cwd, app: plan.newApp } : {});
    if (a.status === 200) {
      if (transport) {
        keepStartReceipt(ctx.sqlite, transport.id, { mode: "local", state: "accepted", ...(request ? { goal_request: request } : {}) });
      }
      if (transport) a.body.client_request_id = transport.client;
    }
    if (repo) Object.assign(a.body, repo);
    audit(db, { kind: "run.start", target, result: r.view.state === "refused" ? "refused" : "started", detail: `pid ${r.view.pid}; request ${req.id}; ${r.view.command}${r.view.state === "refused" ? `; ${r.view.reason ?? ""}` : ""}`.slice(0, 2000) });
    return a;
  };
  const handler = async (c: Context) => {
    const q = await queued(c, "run.start", (b) => ((b as RunOpts | null)?.program === true ||
      (b as { leased_goal?: unknown } | null)?.leased_goal !== undefined ||
      (b as { local_goal?: unknown } | null)?.local_goal !== undefined ||
      (b as { resume_goal?: unknown } | null)?.resume_goal !== undefined ||
      typeof (b as { new_app?: unknown } | null)?.new_app === "string" ? null : hubStart(ctx, b)));
    if (q) return q;
    const p = await prepare(c, "run.start");
    if (p instanceof Response) return p;
    return submit(c, p);
  };
  const submit = async (c: Context, p: Planned, accept?: (watch: string) => boolean) => {
    const named = (p.body as { repo?: unknown } | null)?.repo;
    const stop = stopHere(ISSUE_TARGET.exec(p.target?.trim() ?? "")?.[1] ?? (typeof named === "string" ? named : null));
    if (stop) {
      audit(db, { kind: "run.start", target: p.target, result: "refused", detail: stop.error });
      return c.json({ error: stop.error, code: stop.code }, stop.status);
    }
    const client = (p.body as { request_id?: unknown } | null)?.request_id;
    const options = p.body as RunOpts & { leased_goal?: unknown };
    let leased: AssignedStart | undefined;
    if (options.leased_goal !== undefined) {
      const unavailable = () => c.json({ error: "This start needs the original active assignment.", code: "goal_assignment_unavailable" }, 409);
      const pin = options.leased_goal as { assignment_sha256?: unknown; approved_revision?: unknown } | null;
      if (!pin || typeof pin.assignment_sha256 !== "string" || options.program !== true || options.hub ||
          currentActor()?.kind !== "owner" || !ctx.sqlite || !p.target || p.plan.newApp || ctx.far ||
          Object.keys(pin).some(k => k !== "assignment_sha256" && k !== "approved_revision") ||
          (pin.approved_revision !== undefined && (typeof pin.approved_revision !== "string" ||
            !/^[a-f0-9]{64}$/.test(pin.approved_revision)))) return unavailable();
      const pending = assignedStarts.get(ctx.sqlite)?.get(pin.assignment_sha256);
      if (!pending || pending.consumed || pending.worker.signal.aborted || !sameCheckouts(ctx.sqlite, pending, "offer")) return unavailable();
      const details = pending.details, goal = programKey(p.target), agreement = outcomeInput(pending.agreement, goal);
      if (goal !== details.goal_sha256 || stoppedFor(ctx.sqlite, { org: details.org }) || (client !== undefined && client !== details.invocation) ||
          !agreement || !liveGoalAssignment(ctx.sqlite, details) || agreement.owner !== details.requester ||
          agreement.request_ref !== "req-" + details.invocation ||
          outcomeId(agreement) !== details.expectation_sha256) return unavailable();
      const worker = pending.worker;
      if (Object.keys(options).some(k => !["target","repo","provider","program","leased_goal","request_id"].includes(k)) ||
          worker.goal !== p.target || worker.checkout !== p.plan.cwd ||
          JSON.stringify(p.plan.argv) !== JSON.stringify([worker.bin, "start", "--brief", worker.goal, "--provider", worker.provider, "--program"]))
        return unavailable();
      pending.agreement = agreement;
      pending.plan = typeof pin.approved_revision === "string" ? pin.approved_revision : undefined;
      pending.consumed = true;
      if (client !== undefined) {
        try { pending.previous = undrivenStart(ctx.sqlite, pending); }
        catch { return unavailable(); }
      }
      leased = pending;
    }
    const claim = reserveStartReceipt(ctx.sqlite, leased?.previous ? undefined : client);
    if ("refused" in claim) return c.json(claim.refused.body, claim.refused.status as 400 | 409);
    const r = await begin(p, c.req.url, undefined, claim.id && typeof client === "string" ? { id: claim.id, client: client.toLowerCase() } : undefined, leased);
    if (r.status === 409) keepStartReceipt(ctx.sqlite, claim.id, { mode: "local", state: "refused" });
    if (accept && r.status === 200 && (typeof r.body.request_id !== "string" || !accept(r.body.request_id)))
      return c.json({ error: "The Hub recorded this request but could not confirm dispatch. Reopen the assignment.", code: "goal_dispatch_unconfirmed" }, 409);
    return c.json(r.body, r.status);
  };
  mountWorkerInbox(ctx, (c, body, accept) => {
    const planned = planHere(body, "run.start");
    return "plan" in planned ? submit(c, planned, accept) : c.json(planned.body, planned.status);
  });
  if (ctx.sqlite && ctx.act === ctx.app && !ctx.far) {
    const sqlite = ctx.sqlite, starts = requests.dir ? join(requests.dir, "here") : null;
    /** The work this process starts or started: null until its request is open. */
    const mine = new Map<string, string | null>();
    // a line's own work id is never used again, so any start kept under it is this one; the day leaves room for a chat system whose clock differs
    const since = (at: string): string => new Date((Date.parse(at) || 0) - 86_400_000).toISOString();
    const prior = async (w: HereWork): Promise<boolean> => starts !== null && await priorStart({ starts }, w.work, since(w.at), startFolder(db, repoDir, w.repo)) !== null;
    const why = (repo: string): string | null => {
      const org = ownerOrg(db), a = currentActor();
      if (tenantOf(db, repo) !== org || (a && a.kind !== "owner" && (a.orgId !== org || (a.repos !== null && !a.repos.includes(repo.toLowerCase()))))) return "With its queue off this Hub starts work only in the repositories of its own organisation, and this is not one of those you may start work in.";
      const stop = stopHere(repo);
      if (stop) return stop.error;
      // the run asks again before it spends, under the same person, and may then spend no more than what is left
      const cap = checkCaps(db, { person: a?.kind === "user" ? a.userId : null, repo }).stop;
      if (cap) return `${cap}.`;
      return startFolder(db, repoDir, repo) ? null : `${repo} has no folder on the computer that runs this Hub, so add it under Repositories in the Hub first and then ask again.`;
    };
    if (!ctx.queue) dropUntaken(sqlite);
    HERE.set(sqlite, {
      why,
      busy(repo) { const folder = startFolder(db, repoDir, repo); return !!folder && startClash(startKeys(undefined, folder), inflight); },
      async start(w) {
        mine.set(w.work, null);
        try {
          if (await prior(w)) return { ok: true }; // begun just before this Hub was restarted: taken up, never started a second time
          const no = why(w.repo), a = currentActor();
          if (no) return { ok: false, error: no };
          const folder = startFolder(db, repoDir, w.repo)!, p = planHere({ ...w.opts, target: w.issue ?? maskForModel(w.goal), repo: folder }, "run.start", folder);
          const env = { LOKI_CHANGE_ID: w.work, LOKI_TRACE_ID: w.trace, ...(a?.kind === "user" && a.userId ? { LOKI_ACTOR: a.userId } : w.actor && w.actor !== "owner" ? { LOKI_ACTOR: w.actor } : {}), ...(w.startedBy ? { LOKI_STARTED_BY: w.startedBy } : {}) };
          if (!w.issue && w.startedBy?.startsWith("queue:") && localFeedbackProof(sqlite, w.startedBy.slice(6), w.repo, w.work, w.trace, maskForModel(w.goal)))
            Object.assign(env, { LOKI_RECORD_PRIOR_TEST: "1" });
          const r = "plan" in p ? await begin(p, w.url, { work: w.work, starts, env, opened: (id) => { mine.set(w.work, id); } }) : p;
          return r.body.ok === true ? { ok: true } : { ok: false, error: String(r.body.error ?? "the start was refused") };
        } finally { if (mine.get(w.work) === null) mine.delete(w.work); }
      },
      async ended(w) {
        const id = mine.get(w.work);
        if (id === null) return null;
        syncWork(db);
        const end = endOf(sqlite, ownerOrg(db) ?? "", w.work);
        if (end !== undefined) return end?.say ?? null;
        const none = (reason: string | null): string => `No run began${reason ? `: ${reason.replace(/[.\s]+$/, "")}` : ", because this Hub was stopped while it was starting"}. Send your start line again to try once more.`;
        const rq = id ? requests.get(id) : undefined;
        if (rq) {
          requests.look(rq);
          const v = requests.view(rq);
          return v.runs.length || v.state === "starting" || v.state === "running" ? null : none(v.reason ?? "Loki ended before it");
        }
        return await prior(w) ? null : none(null);
      },
    });
  }
  // Check first: the same plan with --dry-run (flags validated, preflight run, provider, model and cap printed; no model call, nothing started).
  // An owner/repo#N target takes the route-only preview of bin/loki, which prints the route and does not read the issue or validate role values.
  act.post("/v1/start/check", async (c: Context) => {
    const p = await prepare(c, "run.check");
    if (p instanceof Response) return p;
    const { plan, target } = p;
    if (plan.argv[1] === "workspace") return c.json({ error: "Check first is not available for workspace runs" }, 400);
    if (plan.newApp) { const made = await makeAppFolder(plan.cwd); if (!made.ok) return c.json({ error: made.error }, 409); }
    const goal = plan.argv.at(-1) === "--program"; // the CLI's dry run has no goal preview and refuses the flag: the other options are checked, and the answer says so
    const r = await (ctx.checkImpl ?? runCheck)([...(goal ? plan.argv.slice(0, -1).filter((a) => a !== "--hub") : plan.argv), "--dry-run"], plan.cwd, plan.env);
    audit(db, { kind: "run.check", target, result: r.exit === 0 ? "ok" : "failed", detail: `exit ${r.exit}` });
    // What the start would be made under, shown before anything is spent. An issue or a file is read at the start, so only a goal given in words is shown here.
    const at = plan.argv.indexOf("--brief"), words = at >= 0 ? plan.argv[at + 1] : undefined, who = actorLabel();
    const agreement = words ? makeAgreement({ goal: words, requester: who === HUB_SERVICE ? null : who }) : undefined;
    const output = goal ? `${r.output}\nA long goal has no preview: Loki plans its parts after you start it. Only the options above were checked.` : r.output;
    return c.json({ ok: r.exit === 0, exit: r.exit, output: agreement ? `${output}\n\n${agreementText(agreement)}` : output, ...(agreement ? { agreement } : {}) });
  });
  act.post("/v1/runs", handler);
  act.post("/v1/start", handler);

  // POST /v1/repos/add {repo: "owner/name"} -> gh repo clone into the apps folder, so Start can pick it. 200 {repo, folder}; 409 {error} in gh's own words,
  // or "This repository is already on this machine." Loopback, same-origin, JSON, audited.
  act.post("/v1/repos/add", async (c: Context) => {
    const refuse = (status: 400 | 403 | 409 | 413, error: string, target?: string) => { audit(db, { kind: "repo.add", target, result: "refused", detail: error }); return c.json({ error }, status); };
    if (!local(c)) return refuse(403, "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(403, "origin not allowed");
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return refuse(413, "body too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { return refuse(400, "invalid JSON"); }
    const repo = (body as { repo?: unknown } | null)?.repo;
    if (typeof repo !== "string") return refuse(400, "Name the repository as owner/name, then press Add again.");
    const r = await addRepo(db, ctx.ghImpl ?? cloneGh, repo);
    audit(db, { kind: "repo.add", target: repo.slice(0, 200), result: r.ok ? "added" : "refused", detail: r.ok ? "cloned" : r.error.replace(/, at .*(?=\. Rename)| The folder is .*$/, "") }); // the folder the two 'press Add again' sentences name stays out of the record
    return r.ok ? c.json({ repo: r.repo, folder: r.folder, searchable: r.searchable, access: await accessOf(ctx.ghImpl ?? defaultGh, r.repo) }) : c.json({ error: r.error }, r.status);
  });

  // GET /v1/repos/remote?source=&run= or ?repo=<folder name>: whether this folder has a repository on a code host. POST {source, run or repo, name}: makes a
  // private one and pushes. The folder comes from this Hub's own records, never from a path in the request.
  const remoteFolder = (q: { source?: unknown; run?: unknown; repo?: unknown }): string | null => {
    if (typeof q.source === "string" && typeof q.run === "string") return runFolderOf(db, q.source, q.run);
    const hits = typeof q.repo === "string" && q.repo ? repoPathsByName(db, q.repo) : [];
    return hits.length === 1 ? hits[0]! : null;
  };
  const NO_FOLDER = "This work has no folder on the computer that runs this Hub.";
  act.get("/v1/repos/remote", async (c: Context) => {
    if (!ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host"))) return c.json({ error: "loopback requests only", code: "not_local" }, 403);
    const folder = remoteFolder({ source: c.req.query("source"), run: c.req.query("run"), repo: c.req.query("repo") });
    if (!folder) return c.json({ error: NO_FOLDER, code: "not_local" }, 409);
    const name = basename(folder), origin = readOriginUrl(folder), url = origin ? webUrl(origin) : null;
    const has = !!origin && await originHasBranch(folder), no = mayMake(name);
    return c.json({ has, url, name, can: !has && !no, why_not: has ? null : no?.error ?? null, say: has ? "This app has a repository on a code host." : "This app has no repository on a code host, so it has no pull request and nothing to merge." });
  });
  act.post("/v1/repos/remote", async (c: Context) => {
    const refuse = (status: 400 | 403 | 409 | 413 | 502, code: string, error: string, target?: string) => { audit(db, { kind: "repo.remote", target, result: "refused", detail: error.slice(0, 500) }); return c.json({ error, code }, status); };
    if (!local(c)) return refuse(403, "not_local", "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(403, "not_local", "origin not allowed");
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return refuse(413, "host_refused", "body too large");
    let body: { source?: unknown; run?: unknown; repo?: unknown; name?: unknown } | null;
    try { body = JSON.parse(text) as typeof body; } catch { return refuse(400, "host_refused", "invalid JSON"); }
    const folder = remoteFolder(body ?? {});
    if (!folder) return refuse(409, "not_local", NO_FOLDER);
    const no = mayMake(basename(folder));
    if (no) return refuse(no.status, no.code, no.error, basename(folder));
    const r = await makeRemote(db, ctx.ghImpl ?? cloneGh, folder, typeof body?.name === "string" ? body.name : basename(folder));
    return r.ok ? c.json({ ok: true, url: r.url, pushed: r.pushed, say: r.say }) : c.json({ error: r.error, code: r.code }, r.status);
  });

  // POST /v1/repos/start-issues {repo, numbers[], where: "managed"|"checkout", checkout?, per_run_usd? (absent, null or empty: no cost cap), parallel?, tries?}
  //   -> 200 {ok: true, pid, command, batch, issues: IssueAnswer[]} when at least one issue started (one detached loki start for all of them),
  //   -> 409 {ok: false, error, issues: IssueAnswer[]} when none did (each refused or skipped with its reason), other refusals {error} with 400/403/413/502/500.
  // Per issue: refused when it is already starting from this Hub (key: repository and number) or a live lease in the record holds it; skipped when an
  // open Loki pull request covers it (fail closed: no start when gh cannot list the open pull requests). One audit row per issue.
  act.post("/v1/repos/start-issues", async (c: Context) => {
    const kind = "run.start_issues";
    const q = await queued(c, kind, (b) => hubStartIssues(ctx, b)); // HUB-QUEUE: one queue item per issue instead of a spawn here
    if (q) return q;
    const refuse = (status: 400 | 403 | 413 | 500 | 502, error: string, target?: string) => { audit(db, { kind, target, result: status === 500 || status === 502 ? "error" : "refused", detail: error }); return c.json({ error }, status); };
    if (!local(c)) return refuse(403, "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(403, "origin not allowed");
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return refuse(413, "body too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { return refuse(400, "invalid JSON"); }
    const repo = (body as { repo?: unknown } | null)?.repo;
    const known = typeof repo === "string" ? resolveRepo(db, repo) : null;
    if (!known || !known.ownerName) return refuse(400, "repo is not a GitHub repository this machine knows", typeof repo === "string" ? repo.slice(0, 200) : undefined);
    const target = known.ownerName;
    const first = planMany(body, known.dir ? [known.dir] : [], ctx.startBin);
    if (!first.ok) return refuse(400, first.error, target);
    const m = checkMany(body);
    if (!m.ok) return refuse(400, m.error, target);
    const client = (body as { request_id?: unknown }).request_id, actor = currentActor(), scope = normRepo(target);
    if (client !== undefined && actor?.kind === "user" && (tenantOf(db, scope) !== actor.orgId || (actor.repos !== null && !actor.repos.includes(scope))))
      return refuse(403, "You may not start work in this repository.", target);
    const tries = (body as { tries?: unknown }).tries;
    const many = runFlags({ tries });
    if (!many.ok) return refuse(400, many.error, target);
    const covered = await openLokiPrs(ctx.ghImpl ?? defaultGh, known.ownerName);
    if (!covered) return refuse(502, "could not list the open pull requests with gh, so a start could open a duplicate; nothing was started", target);
    const stop = stopHere(target); // asked after the code host answered: a stop may have come meanwhile
    if (stop) {
      audit(db, { kind, target, result: "refused", detail: stop.error });
      return c.json({ error: stop.error, code: stop.code }, stop.status);
    }
    const answers: IssueAnswer[] = [], go: number[] = [];
    for (const n of m.b.numbers) {
      const lease = liveLease(known.dir, n), pr = covered.get(n);
      if (inflight.has(issueKey(known.key, n))) answers.push({ number: n, status: "refused", reason: "this issue is already starting or running from this Hub", code: "in_flight" });
      else if (lease) answers.push({ number: n, status: "refused", reason: `run ${lease.run_id} holds this issue (until ${lease.expires_at})`, code: "leased", run_id: lease.run_id, until: lease.expires_at });
      else if (pr?.cover === "ready") answers.push({ number: n, status: "skipped", reason: `its Loki pull request ${pr.url} is ready for review; review it there`, code: "covered_by_pr", pr_url: pr.url });
      else if (pr?.cover === "nothing_open") answers.push({ number: n, status: "skipped", reason: `its draft pull request ${pr.url} lists nothing left open; finish it or mark it ready there`, code: "draft_nothing_open", pr_url: pr.url });
      else if (pr) { answers.push({ number: n, status: "started", reason: `continues the draft ${pr.url} (${pr.open_holds} open item${pr.open_holds === 1 ? "" : "s"})`, code: "continue_draft", pr_url: pr.url }); go.push(n); }
      else { answers.push({ number: n, status: "started", reason: null, code: null }); go.push(n); }
    }
    const each = (result: (a: IssueAnswer) => string, detail: (a: IssueAnswer) => string) => { for (const a of answers) audit(db, { kind: "run.start_issue", target: `${target}#${a.number}`, result: result(a), detail: detail(a) }); };
    const claim = reserveStartReceipt(ctx.sqlite, client, issueBatchScope);
    if ("refused" in claim) return c.json(claim.refused.body, claim.refused.status);
    const clientEcho = typeof client === "string" ? { client_request_id: client.toLowerCase() } : {};
    const savedAnswers = () => answers.map(({ number, status }) => ({ number, status, reason: null, code: null }));
    const retain = (state: "accepted" | "refused", poll?: string, issue_local?: LocalIssueBatchPin & { org: string | null }): void =>
      keepStartReceipt(ctx.sqlite, claim.id, { mode: "local", state, repo: scope,
        issue_batch: { issues: savedAnswers(), ...(poll ? { poll } : {}) },
        ...(issue_local ? { issue_local } : {}) });
    if (go.length === 0) {
      each((a) => a.status, (a) => a.reason ?? "");
      retain("refused");
      return c.json({ ok: false, error: "nothing was started", issues: answers, ...clientEcho }, 409);
    }
    const plan = planMany({ ...(body as object), numbers: go }, [known.dir!], ctx.startBin);
    if (!plan.ok) return refuse(400, plan.error, target);
    const localPin = claim.id ? localIssueBatchPin(known.dir!, plan.cwd, scope) : null;
    const issueLocal = localPin ? { ...localPin, org: tenantOf(db, scope) ?? null } : undefined;
    const keys = go.map((n) => issueKey(known.key, n));
    const req = requests.open({ kind: "run.start_issues", target, cwd: plan.cwd, recordDir: known.dir, issues: go, opts: { ...(m.b.per_run_usd === null ? {} : { budget: m.b.per_run_usd }), ...(tries === undefined ? {} : { tries }) } });
    const poll = `/v1/start-requests/${req.id}`;
    if (!keepIssueStartIntent(ctx.sqlite, claim.id, { repo: scope, issue_batch: { issues: savedAnswers(), poll },
      ...(issueLocal ? { issue_local: issueLocal } : {}) }))
      return c.json({ error: "The Hub could not retain the original issue request. No local process was started.", code: "start_request_unavailable", ...clientEcho }, 409);
    for (const k of keys) inflight.add(k);
    const r = await spawnWatched(watch, req, plan.argv, plan.cwd, { ...plan.env, ...many.env, ...hubEnv(c.req.url), LOKI_HUB_ISSUE_REQUEST: req.id }, () => { for (const k of keys) inflight.delete(k); });
    if ("error" in r) {
      for (const k of keys) inflight.delete(k);
      each((a) => (a.status === "started" ? "error" : a.status), (a) => (a.status === "started" ? r.error : a.reason ?? ""));
      return c.json({ error: r.error }, 500);
    }
    const v = r.view, shown = v.command;
    if (claim.id && (v.state === "refused" || (v.state === "exited" && !v.issue_runs?.some(run => run.state === "exact")))) {
      each(a => a.status === "started" ? "unconfirmed" : a.status, () => `request ${req.id}`);
      return c.json({ error: "The local issue process ended without confirmed runs. Check the original work before starting again.", code: "issue_start_unconfirmed", ...clientEcho }, 409);
    }
    if (v.state === "refused") { // the CLI refused at once: no issue of this click started, and each says so in the CLI's own words
      for (const a of answers) if (a.status === "started") { a.status = "refused"; a.reason = v.reason; a.code = "cli_refused"; }
      each((a) => a.status, (a) => (a.code === "cli_refused" ? `request ${req.id}; ${a.reason ?? ""}` : a.reason ?? ""));
      const x = startAnswer(v, { issues: answers });
      return c.json(x.body, x.status);
    }
    let batch: string | null = `hub-${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}-${randomBytes(3).toString("hex")}`;
    try { writeBatch(known.dir!, { id: batch, numbers: go, per_run_usd: m.b.per_run_usd, parallel: m.b.parallel, pid: v.pid, pid_start: processStartTime(v.pid) ?? "", created_at: new Date().toISOString(), where: m.b.where, checkout: m.b.checkout, ...(many.env.LOKI_E10_ATTEMPTS === undefined ? {} : { tries: Number(many.env.LOKI_E10_ATTEMPTS) }) }); } catch { batch = null; }
    each((a) => a.status, (a) => (a.status === "started" ? `pid ${v.pid}; request ${req.id}; batch ${batch ?? "not written"}; ${shown}` : a.reason ?? ""));
    retain("accepted", poll, issueLocal);
    const x = startAnswer(v, { batch, issues: answers, issue_runs: v.issue_runs ?? [], ...clientEcho });
    return c.json(x.body, x.status);
  });

  // GET /v1/start-requests/:id: what became of one start this Hub spawned (spawn.ts StartView). Loopback only, on the same router as the starts,
  // declared machine in auth.ts (its output is this machine's). 404 code request_not_found once the Hub restarted or it aged out (newest 200 kept).
  act.get("/v1/start-requests/:id", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "loopback only", code: "loopback_only" }, 403);
    const r = requests.get(c.req.param("id") ?? "");
    if (!r) return c.json({ error: "this start is not known to this Hub (it restarted since, or the start is older than its last 200)", code: "request_not_found" }, 404);
    requests.look(r);
    return c.json(requests.view(r));
  });
}
