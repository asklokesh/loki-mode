import { randomUUID } from "node:crypto";
// GOALS: the Hub reads a long goal (a program, `loki start --program`) and acts on it.
// New file: no route file owns a program. routes/steer.ts owns a direction to one run, routes/control.ts a run's stop and resume. routes/index.ts lists registerPrograms.
//
// The checkout owns the program and its signed journal. The Hub retains
// authority, idempotency and scoped historical evidence for exact readback.
//
// GET  /v1/programs                { read_at, fresh, programs: Goal[], skipped: [{ repo, why }] }: one goal per folder this machine knows, the one `loki status` names there.
//                                  A folder that is slow, fails or holds a damaged record is in skipped with its sentence; it never holds the others up.
// GET  /v1/programs/:id            that Goal, and on each part `run`: the Hub's own row for the part's run, or null. ?repo=<name> when two folders hold the same goal.
// POST /v1/programs/:id/steer      { text, repo? }: one direction. While the goal's driver is the only run in the folder: the inbox `loki steer` writes, read before the
//                                  next round (plan/record.ts takeSteer). Else the goal's record, where `loki answer` puts one: a single run would empty the inbox first.
// GET  /v1/programs/:id/plan       { program_id, text, lines, shown, waiting, how }: the plan a goal waits to build, and the words that change a line or say go (LOKI_PLAN_WAIT).
// POST /v1/programs/:id/plan       { repo?, change?, go? }: those words, written to the goal's record as `loki answer --text` writes them; 400 when they change nothing,
//                                  409 once the build has started.
// POST /v1/programs/:id/answer     { folder: { name, dir } } for a goal held on a repository's folder (one of the goal's repo_folders); or { run_id, text } or { run_id, decide: true }: a part's question, answered in the goal's record as `loki answer <run>` does. The
//                                  run's own answer route cannot do it: it leaves a file only `loki answer` in a single run's folder reads, and no part is resumed by hand.
// POST /v1/programs/:id/stop       { repo? }: marks the goal stopped in its record, as `loki stop` does. No process is signalled: the driver reads it before the next part.
// Starting and continuing a goal is POST /v1/start with program: true (routes/start.ts).
//
// Guards: registered on `act` only (a non-loopback bind never has these routes), the real loopback peer, same-origin for a browser (a plain GET here starts a
// process), JSON for the actions, and the owner's scope (auth.ts ROUTE_SCOPES declares them machine).
import { sameLook } from "../../../../../loki-ts/src/util/safe_git.ts";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, openSync, readdirSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { inArray } from "drizzle-orm";
import type { Context } from "hono";
import { openProgramRecords, setProgramFields } from "../../../../../loki-ts/src/commands/control.ts";
import { DECIDE_ANSWER } from "../../../../../loki-ts/src/engine10/events.ts";
import { recordProgramAnswer } from "../../../../../loki-ts/src/features/blocked_answer.ts";
import { goalLines, lineChanges } from "../../../../../loki-ts/src/plan/ledger.ts";
import { edgeAnswer } from "../../../../../loki-ts/src/plan/edge_rules.ts";
import { agreementOwner, agreementTerms, captureWorkspaceApproval, delegatedWorkspaceMatches, hubGoalMatches, hubGoalRequest, hubPlanConsent, outcomeId, outcomeInput, planOutcomeState, programKey, programOutcomePresent, programRecordPath, programRunIds, readGoalResume, recordPlanAnswer, type PlanOutcomeState, type ProgramRecord } from "../../../../../loki-ts/src/plan/record.ts";
import type { HubGoalRequest } from "../../../../../loki-ts/src/plan/record.ts";
import { acceptedGoalStart, assignedGoalOutcome, goalAssignmentProgress, goalPlanCandidate, liveGoalAssignment, localCheckoutMatches, localGoalClaimCurrent, pairedGoalPins, queueSettings, retainedOwnerGoal, reviewedDependency, savedReceiver, terminalWriterResult, type GoalAssignment } from "./queue.ts";
import { inspectRetainedGoalOutput, receiverReviewCurrent, retainedGoalCheckouts, retainedDeliveryAuthority, writerReviewCurrent } from "./start.ts";
import { isLoopbackHost } from "../auth.ts";
import { actIds, personOf, readShipJournal, shipFile } from "../../../../../loki-ts/src/ship/ledger.ts";
import { switchOn } from "./switches.ts";
import { completed } from "../../../../../loki-ts/src/ship/environments.ts";
import { ghHost } from "../../../../../loki-ts/src/util/code_host.ts";
import type { localItemPin } from "./queue.ts";
import { historicalRehearsalWindow, measurementView, outcomeHistory, outcomePredecessor, type OutcomeBoundary, type OutcomeMeasurement, type OutcomeSample, type OutcomeIncident, type AppliedOutcomeEffect, type LocalOutcomeAdapter, type OutcomeRepairEffect, type RehearsalAdjustment } from "../../../../../loki-ts/src/ship/business_outcome.ts";
import { writerTerminalDigest, type PairedReceiverRead, type RecoveryAuthority, type RecoveryPin, type WriterTerminalAuthority } from "../../../../../loki-ts/src/ship/program_deploy.ts";
import { contractOf } from "../../../../../loki-ts/src/knowledge/change_order.ts";
import { PROGRAM_COMPOSITE_SCHEMA, programHolds, workspaceHold, type WorkspaceEvidence } from "../../../../../loki-ts/src/util/composite_seal.ts";
import { repeatedName } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { maskForModel, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { parseRemote, recordDir, registeredCheckouts, repoId, withGate } from "../../../../../loki-ts/src/util/repo_record.ts";
import { liveRuns } from "../../../../../loki-ts/src/util/run_control.ts";
import { readIntentRevisions } from "../../../../../loki-ts/src/util/steer.ts";
import { consentWithdrawn, standingNow, startRight, tenantOf } from "../../db/tenancy.ts";
import { isAgentActor } from "../agent_actor.ts";
import { deliveryRole, signsAs } from "./ship.ts";
import { stoppedFor } from "../stopper.ts";
import type { Db } from "../../db/migrate.ts";
import { localRepos, queueItems, runs } from "../../db/schema.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { audit, recordAction, recordGoalOwnerAction } from "../audit.ts";
import { managedWorktree, ownCheckout } from "../repos.ts";
import { displayFor, parseRun } from "../runs.ts";
import { childEnv, registryRepos } from "../spawn.ts";
import { sameOrigin } from "./session_control.ts";
import { cleanSteerText, directiveHeader, hubSource, inboxState, STEER_BODY_MAX, writeDirective, type Clean } from "./steer.ts";
import { listRunners } from "./runners.ts";
import { originSlug } from "./workspace.ts";
import type { RouteCtx } from "./index.ts";

// STATUS_WAIT_MS is how long a page waits for a folder before it gets the answer from before, or a sentence that the folder is still being read.
// STATUS_KEEP_MS is how long the answer of a goal that is running or waiting is shared; STATUS_REST_MS is how old the answer of a goal at rest gets before it is asked again behind the page.
export const STATUS_TIMEOUT_MS = 25_000, STATUS_WAIT_MS = 6_000, STATUS_AT_ONCE = 4, STATUS_KEEP_MS = 5_000, STATUS_REST_MS = 600_000;
const ID = /^[0-9a-f]{16}$/, MAX_OUT = 16 * 1024 * 1024;
type Rec = Record<string, unknown>;
/** name: what the page shows and sends back as `repo`, different for every folder; own: the name the Hub has for the folder itself. */
export interface Checkout { dir: string; name: string; own: string }
/** What one folder answered: its goal (null: it has none), or the sentence saying why it could not be read. */
export type Answer = { program: Rec | null } | { why: string };

/** What every list needs of a goal: its id, the list it is on, and the words and places a search or a repository pick goes by. The route sends the rest of `loki status` too. */
export interface GoalView extends Rec { program_id: string; goal: string; bucket: GoalBucket; repo: string; origin: string | null; /** since when it waits for each thing (askedAt) */ asked_at?: Record<string, string>; /** a signed miss with no later passing window */ outcome_breach?: GoalFinishInput["outcome_breach"] }
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v) && !/^0+$/.test(v);
const object = (v: unknown): Rec | null => v && typeof v === "object" && !Array.isArray(v) ? v as Rec : null;

/** Read the original owner receipt and its one scoped start. Decisions are per displayed revision.
 * A conflicting receipt must never look like a missing one when a reply is retried. */
function goalDecision(sqlite: Database, request: HubGoalRequest, revision: string, outcomeId: string) {
  const assignment = request.assignment, receipt = retainedOwnerGoal(sqlite, request.request_ref);
  if (!assignment || request.owner !== "owner" || !digest(revision) || !digest(outcomeId) ||
      assignment.expectation_sha256 !== outcomeId || !digest(assignment.assignment_sha256) ||
      receipt?.state !== "accepted" || receipt.mode !== "local" || !isDeepStrictEqual(receipt.goal_request, request) ||
      !receipt.goal_assignment) throw new Error("Missing owner assignment");
  const { org, item, requester, invocation, goal_sha256, expectation_sha256 } = receipt.goal_assignment;
  if (requester !== assignment.owner || requester === "owner" || invocation !== request.request_ref ||
      goal_sha256 !== request.goal_sha256 || expectation_sha256 !== outcomeId || assignment.request_ref !== "req-" + invocation)
    throw new Error("Different operator assignment");
  const starts = sqlite.query("select id,actor,detail from actions where org_id=? and target=? and kind='goal.start' and result='ok'")
    .all(org, item) as { id: number; actor: string; detail: string }[];
  const start = starts[0];
  if (starts.length !== 1 || !start || start.actor !== "owner" || !start.detail || repeatedName(start.detail) !== null)
    throw new Error("Missing or ambiguous owner start");
  const began = object(JSON.parse(start.detail));
  if (began?.request_ref !== invocation || began.assignment_sha256 !== assignment.assignment_sha256 ||
      assignment.receiver_sha256 !== receipt.goal_assignment.receiver_sha256 || (assignment.receiver_sha256 && !pairedGoalPins(began)) ||
      assignment.workspace_sha256 !== receipt.goal_assignment.workspace_sha256 ||
      (assignment.workspace_sha256 ? !!assignment.receiver_sha256 || !digest(began.workspace_checkout_sha256)
        : began.workspace_checkout_sha256 !== undefined) ||
      began.goal_sha256 !== goal_sha256 || began.checkout_sha256 !== request.checkout_sha256)
    throw new Error("Different accepted checkout");
  const target = "program-" + goal_sha256.slice(0, 16);
  const decision = { request_ref: invocation, revision, outcome_id: outcomeId, assignment_sha256: assignment.assignment_sha256 };
  const detailFor = (of: typeof decision) => JSON.stringify({ decision: of, operator: requester, checkout_sha256: request.checkout_sha256, item, goal_sha256 });
  const detail = detailFor(decision);
  // One decision per reviewed revision: each round of a goal has its own Go. Every row must be an exact owner
  // decision of this assignment, and only the row naming this revision answers for it.
  const rows = sqlite.query(`select id,org_id,actor,detail from actions where org_id=? and ${goalPlanCandidate} order by id`)
    .all(org, target, item, invocation, assignment.assignment_sha256) as { id: number; org_id: string; actor: string; detail: string }[];
  let id: number | null = null;
  const reviewed = new Set<string>();
  for (const row of rows) {
    if (!row.detail || repeatedName(row.detail) !== null) throw new Error("Unreadable plan decision");
    const of = object(object(JSON.parse(row.detail))?.decision)?.revision;
    if (row.org_id !== org || row.actor !== "owner" || row.id <= start.id || !digest(of) || reviewed.has(of) ||
        row.detail !== detailFor({ ...decision, revision: of }))
      throw new Error("Conflicting owner decision");
    reviewed.add(of);
    if (of === revision) id = row.id;
  }
  return { id, org, target, detail, item, requester };
}

/** Evidence only. The worker separately checks its live lease, grant and current plan. */
export function retainedGoalDecision(sqlite: Database, request: HubGoalRequest, revision: string, outcomeId: string): number | null {
  try { return goalDecision(sqlite, request, revision, outcomeId).id; }
  catch { return null; }
}

function currentOwnerStart(sqlite: Database | null | undefined, request: HubGoalRequest, dir: string) {
  if (!sqlite || !acceptedGoalStart(sqlite, request, dir)) return false;
  if (!request.assignment?.receiver_sha256 && !request.assignment?.workspace_sha256) return true;
  const a = retainedOwnerGoal(sqlite, request.request_ref)?.goal_assignment;
  if (!a || a.receiver_sha256 !== request.assignment.receiver_sha256 || a.workspace_sha256 !== request.assignment.workspace_sha256 ||
      !retainedGoalCheckouts(sqlite, a, dir)) return false;
  if (a.receiver_sha256 && normalReceiver(sqlite, a))
    return savedReceiver(sqlite, a.item)?.receiver_sha256 === a.receiver_sha256 && localGoalClaimCurrent(sqlite, a);
  return true;
}

function normalReceiver(sqlite: Database, a: GoalAssignment): boolean {
  return !!sqlite.query("select 1 from queue_items where id=? and org_id=? and kind='goal'").get(a.item, a.org);
}

function receiverScope(sqlite: Database, dir: string, rec: ProgramRecord, a: GoalAssignment) {
  const grant = savedReceiver(sqlite, a.item);
  if (!a.receiver_sha256 || a.workspace_sha256 || !grant || grant.receiver_sha256 !== a.receiver_sha256 ||
      grant.members[0]?.repo !== a.repo || !delegatedWorkspaceMatches(rec) ||
      !isDeepStrictEqual(grant.members, rec.workspace_approval?.members) ||
      !localGoalClaimCurrent(sqlite, a) || !retainedGoalCheckouts(sqlite, a, dir)) return;
  return { receiver_sha256: grant.receiver_sha256, members: grant.members };
}

async function confirmedReceiverResult(sqlite: Database, dir: string, rec: ProgramRecord): Promise<string | undefined> {
  if (currentActor()?.kind !== "owner") return;
  const request = rec.complete === true && typeof rec.goal === "string" ? hubGoalRequest(rec.hub_request, dir, rec.goal) : null;
  if (!request?.assignment?.receiver_sha256 || request.goal_sha256 !== rec.spec_sha256) return;
  const a = retainedOwnerGoal(sqlite, request.request_ref)?.goal_assignment;
  if (!a || !normalReceiver(sqlite, a) || !receiverScope(sqlite, dir, rec, a)) return;
  const p = goalAssignmentProgress(sqlite, a.item);
  if (!p || (p.phase !== "committed" && p.phase !== "settled") || !digest(p.result_sha256) ||
      !p.resume_watch || !digest(p.plan_revision) || !digest(p.hub_plan_sha256)) return;
  const output = await inspectRetainedGoalOutput(sqlite, dir, a, rec.goal, request,
    { resume_watch: p.resume_watch, plan_revision: p.plan_revision, hub_plan_sha256: p.hub_plan_sha256 });
  if (!output || output.receiver_sha256 !== a.receiver_sha256 || !isDeepStrictEqual(goalAssignmentProgress(sqlite, a.item), p)) return;
  return createHash("sha256").update(JSON.stringify(output)).digest("hex") === p.result_sha256 ? p.result_sha256 : undefined;
}

// A committed worker has surrendered its lease. Resolve the original decision
// for display and candidate selection only. Delivery must independently reopen
// the signed bytes through retainedDeliveryAuthority. Go and resume stay live-only.
function terminalOwnerRequest(sqlite: Database | null | undefined, dir: string, rec: ProgramRecord) {
  if (!sqlite || currentActor()?.kind !== "owner" || rec.complete !== true || typeof rec.goal !== "string") return null;
  try {
    const request = hubGoalRequest(rec.hub_request, dir, rec.goal);
    if (!request?.assignment || request.goal_sha256 !== rec.spec_sha256) return null;
    const saved = retainedOwnerGoal(sqlite, request.request_ref);
    const id = request.assignment.expectation_sha256;
    const go = rec.answers.findLast(a => a.hub_plan_sha256 !== undefined);
    if (!saved?.goal_assignment || !isDeepStrictEqual(saved.goal_request, request) ||
        !go || !digest(go.plan_revision) || hubPlanConsent(rec, id) !== "approved" ||
        retainedGoalDecision(sqlite, request, go.plan_revision, id) === null) return null;
    const a = saved.goal_assignment;
    if (request.assignment.receiver_sha256) {
      if (!normalReceiver(sqlite, a) || !receiverScope(sqlite, dir, rec, a)) return null;
      const progress = goalAssignmentProgress(sqlite, a.item);
      if (progress?.phase !== "committed" && progress?.phase !== "settled") return null;
    } else if (!terminalWriterResult(sqlite, dir, a, request)) return null;
    return request;
  } catch { return null; }
}

function exactPlanDecision(sqlite: Database, request: HubGoalRequest, dir: string, rec: ProgramRecord) {
  const assignment = request.assignment;
  if (currentActor()?.kind !== "owner" || !assignment || !currentOwnerStart(sqlite, request, dir) ||
      !isDeepStrictEqual(rec.hub_request, request) || rec.spec_sha256 !== request.goal_sha256) return;
  const saved = rec.answers.findLast(a => a.hub_plan_sha256 !== undefined);
  if (!saved || !digest(saved.plan_revision) || !digest(saved.outcome_id) || saved.outcome_id !== assignment.expectation_sha256 ||
      hubPlanConsent(rec, saved.outcome_id) === "awaiting") return;
  const state = planOutcomeState({ path: programRecordPath(dir, rec.goal), rec });
  if (state.state !== "confirmed" || state.outcome.id !== saved.outcome_id) return;
  const receipt = goalDecision(sqlite, request, saved.plan_revision, saved.outcome_id);
  if (receipt.id === null && (hubPlanConsent(rec, saved.outcome_id) !== "recorded" || rec.complete || rec.wanted === "stopped" ||
      (rec.workspace && !isDeepStrictEqual(captureWorkspaceApproval(dir, rec, childEnv()), rec.workspace_approval)) ||
      (assignment.workspace_sha256 && !writerReviewCurrent(sqlite, rec)))) return;
  return { state: receipt.id === null ? "pending_retention" as const : "retained" as const,
    item_id: receipt.item, operator: receipt.requester, request_ref: assignment.request_ref,
    assignment_sha256: assignment.assignment_sha256, revision: saved.plan_revision, outcome_id: saved.outcome_id };
}

function retainGoalDecision(sqlite: Database, request: HubGoalRequest, revision: string, outcomeId: string, dir: string, goal: string): void {
  sqlite.transaction(() => {
    if (currentActor()?.kind !== "owner" || !currentOwnerStart(sqlite, request, dir)) throw new Error("Owner assignment unavailable");
    const { id, org, target, detail } = goalDecision(sqlite, request, revision, outcomeId);
    if (id !== null) return;
    if (request.assignment?.workspace_sha256) {
      const rec = readGoalResume(dir, goal)?.program.rec;
      if (!rec || !isDeepStrictEqual(rec.hub_request, request) || !writerReviewCurrent(sqlite, rec) ||
          hubPlanConsent(rec, outcomeId) !== "recorded" || rec.answers.findLast(a => a.hub_plan_sha256)?.plan_revision !== revision ||
          !isDeepStrictEqual(captureWorkspaceApproval(dir, rec, childEnv()), rec.workspace_approval))
        throw new Error("The reviewed writer assignment changed before consent was retained");
    }
    const written = recordGoalOwnerAction(sqlite, { org, kind: "goal.plan", target, result: "ok", detail });
    if (retainedGoalDecision(sqlite, request, revision, outcomeId) !== written) throw new Error("Plan approval not retained");
  }).immediate();
}

/** Read only the exact retained assignment, even after its original worker lease ends. */
function assignmentWork(sqlite: Database | null | undefined, db: Db, dir: string, rec: ProgramRecord, verifiedReceiver?: string) {
  if (!sqlite || currentActor()?.kind !== "owner") return;
  const request = typeof rec.goal === "string" && hubGoalRequest(rec.hub_request, dir, rec.goal);
  if (!request || !request.assignment || request.goal_sha256 !== rec.spec_sha256) return;
  try {
    return sqlite.transaction(() => {
      const saved = retainedOwnerGoal(sqlite, request.request_ref);
      const a = saved?.goal_assignment;
      if (!saved || !a || !isDeepStrictEqual(request, saved.goal_request) || tenantOf(db, a.repo) !== a.org) return;
      const row = sqlite.query(`select state, change_id, held_reason, lease_expires_at, created_at from queue_items
        where id=? and org_id=? and repo=? and ref=? and trace_id=? and kind in ('start','goal')`)
        .get(a.item, a.org, a.repo, a.change, a.trace_id) as { state: string; change_id: string | null; held_reason: string | null; lease_expires_at: string | null; created_at: string } | null;
      if (!row) return;
      const paired = !!a.receiver_sha256 && normalReceiver(sqlite, a);
      const receiver = paired ? receiverScope(sqlite, dir, rec, a) : undefined;
      const agreement = goalOutcomeView({ ...saved.goal_expectation, id: a.expectation_sha256, observation: "pending" }, a.goal_sha256);
      const identity = { repo: a.repo, item_id: a.item, operator: a.requester, request_ref: "req-" + a.invocation,
        ...(receiver ? { program_id: a.goal_sha256.slice(0, 16), receiver_sha256: receiver.receiver_sha256 } : {}),
        ...(a.workspace_sha256 && row.state === "done" && terminalWriterResult(sqlite, dir, a, request)
          ? { program_id: a.goal_sha256.slice(0, 16), workspace_sha256: a.workspace_sha256 } : {}),
        assignment_sha256: request.assignment!.assignment_sha256, ...(agreement ? { agreement } : {}),
        ...(row.change_id && /^[A-Za-z0-9._:-]{1,128}$/.test(row.change_id) ? { change_id: row.change_id } : {}) };
      const state = (paired && !receiver) || startRight(db, a.org, a.requester, [a.repo]) !== "ok" ||
          consentWithdrawn(sqlite, a.org, a.requester, row.created_at) ? "access_unavailable"
        : row.state === "done" || row.state === "failed" || row.state === "cancelled" ? row.state
        : stoppedFor(sqlite, { org: a.org, goal: a.goal_sha256.slice(0, 16) }) || queueSettings(sqlite).halted ? "paused"
        : row.state === "queued" ? row.held_reason ? "held" : "waiting"
        : row.state === "leased" && isDeepStrictEqual(liveGoalAssignment(sqlite, a), request.assignment) ? "leased" : "unknown";
      const progress = goalAssignmentProgress(sqlite, a.item);
      const terminalPaired = paired && row.state === "done";
      const receiverConfirmed = !!receiver && (state === "leased" || (terminalPaired && digest(verifiedReceiver) &&
        verifiedReceiver === progress?.result_sha256 && (progress.phase === "committed" || progress.phase === "settled")));
      const shownProgress: typeof progress = paired && !receiver ? undefined : terminalPaired && !receiverConfirmed && progress ? { phase: "reconcile" as const,
        lease_epoch: progress.lease_epoch, worker_claim_sha256: progress.worker_claim_sha256, updated_at: progress.updated_at } : progress;
      let approval_history;
      // Keep past approval evidence separate from live authorization. A lost
      // audit receipt or an expired lease can never reopen a decision action.
      const leaseEnded = ["done", "failed", "cancelled"].includes(row.state) || (row.state === "queued" && row.lease_expires_at === null) ||
        (row.state === "leased" && isoTime(row.lease_expires_at) && Date.parse(row.lease_expires_at) <= Date.now());
      if (leaseEnded && state !== "access_unavailable") {
        const answer = rec.answers?.findLast(answer => answer.hub_plan_sha256 !== undefined);
        const path = programRecordPath(dir, rec.goal);
        const agreement = planOutcomeState({ path, rec });
        if (answer && digest(answer.plan_revision) && answer.outcome_id === a.expectation_sha256 &&
            agreement.state === "confirmed" && agreement.outcome.id === answer.outcome_id &&
            hubPlanConsent(rec, answer.outcome_id) !== "awaiting" &&
            (a.receiver_sha256 ? !!progress && progress.worker_claim_sha256 === a.worker_claim_sha256 &&
              progress.plan_revision === answer.plan_revision && retainedGoalCheckouts(sqlite, a, dir) :
              localGoalClaimCurrent(sqlite, a) && localCheckoutMatches(sqlite, a, dir, request.checkout_sha256)) &&
            retainedGoalDecision(sqlite, request, answer.plan_revision, answer.outcome_id) !== null &&
            isDeepStrictEqual(readRecord(path), rec))
          approval_history = { state: "retained" as const, revision: answer.plan_revision, outcome_id: answer.outcome_id };
      }
      return { ...identity, state, ...(receiverConfirmed ? { receiver } : {}), ...(shownProgress ? { progress: shownProgress } : {}), ...(approval_history ? { approval_history } : {}) };
    })();
  } catch { return undefined; }
}

const shipId = (v: unknown): v is string => typeof v === "string" && /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(v);
const isoTime = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;

function outcomeRepair(raw: unknown, opened: number, now: number): Rec | null {
  const r = object(raw);
  if (!r || !shipId(r.record) || typeof r.reference !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(r.reference) ||
      !isoTime(r.reported_at) || Date.parse(r.reported_at) < opened || Date.parse(r.reported_at) > now) return null;
  const by = typeof r.by === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,79}$/.test(r.by) && r.by.trim() === r.by ? r.by : undefined;
  const allowed_by = typeof r.allowed_by === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._@+-]{0,79}$/.test(r.allowed_by) ? r.allowed_by : undefined;
  return { record: r.record, reference: r.reference, reported_at: r.reported_at, ...(by ? { by } : {}), ...(allowed_by ? { allowed_by } : {}) };
}

function outcomeReplacement(raw: unknown, goal: string, expectation: string, service: string, where: string, now: number): Rec | null {
  const r = object(raw), source = object(r?.source);
  // A rehearsal replaces in preview or staging; a permitted deployment replaces in production.
  if (!r || !source || r.scope !== (where === "production" ? "deployment" : "rehearsal") || r.goal_sha256 !== goal || r.expectation_sha256 !== expectation ||
      r.target !== service || r.environment !== where ||
      !shipId(r.move) || !shipId(source.move) || source.move === r.move || !shipId(source.miss) || !digest(source.miss_sha256) ||
      !isoTime(r.deployed_at) || !isoTime(source.opened_at) || r.deployed_at < source.opened_at || Date.parse(r.deployed_at) > now ||
      ![r.composite_sha256, r.release_sha256, r.installation_sha256, r.boundary_sha256,
        source.composite_sha256, source.release_sha256, source.installation_sha256, source.boundary_sha256].every(digest) ||
      r.installation_sha256 === source.installation_sha256 || r.boundary_sha256 === source.boundary_sha256 ||
      r.release_sha256 === source.release_sha256 || r.composite_sha256 === source.composite_sha256) return null;
  const repair = outcomeRepair(r.repair, Date.parse(r.deployed_at), now);
  if ((r.repair !== undefined && !repair) || repair?.record === source.miss) return null;
  const { state } = r, first = object(r.first_window);
  if (state === "awaiting_reference" ? !!repair || r.first_window !== undefined
      : state === "awaiting_observation" ? !repair || r.first_window !== undefined
      : (state !== "missed_again" && state !== "restored") || (state === "restored" && !repair) || !first) return null;
  let first_window: Rec | undefined;
  if (first) {
    if (!shipId(first.record) || first.record === repair?.record || first.record === source.miss || !digest(first.sha256) ||
        (state === "missed_again" ? first.state !== "missed" : first.state !== "met") ||
        !isoTime(first.started_at) || !isoTime(first.admitted_at) || first.started_at < r.deployed_at ||
        (repair && first.admitted_at < String(repair.reported_at)) ||
        (state === "restored" && first.started_at < String(repair?.reported_at)) ||
        first.admitted_at <= first.started_at || Date.parse(first.admitted_at) > now) return null;
    first_window = { record: first.record, sha256: first.sha256, started_at: first.started_at, admitted_at: first.admitted_at, state: first.state };
  }
  return { scope: r.scope, goal_sha256: goal, expectation_sha256: expectation, move: r.move, target: service, environment: where,
    composite_sha256: r.composite_sha256, release_sha256: r.release_sha256, installation_sha256: r.installation_sha256,
    boundary_sha256: r.boundary_sha256, deployed_at: r.deployed_at, state,
    source: { move: source.move, boundary_sha256: source.boundary_sha256, installation_sha256: source.installation_sha256,
      composite_sha256: source.composite_sha256, release_sha256: source.release_sha256, miss: source.miss, miss_sha256: source.miss_sha256,
      opened_at: source.opened_at }, ...(repair ? { repair } : {}), ...(first_window ? { first_window } : {}) };
}

function outcomeIncident(raw: unknown, current: { record: string; sha256: string; start: number; observed: number; meets: boolean;
  prior_misses: number; generation: number; admitted: number; window: number; replacement: Rec | null }, now: number): Rec | null {
  const incident = object(raw);
  if (!incident) return null;
  const { miss, miss_sha256, opened_at, state, restored_by } = incident;
  const source = object(current.replacement?.source);
  const predecessor = source?.miss === miss && source?.miss_sha256 === miss_sha256 && source?.opened_at === opened_at;
  if (!shipId(miss) || !digest(miss_sha256) || !isoTime(opened_at) || Date.parse(opened_at) > now ||
      (miss === current.record ? current.meets || miss_sha256 !== current.sha256 || Date.parse(opened_at) < current.observed
        : current.prior_misses === 0 && !predecessor)) return null;
  const repair = outcomeRepair(incident.repair, Date.parse(opened_at), now);
  if ((incident.repair !== undefined && !repair) || repair?.record === miss || repair?.record === current.record) return null;
  const gate = Math.max(Date.parse(opened_at), repair ? Date.parse(String(repair.reported_at)) : 0);
  const origin = object(incident.origin), recovered = object(incident.restored);
  const result: Rec = { miss, miss_sha256, opened_at, state, ...(repair ? { repair } : {}) };
  if (incident.origin !== undefined) {
    if (!origin || !shipId(origin.record) || origin.record === miss || !digest(origin.sha256) ||
        !isoTime(origin.admitted_at) || origin.admitted_at > opened_at ||
        typeof origin.generation !== "number" || !Number.isSafeInteger(origin.generation) ||
        origin.generation < 1 || origin.generation >= current.generation || current.prior_misses === 0) return null;
    result.origin = { record: origin.record, sha256: origin.sha256, admitted_at: origin.admitted_at, generation: origin.generation };
  }
  if (state === "target_restored") {
    if (!repair || !current.meets || !shipId(restored_by) || current.start < gate) return null;
    if (!recovered) {
      if (incident.restored !== undefined || restored_by !== current.record) return null;
    } else {
      if (recovered.record !== restored_by || restored_by === miss || !digest(recovered.sha256) ||
          !isoTime(recovered.started_at) || !isoTime(recovered.admitted_at) ||
          typeof recovered.generation !== "number" || !Number.isSafeInteger(recovered.generation) ||
          recovered.generation < 1 || recovered.generation > current.generation ||
          (!predecessor && origin && recovered.generation <= Number(origin.generation)) ||
          Date.parse(recovered.started_at) < gate ||
          Date.parse(recovered.admitted_at) - Date.parse(recovered.started_at) < current.window ||
          Date.parse(recovered.admitted_at) > current.admitted ||
          (recovered.generation === current.generation ? restored_by !== current.record || recovered.sha256 !== current.sha256 ||
            Date.parse(recovered.started_at) !== current.start || Date.parse(recovered.admitted_at) !== current.admitted
            : restored_by === current.record || Date.parse(recovered.started_at) +
              (current.generation - recovered.generation) * current.window > current.start)) return null;
      result.restored = { record: restored_by, sha256: recovered.sha256, admitted_at: recovered.admitted_at,
        started_at: recovered.started_at, generation: recovered.generation };
    }
    result.restored_by = restored_by;
  } else if (current.meets || (miss !== current.record && !predecessor) || restored_by !== undefined || incident.restored !== undefined ||
      (state !== "open" && state !== "awaiting_observation") || (state === "awaiting_observation") !== !!repair) return null;
  return result;
}

const observerDigest = (observer: NonNullable<import("../../../../../loki-ts/src/plan/record.ts").OutcomeExpectation["observer"]>) =>
  createHash("sha256").update(JSON.stringify(observer)).digest("hex");

/** Keep the status projection independent of raw observer reports, signer material and paths. */
export function goalOutcomeView(raw: unknown, goal: string, now = Date.now()): Rec | null {
  const value = object(raw);
  if (!value || !digest(goal)) return null;
  const { id, observation, measurement, goal_sha256, request_ref, owner, metric, baseline, direction, target, window_seconds } = value;
  const observer = object(value.observer);
  const expectation = outcomeInput({ goal_sha256, request_ref, owner, metric, baseline, direction, target, window_seconds,
    ...(observer ? { observer: { public_key: observer.public_key, target: observer.target, environment: observer.environment,
      min_samples: observer.min_samples, max_age_s: observer.max_age_s } } : {}),
    ...(value.terms !== undefined ? { terms: value.terms } : {}) }, goal);
  if (!expectation || (value.observer !== undefined && !observer) || id !== outcomeId(expectation)) return null;
  const { observer: configured, ...agreement } = expectation;
  const view: Rec = { ...agreement, id, observation: observation === "pending" ? "pending" : "unavailable" };
  if (!configured) return view;
  const { public_key: _key, ...scope } = configured;
  view.observer = { observer_sha256: observerDigest(configured), ...scope };
  const replacement = outcomeReplacement(value.replacement, goal, String(id), scope.target, scope.environment, now);
  if (value.replacement !== undefined && !replacement) return { ...view, observation: "unavailable" };
  const m = object(measurement);
  if (!m || !["met", "missed", "stale"].includes(String(observation))) {
    if (replacement && !m && observation === "pending" &&
        (replacement.state === "awaiting_reference" || replacement.state === "awaiting_observation")) view.replacement = replacement;
    else if (replacement) view.observation = "unavailable";
    return view;
  }
  const { scope: source, move, target: service, environment, record, value: count, samples, generation, sha256,
    started_at, ended_at, observed_at, expires_at, prior_misses, expectation_sha256, goal_sha256: measuredGoal,
    composite_sha256, release_sha256, installation_sha256, boundary_sha256 } = m;
  if ((source !== "deployment" && source !== "rehearsal") || measuredGoal !== goal || expectation_sha256 !== id ||
      service !== scope.target || environment !== scope.environment ||
      ![sha256, composite_sha256, release_sha256, installation_sha256, boundary_sha256].every(digest) ||
      !shipId(move) || !shipId(record) || !digest(sha256) ||
      typeof count !== "number" || !Number.isFinite(count) ||
      typeof samples !== "number" || !Number.isSafeInteger(samples) || samples < scope.min_samples ||
      typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 ||
      typeof prior_misses !== "number" || !Number.isSafeInteger(prior_misses) || prior_misses < 0 || prior_misses >= generation)
    return view;
  const times = [started_at, ended_at, observed_at, expires_at];
  if (!times.every(isoTime)) return view;
  const [start, end, observed, expiry] = (times as string[]).map(t => Date.parse(t)) as [number, number, number, number];
  const meets = direction === "increase" ? count >= expectation.target : count <= expectation.target;
  if (end - start !== expectation.window_seconds * 1000 || !(end <= observed && observed <= now && observed < expiry) ||
      expiry - end !== scope.max_age_s * 1000 || (observation !== "stale" && meets !== (observation === "met")) ||
      (source === "rehearsal" && environment === "production")) return view;
  const t = object(m.timing);
  let timing: Rec | undefined;
  let admitted = observed;
  if (m.timing !== undefined) {
    if (!t || !isoTime(t.deployed_at) || !isoTime(t.admitted_at) ||
        Date.parse(t.deployed_at) > start || Date.parse(t.admitted_at) < observed ||
        Date.parse(t.admitted_at) >= expiry || Date.parse(t.admitted_at) > now) return view;
    admitted = Date.parse(t.admitted_at);
    timing = { deployed_at: t.deployed_at, admitted_at: t.admitted_at };
    if (t.goal_opened_at !== undefined) {
      if (!isoTime(t.goal_opened_at) || t.goal_opened_at > t.deployed_at) return view;
      timing.goal_opened_at = t.goal_opened_at;
    }
    for (const key of ["first_met_at", "first_restored_at"] as const) {
      const value = t[key];
      if (value === undefined) continue;
      if (!isoTime(value) || Date.parse(value) < Date.parse(t.deployed_at) + expectation.window_seconds * 1000 ||
          value > t.admitted_at) return view;
      timing[key] = value;
    }
    if (typeof timing.first_restored_at === "string" &&
        (typeof timing.first_met_at !== "string" || timing.first_met_at > timing.first_restored_at)) return view;
  }
  if (replacement) {
    if (!timing || source !== replacement.scope || !["missed_again", "restored"].includes(String(replacement.state)) ||
        replacement.move !== move ||
        replacement.composite_sha256 !== composite_sha256 || replacement.release_sha256 !== release_sha256 ||
        replacement.installation_sha256 !== installation_sha256 || replacement.boundary_sha256 !== boundary_sha256 ||
        replacement.deployed_at !== timing.deployed_at) return view;
    const first = object(replacement.first_window);
    const window = expectation.window_seconds * 1000;
    if (!first || Date.parse(String(first.admitted_at)) - Date.parse(String(first.started_at)) < window ||
      (first.state === "met" && timing.first_met_at !== first.admitted_at) ||
      (generation === 1
      ? first.record !== record || first.sha256 !== sha256 || first.started_at !== started_at || Date.parse(String(first.admitted_at)) !== admitted || first.state !== (meets ? "met" : "missed")
      : first.record === record || Date.parse(String(first.admitted_at)) > admitted ||
        Date.parse(String(first.started_at)) + (generation - 1) * window > start ||
        (first.state === "missed" && prior_misses < 1))) return view;
  }
  const incident = outcomeIncident(m.incident, { record, sha256, start, observed, meets, prior_misses, generation, admitted,
    window: expectation.window_seconds * 1000, replacement }, now);
  if ((m.incident !== undefined || !meets || prior_misses > 0) && !incident) return view;
  if (timing?.first_restored_at && (incident?.state !== "target_restored" ||
    timing.first_restored_at !== (object(incident.restored)?.admitted_at ?? timing.admitted_at))) return view;
  return { ...view, ...(replacement && expiry > now && observation !== "stale" ? { replacement } : {}), observation: expiry <= now && observation !== "missed" ? "stale" : observation, measurement: { scope: source, move, target: service, environment, record, value: count,
    samples, generation, sha256, started_at, ended_at, observed_at, expires_at, prior_misses, expectation_sha256,
    goal_sha256: measuredGoal, composite_sha256, release_sha256, installation_sha256, boundary_sha256, ...(incident ? { incident } : {}), ...(timing ? { timing } : {}) } };
}

export type GoalBucket = "needs" | "running" | "delivered" | "history";
type OpenBreach = { miss: unknown; opened_at: string; environment: string; unread?: true; /** a repair of it waits in Proposals */ proposed?: true };
type GoalFinishInput = { state?: unknown; outcome_required?: unknown; ledger?: unknown; outcome_breach?: OpenBreach };
export function goalOutcomeFinish(g: GoalFinishInput, now = Date.now()) {
  const outcome = object(object(g.ledger)?.outcome);
  if (g.state !== "finished" || (!g.outcome_required && !outcome)) return null;
  const m = object(outcome?.measurement);
  const environment = m?.environment === "preview" || m?.environment === "staging" || m?.environment === "production" ? m.environment : null;
  const valid = !!environment && !!m && (m.scope === "deployment" || m.scope === "rehearsal") &&
    digest(m.sha256) && typeof m.value === "number" && Number.isFinite(m.value) &&
    typeof outcome?.target === "number" && Number.isFinite(outcome.target) &&
    (outcome.direction === "increase" || outcome.direction === "decrease") &&
    typeof m.expires_at === "string" && Number.isFinite(Date.parse(m.expires_at));
  if (!valid) return { state: outcome?.observation === "pending" ? "pending" as const : "unavailable" as const, environment: null };
  const meet = outcome!.direction === "increase" ? Number(m.value) >= Number(outcome!.target) : Number(m.value) <= Number(outcome!.target);
  const expires_at = String(m.expires_at);
  // A reading, never a statement about now. A retained miss travels with it, so a recovery cannot hide it.
  const missed_at = object(m.incident)?.opened_at;
  const read = isoTime(m.observed_at) ? { last: { metric: String(outcome!.metric), value: Number(m.value), target: Number(outcome!.target),
    direction: outcome!.direction as "increase" | "decrease", observed_at: m.observed_at, ...(isoTime(missed_at) ? { missed_at } : {}),
    ...(m.scope === "rehearsal" ? { rehearsal: true as const } : {}) } } : {};
  // The next window cannot end sooner than one agreed length after the last, and the last reading counts until it expires.
  const window = outcome!.window_seconds;
  const due = m.scope === "deployment" && typeof window === "number" && window >= 1 && isoTime(m.ended_at)
    ? Math.max(Date.parse(expires_at), Date.parse(m.ended_at) + window * 1000) : null;
  const overdue: { reading_due_at?: string } = due !== null && due <= now ? { reading_due_at: new Date(due).toISOString() } : {};
  if (outcome!.observation === "stale" || Date.parse(expires_at) <= now)
    return { state: meet ? "stale" as const : "stale_missed" as const, environment, expires_at, ...read, ...overdue };
  if (!meet && outcome!.observation === "missed") return { state: "missed" as const, environment, expires_at, ...read };
  if (meet && outcome!.observation === "met") return { state: m.scope === "rehearsal" ? "rehearsal" as const : "met" as const, environment, expires_at, ...read };
  return { state: "unavailable" as const, environment: null };
}
/** An expired rehearsal miss: nothing later measures it on its own, so it keeps waiting on a person. */
export const rehearsalStillMissed = (o: ReturnType<typeof goalOutcomeFinish>): boolean => o?.state === "stale_missed" && !!(o as { last?: { rehearsal?: true } }).last?.rehearsal;
/** The one rule for which list a goal is on, by the same names as a piece of work (work.ts waitingOf). It waits on a person whether or not its process is still alive:
 *  an open question of a part or about the goal, a line Loki wants to leave out, a hold (sign-in, credit, the spending cap), an answer it waits for, or a plan it shows before it builds (while its process counts the time). A usage limit is the provider's wait, so the goal is still running.
 *  Finished measured goals depend on their current evidence. */
export function goalBucket(g: GoalFinishInput & { wanted?: unknown; questions?: unknown; waiting_for?: unknown; plan_waits?: unknown }): GoalBucket {
  const asks = (g.ledger as { asks?: { open?: unknown } } | null | undefined)?.asks?.open, asked = Array.isArray(asks) && asks.some((a: { kind?: unknown } | null) => a?.kind === "question" || a?.kind === "drop");
  const why = (g.waiting_for as { reason?: unknown } | null | undefined)?.reason;
  if (g.state === "finished") {
    if (g.outcome_breach) return "needs";
    const outcome = goalOutcomeFinish(g);
    return !outcome || outcome.state === "met" ? "delivered" : outcome.state === "missed" || rehearsalStillMissed(outcome) || ("reading_due_at" in outcome && outcome.reading_due_at) ? "needs" : "history";
  }
  if (g.wanted === "stopped") return "history";
  if ((Array.isArray(g.questions) && g.questions.length > 0) || asked || g.wanted === "held" || why === "login" || why === "an answer") return "needs";
  return g.state === "stopped" ? "history" : g.plan_waits === true ? "needs" : "running";
}
/** Who gave the words, as the goal's record keeps it: what they agree to leave out is read back as agreed by them. */
const inHub = (): string => { const who = actorLabel(); return `${who.startsWith("service:") ? "a person" : who === "owner" ? "the owner" : who} in the Loki Hub`; };
/** The build has started: some part has an attempt, a run or a result, so a line can no longer be changed before it. */
const built = (rec: ProgramRecord): boolean => (rec.waves ?? []).some((w) => Object.values(w.parts ?? {}).some((x) => !!x.attempt || !!x.run_id || x.state === "started" || x.state === "done"));
/** The plan was shown and waits for a person, and nobody's go was read yet (reading it answers the plan's own ask, plan/ledger.ts applyAnswers): the one rule for the goal's page, Needs you, Work and Montrics. */
const planWaits = (rec: ProgramRecord): boolean => {
  const ask = rec.asks?.findLast((q) => q.kind === "plan");
  return !!rec.plan?.shown?.waits && (rec.hub_request !== undefined ? !!ask : !built(rec)) &&
    !ask?.answered && rec.wanted !== "stopped" && rec.complete !== true;
};
/** Since when each thing the goal asks waits: its open asks by their id, the newest open hold as "hold", and the plan it showed as "plan". What the record gives no time for is not in it. */
const askedAt = (rec: ProgramRecord): Record<string, string> => ({
  ...Object.fromEntries((rec.asks ?? []).filter((q) => !q.answered && q.at).flatMap((q) => [[q.id, q.at], ...(q.kind === "hold" || q.kind === "repository" ? [["hold", q.at]] : [])])),
  ...(rec.plan?.shown?.at ? { plan: rec.plan.shown.at } : {}),
});
/** A goal is in a repository (owner/name, or a folder's name) by its folder's origin, else by the folder's own name. */
export function goalInRepo(g: Pick<GoalView, "repo" | "origin">, repo: string): boolean {
  const r = repo.toLowerCase(), o = (g.origin ?? "").toLowerCase(), n = g.repo.toLowerCase();
  return n === r || (o ? o === r || o.endsWith(`/${r}`) : n.endsWith(`/${r}`) || r.endsWith(`/${n}`));
}
/** The goal a change is a part of: every part run of a goal carries the change id program-<the goal's id>. Null for any other change. */
export const goalOfChange = (changeId: string | null | undefined): string | null => /^program-([0-9a-f]{16})$/.exec(changeId ?? "")?.[1] ?? null;

/** Every folder on this machine that may hold a goal. */
export const goalCheckouts = (db: Db, repoDir: string): Checkout[] => checkoutsWith(db, repoDir, "milestones");
/** Every folder this Hub knows on this machine, by its real path, each once. */
function knownFolders(db: Db, repoDir: string): { dir: string; own: string }[] {
  const out = new Map<string, { dir: string; own: string }>();
  const add = (p: string, name?: string): void => { try { const dir = realpathSync(p); if (!out.has(dir) && statSync(dir).isDirectory()) out.set(dir, { dir, own: name ?? basename(dir) }); } catch { /* moved or deleted */ } };
  for (const r of db.select({ p: localRepos.realpath, n: localRepos.name }).from(localRepos).all()) add(r.p, r.n);
  for (const p of [repoDir, ...registryRepos(), ...registeredCheckouts()]) add(p);
  return [...out.values()];
}
/** The known folders a goal may be given for the repository it asks about: the folder's own name, its origin's owner/name or name is the asked one.
 *  Never the goal's own folder (`own`), a worktree or a folder that is no checkout: the goal would refuse it and ask again. */
export function foldersNamed(db: Db, repoDir: string, name: string, own: string): string[] {
  const want = name.toLowerCase();
  let home = own; try { home = realpathSync(own); } catch { /* the goal's folder moved */ }
  return knownFolders(db, repoDir).map((c) => c.dir).filter((dir) => {
    if (dir === home || managedWorktree(dir) || !ownCheckout(dir) || dir.includes("\n")) return false;
    const slug = originSlug(dir)?.toLowerCase() ?? "";
    return [basename(dir).toLowerCase(), slug, slug.slice(slug.indexOf("/") + 1)].includes(want);
  }).sort();
}
/** The repository a held goal asks about, from the words `loki status` sets; null when they name none. */
const askedRepo = (held: unknown): string | null => (typeof held === "string" ? / names the repository "([^"\s]+)"/.exec(held)?.[1] ?? null : null);
/** Every folder on this machine whose .loki folder has this part: the ones this Hub discovered, the registered projects, and every folder a `loki start` ran in
 *  (so a new clone is found before the Hub is restarted). Existing folders only, each once; Loki's own worktrees hold parts of work, never the whole. */
export function checkoutsWith(db: Db, repoDir: string, part: "milestones" | "transform"): Checkout[] {
  const all = knownFolders(db, repoDir).filter((c) => existsSync(join(c.dir, ".loki", part)) && !managedWorktree(c.dir)), tail = (dir: string, n: number): string => dir.split("/").slice(-n).join("/");
  const named = all.map((c) => { // two folders called good are shown as x/good and y/good, with as many folders above as it takes to tell them apart
    const same = all.filter((o) => o.own === c.own); let n = 2;
    while (same.length > 1 && n < 64 && new Set(same.map((o) => tail(o.dir, n))).size < same.length) n++;
    return { ...c, name: same.length > 1 ? tail(c.dir, n) : c.own };
  });
  return named.sort((a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir));
}
/** The folders a person means by `repo`: the name the list shows, else the folder's own name or the end of its path (a name grows when a namesake appears). */
const calledBy = <T extends Checkout>(at: T[], repo: string): T[] => { const exact = at.filter((c) => c.name === repo); return exact.length ? exact : at.filter((c) => c.own === repo || c.dir.endsWith(`/${repo}`)); };
/** A goal's record: its fields, null when the file is not there or is not a goal's, "damaged" when it is there and cannot be read. */
function readRecord(path: string): Rec | "damaged" | null {
  let text: string; try { text = readFileSync(path, "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "damaged"; }
  try { const r = JSON.parse(text) as Rec | null; return r && Array.isArray(r.waves) && Array.isArray(r.acceptance) && typeof r.goal === "string" ? r : null; } catch { return "damaged"; }
}
/** The sentence for a folder's records that cannot be read, or null. `loki status` passes over such a file without a word. */
function damagedIn(dir: string): string | null {
  let names: string[] = []; try { names = readdirSync(join(dir, ".loki", "milestones")); } catch { return null; }
  const bad = names.filter((n) => /^[0-9a-f]{16}\.json$/.test(n) && readRecord(join(dir, ".loki", "milestones", n)) === "damaged").sort().map((n) => `.loki/milestones/${n}`);
  return !bad.length ? null : bad.length === 1 ? `The record of a goal in this folder is damaged and cannot be read (${bad[0]}).` : `The records of ${bad.length} goals in this folder are damaged and cannot be read (${bad.join(", ")}).`;
}
/** The one folder named `repo` whose record is for this goal, so a continued goal starts where it was even when two folders share a name; else null. */
export function goalFolder(db: Db, repoDir: string, repo: string, goal: string): string | null {
  const hits = calledBy(goalCheckouts(db, repoDir).filter((c) => existsSync(programRecordPath(c.dir, goal))), repo);
  return hits.length === 1 ? hits[0]!.dir : null;
}

/** The line of a failed command that says what went wrong: the last one that names an error or that Loki wrote, else the last one left once Bun's banner,
 *  the stack and the source lines it prints around an error are taken out; null when nothing is left. */
function reasonIn(err: string): string | null {
  const left = redactSecrets(err.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")).split("\n").map((l) => l.trim()).filter((l) => l && !/^(?:Bun v\d|at |\d+ \||\^+$)/.test(l));
  return (left.findLast((l) => /^(?:\w*error|loki)\b/i.test(l)) ?? left.at(-1))?.replace(/^error: /, "").slice(0, 300) ?? null;
}

/** `loki status --json` in one folder: fixed argv, no shell, no Hub secrets. Never rejects; what went wrong is a sentence for a person. */
export function askStatus(bin: string, dir: string, timeoutMs = STATUS_TIMEOUT_MS): Promise<Answer> {
  return new Promise((resolve) => {
    let out = "", err = "", done = false, timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (a: Answer): void => { if (!done) { done = true; clearTimeout(timer); resolve(a); } };
    const env = { ...childEnv(), LOKI_CONTROL: "0", LOKI_TELEMETRY_DISABLED: "true" }; // it need not look for this Hub, and nobody ran a command: a page that reads is not usage
    for (const k of ["LOKI_DIR", "LOKI_E10_REPO_DIR"]) delete (env as NodeJS.ProcessEnv)[k]; // a Hub started inside a run would otherwise answer every folder with that run's
    let child: ReturnType<typeof spawn>;
    try { child = spawn(bin, ["status", "--json"], { cwd: dir, env, shell: false, stdio: ["ignore", "pipe", "pipe"] }); } catch { return finish({ why: "The loki command could not be run there." }); }
    timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } finish({ why: `Loki did not answer there within ${Math.round(timeoutMs / 1000)} seconds. Run loki status in that folder to see why.` }); }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => { if (out.length < MAX_OUT) out += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { err = (err + d.toString("utf8")).slice(-4000); });
    child.on("error", () => finish({ why: "The loki command could not be run there." }));
    child.on("close", (code) => {
      try {
        const j = JSON.parse(out.split("\n").findLast((l) => l.startsWith("{")) ?? "") as Rec, p = j.program as Rec | undefined;
        return finish({ program: p && typeof p === "object" && typeof p.program_id === "string" && ID.test(p.program_id) && typeof p.goal === "string" ? p : null });
      } catch { /* said below */ }
      const said = reasonIn(err);
      finish({ why: code ? `Loki could not read that folder${said ? `: ${said}` : ". Run loki status there to see why."}` : "Loki's answer there could not be read. Run loki status in that folder to see why." });
    });
  });
}

/** What `loki status` reads of a folder's goals, as one string that differs when any of it did: every file beside the records, whether each open goal's driver
 *  is alive, and the events and receipt of every part's run (a part that started and has no run id yet may be any run there). Reads and stats only. */
export function goalStamp(dir: string): string {
  const box = join(dir, ".loki", "milestones"), out: string[] = [];
  const mark = (p: string): void => { try { const s = statSync(p); out.push(`${p}:${s.ino}:${s.size}:${s.mtimeMs}`); } catch { out.push(`${p}:-`); } };
  const names = (p: string): string[] => { try { return readdirSync(p).sort(); } catch { return []; } };
  const entries = names(box);
  if (entries.some(n => /^[0-9a-f]{16}\.outcome\.json$/.test(n))) {
    try { mark(shipFile(recordDir(repoId(dir)))); } catch { out.push("outcome journal path unavailable"); }
  }
  for (const n of entries) {
    mark(join(box, n));
    const rec = /^[0-9a-f]{16}\.json$/.test(n) ? readRecord(join(box, n)) as ProgramRecord | "damaged" | null : null;
    if (!rec || rec === "damaged") continue;
    try {
      const by = rec.opened_by;
      if (!rec.complete && by?.host === hostname() && by.pid > 1) { let up = true; try { process.kill(by.pid, 0); } catch (e) { up = (e as NodeJS.ErrnoException).code === "EPERM"; } out.push(`${by.pid}:${up}`); }
      for (const x of rec.waves.flatMap((w) => Object.values(w.parts ?? {}))) {
        const root = join(x.worktree || dir, ".loki", "runs");
        for (const r of x.run_id ? [x.run_id] : x.state === "started" ? names(root) : []) { mark(join(root, r, "events.jsonl")); mark(join(root, r, "receipt.json")); }
        if (x.result?.receipt) mark(resolve(dir, x.result.receipt));
      }
    } catch { /* a record of another shape: its own file is in the stamp */ }
  }
  return out.join("\n");
}
/** Nothing works on this folder's goal: there is none, or it is finished or stopped and its driver is gone. Only a file that changes can change such an answer. */
const atRest = (a: Answer | null | undefined): boolean => !!a && "program" in a && (a.program === null || (!object(a.program.ledger)?.outcome && (a.program.state === "finished" || a.program.state === "stopped") && (a.program.opened_by as { alive?: unknown } | undefined)?.alive !== true));

/** One reader per Hub: at most STATUS_AT_ONCE folders are asked at a time however many pages are open, and a question on its way is shared. An answer is kept
 *  while the folder's stamp is the same: STATUS_KEEP_MS for a goal that runs or waits and for a folder that could not be read; for a goal at rest until
 *  STATUS_REST_MS, and then the page still gets it at once and the folder is asked behind it. A changed stamp is always asked again and waited for. A page
 *  waits at most waitMs: then it gets the folder's answer from before (read_at says when that was), or null when there is none yet, and the question goes on
 *  for the next page. ask never rejects. forget() is called after an action, so the next page sees its effect.
 *  atOnce (the list): an earlier answer is given without waiting, whatever its age; unless it was read less than STATUS_KEEP_MS ago and the stamp is the same it says
 *  fresh: false and one read goes on behind it, never a second while one is on its way. */
type Dated = Answer & { read_at: string; fresh?: boolean };
export function statusReader(ask: (dir: string) => Promise<Answer>, now: () => number = Date.now, waitMs = STATUS_WAIT_MS, stamp: (dir: string) => string = goalStamp): { read: (dir: string, atOnce?: boolean) => Promise<Dated | null>; forget: (dir: string) => void } {
  /** behind: asked only because a goal at rest was asked long ago, so no page waits for it. */
  type Asked = { p: Promise<Dated>; at: number | null; got: Dated | null; stamp: string; behind: boolean };
  const kept = new Map<string, Asked>(), waiting: (() => void)[] = [];
  let active = 0;
  const turn = async (dir: string): Promise<Answer> => {
    if (active >= STATUS_AT_ONCE) await new Promise<void>((go) => waiting.push(go)); else active++; // a finished one hands its place to the next in line
    try { return await ask(dir); } finally { const next = waiting.shift(); if (next) next(); else active--; }
  };
  /** An answer that came is old when its folder changed, its time is up, or the clock was set back behind it. */
  const old = (e: Asked, same: boolean): boolean => { const age = now() - e.at!; return !same || age < 0 || age >= (atRest(e.got) ? STATUS_REST_MS : STATUS_KEEP_MS); };
  return {
    read: async (dir, atOnce = false) => {
      const seen = stamp(dir); // taken before the question, so a change while Loki answers is seen by the next page
      let e = kept.get(dir); const same = e?.stamp === seen;
      const again = (): Asked => {
        const mine: Asked = { at: null, got: e?.got ?? null, stamp: seen, behind: same && atRest(e?.got), p: turn(dir).then((a) => { mine.at = now(); return (mine.got = { ...a, read_at: new Date().toISOString() }); }) };
        kept.set(dir, mine);
        return mine;
      };
      if (atOnce && e?.got) {
        const age = e.at === null ? null : now() - e.at, fresh = same && age !== null && age >= 0 && age < STATUS_KEEP_MS;
        if (!fresh && age !== null) again();
        return { ...e.got, fresh };
      }
      const measured = e?.got && "program" in e.got && object(object(e.got.program?.ledger)?.outcome)?.observer;
      if (!e || (e.at === null ? e.behind && !same : !!measured || old(e, same))) e = again();
      if (e.behind && e.got) return { ...e.got, fresh: false };
      let timer: ReturnType<typeof setTimeout> | undefined; const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), waitMs); });
      try {
        const read = await Promise.race([e.p, late]);
        return read ?? (e.got ? { ...e.got, fresh: false } : null);
      } finally { clearTimeout(timer); }
    },
    forget: (dir) => { kept.delete(dir); },
  };
}

/** The Hub's rows for a goal's part runs, by run id (a row of this goal's own change first). */
function partRuns(db: Db, ids: string[], changeId: string): Map<string, Rec> {
  const out = new Map<string, Rec>();
  if (!ids.length) return out;
  const rows = db.select().from(runs).where(inArray(runs.runId, ids)).all().sort((a, b) => Number(b.changeId === changeId) - Number(a.changeId === changeId));
  for (const row of rows) {
    if (out.has(row.runId)) continue;
    const r = parseRun(row);
    out.set(row.runId, { source_id: r.source_id, run_id: r.run_id, label: displayFor(db, r.source_id, r.run_id, r.effective_verdict).display_label, lowered: r.lowered, status: r.status, cost_usd: r.cost_usd, pr_url: r.pr_url, link: `#run/${encodeURIComponent(r.source_id)}/${encodeURIComponent(r.run_id)}` });
  }
  return out;
}

/** Where one part runs, in a sentence; waits: a person has something to do for it. */
export interface PartWhere { say: string; waits: boolean; no_runner?: true }
/** Read from the queue's own rows and the runners the Hub knows, held to the caller's organisation. Nothing is written. */
export function partWheres(db: Db, sqlite: RouteCtx["sqlite"], g: Rec, parts: Rec[]): (PartWhere | null)[] {
  const actor = currentActor(), orgId = actor && actor.kind !== "owner" ? actor.orgId : null;
  const itemOf = (p: Rec): string | null => { const item = (p.remote as { item?: unknown } | undefined)?.item; return typeof item === "string" ? item : null; };
  const ids = parts.flatMap((p) => itemOf(p) ?? []), hub = typeof g.remote_hub === "string" ? g.remote_hub : null, dead = (g.opened_by as { alive?: unknown } | undefined)?.alive === false;
  const rows = new Map((ids.length ? db.select().from(queueItems).where(inArray(queueItems.id, ids)).all() : []).filter((r) => orgId === null || r.orgId === orgId).map((r) => [r.id, r]));
  const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return "address not readable"; } };
  return parts.map((p): PartWhere | null => {
    const state = String(p.state), say = (words: string, waits = false): PartWhere => ({ say: words, waits });
    if (state === "done" || state === "superseded" || state === "lost") return null;
    if (!p.remote || !hub) return state === "running" && !dead ? say("Runs on this computer.") : null;
    const item = itemOf(p); if (!item) return null;
    const r = rows.get(item); if (!r) return say(`Its item is in the queue of another Hub (${hostOf(hub)}).`);
    const repo = r.repo ?? "this repository";
    if (r.state === "leased") {
      const owner = r.leaseOwner ?? "", host = /^([^:]+):\d+:loki-queue-/.exec(owner)?.[1] ?? (owner && !owner.includes(":") ? owner : null);
      return say(host ? `Runs on ${redactSecrets(host)}.` : `Runs on a runner that holds ${repo}.`);
    }
    if (r.state !== "queued") return state === "running" ? say("Came back from its runner. This computer checks and merges it.") : null; // a held part was already checked here
    if (r.heldReason) return say(`Waits for you on the Hub: ${redactSecrets(r.heldReason)}`, true);
    if (sqlite && r.repo && !listRunners(sqlite, db, { orgId, filter: { repo: r.repo, state: "live", kind: "queue" } }).runners.length) return { say: `No live runner has worked on ${repo} yet. If none holds it, start one there with loki queue work.`, waits: true, no_runner: true };
    return say(`Waits in the queue for a runner that holds ${repo}.`);
  });
}

const STILL = "Still reading this folder. It shows here when Loki answers.";
const NOT_HERE = "This goal is not on this machine. Its folder may have been moved or removed, or it was started on another machine.";
type Found = Checkout & { path: string; rec: Rec; complete: boolean };

/** Give the UI only a known service and its role in the rollout. The script,
 * assertion text, checkout names and output remain in the signed local record. */
export function workspaceObservations(w: WorkspaceEvidence) {
  const byKey = new Map(w.members.map((m) => [m.key, m]));
  return w.observations.map(({ phase, step, without, exit, result, commits }) => {
    const retirement = step ? contractOf(step) : null;
    const member = step && (phase === "forward" || phase === "reverse") ? byKey.get(retirement ?? step) : null;
    return { phase, without, exit, result, commits: Object.fromEntries(w.members.map(({ id }) => [id, commits[id]])),
      ...(member ? { service: member.id, change: retirement ? "retire" : member.expanded ? "expand" : "update" } : {}) };
  });
}

/** Only a goal's detail reads the signed workspace statement. Do not send the JWT, local paths, raw logs or a runner's unsigned copy of the observations. */
async function workspaceChecks(f: Found, id: string, target: string, ctx: RouteCtx) {
  const saved = f.rec.workspace as ProgramRecord["workspace"];
  if (!saved) return undefined;
  const file = join(f.dir, ".loki", "milestones", `${id}.composite`, "composite.json");
  const missing = (held: string) => ({ checked: false as const, held });
  if (!existsSync(file)) return missing("No signed workspace record is available yet.");
  try {
    if (realpathSync(file) !== file || statSync(file).size > MAX_OUT) return missing("The workspace record cannot be read safely.");
    const { readProgramBuilds } = await import("../../../../../loki-ts/src/ship/program_deploy.ts");
    const assigned = (f.rec as unknown as ProgramRecord).hub_request?.assignment;
    const scope = assigned?.workspace_sha256 || assigned?.receiver_sha256;
    const authority = scope && ctx.sqlite && realpathSync(ctx.repoDir) === f.dir
      ? await retainedDeliveryAuthority(ctx.sqlite, f.dir, id) : null;
    if (scope && !authority) return missing("The original permissions, completed assignment or signed output could not be confirmed.");
    const { statement: c, refused, currentButHeld, digest: composite_sha256 } = await readProgramBuilds(f.dir, { program: id }, process.env,
      { target, inspected: new Map() }, authority ?? undefined);
    if (!c) return missing("The signed workspace record or one of its receipts could not be confirmed.");
    if (refused.length && !currentButHeld) return missing("The signed record does not match the current workspace, goal or checkout.");
    if (c.schema !== PROGRAM_COMPOSITE_SCHEMA || (c.run_id !== id && c.run_id !== `prog-${id}`) || !f.rec.spec_sha256 || c.goal_sha256 !== f.rec.spec_sha256 ||
        !c.workspace || c.workspace.name !== saved.name || c.workspace.revision !== saved.revision) return missing("The workspace record does not match this goal and configuration.");
    const w = c.workspace;
    const ids = new Map([[".", saved.home], ...Object.entries(saved.members)] as [string, string][]);
    if (ids.size !== w.members.length || w.members.some((m) => ids.get(m.key) !== m.id)) return missing("The repositories in the signed workspace record have changed.");
    const held = workspaceHold(w) ?? programHolds(c)[0] ?? (c.verdict !== "VERIFIED" ? "The goal has not been proven." : null);
    const members = w.members.map(({ id, base, head, expanded }) => ({ id, base, head, expanded }));
    return { checked: true as const, name: w.name, ...(digest(composite_sha256) ? { composite_sha256 } : {}), held: held ? redactSecrets(held).slice(0, 300) : null, members,
      ...(c.expectation_sha256 ? { expectation_sha256: c.expectation_sha256 } : {}),
      observations: workspaceObservations(w), ...(w.compatibility ? { steps: c.steps.length } : {}) };
  } catch { return missing("The workspace record could not be checked."); }
}
type Fail = { status: 404 | 409; code: string; error: string };
/** The goal's record, found by its id in the folders this machine knows. The same goal text in two folders is two goals with one id: say which, never guess. */
export function locate(db: Db, repoDir: string, id: string, repo?: string, assigned?: (f: Found) => boolean): Found | Fail {
  const hits: Found[] = [], bad: Checkout[] = [];
  if (ID.test(id)) for (const c of goalCheckouts(db, repoDir)) {
    const path = join(c.dir, ".loki", "milestones", `${id}.json`), rec = readRecord(path);
    if (rec === "damaged") bad.push(c); else if (rec) hits.push({ ...c, path, rec, complete: rec.complete === true });
  }
  if (assigned) {
    // The inbox names a canonical repository. Local folder names can be unrelated.
    // Do not fall back to another folder, a basename or an unbound origin.
    const selected = hits.filter(assigned);
    if (selected.length === 1 && calledBy(hits, selected[0]!.name).length === 1) return selected[0]!;
    return { status: 404, code: "assignment_unconfirmed", error: "The original assignment could not be confirmed." };
  }
  const of = repo ? calledBy(hits, repo) : hits, broken = (repo ? calledBy(bad, repo) : bad)[0];
  if (of.length === 1) return of[0]!;
  if (!of.length && broken) return { status: 409, code: "goal_damaged", error: `The record of this goal in ${broken.name} is damaged and cannot be read. It is the file .loki/milestones/${id}.json in that folder.` };
  if (!of.length) return { status: 404, code: "goal_not_found", error: NOT_HERE };
  return { status: 409, code: "goal_in_two_folders", error: `This goal is in ${of.length} folders on this machine (${of.map((h) => h.name).join(", ")}). Open the one you mean from the list.` };
}
/** A goal in its own words, by its id, from the first folder of this machine that keeps its record; null for an id no folder here knows. For the owner's pages that name a goal: the words are of this machine. */
export function goalWords(db: Db, repoDir: string): (id: string) => string | null {
  let at: Checkout[] | null = null; const had = new Map<string, string | null>();
  return (id) => {
    if (!ID.test(id)) return null;
    if (!had.has(id)) had.set(id, (at ??= goalCheckouts(db, repoDir)).map((c) => readRecord(join(c.dir, ".loki", "milestones", `${id}.json`))).map((r) => (r && r !== "damaged" && typeof r.goal === "string" ? r.goal : null)).find((g) => !!g) ?? null);
    return had.get(id)!;
  };
}
/** Why a message or an answer would not reach this goal now, or null. Both are read by the goal that goes on in the folder, so it must be this one. */
function unheard(f: Found, id: string, what: "message" | "answer"): { code: string; error: string } | null {
  if (f.complete) return { code: "goal_finished", error: `This goal is finished, so nothing would read your ${what}. Start a new goal for what is left.` };
  if (f.rec.wanted === "stopped") return { code: "goal_stopped", error: `This goal is stopped, so nothing would read your ${what}. Continue the goal first, then send it.` };
  const next = openProgramRecords(f.dir).find((p) => p.rec.wanted !== "stopped");
  return next && basename(next.path) === `${id}.json` ? null : { code: "goal_not_current", error: `A newer goal is open in ${f.name}, and it would read your ${what} instead of this one. Finish or stop that one first.` };
}

/** One direction into the goal's inbox, as `loki steer` adds one: the first makes the file, a later one is added under it, and all are read together before
 *  the next round. It is addressed to the goal's driver, so a single run never takes it as its own. */
function tellGoal(dir: string, id: string, clean: Extract<Clean, { ok: true }>, actor: string, source: string): { ok: true; rev: number | null } | { ok: false; status: 409 | 500; code: string; error: string } {
  const lokiDir = join(dir, ".loki"), box = join(lokiDir, "HUMAN_INPUT.md");
  for (let i = 0; i < 5; i++) {
    const now = inboxState(lokiDir);
    if (now.kind === "other") return { ok: false, status: 409, code: "inbox_unusable", error: `Loki's message file there (.loki/HUMAN_INPUT.md) is ${now.why}. Remove it, then send your message again.` };
    if (now.kind === "absent") {
      const w = writeDirective(lokiDir, clean.body, actor, source);
      if (w.ok) return { ok: true, rev: w.rev };
      if (w.code !== "direction_pending") return { ok: false, status: w.code === "write_failed" ? 500 : 409, code: w.code, error: "Your message could not be written in that folder, so nothing was sent." };
      continue; // someone else's direction landed first: add this one under it
    }
    if (now.shas.includes(clean.sha256)) return { ok: true, rev: null }; // the same words are already waiting (a double click)
    const rev = readIntentRevisions(dir).length + now.sources.length + 1;
    let fd = -1;
    try { fd = openSync(box, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW); writeSync(fd, `${directiveHeader(rev, new Date(), actor, source)}\n${clean.body}\n\n`); return { ok: true, rev }; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, status: 500, code: "write_failed", error: "Your message could not be written in that folder, so nothing was sent." };
    } finally { if (fd >= 0) closeSync(fd); } // ENOENT: Loki took the file just now; try again as the first direction
  }
  return { ok: false, status: 409, code: "inbox_busy", error: "Loki is reading its messages right now. Send yours again in a moment." };
}

function bucketedGoal(goal: GoalFinishInput & { program_id: string; goal: string; repo: string; origin: string | null; [key: string]: unknown }): GoalView {
  const finish = goalOutcomeFinish(goal);
  return { ...goal, outcome_finish: finish, bucket: goalBucket(goal) } as GoalView;
}

/** A signed deployment miss with no later passing window is still open, whether the last
 * reading is old or a rollback or new install has taken that reading off the page. */
/** null: the signed history was read and holds no open miss. undefined: nothing to watch, or not known. */
function openBreach(dir: string, path: string, rec: ProgramRecord): OpenBreach | null | undefined {
  let watched: { environment: string; key: ReturnType<typeof repoId> } | undefined;
  try {
    const state = planOutcomeState({ path, rec });
    if (state.state !== "confirmed" || !state.outcome.observer) return;
    const { id, observation: _state, measurement: _reading, ...agreement } = state.outcome, observer = state.outcome.observer;
    const repo = repoId(dir);
    watched = { environment: observer.environment, key: repo };
    const open = outcomePredecessor(recordDir(repo, childEnv()), { scope: "deployment", repository: repo.key,
      target: observer.target, environment: observer.environment, goal_sha256: agreement.goal_sha256,
      expectation_sha256: id, observer: observer.public_key, agreement });
    return open ? { miss: open.miss, opened_at: open.opened_at, environment: observer.environment } : null;
  } catch {
    // the history also refuses an adjustment still to be reconciled, which was read: only a record that cannot be read is unread
    if (!watched) return;
    try { if (readShipJournal(recordDir(watched.key, childEnv())).complete) return; } catch { /* unreadable */ }
    return { miss: null, opened_at: "", environment: watched.environment, unread: true };
  }
}

function withoutCurrentOutcome(goal: GoalView): GoalView {
  const ledger = object(goal.ledger), outcome = object(ledger?.outcome);
  if (!ledger || (!outcome?.measurement && !outcome?.replacement)) return goal;
  const { replacement: _historicalReplacement, ...view } = outcome;
  return bucketedGoal({ ...goal, ledger: { ...ledger, outcome: { ...view, observation: outcome.measurement ? "stale" : "unavailable" } } });
}

// The signed journal remains authoritative. Keep an immutable, private copy of
// an admitted window for the original requester, who cannot open the checkout.
// The audit row commits to the exact bytes, never to the observer key alone.
const historyHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const observationKey = (org: string, item: string, assignment: string, generation: number) =>
  historyHash(["loki.request.observation/1", org, item, assignment, generation]);
type RequestObservation = {
  org: string; item: string; assignment_sha256: string; result_sha256: string;
  receipt: Rec; operation: string; move_sha256: string; boundary: OutcomeBoundary;
  report: Rec; record: string; admitted_at: string; prior_misses: number;
  restored?: { generation: number; record: string; sha256: string; admitted_at: string; started_at: string; miss: string; repair_sha256: string;
    correction?: { repair: NonNullable<OutcomeIncident["repair"]>; effect: AppliedOutcomeEffect } };
};
type ObservationPin = { generation: number; boundary_sha256: string; sha256: string; record: string; admitted_at: string };
const observationPin = (sample: OutcomeSample): ObservationPin => ({
  generation: sample.report.generation, boundary_sha256: sample.report.boundary_sha256, sha256: sample.sha256,
  record: sample.record, admitted_at: sample.admitted_at,
});
const retainedText = (sqlite: Database, key: string) => (sqlite.query("select start_receipt from queue_operation_keys where digest=?")
  .get(key) as { start_receipt: string | null } | null)?.start_receipt;
type ObservationEvent = { id: number; ts: string; actor: string; result: string; detail: string; kind: string };
function latestObservation(sqlite: Database, org: string, item: string) {
  return sqlite.query(`select id,ts,actor,result,detail,kind from actions where org_id=? and target=?
    and kind in ('goal.observation_reserved','goal.observation') order by id desc limit 1`)
    .get(org, item) as ObservationEvent | null;
}
function observationEvents(sqlite: Database, org: string, item: string, key: string) {
  return sqlite.query(`select id,ts,actor,result,detail,kind from actions where org_id=? and target=? and result=?
    and kind='goal.observation' limit 2`).all(org, item, key) as ObservationEvent[];
}
function observationTime(row: ObservationEvent, admitted: string) {
  return row.actor === "owner" && typeof row.ts === "string" && Number.isFinite(Date.parse(row.ts)) &&
    new Date(row.ts).toISOString() === row.ts && row.ts >= admitted && Date.parse(row.ts) <= Date.now();
}

// A crash before the journal append can leave an earlier reservation for
// another record of the same generation. Only the last reservation can win.
function observationReservation(sqlite: Database, org: string, item: string, key: string) {
  const row = sqlite.query(`select id,ts,actor,result,detail,kind from actions where org_id=? and target=? and result=?
    and kind='goal.observation_reserved' order by id desc limit 1`).get(org, item, key) as ObservationEvent | null;
  if (row && !sqlite.query(`select 1 from actions where org_id=? and target=? and result=?
    and kind='goal.observation_reserved' and detail=? and id<>? limit 1`).get(org, item, key, row.detail, row.id)) return row;
  return undefined;
}
function confirmedReservation(sqlite: Database, org: string, item: string, pin: ObservationPin, event: ObservationEvent) {
  const reserved = observationReservation(sqlite, org, item, event.result);
  if (reserved && reserved.id < event.id && reserved.detail === historyHash(pin) &&
      observationTime(reserved, pin.admitted_at) && reserved.ts <= event.ts) return reserved;
  return undefined;
}

function unappendedWindow(sqlite: Database, org: string, item: string, assignment: string,
    generation: number, boundary: string) {
  const head = retainedText(sqlite, observationKey(org, item, assignment, 0));
  if (!head || repeatedName(head) !== null) return;
  const pin = JSON.parse(head) as ObservationPin;
  const key = observationKey(org, item, assignment, generation), last = latestObservation(sqlite, org, item);
  if (pin.generation !== generation || pin.boundary_sha256 !== boundary || !digest(pin.sha256) || !shipId(pin.record) ||
      !isoTime(pin.admitted_at) || Object.keys(pin).length !== 5 || last?.kind !== "goal.observation_reserved" ||
      last.result !== key || last.detail !== historyHash(pin) || !observationTime(last, pin.admitted_at) ||
      retainedText(sqlite, key) !== undefined || observationEvents(sqlite, org, item, key).length) return;
  return { pin, id: last.id };
}

// Generation zero is a pointer, never an observation. Move it under the journal
// gate before an append. A crash can then hide a window but cannot resurrect an
// earlier success. Only a journal-confirmed retry can finish the same record.
function reserveRequestObservation(sqlite: Database, org: string, item: string, assignment: string,
    sample: OutcomeSample, current: () => boolean) {
  const next = observationPin(sample), key = observationKey(org, item, assignment, next.generation);
  const head = observationKey(org, item, assignment, 0), text = JSON.stringify(next);
  return sqlite.transaction(() => {
    if (!current()) return false;
    const old = retainedText(sqlite, head), last = latestObservation(sqlite, org, item);
    if (old === text) return last?.result === key && observationTime(last, next.admitted_at) &&
      (last.kind === "goal.observation" || last.detail === historyHash(next));
    if (old !== undefined) {
      if (!old || repeatedName(old) !== null) return false;
      const prior = JSON.parse(old) as ObservationPin;
      if (!Number.isSafeInteger(prior.generation) || prior.generation < 1 || prior.generation > next.generation ||
          prior.boundary_sha256 !== next.boundary_sha256 || !last || !observationTime(last, prior.admitted_at) ||
          (prior.generation < next.generation && (prior.generation + 1 !== next.generation || last.kind !== "goal.observation")) ||
          last.result !== observationKey(org, item, assignment, prior.generation)) return false;
      // After a crash before append, the report still has to be fresh and
      // independently signed. Do not swap samples under an existing pin.
      if (prior.generation === next.generation &&
          unappendedWindow(sqlite, org, item, assignment, next.generation, next.boundary_sha256)?.pin.sha256 !== next.sha256)
        return false;
    } else if (last || next.generation !== 1) return false;
    if (retainedText(sqlite, key) !== undefined || observationEvents(sqlite, org, item, key).length) return false;
    if (old === undefined) sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)").run(head, text);
    else sqlite.query("update queue_operation_keys set start_receipt=? where digest=? and start_receipt=?").run(text, head, old);
    const id = recordGoalOwnerAction(sqlite, { org, kind: "goal.observation_reserved", target: item, result: key, detail: historyHash(next) });
    const audit = latestObservation(sqlite, org, item);
    if (retainedText(sqlite, head) !== text || audit?.id !== id || audit.result !== key ||
        audit.kind !== "goal.observation_reserved" || audit.detail !== historyHash(next) || !observationTime(audit, next.admitted_at))
      throw new Error("The observation reservation was not retained.");
    return true;
  }).immediate();
}

function retainRequestObservation(sqlite: Database, row: RequestObservation, measurement: OutcomeMeasurement,
    current: () => boolean, save: boolean) {
  const { org, item, assignment_sha256, boundary, report, admitted_at, record } = row;
  const sample = historicalRehearsalWindow(boundary, boundary.expectation, report, admitted_at);
  if (sample.generation !== measurement.generation || sample.evidence_sha256 !== measurement.sha256 ||
      !shipId(record) || record !== measurement.record ||
      boundary.boundary_sha256 !== measurement.boundary_sha256 || measurement.scope !== "rehearsal") return false;
  const key = observationKey(org, item, assignment_sha256, sample.generation);
  const pin: ObservationPin = { generation: sample.generation, boundary_sha256: boundary.boundary_sha256,
    sha256: sample.evidence_sha256, record, admitted_at };
  const inspect = sqlite.transaction(() => {
    if (!current()) return false;
    const latest = latestObservation(sqlite, org, item);
    const existing = retainedText(sqlite, key), logged = observationEvents(sqlite, org, item, key);
    if (logged[0] && !confirmedReservation(sqlite, org, item, pin, logged[0])) return false;
    if (retainedText(sqlite, observationKey(org, item, assignment_sha256, 0)) !== JSON.stringify(pin)) {
      const next = !save && unappendedWindow(sqlite, org, item, assignment_sha256, pin.generation + 1, pin.boundary_sha256);
      const prior = logged[0];
      if (!next || !prior || logged.length !== 1 || prior.id >= next.id || !observationTime(prior, admitted_at) ||
          !existing || repeatedName(existing) !== null || next.pin.admitted_at < admitted_at) return false;
      const kept = JSON.parse(existing);
      if (prior.detail !== historyHash(kept) || !isDeepStrictEqual(kept, row)) return false;
      return "awaiting_window" as const;
    }
    if (!latest || latest.result !== key || !observationTime(latest, admitted_at)) return false;
    if (existing !== undefined || logged.length) {
      if (!existing || logged.length !== 1 || logged[0]?.id !== latest.id || repeatedName(existing) !== null) return false;
      const retained = JSON.parse(existing);
      return isDeepStrictEqual(retained, row) && latest.detail === historyHash(retained);
    }
    if (latest.kind !== "goal.observation_reserved" || latest.detail !== historyHash(pin)) return false;
    if (!save) return "pending" as const;
    const text = JSON.stringify(row);
    sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)").run(key, text);
    const id = recordGoalOwnerAction(sqlite, { org, kind: "goal.observation", target: item, result: key, detail: historyHash(row) });
    const [saved, extra] = observationEvents(sqlite, org, item, key);
    if (extra || saved?.id !== id || confirmedReservation(sqlite, org, item, pin, saved)?.id !== latest.id || !observationTime(saved, admitted_at) ||
        saved.detail !== historyHash(row) || retainedText(sqlite, key) !== text || latestObservation(sqlite, org, item)?.id !== id)
      throw new Error("The signed observation was not retained.");
    return true;
  });
  return save ? inspect.immediate() : inspect();
}

// The operator gets a digest and dates. The repair reference may contain
// internal identifiers and stays in the owner's journal.
type RepairHistory = {
  generation: number; miss_sha256: string; missed_at: string; reported_at: string; repair_sha256: string; correction_sha256?: string;
};
const repairKey = (item: string, assignment: string, boundary: string, record: string) =>
  historyHash(["loki.request.repair/1", item, assignment, boundary, record]);
const correctionDigest = (effect: OutcomeRepairEffect, repair: string) =>
  historyHash(["loki.request.local-correction/1", effect.hold, effect.action_sha256, repair]);
const repairDigest = (boundary: string, issue: NonNullable<OutcomeMeasurement["incident"]>) =>
  historyHash(["loki.request.repair-reference/1", boundary, issue.miss, issue.miss_sha256, issue.repair]);

function repairEvents(sqlite: Database, org: string, item: string, key: string) {
  return sqlite.query(`select id,ts,actor,result,detail,kind from actions where org_id=? and target=? and result=?
    and kind='goal.observation_repair' limit 2`).all(org, item, key) as ObservationEvent[];
}

function retainRequestRepair(sqlite: Database, org: string, item: string, assignment: string,
    measurement: OutcomeMeasurement, current: () => boolean, save: boolean) {
  const issue = measurement.incident, repair = issue?.repair;
  if (!issue || !repair || issue.state !== "awaiting_observation" || repair.by !== "owner" ||
      issue.miss !== measurement.record || issue.miss_sha256 !== measurement.sha256 ||
      issue.opened_at !== measurement.timing.admitted_at || !shipId(repair.record)) return false;
  const key = repairKey(item, assignment, measurement.boundary_sha256, issue.miss);
  const detail = JSON.stringify({ generation: measurement.generation, miss_sha256: issue.miss_sha256, missed_at: issue.opened_at,
    reported_at: repair.reported_at, repair_sha256: repairDigest(measurement.boundary_sha256, issue),
    ...(issue.effect ? { correction_sha256: correctionDigest(issue.effect, repair.record) } : {}) });
  const inspect = sqlite.transaction(() => {
    const latest = latestObservation(sqlite, org, item);
    if (!current() || latest?.kind !== "goal.observation" ||
        latest.result !== observationKey(org, item, assignment, measurement.generation)) return false;
    const evidence = retainedText(sqlite, latest.result);
    if (!evidence || repeatedName(evidence) !== null) return false;
    const missed = JSON.parse(evidence) as RequestObservation;
    if (historyHash(missed) !== latest.detail || missed.record !== issue.miss ||
        missed.boundary.boundary_sha256 !== measurement.boundary_sha256 || !observationTime(latest, issue.opened_at)) return false;
    const [saved, extra] = repairEvents(sqlite, org, item, key);
    if (saved) return !extra && saved.detail === detail && saved.id > latest.id && observationTime(saved, repair.reported_at);
    if (!save) return "pending" as const;
    const id = recordGoalOwnerAction(sqlite, { org, kind: "goal.observation_repair", target: item, result: key, detail });
    const [recorded, duplicate] = repairEvents(sqlite, org, item, key);
    if (!recorded || duplicate || recorded.id !== id || id <= latest.id || recorded.detail !== detail ||
        !observationTime(recorded, repair.reported_at)) throw new Error("The owner repair reference was not retained.");
    return true;
  });
  return save ? inspect.immediate() : inspect();
}

function reopenedObservation(sqlite: Database, context: Pick<RequestObservation, "org" | "item" | "operation" |
    "assignment_sha256" | "result_sha256" | "boundary" | "receipt" | "move_sha256">, generation: number) {
  const { org, item, assignment_sha256, boundary } = context;
  const key = observationKey(org, item, assignment_sha256, generation);
  const [event, duplicate] = observationEvents(sqlite, org, item, key);
  const raw = retainedText(sqlite, key);
  if (!event || duplicate || !raw || repeatedName(raw) !== null) return;
  const snapshot = JSON.parse(raw) as RequestObservation;
  if (historyHash(snapshot) !== event.detail || !observationTime(event, snapshot.admitted_at) ||
      snapshot.org !== org || snapshot.item !== item || snapshot.operation !== context.operation ||
      snapshot.assignment_sha256 !== assignment_sha256 || snapshot.result_sha256 !== context.result_sha256 ||
      snapshot.move_sha256 !== context.move_sha256 || !shipId(snapshot.record) ||
      !isDeepStrictEqual(snapshot.boundary, boundary) || !isDeepStrictEqual(snapshot.receipt, context.receipt)) return;
  const sample = historicalRehearsalWindow(boundary, boundary.expectation, snapshot.report, snapshot.admitted_at);
  const reserved = confirmedReservation(sqlite, org, item, { generation, boundary_sha256: boundary.boundary_sha256,
    sha256: sample.evidence_sha256, record: snapshot.record, admitted_at: snapshot.admitted_at }, event);
  if (reserved && sample.generation === generation) return { sample, event, snapshot, reserved };
  return undefined;
}

function requestIncident(sqlite: Database, row: RequestObservation, state: "missed" | "met", generation: number) {
  const { org, item, assignment_sha256: assignment, boundary, restored } = row;
  const miss = state === "missed" ? row.record : restored?.miss;
  if (!miss) return;
  const [repair, extra] = repairEvents(sqlite, org, item, repairKey(item, assignment, boundary.boundary_sha256, miss));
  if (!repair || extra || repeatedName(repair.detail) !== null) return;
  const history = JSON.parse(repair.detail) as RepairHistory;
  const { missed_at, reported_at, miss_sha256, repair_sha256 } = history;
  if (!digest(miss_sha256) || !digest(repair_sha256) || !observationTime(repair, reported_at) ||
      new Date(reported_at).toISOString() !== reported_at || missed_at > reported_at) return;
  function reopen(n: number) {
    if (!Number.isSafeInteger(n) || n < 1 || n > generation) return;
    return reopenedObservation(sqlite, row, n);
  }
  const first = reopen(history.generation);
  if (!first || first.event.id >= repair.id || first.snapshot.record !== miss || first.snapshot.admitted_at !== missed_at ||
      first.sample.state !== "missed" || first.sample.evidence_sha256 !== miss_sha256) return;
  const evidence = { miss_sha256, missed_at, repair_sha256, reported_at };
  if (state === "missed" && history.generation === generation)
    return { ...evidence, state: "awaiting_observation" as const };
  if (!restored || restored.repair_sha256 !== repair_sha256 || restored.generation <= history.generation) return;
  const after = reopen(restored.generation);
  if (!after || after.reserved.id <= repair.id || after.reserved.ts < repair.ts || after.sample.state !== "met" || after.snapshot.record !== restored.record ||
      after.sample.evidence_sha256 !== restored.sha256 || after.snapshot.admitted_at !== restored.admitted_at ||
      after.snapshot.report.started_at !== restored.started_at || restored.started_at < reported_at) return;
  // A customer-visible restoration must reopen the same owner reservation,
  // one-use dispatch and effect readback, even after the process exits.
  if (history.correction_sha256 !== undefined || restored.correction) {
    const note = restored.correction?.repair, effect = restored.correction?.effect;
    if (!note || note.by !== "owner" || note.reported_at !== reported_at || !shipId(note.record) ||
        effect?.state !== "applied" || !shipId(effect.hold) || !shipId(effect.record) || !digest(effect.action_sha256) ||
        !isoTime(effect.observed_at) || effect.observed_at >= restored.started_at ||
        history.correction_sha256 !== correctionDigest(effect, note.record)) return;
    const incident: OutcomeIncident = { state: "target_restored", miss, miss_sha256, opened_at: missed_at, repair: note, effect };
    if (repairDigest(boundary.boundary_sha256, incident) !== repair_sha256) return;
    const confirmed = correctionRecord(sqlite, org, item, assignment, { ...boundary, incident }, row.receipt)?.read();
    if (confirmed?.stage !== 3 || confirmed.reserved <= first.event.id || confirmed.reserved >= repair.id ||
        confirmed.armed <= repair.id || confirmed.observed >= after.reserved.id) return;
  } else if (retainedText(sqlite, correctionKey(org, item, assignment, boundary.boundary_sha256, miss)) !== undefined) return;
  return { ...evidence, state: "target_restored" as const, restored_sha256: restored.sha256, restored_at: restored.admitted_at };
}

function rehearsalEvents(sqlite: Database, org: string, item: string, operation: string, before?: number) {
  const rows = sqlite.query(`select id,actor,kind,detail from actions where org_id=? and target=?
    and kind in ('goal.rehearsal_reserved','goal.rehearsal_reconciled','goal.rehearsal') and result=? order by id limit 4`)
    .all(org, item, operation) as { id: number; actor: string; kind: string; detail: string }[];
  if (before !== undefined && rows.some(row => row.id >= before)) return [];
  return rows.map(({ actor, kind, detail }) => ({ actor, kind, detail }));
}

function exactRehearsalEvents(actions: ReturnType<typeof rehearsalEvents>, receipt: Rec, reconciled: boolean) {
  const { rehearsed, program, move_id, ...approval } = receipt;
  return rehearsed === true && typeof program === "string" && shipId(move_id) && isDeepStrictEqual(actions, [
    { actor: "owner", kind: "goal.rehearsal_reserved", detail: JSON.stringify(approval) },
    ...(reconciled ? [{ actor: "owner", kind: "goal.rehearsal_reconciled",
      detail: JSON.stringify({ ...approval, confirm_move: move_id }) }] : []),
    { actor: "owner", kind: "goal.rehearsal", detail: JSON.stringify(receipt) },
  ]);
}

// The original review includes pre-installation state. Re-running the plan
// after dispatch would hash a different view, so retain only its digest and
// the approved endpoint alongside the reservation. The signed parent commits
// to both, the exact operation and the original SQL binding.
const reviewKey = (operation: string) => historyHash(["loki.writer.review/1", operation]);
const reviewDigest = (operation: string, binding: string, host: string, steps: string) =>
  historyHash(["loki.writer.review/1", operation, binding, host, steps]);
function retainedReview(sqlite: Database, operation: string, binding: unknown, review: unknown) {
  const raw = retainedText(sqlite, reviewKey(operation));
  if (!digest(binding) || !digest(review) || !raw || raw.length > 512) return;
  let proof: Rec | null;
  try { proof = object(JSON.parse(raw)); } catch { return; }
  const host = proof?.host, steps_sha256 = proof?.steps_sha256;
  if (typeof host !== "string" || host !== ghHost() || !digest(steps_sha256) ||
      raw !== JSON.stringify({ host, steps_sha256 }) || reviewDigest(operation, binding, host, steps_sha256) !== review) return;
  return host;
}

/** Historical requester readback. No checkout, serving probe or owner action. */
export function requestedRehearsalStages(sqlite: Database, item: string,
    pin: NonNullable<ReturnType<typeof localItemPin>>, progress: ReturnType<typeof goalAssignmentProgress>, receiver?: { receiver_sha256: string }) {
  const result_sha256 = progress?.result_sha256;
  const peer = pin.receiver?.members[1];
  if ((pin.receiver ? !receiver || !peer || receiver.receiver_sha256 !== pin.receiver.receiver_sha256 : receiver !== undefined) || !progress || (progress.phase !== "committed" && progress.phase !== "settled") ||
      !digest(result_sha256)) return;
  try {
    const { org, repo, requester, project, invocation, agreement } = pin;
    const start = retainedOwnerGoal(sqlite, invocation), a = start?.goal_assignment, original = start?.goal_request?.assignment;
    const agreement_sha256 = outcomeId(agreement);
    if (start?.state !== "accepted" || start.mode !== "local" || !a || !original ||
        a.org !== org || a.repo !== repo || a.project !== project || a.requester !== requester || a.item !== item ||
        a.invocation !== invocation || a.worker_claim_sha256 !== progress.worker_claim_sha256 ||
        a.lease_epoch !== progress.lease_epoch || a.expectation_sha256 !== agreement_sha256 ||
        a.goal_sha256 !== programKey(pin.goal) || a.receiver_sha256 !== receiver?.receiver_sha256 ||
        original.receiver_sha256 !== receiver?.receiver_sha256 || !digest(original.assignment_sha256)) return;
    const assignment = original.assignment_sha256, program = a.goal_sha256.slice(0, 16);
    const result = sqlite.query("select result from queue_items where org_id=? and id=? and repo=? and kind='goal' and state='done'")
      .get(org, item, repo) as { result: string | null } | null;
    if (!result?.result || createHash("sha256").update(result.result).digest("hex") !== result_sha256 ||
        repeatedName(result.result) !== null) return;
    const output = object(JSON.parse(result.result));
    const composite = output?.composite_sha256, heads = output?.heads_sha256;
    if (!digest(composite) || output?.assignment_sha256 !== assignment) return;
    const fence = retainedText(sqlite, historyHash(["loki.writer.protected/1", org, item, assignment]));
    if (!fence || repeatedName(fence) !== null) return;
    const lock = object(JSON.parse(fence)), target = lock?.target, protected_sha256 = lock?.protected_sha256;
    if (typeof target !== "string" || !localTarget.test(target) || !digest(protected_sha256)) return;
    const operation = (stage: "preview" | "staging") => historyHash(["loki.writer.rehearsal/1", org, item, assignment, target, stage]);
    if (fence !== JSON.stringify({ target, preview: operation("preview"), protected_sha256 })) return;
    let journal: ReturnType<typeof readShipJournal> | undefined;
    let previewHost: string | undefined;
    const stage = (environment: "preview" | "staging") => {
      const key = operation(environment), raw = retainedText(sqlite, key);
      if (!raw || repeatedName(raw) !== null) return;
      const saved = object(JSON.parse(raw));
      if (!saved || !digest(saved.binding) || !digest(saved.review_sha256) || !shipId(saved.move_id) ||
          raw !== JSON.stringify({ binding: saved.binding, review_sha256: saved.review_sha256, move_id: saved.move_id,
            ...(saved.reconciled === true ? { reconciled: true } : {}) })) return;
      const host = retainedReview(sqlite, key, saved.binding, saved.review_sha256);
      if (!host || (previewHost && previewHost !== host)) return;
      // repoId strips ports for storage. Never use that key as authority.
      if (!journal) {
        const id = parseRemote(`https://${host}/${repo}.git`);
        if (!id || id.segments.join("/") !== repo) return;
        previewHost = host;
        journal = readShipJournal(recordDir(id, childEnv()));
      }
      if (!journal.complete) return;
      const actions = rehearsalEvents(sqlite, org, item, key), detail = actions.at(-1)?.detail;
      if (!detail || repeatedName(detail) !== null) return;
      const receipt = object(JSON.parse(detail));
      const terminalScope = receiver
        ? a.workspace_sha256 === undefined && output?.workspace_sha256 === undefined && heads === undefined &&
          output?.receiver_sha256 === receiver.receiver_sha256 && digest(receipt?.single_sha256) &&
          { scope_kind: "paired_receiver" as const, single_sha256: receipt.single_sha256, receiver_sha256: receiver.receiver_sha256 }
        : a.workspace_sha256 !== undefined
        ? digest(a.workspace_sha256) && digest(heads) && output?.workspace_sha256 === a.workspace_sha256 &&
          receipt && { workspace_sha256: a.workspace_sha256, heads_sha256: heads }
        : progress.phase === "committed" && output?.workspace_sha256 === undefined && heads === undefined &&
          digest(receipt?.single_sha256) && { scope_kind: "single_repository" as const, single_sha256: receipt.single_sha256 };
      const signed = completed(journal.lines, saved.move_id), canonical = signed?.data.composite_sha256;
      if (peer) {
        const peerKey = parseRemote(`https://${peer.host}/${peer.repo}.git`)?.key;
        const installed = signed?.data.receiver_pins, writers = signed?.data.writer_protected_members;
        const child = signed?.data.moved, order = signed?.data.order;
        const peerPin = Array.isArray(installed) && installed.length === 1 && object(installed[0]);
        const writer = Array.isArray(writers) && writers.length === 1 && object(writers[0]);
        const moved = Array.isArray(child) && child.length === 1 && object(child[0]);
        if (host !== peer.host || !peerKey || !peerPin || Object.keys(peerPin).length !== 6 ||
            !isDeepStrictEqual(signed?.data.writer_receiver_scope, { assignment_sha256: assignment,
              single_sha256: receipt?.single_sha256, receiver_sha256: receiver?.receiver_sha256,
              alias: peer.alias, host: peer.host, repo: peer.repo, base_ref: peer.base_ref, head: peer.start_sha }) ||
            peerPin.name !== peer.alias || peerPin.repository !== peerKey || peerPin.commit !== peer.start_sha ||
            !shipId(peerPin.deployment) || !digest(peerPin.target_sha256) ||
            typeof peerPin.installed_at !== "string" || !signed || !(Date.parse(peerPin.installed_at) <= Date.parse(signed.at)) ||
            !writer || Object.keys(writer).length !== 3 || writer.step !== "." ||
            typeof writer.tree !== "string" || !/^[a-f0-9]{40}$/.test(writer.tree) || !digest(writer.archive_sha256) ||
            !isDeepStrictEqual(order, ["."]) || !moved || moved.step !== "." || moved.end !== "accepted" ||
            !shipId(moved.ship) || moved.ship === peerPin.deployment) return;
      }
      if (!receipt || !terminalScope || !digest(canonical) || !signed || signed.kind !== "program" ||
          signed.target !== target || signed.environment !== environment || signed.by !== "owner" ||
          signed.data.program !== program || signed.data.goal_sha256 !== a.goal_sha256 ||
          signed.data.expectation_sha256 !== agreement_sha256 || signed.data.rehearsal !== true ||
          signed.data.reverse !== false || signed.data.ok !== true ||
          signed.data.writer_protected_sha256 !== protected_sha256 || signed.data.writer_review_sha256 !== saved.review_sha256 ||
          signed.data.writer_terminal_sha256 !== writerTerminalDigest({ ...terminalScope, assignment_sha256: assignment,
            composite_sha256: composite }, item, result_sha256) ||
          !isDeepStrictEqual(receipt, { target, environment, assignment_sha256: assignment, ...terminalScope,
            composite_sha256: canonical, protected_sha256, review_sha256: saved.review_sha256,
            rehearsed: true, program, move_id: saved.move_id }) ||
          !exactRehearsalEvents(actions, receipt, saved.reconciled === true) ||
          !Number.isFinite(Date.parse(signed.at)) || new Date(signed.at).toISOString() !== signed.at ||
          Date.parse(signed.at) > Date.now()) return;
      return { environment, recorded_at: signed.at, receipt_sha256: historyHash(receipt) };
    };
    const preview = stage("preview");
    if (!preview) return;
    const staging = stage("staging");
    return { scope: "rehearsal" as const, item_id: item, request_ref: "req-" + invocation, agreement_sha256,
      stages: staging && staging.recorded_at >= preview.recorded_at ? [preview, staging] : [preview] };
  } catch { return; }
}

// Called only after requester, repository and live grant checks in Work.
// Corrupt newest evidence must never fall back to a nicer, older observation.
export function requestedOutcomeHistory(sqlite: Database, item: string,
    pin: NonNullable<ReturnType<typeof localItemPin>>, progress: ReturnType<typeof goalAssignmentProgress>,
    receiver?: { receiver_sha256: string }) {
  const { org, invocation, requester, agreement } = pin;
  if (pin.receiver?.receiver_sha256 !== receiver?.receiver_sha256 ||
      !agreement.observer || !progress || !["committed", "settled"].includes(progress.phase) ||
      !digest(progress.result_sha256)) return;
  try {
    const latest = latestObservation(sqlite, org, item);
    if (latest?.kind !== "goal.observation" || latest.actor !== "owner" || !digest(latest.result)) return;
    const [audit, duplicate] = observationEvents(sqlite, org, item, latest.result);
    if (duplicate || audit?.id !== latest.id) return;
    const raw = retainedText(sqlite, latest.result);
    if (!raw || repeatedName(raw) !== null) return;
    const row = JSON.parse(raw) as RequestObservation;
    const { boundary, receipt, report, prior_misses, assignment_sha256 } = row;
    const start = retainedOwnerGoal(sqlite, invocation), assigned = start?.goal_assignment;
    const agreement_sha256 = outcomeId(agreement);
    if (latest.detail !== historyHash(row) || row.org !== org || row.item !== item || !digest(assignment_sha256) ||
        row.result_sha256 !== progress.result_sha256 || start?.state !== "accepted" || start.mode !== "local" ||
        !assigned || assigned.org !== org || assigned.item !== item || assigned.repo !== pin.repo ||
        assigned.requester !== requester || assigned.invocation !== invocation || assigned.lease_epoch !== progress.lease_epoch ||
        assigned.worker_claim_sha256 !== progress.worker_claim_sha256 || assigned.goal_sha256 !== programKey(pin.goal) ||
        start.goal_request?.assignment?.assignment_sha256 !== assignment_sha256 ||
        assigned.expectation_sha256 !== agreement_sha256 || boundary.goal_sha256 !== assigned.goal_sha256 ||
        boundary.expectation_sha256 !== agreement_sha256 || boundary.scope !== "rehearsal" ||
        (boundary.environment !== "preview" && boundary.environment !== "staging") ||
        receipt.assignment_sha256 !== assignment_sha256 || receipt.rehearsed !== true || receipt.move_id !== boundary.move ||
        receipt.target !== boundary.target || receipt.environment !== boundary.environment ||
        receipt.protected_sha256 !== boundary.release_sha256 || receipt.composite_sha256 !== boundary.composite_sha256 ||
        receipt.program !== assigned.goal_sha256.slice(0, 16) || !digest(receipt.review_sha256) ||
        row.operation !== historyHash(["loki.writer.rehearsal/1", org, item, assignment_sha256, boundary.target, boundary.environment])) return;
    const move = retainedText(sqlite, row.operation);
    if (!move || historyHash(move) !== row.move_sha256 || repeatedName(move) !== null) return;
    const held = JSON.parse(move);
    if (!retainedReview(sqlite, row.operation, held.binding, held.review_sha256) ||
        held.move_id !== receipt.move_id || held.review_sha256 !== receipt.review_sha256) return;
    if (!exactRehearsalEvents(rehearsalEvents(sqlite, org, item, row.operation, latest.id), receipt, held.reconciled === true)) return;
    const delivery = requestedRehearsalStages(sqlite, item, pin, progress, receiver);
    if (!delivery?.stages.some(stage => stage.environment === boundary.environment &&
        stage.receipt_sha256 === historyHash(receipt))) return;
    const sample = historicalRehearsalWindow(boundary, agreement, report, row.admitted_at);
    const pointer: ObservationPin = { generation: sample.generation, boundary_sha256: boundary.boundary_sha256,
      sha256: sample.evidence_sha256, record: row.record, admitted_at: row.admitted_at };
    if (!shipId(row.record) || !observationTime(latest, row.admitted_at) || !confirmedReservation(sqlite, org, item, pointer, latest) ||
        retainedText(sqlite, observationKey(org, item, assignment_sha256, 0)) !== JSON.stringify(pointer) ||
        retainedText(sqlite, observationKey(org, item, assignment_sha256, sample.generation + 1)) !== undefined ||
        latest.result !== observationKey(org, item, assignment_sha256, sample.generation) ||
        !Number.isSafeInteger(prior_misses) || prior_misses < 0 || prior_misses >= sample.generation ||
        Date.parse(row.admitted_at) > Date.now()) return;
    const incident = requestIncident(sqlite, row, sample.state, sample.generation);
    if (row.restored && incident?.state !== "target_restored") return;
    return { outcome_history: { scope: "rehearsal" as const, environment: boundary.environment, ...sample, prior_misses, agreement_sha256 },
      rehearsal_evidence: { agreement_sha256, evidence_sha256: sample.evidence_sha256,
        installation_sha256: boundary.installation_sha256, release_sha256: boundary.release_sha256,
        deployed_at: boundary.deployed_at, ...(incident ? { incident } : {}) } };
  } catch { return; }
}

/** An embedding host may enroll one fixed adapter for its own isolated
 * service. Resolve and open are read-only. Only applyOnce can change service
 * state, under the server's one-use authorization. No code or path comes
 * from an HTTP request, a checkout, a model or an environment variable. */
type CorrectionScope = Readonly<{
  program: string; environment: "preview" | "staging"; target: string; receipt: Readonly<Rec>;
  expectation_sha256: string; boundary_sha256: string; miss: string; miss_sha256: string;
}>;
type CorrectionCommand = Pick<CorrectionScope, "expectation_sha256" | "boundary_sha256" | "miss"> &
  { receipt: Rec; review_sha256: string; mode: "apply" | "resume" | "reconcile" };
export type LocalCorrectionSource = Readonly<{
  org: string; item: string; assignment_sha256: string; boundary: OutcomeBoundary; measurement: OutcomeMeasurement;
  members: readonly { repo: string; head: string; tree: string; archive_sha256: string }[];
  current(): boolean;
}>;
export type LocalOutcomeCorrection = (scope: CorrectionScope, source: LocalCorrectionSource) => {
  enrollment_sha256: string; description: string; reference: string; adjustment: RehearsalAdjustment;
  open(binding: Readonly<{ action_sha256: string; repair: string; current(): boolean; mode: "apply" | "reconcile" }>): LocalOutcomeAdapter;
} | undefined;
type CorrectionView = {
  state: "available" | "reserved" | "unconfirmed" | "applied"; review_sha256: string; miss: string;
  description: string; reference: string; action_sha256?: string;
};

function correctionCommand(body: Rec, program: string): CorrectionCommand | undefined {
  const { expectation_sha256, boundary_sha256, miss, review_sha256, mode } = body, receipt = object(body.receipt);
  if (Object.keys(body).length !== 6 || !receipt || receipt.program !== program || receipt.rehearsed !== true ||
      !shipId(receipt.move_id) || !digest(expectation_sha256) || !digest(boundary_sha256) || !shipId(miss) ||
      !digest(review_sha256) || (mode !== "apply" && mode !== "resume" && mode !== "reconcile")) return;
  return { receipt, expectation_sha256, boundary_sha256, miss, review_sha256, mode };
}

function correctionOffer(resolve: LocalOutcomeCorrection, scope: CorrectionScope, key: string, source: LocalCorrectionSource) {
  const { assignment_sha256, measurement: { installation_sha256 } } = source;
  const service = resolve(scope, source);
  if (!service) return;
  const { enrollment_sha256, description, reference } = service;
  const { subject_sha256, service_evidence_sha256, adjustment_sha256 } = service.adjustment;
  if (![subject_sha256, service_evidence_sha256, adjustment_sha256, enrollment_sha256].every(digest) ||
      typeof service.open !== "function" || typeof description !== "string" || redactSecrets(description) !== description ||
      !/^[A-Za-z][A-Za-z0-9 .,'()$%_+/-]{0,159}$/.test(description) ||
      typeof reference !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(reference) ||
      redactSecrets(reference) !== reference) return;
  const { receipt, miss, miss_sha256, boundary_sha256, expectation_sha256 } = scope;
  const adjustment = { subject_sha256, service_evidence_sha256, adjustment_sha256 };
  const review_sha256 = historyHash(["loki.local-correction-review/1", key, receipt, miss_sha256,
    enrollment_sha256, description, reference, adjustment]);
  const detail = { review_sha256, move: receipt.move_id, miss, miss_sha256, boundary_sha256, expectation_sha256,
    assignment_sha256, installation_sha256, reference, enrollment_sha256, description, adjustment };
  return { detail, service };
}

const correctionKey = (org: string, item: string, assignment: string, boundary: string, miss: string) =>
  historyHash(["loki.local-correction/1", org, item, assignment, boundary, miss]);
const correctionKinds = ["goal.correction_reserved", "goal.correction_armed", "goal.correction_observed"] as const;

// The Hub's unique reservation fences dispatch. The signed service journal
// alone cannot establish which owner action authorized it. Reopen both.
function correctionRecord(sqlite: Database, org: string, item: string, assignment: string,
    m: Pick<OutcomeMeasurement, "incident" | "boundary_sha256" | "expectation_sha256" | "move" | "installation_sha256">,
    receipt: Rec) {
  const issue = m.incident;
  if (!issue) return;
  const key = correctionKey(org, item, assignment, m.boundary_sha256, issue.miss);
  const arm = historyHash(["loki.local-correction-arm/1", key]);
  const read = () => {
    const raw = retainedText(sqlite, key), committedArm = retainedText(sqlite, arm);
    const events = sqlite.query(`select id,ts,actor,result,detail,kind from actions where org_id=? and target=? and result=?
      and kind in ('goal.correction_reserved','goal.correction_armed','goal.correction_observed') order by id limit 4`)
      .all(org, item, key) as ObservationEvent[];
    if (raw === undefined && !events.length && committedArm === undefined && !issue.effect)
      return { stage: 0 as const };
    if (!raw || repeatedName(raw) !== null || !events.length || events.length > 3 || events[0]?.detail !== raw ||
        events.some((e, i) => e.actor !== "owner" || e.kind !== correctionKinds[i] || !isoTime(e.ts) ||
          e.ts < (events[i - 1]?.ts ?? issue.opened_at) || Date.parse(e.ts) > Date.now())) return;
    const stored = object(JSON.parse(raw));
    if (!stored || stored.move !== m.move || stored.miss !== issue.miss || stored.miss_sha256 !== issue.miss_sha256 ||
        stored.boundary_sha256 !== m.boundary_sha256 || stored.expectation_sha256 !== m.expectation_sha256 ||
        stored.installation_sha256 !== m.installation_sha256 || stored.assignment_sha256 !== assignment ||
        !digest(stored.review_sha256) || !digest(stored.enrollment_sha256) || typeof stored.reference !== "string" ||
        !object(stored.adjustment) || typeof stored.description !== "string" ||
        historyHash(["loki.local-correction-review/1", key, receipt, issue.miss_sha256, stored.enrollment_sha256,
          stored.description, stored.reference, stored.adjustment]) !== stored.review_sha256) return;
    const { repair, effect } = issue;
    if (repair && (repair.by !== "owner" || repair.reference !== stored.reference || repair.reported_at < events[0]!.ts)) return;
    if (events.length === 1) return committedArm === undefined && effect?.state !== "applied"
      ? { stage: 1 as const, raw } : undefined;
    if (!effect || !repair || repair.reported_at > events[1]!.ts) return;
    const armed = { review_sha256: stored.review_sha256, repair: repair.record, hold: effect.hold, action_sha256: effect.action_sha256 };
    if (events[1]!.detail !== JSON.stringify(armed) || committedArm !== events[1]!.detail) return;
    if (events.length === 2) return { stage: 2 as const, raw };
    if (effect.state !== "applied" || effect.observed_at < events[1]!.ts || effect.observed_at > events[2]!.ts ||
        events[2]!.detail !== JSON.stringify({ ...armed, record: effect.record, observed_at: effect.observed_at })) return;
    return { stage: 3 as const, raw, reserved: events[0]!.id, armed: events[1]!.id, observed: events[2]!.id };
  };
  const transition = (expected: 0 | 1 | 2, detail: object, current: () => boolean) => sqlite.transaction(() => {
    if (read()?.stage !== expected || !current()) return false;
    const text = JSON.stringify(detail);
    // The immutable dispatch key survives loss of an audit projection.
    // Neither missing half of a committed arm permits another service call.
    if (expected < 2 && sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?) on conflict do nothing")
        .run(expected === 0 ? key : arm, text).changes !== 1) return false;
    recordGoalOwnerAction(sqlite, { org, kind: correctionKinds[expected], target: item, result: key, detail: text });
    if (read()?.stage !== expected + 1) throw new Error("The original correction decision could not be confirmed.");
    return true;
  }).immediate();
  return { key, read, transition };
}

type WriterObservationInput = {
  receipt: Rec; expectation_sha256: string; boundary_sha256: string;
  reconcile_sha256?: string;
  report?: Rec; repair?: import("../../../../../loki-ts/src/ship/business_outcome.ts").OutcomeRepair;
  // Only the server-created, one-use owner reservation can supply these.
  adjustment?: RehearsalAdjustment;
  correctionCurrent?: () => boolean;
};

function observationInput(body: Rec, program: string): WriterObservationInput | null {
  const { expectation_sha256, boundary_sha256 } = body, receipt = object(body.receipt);
  if (Object.keys(body).length !== 4 || !digest(expectation_sha256) || !digest(boundary_sha256) ||
      !receipt || Object.keys(receipt).length !== (receipt.scope_kind === "paired_receiver" ? 12 : 11) ||
      receipt.rehearsed !== true || receipt.program !== program ||
      !shipId(receipt.move_id)) return null;
  const pins = { receipt, expectation_sha256, boundary_sha256 };
  if (digest(body.reconcile_sha256)) return { ...pins, reconcile_sha256: body.reconcile_sha256 };
  const report = object(body.report);
  if (report) {
    if (Object.keys(report).sort().join(",") !==
        "boundary_sha256,complete,ended_at,generation,observed_at,samples,schema,signature,started_at,value" ||
        report.schema !== "loki.outcome-window/1" || report.complete !== true || !digest(report.boundary_sha256) ||
        typeof report.signature !== "string" || !/^[0-9a-f]{128}$/.test(report.signature)) return null;
    return { ...pins, report };
  }
  const repair = object(body.repair);
  if (!repair || Object.keys(repair).length !== (repair.from_move === undefined ? 2 : 3) ||
      !shipId(repair.miss) || (repair.from_move !== undefined && !shipId(repair.from_move)) ||
      typeof repair.reference !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(repair.reference)) return null;
  return { ...pins, repair: { miss: repair.miss, reference: repair.reference, by: "owner",
    ...(repair.from_move === undefined ? {} : { from_move: repair.from_move }) } };
}

const localTarget = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const uncertain = "A local rehearsal may already have run. Review its signed history before taking further action.";
type RequestHistory = { state: "confirmed" | "unavailable" | "awaiting_window" } |
  { state: "pending"; kind: "window" | "repair"; review_sha256: string };

// The journal and the requester projection are separate durable writes.
// Recover only the journal's latest accepted entry, never another sample or
// repair supplied by the caller. Inspection alone must not fill the gap.
function requestHistory(sqlite: Database, home: string,
    context: Pick<RequestObservation, "org" | "item" | "assignment_sha256" | "result_sha256" | "receipt" | "operation" | "move_sha256">,
    view: ReturnType<typeof measurementView>, current: () => boolean, input?: WriterObservationInput): RequestHistory | undefined {
  const { boundary, measurement: m } = view;
  if (!m) return;
  const unavailable = { state: "unavailable" } as const;
  const { org, item, assignment_sha256 } = context;
  const incident = m.incident;
  if (incident?.state === "target_restored" && incident.effect &&
      correctionRecord(sqlite, org, item, assignment_sha256, m, context.receipt)?.read()?.stage !== 3) return unavailable;
  const sample = outcomeHistory(home, boundary).at(-1);
  if (!sample || sample.record !== m.record || sample.sha256 !== m.sha256 ||
      sample.admitted_at !== m.timing.admitted_at || sample.report.generation !== m.generation ||
      (input?.report && !isDeepStrictEqual(sample.report, input.report)) ||
      (input?.repair && !input.repair.from_move && (incident?.state !== "awaiting_observation" ||
        incident.miss !== input.repair.miss || incident.repair?.reference !== input.repair.reference))) return unavailable;
  const row: RequestObservation = { ...context, boundary, report: { ...sample.report }, record: sample.record,
    admitted_at: sample.admitted_at, prior_misses: m.prior_misses,
    ...(incident?.state === "target_restored" && incident.restored && incident.repair ? { restored: {
      ...incident.restored, miss: incident.miss, repair_sha256: repairDigest(boundary.boundary_sha256, incident),
      ...(incident.effect?.state === "applied" ? { correction: { repair: incident.repair, effect: incident.effect } } : {}),
    } } : {}) };
  const repairing = incident?.state === "awaiting_observation";
  const kind = repairing ? "repair" : "window";
  const review_sha256 = historyHash(["loki.request.history/1", kind, context, boundary.boundary_sha256,
    m.generation, m.record, m.sha256, m.timing.admitted_at, incident?.repair]);
  if (input?.reconcile_sha256 && input.reconcile_sha256 !== review_sha256) return unavailable;
  const matches = () => current() && isDeepStrictEqual(measurementView(home, boundary, m.timing.goal_opened_at).measurement, m);
  const window = retainRequestObservation(sqlite, row, m, matches, !repairing && !!(input?.report || input?.reconcile_sha256));
  if (window === "awaiting_window") {
    if (incident?.repair) {
      const history = requestIncident(sqlite, row, sample.state, m.generation);
      if (!history || history.repair_sha256 !== repairDigest(boundary.boundary_sha256, incident)) return unavailable;
    }
    return { state: "awaiting_window" };
  }
  if (!window || (repairing && window !== true)) return unavailable;
  const saved = repairing ? retainRequestRepair(sqlite, org, item, assignment_sha256, m, matches,
    !!(input?.repair || input?.reconcile_sha256)) : window;
  if (saved === "pending") return { state: "pending", kind, review_sha256 };
  if (!saved || (row.restored && requestIncident(sqlite, row, sample.state, m.generation)?.state !== "target_restored"))
    return unavailable;
  return { state: "confirmed" };
}

type WriterObservation = Omit<Awaited<ReturnType<typeof import("../../../../../loki-ts/src/ship/program_deploy.ts").programMeasurement>>, "boundary"> & {
  boundary_sha256: string; goal_sha256: string; expectation_sha256: string; observer_sha256: string;
  request_history?: RequestHistory;
  correction?: CorrectionView;
  catalog_enrollment_org?: string;
  release_sha256: string; installation_sha256: string; deployed_at: string;
};
type RegressionExample =
  { scope: "rehearsal"; state: "available"; evidence_sha256: string } |
  { scope: "rehearsal"; state: "retained"; evidence_sha256: string; example_sha256: string; recorded_at: string };
type RegressionConsent = { target: string; environment: "preview" | "staging"; assignment_sha256: string;
  review_sha256: string; evidence_sha256: string };
type WriterReview = {
  plan: Rec & { receipt?: Rec }; approval?: Rec;
  rehearse?: () => Promise<Rec | undefined>;
  observe?: (input?: WriterObservationInput) => Promise<WriterObservation | undefined>;
  currentObservation?: (expectedReceipt: unknown) => boolean;
  correction?: (provider: LocalOutcomeCorrection | undefined, view: WriterObservation, command?: CorrectionCommand) => Promise<WriterObservation | undefined>;
  currentAdjustment?: (expectedReceipt: unknown) => Promise<(() => boolean) | undefined>;
  regressionExample?: (view: WriterObservation, consent?: RegressionConsent) => RegressionExample | undefined;
};

// Both the owner review and the goal detail reopen the exact same completed
// operation. No effect is performed unless a POST invokes a returned action.
async function writerPlan(sqlite: Database, root: string, program: string, environment: "preview" | "staging", selected?: string,
    reopened?: NonNullable<Awaited<ReturnType<typeof retainedDeliveryAuthority>>>): Promise<WriterReview | undefined> {
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const authority = reopened ?? await retainedDeliveryAuthority(sqlite, root, program);
  if (!authority) return;
  const { pin, canonical, item, org, result_sha256 } = authority;
  const path = join(root, ".loki", "milestones", program + ".json");
  const rec = readRecord(path);
  if (!rec || rec === "damaged") return;
  const state = planOutcomeState({ path, rec: rec as unknown as ProgramRecord });
  if (state.state !== "confirmed") return;
  const observer = state.outcome.observer;
  if (observer?.environment === "production") return;
  const { workspaceOf } = await import("../../../../../loki-ts/src/plan/orders.ts");
  const { distinctRehearsals, productionPolicy } = await import("../../../../../loki-ts/src/ship/targets.ts");
  const ws = workspaceOf(root, { ...process.env, LOKI_KNOWLEDGE_HOME: "0" });
  const single = authority.single, paired = pin.scope_kind === "paired_receiver";
  if (!authority(pin) || (paired ? !single || !ws || ws.repos.length !== 1 :
      single ? !!ws || pin.scope_kind !== "single_repository" :
      !ws || !ws.repos.length || pin.scope_kind !== undefined)) return;
  const services = single && !paired ? [{ name: ".", dir: root, id: single.repo }] :
    [{ name: ".", dir: root, id: ws!.home }, ...ws!.repos];
  const policies = () => services.map(service => productionPolicy(service.dir).targets);
  const initial = policies();
  // The private merge is scoped to the assignment, even with several eligible
  // local targets. A lost response must never allow a second target to start.
  const lookup = (key: string) => sqlite.query("select start_receipt from queue_operation_keys where digest=?")
    .get(key) as { start_receipt: string | null } | null;
  const fence = hash(["loki.writer.protected/1", org, item, pin.assignment_sha256]);
  const prior = lookup(fence), locked = prior?.start_receipt && object(JSON.parse(prior.start_receipt));
  if (prior && (!locked || typeof locked.target !== "string")) return;
  const targets = initial[0]!.map(t => t.name).filter(key => (!locked || key === locked.target) &&
    (!observer || key === observer.target) && localTarget.test(key) && initial.every(list => {
    const entries = list.filter(t => t.name === key);
    return entries.length === 1 && distinctRehearsals(entries[0]);
  })).sort();
  const target = selected ?? targets[0] ?? "";
  const singleScope = pin.scope_kind === "paired_receiver"
    ? { scope_kind: pin.scope_kind, single_sha256: pin.single_sha256, receiver_sha256: pin.receiver_sha256 }
    : pin.scope_kind === "single_repository" ? { scope_kind: pin.scope_kind, single_sha256: pin.single_sha256 } : {};
  const worker = { repo: authority.repo, item_id: item, result_sha256, ...singleScope };
  const { workspace_approval: roster, workspace_heads: heads } = rec as unknown as ProgramRecord;
  if (single && !paired ? !!(roster || heads) :
      !roster || !heads || roster.revision !== ws!.revision || roster.members.length !== services.length) return;
  const required = single && !paired ? reviewedDependency(sqlite, item, org, {
    program, assignment_sha256: pin.assignment_sha256, result_sha256,
    integrated_head: single.head, composite_sha256: canonical,
  }) : undefined;
  if (required === null) return;
  const dependency = required && { read_only: true, confirmed: required.current(), request: required.request };
  const summary = { program, target, targets, environment, rehearsal: true, ...singleScope,
    ...(dependency ? { dependency } : {}),
    ...(paired ? { receiver: { receiver_sha256: pin.receiver_sha256, members: roster!.members } } : {}) };
  if (dependency && !dependency.confirmed) {
    if (selected !== undefined && !targets.includes(target)) return;
    return { plan: { ...summary, ready: false, steps: [],
      held: "Send this request to the independent reader. Refresh after the Hub receives a signed report for this exact output." } };
  }
  if (!targets.includes(target)) {
    if (selected !== undefined || prior) return;
    return { plan: { ...summary, ready: false, steps: [], held: paired ? "Set up the same local target for both services. The receiver owner must install the unchanged revision separately." :
      "Configure the same isolated loopback rehearsal target on every writer." } };
  }
  // Pin the complete set of service setups across the plan-to-act gap,
  // including changes to paths or ports under the same target name.
  const setups = (lists: typeof initial) => lists.map(list => list.filter(t => t.name === target));
  const configuration = hash(setups(initial));
  const { planProgram, deployProgram, programMeasurement, applyProgramAdjustment, writerTerminalDigest } = await import("../../../../../loki-ts/src/ship/program_deploy.ts");
  const { protectedWriterGroup } = await import("../../../../../loki-ts/src/integrations/git_plain.ts");
  const { recordDir, repoId, ensureSub } = await import("../../../../../loki-ts/src/util/repo_record.ts");
  const ask = { program, target, environment, composite_sha256: canonical, require_workspace_digest: true } as const;
  const env = childEnv(), home = recordDir(repoId(root), env), groups = join(home, "writer-groups");
  const writer_terminal_sha256 = writerTerminalDigest(pin, item, result_sha256);
  const approval_sha256 = hash([paired ? "loki.paired-receiver.local-approval/1" :
    single ? "loki.single-repository.local-approval/1" : "loki.writer.local-approval/1",
    org, item, program, target, pin.assignment_sha256,
    ...(paired ? [pin.single_sha256, pin.receiver_sha256] : single ? [pin.single_sha256] : [pin.workspace_sha256, pin.heads_sha256]),
    canonical, writer_terminal_sha256, state.outcome.id, configuration]);
  // A single approval names the actual checkout and its sole protected ref.
  // Only a separately approved roster can authorize a multi-repository move.
  const members = single ? [{ ...single, dir: root }] : roster!.members.map(m => ({
    ...m, head: heads![m.alias] ?? "", dir: services.find(s => s.name === m.alias && s.id === m.repo)?.dir ?? "",
  }));
  const host = members.find(m => m.alias === "." && m.repo === authority.repo)?.host;
  if (!host || host !== ghHost(env) || members.some(m => m.host !== host)) return;
  const grant = { ...pin, composite_sha256: canonical, writer_terminal_sha256, approval_sha256, members };
  let receiver: PairedReceiverRead | undefined;
  // Asked before every write and many times between: each asking looks at the checkouts again, and within it each git question is put once.
  const eligible = () => sameLook(() => hash(setups(policies())) === configuration &&
    recordDir(repoId(root), env) === home && !!authority(pin) && (!receiver || receiver.current()) &&
    (!required || required.current()));
  const inspected = protectedWriterGroup(groups, grant, "inspect", eligible);
  if (!inspected) return;
  const { receipt_sha256: protected_sha256, receipt: { members: protected_members } } = inspected;
  const operationFor = (stage: "preview" | "staging") =>
    hash(["loki.writer.rehearsal/1", org, item, pin.assignment_sha256, target, stage]);
  const operation = operationFor(environment), preview = operationFor("preview");
  const reservation = JSON.stringify({ target, preview, protected_sha256 });
  const snapshot = (key = operation) => lookup(key);
  const events = (key = operation) => rehearsalEvents(sqlite, org, item, key);
  const saved = snapshot(), recorded = events();
  const previewSaved = snapshot(preview), previewEvents = events(preview);
  const reviewed = (key: string, raw: string | null | undefined) => {
    if (!raw || repeatedName(raw) !== null) return;
    const row = object(JSON.parse(raw));
    if (row && digest(row.review_sha256) && retainedReview(sqlite, key, row.binding, row.review_sha256) === host)
      return row.review_sha256;
    return undefined;
  };
  const reviews: Partial<Record<"preview" | "staging", string>> = {};
  if (previewSaved) {
    const pin = reviewed(preview, previewSaved.start_receipt);
    if (!pin) return;
    reviews.preview = pin;
  }
  if (environment === "staging" && saved) {
    const pin = reviewed(operation, saved.start_receipt);
    if (!pin || pin === reviews.preview) return;
    reviews.staging = pin;
  }
  if (!saved && lookup(reviewKey(operation))) return;
  const unclaimed = () => !lookup(fence) && !existsSync(join(groups, pin.assignment_sha256 + ".git")) &&
    !sqlite.query("select 1 from actions where org_id=? and target=? and kind in ('goal.rehearsal_reserved','goal.rehearsal_reconciled','goal.rehearsal') limit 1").get(org, item);
  const claimed = () => lookup(fence)?.start_receipt === reservation;
  if (prior ? prior.start_receipt !== reservation || !previewSaved || !previewEvents.length :
      saved || previewSaved || !unclaimed()) return;
  let merged = prior ? protectedWriterGroup(groups, grant, "read", eligible) : null;
  if (prior && merged?.receipt_sha256 !== protected_sha256) return;
  // A review is read-only. The owner must reserve preview before any private
  // refs advance, and staging must reopen that exact completed preview.
  const ownership = prior ? claimed : unclaimed;
  let authorized = ownership;
  const current: WriterTerminalAuthority = expected => {
    try {
      if (!isDeepStrictEqual(expected, pin) || !authorized() || (required && !required.current()) ||
          (previewSaved && reviewed(preview, previewSaved.start_receipt) !== reviews.preview) ||
          (environment === "staging" && saved && reviewed(operation, saved.start_receipt) !== reviews.staging) ||
          (merged ? merged.receipt_sha256 !== protected_sha256 || !merged.current() : !eligible())) return null;
      const proof = merged ?? inspected;
      return { item_id: item, result_sha256, protected: { receipt_sha256: protected_sha256,
        state: merged ? "merged" : "planned", reviews,
        members: protected_members.map((m, i) => ({ ...m, archive: proof.archives[i]! })) } };
    } catch { return null; }
  };
  let installed: (() => boolean) | undefined;
  const review = () => {
    installed = undefined;
    return planProgram(root, ask, env, current, recheck => { installed = recheck; }, read => {
      // A second review may corroborate the original installation, never
      // replace the receiver approved before the private ref transaction.
      receiver ??= read;
    });
  };
  const plan = await review();
  if (!current(pin) || plan.composite_sha256 !== canonical) return;
  const steps = plan.steps.map(step => ({ service: step.service, commit: step.commit }));
  if (steps.length !== members.length || protected_members.some(m =>
    steps.filter(step => step.service === m.repo && step.commit === m.head).length !== 1)) return;
  if (paired && (!receiver || !receiver.current())) return { plan: { ...summary, steps, ready: false,
    held: "Confirm the pinned receiver installation in this environment and any earlier stage. The Hub can change only the primary." } };
  const scopeFor = (stage: "preview" | "staging") => ({ target, environment: stage, assignment_sha256: pin.assignment_sha256,
    // The entry guard allows an unscoped pin only for a workspace roster.
    ...(pin.scope_kind === undefined ? { workspace_sha256: pin.workspace_sha256, heads_sha256: pin.heads_sha256 } : singleScope),
    composite_sha256: canonical, protected_sha256 });
  const bindingFor = (stage: "preview" | "staging") =>
    hash([operationFor(stage), scopeFor(stage), pin.composite_sha256, result_sha256, configuration, steps,
      ...(paired ? [receiver!.pins[stage]] : [])]);
  const scope = scopeFor(environment), binding = bindingFor(environment);
  const hold = (held: string) => ({ plan: { ...summary, steps, ready: false, held } });
  const committedReview = (stage: "preview" | "staging", raw: string | null | undefined, actions: typeof recorded) => {
    const row = raw && repeatedName(raw) === null && object(JSON.parse(raw));
    if (!row || !digest(row.review_sha256) || !shipId(row.move_id) ||
        raw !== JSON.stringify({ binding: bindingFor(stage), review_sha256: row.review_sha256, move_id: row.move_id,
          ...(row.reconciled === true ? { reconciled: true } : {}) })) return;
    const approval = { ...scopeFor(stage), review_sha256: row.review_sha256 };
    const receipt = { ...approval, rehearsed: true, program, move_id: row.move_id };
    if (exactRehearsalEvents(actions, receipt, row.reconciled === true)) return { approval, receipt };
    return undefined;
  };
  let historyCurrent = () => true;
  const previewCurrent = () => environment === "preview" ||
    (!!previewSaved && snapshot(preview)?.start_receipt === previewSaved.start_receipt &&
      isDeepStrictEqual(events(preview), previewEvents) && historyCurrent());
  const priorReview = environment === "staging" && committedReview("preview", previewSaved?.start_receipt, previewEvents);
  if (environment === "staging" && (!merged || !priorReview ||
      !previewCurrent())) return hold("Confirm the original local merge and preview for every writer before staging.");
  authorized = () => ownership() && previewCurrent();
  type Decision = typeof scope & { review_sha256: string };
  const pendingFor = (d: Decision) => JSON.stringify({ binding, review_sha256: d.review_sha256 });
  const pendingOwner = (d: Decision) => claimed() && previewCurrent() && snapshot()?.start_receipt === pendingFor(d) &&
    retainedReview(sqlite, operation, binding, d.review_sha256) === host &&
    isDeepStrictEqual(events(), [{ actor: "owner", kind: "goal.rehearsal_reserved", detail: JSON.stringify(d) }]);
  const finish = async (d: Decision, move: string, reconcile: boolean) => {
    if (!merged || !current(pin) || reviews[environment] !== d.review_sha256) return;
    const reopened = await review();
    if (!reopened.ok || !reopened.rehearsal || reopened.confirmed_move !== move || reopened.composite_sha256 !== canonical) return;
    const receipt = { ...d, rehearsed: true, program, move_id: move };
    return sqlite.transaction(() => {
      if (!current(pin) || !installed?.() ||
          sqlite.query("update queue_operation_keys set start_receipt=? where digest=? and start_receipt=?")
            .run(JSON.stringify({ binding, review_sha256: d.review_sha256, move_id: move,
              ...(reconcile ? { reconciled: true } : {}) }), operation, pendingFor(d)).changes !== 1) return;
      if (reconcile) recordGoalOwnerAction(sqlite, { org, kind: "goal.rehearsal_reconciled", target: item,
        result: operation, detail: JSON.stringify({ ...d, confirm_move: move }) });
      recordGoalOwnerAction(sqlite, { org, kind: "goal.rehearsal", target: item, result: operation, detail: JSON.stringify(receipt) });
      if (!isDeepStrictEqual(committedReview(environment, snapshot()?.start_receipt, events())?.receipt, receipt))
        throw new Error("Could not read the recorded rehearsal");
      return receipt;
    }).immediate();
  };
  if (saved) {
    const completed = committedReview(environment, saved.start_receipt, recorded);
    if (!merged || !plan.ok || !plan.rehearsal || !shipId(plan.confirmed_move) || !installed?.() ||
        snapshot()?.start_receipt !== saved.start_receipt || !isDeepStrictEqual(events(), recorded)) return hold(uncertain);
    if (!completed) {
      // A signed move may outlive the HTTP response or Hub transaction. Only
      // offer to record that exact move, never rerun the provider on recovery.
      const review_sha256 = reviews[environment];
      if (!review_sha256) return hold(uncertain);
      const decision = { ...scope, review_sha256 }, move = plan.confirmed_move;
      authorized = () => pendingOwner(decision);
      if (!current(pin)) return hold(uncertain);
      const review_only = { ...decision, confirm_move: move };
      return { plan: { ...summary, steps, protected_members, ready: false, held: null, review_only,
        writer_evidence: worker }, approval: review_only,
        rehearse: () => finish(decision, move, true) };
    }
    if (plan.confirmed_move !== completed.receipt.move_id) return hold(uncertain);
    const { approval, receipt } = completed;
    const exact: WriterTerminalAuthority = expected =>
      snapshot()?.start_receipt === saved.start_receipt && isDeepStrictEqual(events(), recorded) ? current(expected) : null;
    const context = { org, item, assignment_sha256: pin.assignment_sha256, result_sha256, receipt, operation,
      move_sha256: historyHash(saved.start_receipt) };
    let exampleBoundary: OutcomeBoundary | undefined;
    const observe = async (input?: WriterObservationInput) => {
      if (input && !isDeepStrictEqual(input.receipt, receipt)) return;
      if (!observer || observer.target !== target || observer.environment !== environment) return;
      const move = receipt.move_id;
      const read = (change?: WriterObservationInput, previous?: ReturnType<typeof measurementView>) => programMeasurement(root, {
        program, target, environment, move, composite_sha256: canonical,
      }, env, change?.report, change?.repair, change?.repair ? expected => {
        // A general ticket can never replace a reserved local action. Check
        // again inside the same journal gate that signs the repair.
        if (change.correctionCurrent) return change.correctionCurrent() ? exact(expected) : null;
        const prior = previous?.measurement;
        if (prior?.incident && correctionRecord(sqlite, org, item, pin.assignment_sha256, prior, receipt)?.read()?.stage !== 0) return null;
        return exact(expected);
      } : exact, change?.adjustment, change?.report
        ? sample => reserveRequestObservation(sqlite, org, item, pin.assignment_sha256, sample, () => {
          if (!previous || !currentObservation(receipt)) return false;
          // Reopen under the journal gate. A concurrent repair or new window
          // must not bypass the requester receipt checked before this import.
          const prior = measurementView(home, previous.boundary, previous.measurement?.timing.goal_opened_at);
          if (!isDeepStrictEqual(prior.measurement, previous.measurement) ||
              !isDeepStrictEqual(prior.replacement, previous.replacement)) return false;
          if (!prior.measurement) return true;
          if (prior.measurement.incident) {
            const r = correctionRecord(sqlite, org, item, pin.assignment_sha256, prior.measurement, receipt)?.read();
            if (!r || (r.stage !== 0 && r.stage !== 3)) return false;
          }
          const authority = requestHistory(sqlite, home, context, prior, () => currentObservation(receipt));
          // A lost Hub write leaves the newest journal window pending. Only that same record may finish: it is not admitted again.
          return authority?.state === "confirmed" || authority?.state === "awaiting_window" ||
            (authority?.state === "pending" && authority.kind === "window" &&
              sample.record === prior.measurement.record && sample.sha256 === prior.measurement.sha256);
        })
        : undefined);
      const before = await read();
      const { boundary_sha256, goal_sha256, expectation_sha256, release_sha256, installation_sha256, deployed_at } = before.boundary;
      if (!exact(pin) || before.boundary.scope !== "rehearsal" || before.boundary.move !== move ||
          before.boundary.composite_sha256 !== canonical || release_sha256 !== protected_sha256 || state.outcome.id !== expectation_sha256 ||
          state.outcome.goal_sha256 !== goal_sha256 || (input && (input.expectation_sha256 !== expectation_sha256 ||
          input.boundary_sha256 !== boundary_sha256 || (input.report && input.report.boundary_sha256 !== boundary_sha256)))) return;
      // The product journal serializes the exact generation or miss, including
      // an identical retry. A reference alone never clears a missed window.
      const sync = (v: typeof before, entry?: WriterObservationInput) =>
        requestHistory(sqlite, home, context, v, () => currentObservation(receipt), entry);
      if (input?.reconcile_sha256 && !before.measurement) return;
      if (input && !input.reconcile_sha256 && before.measurement) {
        const last = sync(before);
        if (last?.state !== "confirmed" &&
            !(last?.state === "awaiting_window" && input.report?.generation === before.next_generation) &&
            !(last?.state === "pending" &&
            (last.kind === "window" ? input.report?.generation === before.measurement.generation :
              !!input.repair && input.repair.miss === before.measurement.incident?.miss))) return;
      }
      const view = input && !input.reconcile_sha256 ? await read(input, before) : before;
      if (!isDeepStrictEqual(view.boundary, before.boundary) || !exact(pin)) return;
      const { next_generation, observation, measurement, replacement } = view;
      const request_history = sync(view, input);
      if (request_history?.state === "unavailable" ||
          (input && !input.repair?.from_move && request_history?.state !== "confirmed")) return;
      exampleBoundary = view.boundary;
      return { boundary_sha256, goal_sha256, expectation_sha256, release_sha256, installation_sha256, deployed_at,
        observer_sha256: observerDigest(observer), next_generation, observation, measurement, replacement, request_history,
        ...(view.promotion_hold ? { promotion_hold: view.promotion_hold } : {}) };
    };
    const currentObservation = (expectedReceipt: unknown) => {
      try { return isDeepStrictEqual(expectedReceipt, receipt) && !!observer && observer.target === target &&
        observer.environment === environment && snapshot(preview)?.start_receipt === previewSaved?.start_receipt &&
        isDeepStrictEqual(events(preview), previewEvents) && !!exact(pin) && installed?.() === true; }
      catch { return false; }
    };
    const currentAdjustment: NonNullable<WriterReview["currentAdjustment"]> = async expectedReceipt => {
      if (!currentObservation(expectedReceipt)) return;
      try {
        const opened = await programMeasurement(root, { program, target, environment, move: receipt.move_id,
          composite_sha256: canonical }, env, undefined, undefined, exact);
        const { boundary, measurement } = opened;
        if (boundary.scope !== "rehearsal" || boundary.move !== receipt.move_id ||
            measurement?.incident?.state !== "awaiting_observation" || measurement.incident.repair?.by !== "owner") return;
        const currentRepair = () => {
          try {
            if (!currentObservation(expectedReceipt)) return false;
            const view = measurementView(home, boundary, measurement.timing.goal_opened_at);
            return isDeepStrictEqual(view.measurement, measurement) &&
              requestHistory(sqlite, home, context, view, () => currentObservation(expectedReceipt))?.state === "confirmed";
          } catch { return false; }
        };
        return currentRepair() ? currentRepair : undefined;
      } catch { return; }
    };
    // An old miss is still shown as missed, but only one still in force can start or resume a correction.
    const inForce = (reading?: { expires_at: string }) => !!reading && Date.parse(reading.expires_at) > Date.now();
    const correction: NonNullable<WriterReview["correction"]> = async (resolveService, input, command) => {
      // An embedded, local owner is the only caller. Never grant authority
      // to a single-repository target, a replacement or a production move.
      const m = input.measurement, issue = m?.incident;
      if (!m || !issue || issue.state === "target_restored" ||
          input.replacement || (!paired && (single || environment !== "staging")) ||
          !currentObservation(receipt) || m.record !== issue.miss || m.sha256 !== issue.miss_sha256 ||
          input.request_history?.state !== "confirmed")
        return command ? undefined : input;
      const { boundary_sha256, expectation_sha256, installation_sha256 } = input;
      const { miss, miss_sha256 } = issue;
      const original = exampleBoundary;
      if (!original || original.boundary_sha256 !== boundary_sha256 || original.predecessor) return command ? undefined : input;
      const expectation = original.expectation;
      if (issue.state === "open" && input.observation === "missed" && inForce(m) && m.value === 0 &&
          expectation.metric === "rehearsal_manifest_available" && expectation.direction === "increase" &&
          expectation.baseline === 0 && expectation.target === 1)
        input = { ...input, catalog_enrollment_org: org };
      const scope: CorrectionScope = Object.freeze({ program, environment, target, receipt: Object.freeze({ ...receipt }),
        expectation_sha256, boundary_sha256, miss, miss_sha256 });
      const log = correctionRecord(sqlite, org, item, pin.assignment_sha256, m, receipt)!;
      const initial = log.read();
      if (!initial) throw new Error("The correction record is incomplete.");
      if (!initial.stage && (issue.repair || input.observation !== "missed" || !inForce(m)))
        return command ? undefined : input;
      // The enrolled service sees protected writer identities only. Never
      // forward a peer checkout, archive bytes, the brief, or a model output.
      const inspect = () => {
        if (!currentObservation(receipt)) return;
        const fresh = measurementView(home, original, m.timing.goal_opened_at).measurement;
        return fresh?.record === miss && fresh.sha256 === miss_sha256 && fresh.installation_sha256 === installation_sha256 &&
          fresh.incident?.miss === miss && fresh.incident.state !== "target_restored" ? fresh : undefined;
      };
      const offer = () => {
        if (!resolveService) return;
        const fresh = inspect(), group = exact(pin)?.protected;
        if (!fresh || !group || group.state !== "merged" || group.receipt_sha256 !== original.release_sha256 ||
            !group.members.length || group.members.some(w => createHash("sha256").update(w.archive).digest("hex") !== w.archive_sha256)) return;
        const members = group.members.map(({ repo, head, tree, archive_sha256 }) => Object.freeze({ repo, head, tree, archive_sha256 }));
        return correctionOffer(resolveService, scope, log.key, Object.freeze({
          org, item, assignment_sha256: pin.assignment_sha256, boundary: structuredClone(original), measurement: structuredClone(fresh),
          members: Object.freeze(members), current: () => !!inspect(),
        }));
      };
      const chosen = offer();
      if (!chosen && !initial.stage) return command ? undefined : input;
      if (!chosen) throw new Error("Reopen the original service enrollment.");
      const { detail } = chosen, raw = JSON.stringify(detail);
      const { review_sha256, reference, description, adjustment } = detail;
      if (initial.stage && initial.raw !== raw) throw new Error("The local correction proposal changed.");
      const project = (v: WriterObservation, stage: number, effect?: OutcomeRepairEffect): WriterObservation => ({
        ...v, correction: { state: stage === 3 ? "applied" : stage === 1 && v.observation === "missed" && inForce(v.measurement)
          ? "reserved" : stage ? "unconfirmed" : "available",
          review_sha256, reference, description, miss, ...(effect ? { action_sha256: effect.action_sha256 } : {}) },
      });
      if (!command) return project(input, initial.stage, issue.effect);
      const mode = command.mode === "resume" ? "apply" : command.mode;
      if (command.miss !== miss || command.boundary_sha256 !== boundary_sha256 ||
          command.expectation_sha256 !== expectation_sha256 || command.review_sha256 !== review_sha256 ||
          !isDeepStrictEqual(command.receipt, receipt)) return;
      const enrolled = () => currentObservation(receipt) && JSON.stringify(offer()?.detail) === raw;
      const reserved = () => {
        const retained = log.read();
        return retained?.stage === 1 && retained.raw === raw && enrolled();
      };
      let active = input;
      if (mode === "apply") {
        const resume = command.mode === "resume";
        if ((resume ? initial.stage !== 1 : initial.stage !== 0 || issue.state !== "open" || !!issue.repair) ||
            input.observation !== "missed" || !inForce(m) || !exampleBoundary || exampleBoundary.boundary_sha256 !== boundary_sha256 || exampleBoundary.predecessor) return;
        const boundary = exampleBoundary;
        // Serialize the miss, its current request projection and the unique
        // service reservation with manual notes and new window admission.
        const accepted = resume ? reserved() : withGate(shipFile(home) + ".gate", () => log.transition(0, detail, () => {
          if (!enrolled()) return false;
          const now = measurementView(home, boundary, m.timing.goal_opened_at);
          return now.observation === "missed" && inForce(now.measurement) && isDeepStrictEqual(now.measurement, m) &&
            requestHistory(sqlite, home, context, now, () => currentObservation(receipt))?.state === "confirmed";
        }));
        if (!accepted || !reserved()) return;
        const next = await observe({ receipt, expectation_sha256, boundary_sha256,
          repair: { miss, by: "owner", reference }, adjustment, correctionCurrent: reserved });
        if (!next) return;
        active = next;
      } else if (initial.stage < 2) return;
      const measurement = active.measurement, pending = measurement?.incident;
      const repair = pending?.repair, effect = pending?.effect;
      if (!measurement || !repair || !effect || pending?.miss !== miss || pending.state !== "awaiting_observation" ||
          repair.by !== "owner" || repair.reference !== reference || active.request_history?.state !== "confirmed") return;
      const armed = { review_sha256, repair: repair.record, hold: effect.hold, action_sha256: effect.action_sha256 };
      const action = correctionRecord(sqlite, org, item, pin.assignment_sha256, measurement, receipt)!;
      const valid = await currentAdjustment(receipt);
      if (!valid) return;
      if (mode === "apply" && (effect.state !== "awaiting_effect" ||
          !action.transition(1, armed, () => valid() && reserved()))) return;
      const current = () => {
        const row = action.read();
        return !!row && (row.stage === 2 || (mode === "reconcile" && row.stage === 3)) &&
          row.raw === raw && valid() && enrolled();
      };
      if (!current()) return;
      const adapter = chosen.service.open(Object.freeze({ action_sha256: effect.action_sha256, repair: repair.record, current, mode }));
      const observed = await applyProgramAdjustment(root, { program, target, environment, move: receipt.move_id,
        composite_sha256: canonical }, env, exact, { expectation_sha256, boundary_sha256, miss, repair: repair.record,
          reference, adjustment, current }, adapter, mode);
      // Reading the service and appending to its journal may have succeeded
      // before the Hub lost a reply. Reopen, without another service write.
      const next = await observe(), after = next?.measurement;
      if (!next || !after || next.request_history?.state !== "confirmed" || after.incident?.miss !== miss ||
          !isDeepStrictEqual(after.incident?.effect, observed) || after.incident?.repair?.record !== repair.record) return;
      const committed = correctionRecord(sqlite, org, item, pin.assignment_sha256, after, receipt)!;
      const matches = await currentAdjustment(receipt);
      if (!matches || !matches() || !enrolled()) return;
      const before = committed.read();
      if (before?.raw !== raw) return;
      if (before.stage === 2) committed.transition(2, { ...armed, record: observed.record, observed_at: observed.observed_at },
        () => matches() && enrolled());
      const retained = committed.read();
      return retained?.stage === 3 && retained.raw === raw && matches() && enrolled() ? project(next, 3, observed) : undefined;
    };
    const regressionExample = (view: WriterObservation, consent?: RegressionConsent): RegressionExample | undefined => {
      const example_sha256 = hash(["loki.rehearsal.example/1", org, item, scope, approval.review_sha256, receipt.move_id]);
      const access = sqlite.transaction(() => {
        if (!exampleBoundary || !currentObservation(receipt)) return;
        const raw = retainedText(sqlite, example_sha256);
        if (raw !== undefined) {
          const actions = sqlite.query("select id, actor, ts, detail from actions where org_id=? and target=? and kind='learning.rehearsal_example' and result=? limit 2")
            .all(org, item, example_sha256) as { id: number; actor: string; ts: string; detail: string }[];
          const saved = raw && repeatedName(raw) === null ? object(JSON.parse(raw)) : null;
          const action = actions[0];
          if (!saved || actions.length !== 1 || action?.actor !== "owner" || action.detail !== historyHash(raw) ||
              action.ts !== saved.recorded_at || !isoTime(action.ts) || Date.parse(action.ts) > Date.now() ||
              !digest(saved.evidence_sha256) || (consent && consent.evidence_sha256 !== saved.evidence_sha256)) return;
          // Reopen the generation reviewed at capture. A later miss or expiry
          // does not change the historical example into a current observation.
          const source = outcomeHistory(home, exampleBoundary).find(s => s.sha256 === saved.evidence_sha256);
          if (!source || source.state !== "met") return;
          const proof = reopenedObservation(sqlite, { ...context, boundary: exampleBoundary }, source.report.generation);
          if (!proof || proof.event.id >= action.id || proof.event.ts > action.ts || proof.sample.expires_at <= action.ts ||
              proof.sample.evidence_sha256 !== source.sha256 || proof.snapshot.record !== source.record ||
              proof.snapshot.admitted_at !== source.admitted_at) return;
          const original = requestIncident(sqlite, proof.snapshot, proof.sample.state, proof.sample.generation);
          if (original?.state !== "target_restored" || raw !== JSON.stringify({
            evidence_sha256: source.sha256, recorded_at: action.ts, miss_sha256: original.miss_sha256,
            repair_sha256: original.repair_sha256, restored_sha256: original.restored_sha256,
            result_sha256, expectation_sha256: view.expectation_sha256, boundary_sha256: view.boundary_sha256,
          })) return;
          return { scope: "rehearsal", state: "retained", evidence_sha256: saved.evidence_sha256,
            example_sha256, recorded_at: action.ts } as const;
        }
        const measurement = view.measurement, incident = measurement?.incident;
        if (view.observation !== "met" || view.promotion_hold || view.request_history?.state !== "confirmed" ||
            !measurement || !(Date.parse(measurement.expires_at) > Date.now()) || incident?.state !== "target_restored" ||
            !incident.repair || !incident.restored || !digest(measurement.sha256) || !digest(incident.miss_sha256) ||
            !digest(incident.restored.sha256)) return;
        const evidence_sha256 = measurement.sha256;
        const reread = measurementView(home, exampleBoundary, measurement.timing.goal_opened_at);
        if (reread.observation !== "met" || !isDeepStrictEqual(reread.measurement, measurement) ||
            requestHistory(sqlite, home, context, reread, () => currentObservation(receipt))?.state !== "confirmed") return;
        if (!consent) return { scope: "rehearsal", state: "available", evidence_sha256 } as const;
        if (consent.evidence_sha256 !== evidence_sha256) return;
        const recorded_at = new Date().toISOString();
        if (recorded_at >= measurement.expires_at) return;
        const entry = JSON.stringify({ evidence_sha256, recorded_at, miss_sha256: incident.miss_sha256,
          repair_sha256: repairDigest(view.boundary_sha256, incident), restored_sha256: incident.restored.sha256,
          result_sha256, expectation_sha256: view.expectation_sha256,
          boundary_sha256: view.boundary_sha256 });
        if (!sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?) on conflict do nothing")
            .run(example_sha256, entry).changes) return;
        recordGoalOwnerAction(sqlite, { org, ts: recorded_at, kind: "learning.rehearsal_example", target: item,
          result: example_sha256, detail: historyHash(entry) });
        proposeRegression(sqlite, org, authority.repo, example_sha256, { metric: state.outcome.metric, environment: "rehearsal " + environment,
          miss: String(incident.miss), missed_at: incident.opened_at });
        return { scope: "rehearsal", state: "retained", evidence_sha256, example_sha256, recorded_at } as const;
      });
      return consent ? access.immediate() : access();
    };
    return { plan: { ...summary, steps, protected_members, ready: false, held: null, receipt,
      writer_evidence: worker }, approval, observe, currentObservation, currentAdjustment, correction, regressionExample };
  }
  if (plan.confirmed_move || recorded.length) return hold(uncertain);
  if (priorReview && previewSaved && observer?.environment === "preview") {
    // The delivery engine independently checks the current signed preview
    // window. Also pin its requester receipt for every staging transition.
    const why = "Confirm the preview measurement and its requester history before staging.";
    const receipt = priorReview.receipt;
    const view = await programMeasurement(root, { program, target, environment: "preview",
      move: receipt.move_id, composite_sha256: canonical }, env, undefined, undefined, current);
    const m = view.measurement;
    if (!m || view.observation !== "met" || view.promotion_hold || m.move !== receipt.move_id ||
        m.release_sha256 !== protected_sha256 || m.expectation_sha256 !== state.outcome.id) return hold(why);
    const relevant = new Set([m.record, m.incident?.miss, m.incident?.restored?.record]);
    const keys = outcomeHistory(home, view.boundary).filter(s => relevant.has(s.record))
      .map(s => observationKey(org, item, pin.assignment_sha256, s.report.generation));
    const head = observationKey(org, item, pin.assignment_sha256, 0);
    const correction = correctionRecord(sqlite, org, item, pin.assignment_sha256, m, receipt);
    const witness = () => [latestObservation(sqlite, org, item), retainedText(sqlite, head), correction?.read(),
      ...keys.map(key => [retainedText(sqlite, key), observationEvents(sqlite, org, item, key),
        observationReservation(sqlite, org, item, key)]), ...(m.incident ? repairEvents(sqlite, org, item,
        repairKey(item, pin.assignment_sha256, m.boundary_sha256, m.incident.miss)) : [])];
    const expected = witness();
    historyCurrent = () => Date.now() < Date.parse(m.expires_at) && isDeepStrictEqual(witness(), expected);
    if (requestHistory(sqlite, home, { org, item, assignment_sha256: pin.assignment_sha256,
          result_sha256, receipt, operation: preview, move_sha256: historyHash(previewSaved.start_receipt) },
          view, () => !!current(pin))?.state !== "confirmed" || !current(pin)) return hold(why);
  }
  if (!plan.ok || !plan.rehearsal || plan.outcome !== "VERIFIED" ||
      plan.steps.some(step => !step.checked || step.provider !== "rehearsal" || !digest(step.target_sha256)))
    return hold(environment === "staging" ? "Confirm a healthy local preview for every writer and review the staging checks." :
      "Review the signed builds, local rehearsal policies and outstanding checks for every writer.");
  const steps_sha256 = hash(plan.steps);
  const approval = { ...scope, review_sha256: reviewDigest(operation, binding, host, steps_sha256) };
  const rehearse = async () => {
    // Preserve an interrupted reservation. The owner may read a matching
    // completed receipt again, but a lost response never repeats a move.
    const pending = pendingFor(approval);
    const reserved = sqlite.transaction(() => {
      if (!current(pin) || events().length || lookup(reviewKey(operation)) ||
          !sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?) on conflict do nothing")
            .run(operation, pending).changes) return false;
      sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)")
        .run(reviewKey(operation), JSON.stringify({ host, steps_sha256 }));
      if (environment === "preview")
        sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)").run(fence, reservation);
      recordGoalOwnerAction(sqlite, { org, kind: "goal.rehearsal_reserved", target: item, result: operation, detail: JSON.stringify(approval) });
      return true;
    }).immediate();
    if (!reserved) return;
    authorized = () => pendingOwner(approval);
    if (!current(pin)) return;
    reviews[environment] = approval.review_sha256;
    if (environment === "preview") {
      if (merged || ensureSub(home, "writer-groups") !== groups) return;
      merged = protectedWriterGroup(groups, grant, "advance", () => sameLook(() => authorized() && eligible()));
    }
    if (!merged || merged.receipt_sha256 !== protected_sha256 || !current(pin)) return;
    const moved = await deployProgram(root, { ...ask, by: "owner" }, env, current);
    if (!moved.ok || !moved.rehearsal || !shipId(moved.move_id) || moved.composite_sha256 !== canonical) return;
    return finish(approval, moved.move_id, false);
  };
  return { plan: { ...summary, steps, protected_members, ready: true, held: null, approval,
    ...(single ? { writer_evidence: worker } : {}) }, approval, rehearse };
}

/** Bind a local adapter to the exact reviewed installation. A preview
 * adjustment requires the separately authorized read-only receiver. */
export async function retainedWriterObservationCurrent(sqlite: Database, root: string, program: string, target: string, receipt: unknown) {
  const row = object(receipt);
  if (!row || (row.environment !== "staging" &&
      !(row.environment === "preview" && row.scope_kind === "paired_receiver" && digest(row.receiver_sha256)))) return;
  const review = await writerPlan(sqlite, root, program, row.environment, target);
  return review?.currentAdjustment?.(receipt);
}

// Learning from a recovered production outcome. These are Hub records only: nothing
// here starts work, changes policy or writes to production, and reading them never
// opens a writer plan, so a later installation cannot hide what was saved.
type ProductionLearning = { authorized: Rec[]; examples: Rec[] };
const productionKey = (org: string, repo: string, program: string) =>
  historyHash(["loki.production.learning/1", org, repo, program]);
function productionScope(db: Db, dir: string) {
  const repo = originSlug(dir), org = repo ? tenantOf(db, repo) : null;
  return repo && org ? { repo, org } : undefined;
}
// One production replacement after a missed outcome: off per repository until the Hub owner turns it on, one permit for one exact build, target and miss.
type RecoveryRequest = { pin: RecoveryPin; by: { user: string; label: string }[]; at: string };
type RecoveryState = { on?: boolean; off?: string; requests?: Record<string, RecoveryRequest>;
  approval?: { id: string; digest: string; approver: string; at: string } };
export const recoveryKeys = (org: string, repo: string, program: string) => ({
  switchKey: historyHash(["loki.production.recovery/1", org, repo]), key: historyHash(["loki.production.recovery/1", org, repo, program]) });
function recoveryStore(sqlite: Database, key: string) {
  const raw = retainedText(sqlite, key);
  if (raw === undefined) return { raw, value: {} as RecoveryState };
  if (!raw || repeatedName(raw) !== null) return undefined;
  try { return { raw, value: JSON.parse(raw) as RecoveryState }; } catch { return undefined; }
}
function writeRecovery(sqlite: Database, key: string, before: string | undefined, value: RecoveryState) {
  const next = JSON.stringify(value);
  return !!(before === undefined
    ? sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?) on conflict do nothing").run(key, next)
    : sqlite.query("update queue_operation_keys set start_receipt=? where digest=? and start_receipt=?").run(next, key, before)).changes;
}
/** An administrator of the organisation, still of this repository, with nothing withdrawn since. */
function mayStillApprove(db: Db, org: string, user: string, repo: string, since: string) {
  const sqlite = db.$client, role = (sqlite.query("select role from memberships where org_id = ? and user_id = ?").get(org, user) as { role: string } | null)?.role;
  return role === "admin" && !consentWithdrawn(sqlite, org, user, since) && (standingNow(db, org, user).repos?.includes(repo.toLowerCase()) ?? true) &&
    startRight(db, org, user, [repo]) === "ok";
}
/** A person who signed in, never a computer or service token: the rule approveLocalRecovery (ship.ts) uses. */
function signedInAdmin(db: Db, actor: ReturnType<typeof currentActor>, org: string, repo: string) {
  if (actor?.kind !== "user" || !actor.userId || actor.role !== "admin" || actor.orgId !== org || !actor.scopes.includes("org:admin") ||
      !(standingNow(db, org, actor.userId).repos?.includes(repo.toLowerCase()) ?? true)) return false;
  const signIn = db.$client.query("select name from api_tokens where id = ? and user_id = ? and org_id = ? and revoked_at is null")
    .get(actor.tokenId, actor.userId, org) as { name: string } | null;
  return !!signIn && /^signin-(?:(?:invite|link|setup)-)?[a-f0-9]{16}$/.test(signIn.name);
}
/** This request comes from the person's own company sign-in. Setup, invite and link sign-ins can be made by whoever holds the owner token. */
function companySignedIn(db: Db, actor: ReturnType<typeof currentActor>, org: string): boolean {
  if (actor?.kind !== "user" || !actor.userId || actor.orgId !== org) return false;
  const signIn = db.$client.query("select name from api_tokens where id = ? and user_id = ? and org_id = ? and revoked_at is null")
    .get(actor.tokenId, actor.userId, org) as { name: string } | null;
  return !!signIn && /^signin-[a-f0-9]{16}$/.test(signIn.name) &&
    !!db.$client.query("select 1 from identities where org_id = ? and user_id = ? and active = 1 and subject is not null").get(org, actor.userId);
}
const COMPANY_ONLY = "Sign in through your company's sign-in to approve or start a production release. Setup, invite and sign-in links do not count. " +
  "If nobody here can, an administrator sets up the company sign-in in the access settings first.";
/** Why this administrator may not approve this request, or null. An account made or raised for the approval is refused as far as the Hub recorded it.
 * The route also requires a company sign-in; a Hub owner who controls that provider or the database can still act for both people. */
function approverRefusal(db: Db, org: string, user: string, request: RecoveryRequest): string | null {
  const sqlite = db.$client;
  if (request.by.some((r) => r.user === user)) return "The person who asked for the release cannot approve it.";
  const member = sqlite.query("select created_at from memberships where org_id = ? and user_id = ?").get(org, user) as { created_at: string } | null;
  if (!member || !(member.created_at < request.at) ||
      sqlite.query("select 1 from actions where org_id = ? and target = ? and kind in ('member.set', 'recovery.role') and result = 'ok' and ts >= ? limit 1").get(org, user, request.at))
    return "Your membership or role is newer than this request.";
  const linked = (used: string, by: string) => sqlite.query("select 1 from org_invites where org_id = ? and used_by = ? and invited_by = ? limit 1").get(org, used, by);
  if (request.by.some((r) => linked(user, r.label) || linked(r.user, `user:${user}@${org}`)))
    return "A sign-in link connects you with the person asking for the release: one of you issued the link the other used.";
  return null;
}
/** What the delivery engine asks. asked() is the digest of a request this call recorded because no permit covers it. */
export function recoveryAuthority(db: Db, o: { org: string; repo: string; program: string; user: string; label: string }) {
  const sqlite = db.$client, { key, switchKey } = recoveryKeys(o.org, o.repo, o.program);
  let asked: string | undefined, held = false;
  const authority: RecoveryAuthority = (pin, step) => sqlite.transaction(() => {
    const now = recoveryStore(sqlite, key), on = recoveryStore(sqlite, switchKey);
    // A stopped goal or a halted queue releases nothing, and keeps the permit unused.
    if (!now || !on?.value.on || stoppedFor(sqlite, { org: o.org, goal: o.program }) || queueSettings(sqlite).halted) return null;
    if (step === "on") return "on"; // asked while a replacement runs, after its permit is spent
    const digest = historyHash(pin), permit = now.value.approval, request = now.value.requests?.[digest];
    // An approval given before the switch was last turned off is void.
    const standing = !!permit && !!request && permit.digest === digest && permit.at > (on.value.off ?? "") &&
      !retainedText(sqlite, historyHash(["loki.production.recovery.spent/1", permit.id])) &&
      mayStillApprove(db, o.org, permit.approver, o.repo, permit.at) && !approverRefusal(db, o.org, permit.approver, request);
    // Whoever releases is held to the same separation from the approver as whoever asked.
    const usable = standing && permit!.approver !== o.user &&
      !approverRefusal(db, o.org, permit!.approver, { ...request!, by: [...request!.by, { user: o.user, label: o.label }] });
    if (!usable) {
      // This caller alone cannot use a standing approval: they are not recorded as asking, so another person still can.
      if (standing) held = true;
      // Remembered per build, so another request never erases a waiting approval or an earlier requester.
      else if (step === "check") {
        const by = request?.by ?? [];
        const next = { pin, at: request?.at ?? new Date().toISOString(),
          by: by.some((r) => r.user === o.user) ? by : [...by, { user: o.user, label: o.label }] };
        if (writeRecovery(sqlite, key, now.raw, { ...now.value, requests: { ...now.value.requests, [digest]: next } })) asked = digest;
      }
      return null;
    }
    const value = historyHash([permit.id, digest, permit.approver]);
    if (step === "spend") {
      const { approval: _used, ...rest } = now.value;
      if (!sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?) on conflict do nothing")
          .run(historyHash(["loki.production.recovery.spent/1", permit.id]), value).changes || !writeRecovery(sqlite, key, now.raw, rest)) return null;
      recordAction(sqlite, { org: o.org, kind: "recovery.spend", target: "program-" + o.program, result: digest,
        detail: JSON.stringify({ permit: permit.id, approver: permit.approver, requester: o.user }) });
    }
    return value;
  }).immediate();
  return { authority, asked: () => asked, held: () => held };
}

async function productionRecovery(ctx: RouteCtx, sqlite: Database, c: Context, input: Rec | null | undefined) {
  c.header("Cache-Control", "no-store");
  const no = (error: string, status: 400 | 403 | 409 = 409) => c.json({ code: "production_recovery_unavailable", error }, status);
  const actor = currentActor(), may = deliveryRole();
  const owner = actor?.kind === "owner", act = input === null ? null : input?.act;
  // A person only. The Hub owner reads and sets the switch; the machine account cannot be told apart from a requester, so it never approves or releases.
  if (!ctx.tenancy || !ctx.queue || ctx.far || process.env.LOKI_E10_STAGE || !actor || !(owner ? act === null || act === "switch" : actor.kind === "user" && !!actor.userId) ||
      isAgentActor(actor) || !may.person || !ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host")) || !sameOrigin(c) || (input !== null && !ctx.local(c)))
    return no("A signed-in person on this Hub's machine can do this.", 403);
  const user = actor.kind === "user" ? actor.userId! : "owner", program = c.req.param("id") ?? "";
  if (!ID.test(program) || act === undefined || (act !== null && act !== "switch" && act !== "allow" && act !== "deploy"))
    return no("Name one recovery decision.", 400);
  try {
    const found = locate(ctx.db, ctx.repoDir, program, c.req.query("repo") || undefined);
    if ("error" in found || !found.complete) return no("The original goal could not be confirmed.");
    const dir = realpathSync(found.dir), scope = productionScope(ctx.db, dir);
    if (!scope || (actor.kind !== "owner" && (scope.org !== (actor as { orgId: string }).orgId ||
        ((actor as { repos: string[] | null }).repos?.includes(scope.repo.toLowerCase()) === false))))
      return no("This repository is not in your organisation or your access.", 403);
    const { switchKey, key } = recoveryKeys(scope.org, scope.repo, program);
    const toggle = recoveryStore(sqlite, switchKey), store = recoveryStore(sqlite, key);
    if (!toggle || !store) return no("The saved recovery record could not be read.");
    const record = (kind: string, result: string) => recordAction(sqlite, { org: scope.org, kind, target: "program-" + program, result });
    if (act === null) return c.json({ program, environment: "production", on: !!toggle.value.on,
      requests: Object.entries(store.value.requests ?? {}).map(([digest, r]) => ({ digest, ...r })),
      approval: store.value.approval && store.value.approval.at > (toggle.value.off ?? "") ? store.value.approval : null });
    if (act === "switch" && input!.on === true && !owner) return no("Only the Hub owner can turn production recovery on.", 403);
    if (((act === "switch" && !owner) || act === "allow") && (!may.admin || !signedInAdmin(ctx.db, actor, scope.org, scope.repo)))
      return no("Only an administrator who signed in can decide this. A computer or service token cannot.", 403);
    if (act === "switch") {
      if (typeof input!.on !== "boolean") return no("Say on or off.", 400);
      return sqlite.transaction(() => {
        const off = input!.on ? toggle.value.off : new Date().toISOString();
        if (!writeRecovery(sqlite, switchKey, toggle.raw, { on: input!.on as boolean, ...(off ? { off } : {}) })) return no("The setting changed. Review it again.");
        record("recovery.switch", input!.on ? "on" : "off");
        return c.json({ on: input!.on });
      }).immediate();
    }
    if (!toggle.value.on) return no("Production recovery is off for this repository. The Hub owner can turn it on.");
    if (act === "allow") {
      const digest = String(input!.digest), request = store.value.requests?.[digest];
      if (!request) return no("The request changed. Review the build again.");
      if (!companySignedIn(ctx.db, actor, scope.org)) return no(COMPANY_ONLY, 403);
      return sqlite.transaction(() => {
        if (!recoveryStore(sqlite, switchKey)?.value.on) return no("Production recovery was turned off. Nothing was approved.");
        const at = new Date().toISOString();
        const refused = approverRefusal(ctx.db, scope.org, user, request);
        if (refused || !mayStillApprove(ctx.db, scope.org, user, scope.repo, at)) return no(refused ?? "Approving needs an administrator of this repository's organisation.", 403);
        if (!writeRecovery(sqlite, key, store.raw, { ...store.value, approval: { id: randomUUID(), digest, approver: user, at } }))
          return no("The request changed. Review the build again.");
        record("recovery.allow", digest);
        return c.json({ approved: digest });
      }).immediate();
    }
    const by = signsAs();
    const { composite_sha256, target } = input!;
    if (!may.act || !by || typeof composite_sha256 !== "string" || typeof target !== "string") return no("Starting a release needs the right to start work here.", 403);
    if (!companySignedIn(ctx.db, actor, scope.org)) return no(COMPANY_ONLY, 403);
    const { authority, asked, held } = recoveryAuthority(ctx.db, { org: scope.org, repo: scope.repo, program, user, label: actorLabel() });
    const { deployProgram } = await import("../../../../../loki-ts/src/ship/program_deploy.ts");
    const moved = await deployProgram(dir, { program, composite_sha256, target, environment: "production", by }, childEnv(), undefined, authority);
    if (held()) return no("You cannot start this release under the waiting approval. Another person must start it.");
    if (asked()) return c.json({ waiting: "approval", digest: asked(), refused: moved.refused }, 409);
    return c.json({ ok: moved.ok, move_id: moved.move_id ?? null, refused: moved.refused }, moved.ok ? 200 : 409);
  } catch { return no("The release could not be confirmed. Read the signed history before trying again."); }
}

function productionStore(sqlite: Database, key: string) {
  const raw = retainedText(sqlite, key);
  if (raw === undefined) return { raw, value: { authorized: [], examples: [] } as ProductionLearning };
  if (!raw || repeatedName(raw) !== null) return undefined;
  try {
    const value = JSON.parse(raw) as ProductionLearning;
    return Array.isArray(value.authorized) && Array.isArray(value.examples) ? { raw, value } : undefined;
  } catch { return undefined; }
}
function writeProductionStore(sqlite: Database, key: string, before: string | undefined, value: ProductionLearning) {
  const next = JSON.stringify(value);
  return !!(before === undefined
    ? sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?) on conflict do nothing").run(key, next)
    : sqlite.query("update queue_operation_keys set start_receipt=? where digest=? and start_receipt=?").run(next, key, before)).changes;
}

function insertProposal(sqlite: Database, p: { id: string; org: string; repo: string; now: string; title: string; why: string; source: string; example: string; text: string; key: string }): void {
  sqlite.query(`insert into proposals (id, org_id, repo, title, why, state, at, updated_at) values (?, ?, ?, ?, ?, 'proposed', ?, ?)
    on conflict(id) do nothing`).run(p.id, p.org, p.repo, p.title, p.why, p.now, p.now);
  sqlite.query(`insert into signals (id, org_id, source, text, count, proposal_id, stand_in, at, key) values (?, ?, ?, ?, 1, ?, 0, ?, ?)
    on conflict(id) do nothing`).run(`${p.org}|${p.source}|${p.example}`, p.org, p.source, p.text, p.id, p.now, p.key);
}

/** One proposal on the ordinary proposals list. It queues nothing until a person accepts it there. */
function proposeRegression(sqlite: Database, org: string, repo: string, example: string,
    from: { metric: string; environment: string; miss: string; missed_at: unknown }) {
  const id = "p-" + example.slice(0, 16), now = new Date().toISOString();
  const text = maskForModel(`Add one regression check for the missed outcome ${from.metric} in ${from.environment}. ` +
    `Original miss ${from.miss} of ${String(from.missed_at)}, saved example ${example}. Change no policy and deploy nothing.`);
  insertProposal(sqlite, { id, org, repo, now, title: "Regression check for a missed outcome", why: "A saved outcome example proposes it", source: "saved outcome", example, text, key: "saved-outcome:" + example });
  return id;
}

const outcomeRepairKey = (repo: string, goal: string): string => `outcome-repair:${repo.toLowerCase()}/${goal}`;
/** A repair of this goal's open miss waits for a person in Proposals. */
export function repairWaiting(sqlite: Database, org: string, repo: string, goal: string): boolean {
  return !!sqlite.query("select 1 from signals s join proposals p on p.id = s.proposal_id and p.org_id = s.org_id where s.org_id = ? and s.key = ? and p.state = 'proposed'")
    .get(org, outcomeRepairKey(repo, goal));
}
/** A window passed: the goal's next miss is a new one. A repair that still waits for a person stays, and covers it. */
function closeRepair(sqlite: Database, org: string, key: string): void {
  sqlite.query("update signals set key = ? where org_id = ? and key = ? and proposal_id not in (select id from proposals where state = 'proposed')").run(`${key}:closed`, org, key);
}
/** One proposal for a miss that stays open: each later missed window is the same miss, so a proposal that waits, was accepted or was rejected is not raised
 *  again until a window passes (no breach). Accepting it starts the repair and the check, so nobody types the miss again. It starts nothing by itself. */
export function proposeOutcomeRepair(sqlite: Database, org: string, repo: string, goal: string, breach: OpenBreach | null | undefined): boolean {
  const key = outcomeRepairKey(repo, goal);
  if (breach === null) closeRepair(sqlite, org, key);
  if (!breach || breach.unread || typeof breach.miss !== "string") return false;
  if (!sqlite.query("select 1 from signals where org_id = ? and key = ?").get(org, key)) {
    const example = createHash("sha256").update(`loki.outcome-repair/1 ${breach.miss}`).digest("hex"), id = "p-" + example.slice(0, 16), now = new Date().toISOString();
    const text = maskForModel(`Repair the measured outcome that was missed in ${breach.environment} and add a check that fails without the repair. ` +
      `Goal ${goal}, miss ${breach.miss} of ${breach.opened_at}. Change no policy and deploy nothing.`);
    insertProposal(sqlite, { id, org, repo, now, title: "Repair a missed outcome", why: "A signed reading missed its target", source: "measured outcome", example, text, key });
  }
  return repairWaiting(sqlite, org, repo, goal);
}
/** A window can pass with no report to the collector (`loki deploy outcome`, or Proposals off): a goal with a repair on record is checked for that. */
export function closeRepairOf(sqlite: Database, db: Db, dir: string, program: string): void {
  try {
    const repo = originSlug(dir), org = repo ? tenantOf(db, repo) : null;
    if (!repo || !org || !sqlite.query("select 1 from signals where org_id = ? and key = ?").get(org, outcomeRepairKey(repo, program))) return;
    const path = join(dir, ".loki", "milestones", program + ".json");
    if (openBreach(dir, path, JSON.parse(readFileSync(path, "utf8")) as ProgramRecord) === null) closeRepair(sqlite, org, outcomeRepairKey(repo, program));
  } catch { /* not known: the record stays */ }
}
/** The open miss of one goal in a checkout on this machine, proposed as a repair. False when there is none, or it cannot be read. */
export function proposeRepairOf(sqlite: Database, db: Db, dir: string, program: string): boolean {
  try {
    // accepting a proposal starts work in owner/name, and only where proposals are on
    const repo = originSlug(dir), org = repo ? tenantOf(db, repo) : null;
    if (!repo || !org || !switchOn(sqlite, org, "signals")) return false;
    const path = join(dir, ".loki", "milestones", program + ".json"), rec = JSON.parse(readFileSync(path, "utf8")) as ProgramRecord;
    return proposeOutcomeRepair(sqlite, org, repo, program, openBreach(dir, path, rec));
  } catch { return false; }
}

/** Every saved example is history. None of these rows is proof about what runs now. */
function savedExamples(sqlite: Database, db: Db, dir: string, rec: ProgramRecord, program: string): Rec[] | null {
  try {
    const out: Rec[] = [], ref = rec.hub_request?.request_ref;
    const a = ref ? retainedOwnerGoal(sqlite, ref)?.goal_assignment : undefined;
    if (a && a.goal_sha256 === rec.spec_sha256 && tenantOf(db, a.repo) === a.org) {
      const actions = sqlite.query(`select actor,detail,result from actions where org_id=? and target=?
        and kind='learning.rehearsal_example' order by id`).all(a.org, a.item) as { actor: string; detail: string; result: string }[];
      for (const action of actions) {
        const raw = retainedText(sqlite, action.result);
        if (!raw || action.actor !== "owner" || action.detail !== historyHash(raw)) return null;
        const { evidence_sha256, recorded_at, miss_sha256 } = JSON.parse(raw) as Rec;
        out.push({ scope: "rehearsal", state: "historical", current: false, example_sha256: action.result,
          evidence_sha256, miss_sha256, recorded_at });
      }
    }
    const scope = productionScope(db, dir);
    if (scope) {
      const store = productionStore(sqlite, productionKey(scope.org, scope.repo, program));
      if (!store) return null;
      for (const e of store.value.examples) out.push({ ...e, allowed_by: e.allowed_by ?? "not recorded", scope: "production", state: "historical",
        current: false, review_due: !(Date.parse(String(e.review_by)) > Date.now()) });
    }
    return out;
  } catch { return null; }
}

/** The complete production condition: original signed miss, the owner's recorded
 * authorization of that repair, then a current signed window that began after both. */
async function productionEvidence(sqlite: Database, dir: string, path: string, rec: ProgramRecord, store: ProductionLearning) {
  const held = (why: string) => ({ held: why, authorize: undefined, save: undefined, metric: undefined });
  const state = planOutcomeState({ path, rec });
  if (state.state !== "confirmed") return held("The goal has no confirmed outcome agreement.");
  const agreed = state.outcome, observer = agreed.observer;
  if (observer?.environment !== "production") return held("No production observer is enrolled in this goal's agreement.");
  const assignment = rec.hub_request?.assignment;
  if (assignment && (assignment.expectation_sha256 !== agreed.id ||
      terminalOwnerRequest(sqlite, dir, rec)?.assignment?.assignment_sha256 !== assignment.assignment_sha256))
    return held("The goal's original Hub assignment could not be confirmed.");
  const { measuredProgramOutcome } = await import("../../../../../loki-ts/src/ship/program_deploy.ts");
  const view = goalOutcomeView(await measuredProgramOutcome(dir, agreed, childEnv()), agreed.goal_sha256);
  const m = object(view?.measurement), incident = object(m?.incident), repair = object(incident?.repair);
  if (!m || m.scope !== "deployment" || m.environment !== "production" || m.target !== observer.target)
    return held(assignment ? "Production records no protected writer artifacts for a Hub assignment, so its production outcome cannot be confirmed." :
      "No signed production observation can be confirmed for the current installation.");
  if (!incident) return held("No missed window is recorded for this installation.");
  if (!repair) return held("No repair is recorded for the original miss.");
  const original = { goal_sha256: agreed.goal_sha256, expectation_sha256: agreed.id,
    assignment_sha256: assignment?.assignment_sha256 ?? null, target: observer.target, environment: "production",
    move: m.move, miss: incident.miss, miss_sha256: incident.miss_sha256, missed_at: incident.opened_at,
    repair: { record: repair.record, reference: repair.reference, by: repair.by, reported_at: repair.reported_at,
      ...(repair.allowed_by ? { allowed_by: repair.allowed_by } : {}) } };
  const approved = store.authorized.find(row => row.sha256 === historyHash(original));
  if (!approved) return incident.state === "awaiting_observation"
    ? { held: "Authorize this repair before the next window. Production records the repair report, not who allowed it.",
      authorize: original, save: undefined, metric: undefined }
    : held("No owner authorization of this repair was recorded before the recovery window. Production records the repair report only.");
  if (view!.observation !== "met" || incident.state !== "target_restored")
    return held("Waiting for a current signed window that meets the target after the repair.");
  if (!(String(m.started_at) >= String(approved.authorized_at) && String(m.started_at) >= String(repair.reported_at)))
    return held("The current window began before the repair was authorized. Observe a new full window.");
  return { held: undefined, authorize: undefined, metric: agreed.metric, save: { ...original, owner: agreed.owner,
    authorized_at: approved.authorized_at, authorized_by: approved.authorized_by,
    allowed_by: approved.allowed_by ?? repair.allowed_by ?? "not recorded",
    restored: { record: m.record, sha256: m.sha256, started_at: m.started_at, ended_at: m.ended_at } } };
}

async function productionLearning(ctx: RouteCtx, sqlite: Database, c: Context, input: Rec | null | undefined) {
  c.header("Cache-Control", "no-store");
  const no = (error: string, status: 400 | 403 | 409 = 409) => c.json({ code: "production_learning_unavailable", error }, status);
  const missing = [ctx.tenancy ? "" : "organisations", ctx.queue ? "" : "the work queue"].filter(Boolean);
  if (missing.length && currentActor()?.kind === "owner" && ctx.peerIsLoopback(c)) return no(`Production learning needs ${missing.join(" and ")} turned on for this Hub.`, 403);
  if (!writerOwner(ctx, c) || (input !== null && !ctx.local(c))) return no("Only the local Hub owner can review production learning.", 403);
  const program = c.req.param("id") ?? "";
  const fields: Record<string, string[]> = { authorize: ["miss", "repair"], save: ["evidence_sha256", "review_by"], erase: ["example_sha256"] };
  const act = input === null ? null : typeof input?.act === "string" && Object.hasOwn(fields, input.act) ? input.act : undefined;
  // An authorization may also name the person who allowed the repair.
  const named = act === "authorize" ? input!.allowed_by : undefined;
  if (!ID.test(program) || act === undefined || (named !== undefined && (typeof named !== "string" || personOf(named, {}) !== named)) ||
      (act && (Object.keys(input!).length !== fields[act]!.length + (named === undefined ? 2 : 3) ||
      fields[act]!.some(key => typeof input![key] !== "string")))) return no("Name one production learning decision.", 400);
  try {
    const found = locate(ctx.db, ctx.repoDir, program, c.req.query("repo") || undefined);
    if ("error" in found || !found.complete) return no("The original goal could not be confirmed.");
    const dir = realpathSync(found.dir), rec = found.rec as unknown as ProgramRecord, scope = productionScope(ctx.db, dir);
    if (!scope) return no("This repository is not enrolled in an organisation, so learning has no scope.");
    const key = productionKey(scope.org, scope.repo, program), store = productionStore(sqlite, key);
    if (!store) return no("The saved production learning could not be read.");
    const { authorized, examples } = store.value;
    const commit = (next: ProductionLearning, kind: string, result: string, also: () => void = () => {}) => sqlite.transaction(() => {
      // Access or the repository's organisation may have changed while evidence was read.
      if (!writerOwner(ctx, c) || !isDeepStrictEqual(productionScope(ctx.db, dir), scope) ||
          !writeProductionStore(sqlite, key, store.raw, next)) return false;
      recordAction(sqlite, { org: scope.org, kind, target: "program-" + program, result });
      also();
      return true;
    }).immediate();
    const changed = () => no("The saved record or your access changed. Review it again.");
    if (act === "erase") {
      const id = input!.example_sha256, kept = examples.filter(e => e.example_sha256 !== id);
      if (kept.length === examples.length) return no("No saved example has this reference.");
      // An undecided proposal goes with its example. Work a person accepted stays.
      return commit({ authorized, examples: kept }, "learning.production_example_erased", String(id), () => {
        const proposal = "p-" + String(id).slice(0, 16);
        if (sqlite.query("delete from proposals where id=? and org_id=? and state='proposed'").run(proposal, scope.org).changes)
          sqlite.query("delete from signals where proposal_id=? and org_id=?").run(proposal, scope.org);
      }) ? c.json({ erased: id, original_miss: "retained in the signed journal" }) : changed();
    }
    const evidence = await productionEvidence(sqlite, dir, found.path, rec, store.value);
    if (act === null) return c.json({ program, environment: "production", ...evidence,
      saved_examples: savedExamples(sqlite, ctx.db, dir, rec, program) });
    if (act === "authorize") {
      const original = evidence.authorize;
      if (!original || original.miss !== input!.miss || original.repair.record !== input!.repair)
        return no(evidence.held ?? "This repair has no authorization to record.");
      const row = { ...original, sha256: historyHash(original), authorized_at: new Date().toISOString(), authorized_by: actorLabel(),
        ...(named !== undefined ? { allowed_by: named } : {}) };
      return commit({ authorized: [...authorized, row], examples }, "learning.production_repair_authorized", row.sha256)
        ? c.json({ authorized: row.sha256, authorized_at: row.authorized_at }) : changed();
    }
    const candidate = evidence.save;
    if (!candidate || candidate.restored.sha256 !== input!.evidence_sha256) return no(evidence.held ?? "The reviewed window changed.");
    const review_by = String(input!.review_by);
    if (!isoTime(review_by) || !(Date.parse(review_by) > Date.now())) return no("Choose a future review date as an ISO time.", 400);
    const example_sha256 = historyHash(["loki.production.example/1", scope.org, scope.repo, program, candidate.move, candidate.miss]);
    const prior = examples.find(e => e.example_sha256 === example_sha256);
    if (prior) return c.json(prior);
    const entry = { ...candidate, example_sha256, ...scope, goal_id: program, source: "signed production observations",
      saved_by: actorLabel(), recorded_at: new Date().toISOString(), review_by, proposal_id: "p-" + example_sha256.slice(0, 16) };
    return commit({ authorized, examples: [...examples, entry] }, "learning.production_example", example_sha256, () => {
      proposeRegression(sqlite, scope.org, scope.repo, example_sha256, { metric: evidence.metric!, environment: "production",
        miss: String(candidate.miss), missed_at: candidate.missed_at });
    }) ? c.json(entry) : changed();
  } catch { return no("The production evidence could not be confirmed."); }
}

function writerOwner(ctx: RouteCtx, c: Context) {
  return ctx.loopback && !ctx.far && ctx.act === ctx.app && ctx.queue && ctx.tenancy && !!ctx.token &&
    currentActor()?.kind === "owner" && ctx.peerIsLoopback(c) && isLoopbackHost(c.req.header("host")) &&
    sameOrigin(c) && !process.env.LOKI_E10_STAGE;
}

// Only a machine owner can select a preconfigured local target. The request
// never chooses a checkout, an executable, a remote or an approval identity.
function mountWriterDelivery(ctx: RouteCtx) {
  const { act, sqlite } = ctx;
  if (!sqlite || !ctx.loopback || ctx.far || act !== ctx.app || !ctx.queue || !ctx.tenancy || !ctx.token) return;
  const route = async (c: Context, mode: "plan" | "rehearse" | "observe" | "correction" | "example") => {
    const execute = mode !== "plan";
    c.header("Cache-Control", "no-store");
    const no = (error: string, status: 400 | 403 | 409 = 409) =>
      c.json({ code: "writer_rehearsal_unavailable", error }, status);
    if (!writerOwner(ctx, c) || (execute && !ctx.local(c)))
      return no("Only the local Hub owner can review or rehearse this program.", 403);
    const invalid = () => no(mode === "correction" ? "Use the correction reviewed for this exact local observation." :
      mode === "example" ? "Use the exact rehearsal and signed evidence shown in Learning." :
      mode === "observe" ? "Use the exact rehearsal receipt and one signed report or repair reference." :
      "Use one reviewed local target and either preview or staging.", 400);
    const stale = () => no("Refresh the original assignment. Its permissions, writer checkouts or signed output could not be confirmed.");
    const program = c.req.param("id") ?? "";
    if (!ID.test(program)) return invalid();
    const query = c.req.queries();
    if (Object.keys(query).some(key => execute || !["target", "environment", "assignment"].includes(key) || query[key]?.length !== 1)) return invalid();
    let body: Rec | null = null, input: WriterObservationInput | null = null, consent: RegressionConsent | undefined;
    let command: CorrectionCommand | undefined;
    if (execute) {
      const raw = await c.req.text();
      if (raw.length > (mode === "observe" || mode === "correction" ? 4096 : 2048)) return invalid();
      try {
        body = object(JSON.parse(raw));
        if (!body || repeatedName(raw) !== null) return invalid();
      } catch { return invalid(); }
      if (mode === "example") {
        const { target, environment, assignment_sha256, review_sha256, evidence_sha256 } = body;
        if (Object.keys(body).length !== 5 || typeof target !== "string" || !localTarget.test(target) ||
            (environment !== "preview" && environment !== "staging") ||
            !digest(assignment_sha256) || !digest(review_sha256) || !digest(evidence_sha256)) return invalid();
        consent = { target, environment, assignment_sha256, review_sha256, evidence_sha256 };
      } else if (mode === "correction") {
        command = correctionCommand(body, program);
        if (!command) return invalid();
        body = command.receipt;
      } else if (mode === "observe") {
        input = observationInput(body, program);
        if (!input) return invalid();
        body = input.receipt;
      } else {
        const count = body.scope_kind === "paired_receiver" ? 9 : 8;
        if (Object.hasOwn(body, "confirm_move") ? !shipId(body.confirm_move) || Object.keys(body).length !== count + 1 :
            Object.keys(body).length !== count) return invalid();
      }
      const approvedScope = body.scope_kind === "paired_receiver" || body.scope_kind === "single_repository"
        ? digest(body.single_sha256) && body.workspace_sha256 === undefined && body.heads_sha256 === undefined &&
          (body.scope_kind === "paired_receiver" ? digest(body.receiver_sha256) : body.receiver_sha256 === undefined)
        : body.scope_kind === undefined && body.single_sha256 === undefined && body.receiver_sha256 === undefined &&
          digest(body.workspace_sha256) && digest(body.heads_sha256);
      if (!consent && (!approvedScope || typeof body.target !== "string" ||
          ![body.review_sha256, body.assignment_sha256, body.composite_sha256, body.protected_sha256].every(digest))) return invalid();
    }
    const environment = body ? body.environment : c.req.query("environment") ?? "preview";
    const selected = body ? body.target : c.req.query("target");
    if ((environment !== "preview" && environment !== "staging") ||
        (selected !== undefined && (typeof selected !== "string" || !localTarget.test(selected)))) return invalid();
    const unconfirmed = mode === "example" ? "The local example could not be confirmed. Reopen Learning from the original rehearsal and review the signed evidence." :
      "The observation or repair reference could not be confirmed. Reopen the original receipt and check the signed window.";
    try {
      // Only consider the Hub's own registered folders. Resolve the exact
      // accepted assignment before reading the archive or invoking an action.
      const pin = body ? body.assignment_sha256 : c.req.query("assignment");
      if (pin !== undefined && !digest(pin)) return invalid();
      const found = locate(ctx.db, ctx.repoDir, program, undefined, pin === undefined ? undefined : candidate => {
        if (!candidate.complete) return false;
        const rec = candidate.rec as unknown as ProgramRecord;
        return terminalOwnerRequest(sqlite, candidate.dir, rec)?.assignment?.assignment_sha256 === pin;
      });
      if ("error" in found || !found.complete) return stale();
      const root = realpathSync(found.dir);
      const reopened = await retainedDeliveryAuthority(sqlite,root,program);
      if (!reopened || (pin !== undefined && reopened.pin.assignment_sha256 !== pin) ||
          !isDeepStrictEqual(readRecord(found.path), found.rec)) return stale();
      const review = await writerPlan(sqlite, root, program, environment, selected, reopened);
      if (!review) return stale();
      if (mode === "rehearse") {
        if (!review.approval) return stale();
        if (review.plan.receipt && body?.confirm_move === review.plan.receipt.move_id &&
            isDeepStrictEqual(body, { ...review.approval, confirm_move: review.plan.receipt.move_id }))
          return c.json(review.plan.receipt);
        if (!isDeepStrictEqual(body, review.approval)) return stale();
        const receipt = review.rehearse ? await review.rehearse() : review.plan.receipt;
        return receipt ? c.json(receipt) : no(uncertain);
      }
      let observation = await review.observe?.(input ?? undefined);
      if (observation && review.correction && (command || mode === "plan" || mode === "observe"))
        observation = await review.correction(ctx.localOutcomeCorrection, observation, command);
      else if (command) return no(unconfirmed);
      if ((mode === "observe" || command) && !observation) return no(unconfirmed);
      if (consent && review.plan.receipt?.review_sha256 !== consent.review_sha256) return no(unconfirmed);
      let regression_example: RegressionExample | undefined;
      if (observation && mode !== "observe") {
        try { regression_example = review.regressionExample?.(observation, consent); }
        catch { if (consent) return no(unconfirmed); }
      }
      if (consent) return regression_example?.state === "retained" ? c.json(regression_example) : no(unconfirmed);
      return c.json({ ...review.plan, observation, regression_example });
    } catch {
      return no(mode === "observe" || mode === "example" || mode === "correction" ? unconfirmed : execute ? uncertain :
        "The local rehearsal policy or its signed history could not be confirmed.");
    }
  };
  act.get("/v1/programs/:id/recovery", c => productionRecovery(ctx, sqlite, c, null));
  act.post("/v1/programs/:id/recovery", async c => {
    const body = await c.req.json().catch(() => undefined) as Rec | undefined;
    return productionRecovery(ctx, sqlite, c, body && typeof body === "object" && !Array.isArray(body) ? body : undefined);
  });
  act.get("/v1/programs/:id/plan-delivery", c => c.req.query("environment") === "production"
    ? productionLearning(ctx, sqlite, c, null) : route(c, "plan"));
  act.post("/v1/programs/:id/rehearse", c => route(c, "rehearse"));
  act.post("/v1/programs/:id/observation", c => route(c, "observe"));
  act.post("/v1/programs/:id/local-correction", c => route(c, "correction"));
  act.post("/v1/programs/:id/regression-example", async c => {
    const raw = await c.req.text();
    let body: Rec | null = null;
    try { if (raw.length <= 2048 && repeatedName(raw) === null) body = object(JSON.parse(raw)); } catch { /* The rehearsal path refuses it. */ }
    return body?.environment === "production" ? productionLearning(ctx, sqlite, c, body) : route(c, "example");
  });
}

/** What a person wrote that the planner carries out: a change to a line, or an answer to an edge case. */
const readAsAnswer = (words: string): boolean => lineChanges(words).length > 0 || edgeAnswer(words);

/** Same displayed revision for consent and the independent planning-only close. */
export function displayedGoalPlan(path: string, rec: ProgramRecord, text: string, outcomeState: PlanOutcomeState["state"],
    outcomeId: string | null, request: ProgramRecord["hub_request"] | null, roster?: ProgramRecord["workspace_approval"] | null) {
  const lines = goalLines(rec).map(({ id, text, state }) => ({ id, text, state }));
  const revision = createHash("sha256").update(JSON.stringify([
    path, rec.spec_sha256, rec.plan?.sha256, rec.plan?.shown ?? null, lines, text, outcomeState, outcomeId, rec.asks?.findLast(a => a.kind === "plan")?.id ?? null,
    rec.answers?.filter(a => readAsAnswer(a.text)).map(a => [a.at, a.text, a.applied, a.plan_revision]),
    ...(request ? [request] : []),
    ...(roster ? [roster] : []),
  ])).digest("hex");
  return { lines, revision };
}

export function registerPrograms(ctx: RouteCtx): void {
  mountWriterDelivery(ctx);
  const { act, db, repoDir } = ctx, status = statusReader((dir) => askStatus(ctx.startBin ?? "loki", dir));
  // The goal file names the request. Only the current owner's original
  // accepted receipt can confirm it. Preserve null (unavailable) vs legacy.
  const requestFor = (dir: string, rec: Pick<ProgramRecord, "goal" | "spec_sha256" | "hub_request">) => {
    if (rec.hub_request === undefined) return undefined;
    const goal = typeof rec.goal === "string" && hubGoalRequest(rec.hub_request, dir, rec.goal);
    return goal && goal.goal_sha256 === rec.spec_sha256 && currentOwnerStart(ctx.sqlite, goal, dir) ? goal : null;
  };
  const displayedRequest = (dir: string, rec: ProgramRecord) => {
    const request = rec.hub_request;
    if (rec.complete !== true || !request?.assignment) return requestFor(dir, rec);
    if (request.assignment.receiver_sha256 && ctx.sqlite) {
      const a = retainedOwnerGoal(ctx.sqlite, request.request_ref)?.goal_assignment;
      if (!a || !normalReceiver(ctx.sqlite, a)) return requestFor(dir, rec);
    }
    return terminalOwnerRequest(ctx.sqlite, dir, rec);
  };
  const FAR = { error: "Goals are read from the folders on the machine that serves the Hub, so open the Hub there.", code: "loopback_only" }, ORIGIN = { error: "origin not allowed", code: "origin_not_allowed" };
  const refuse = (c: Context): Response | null => (!ctx.peerIsLoopback(c) ? c.json(FAR, 403) : sameOrigin(c) ? null : c.json(ORIGIN, 403));
  const readGoal = (c: Context, id: string): Found | Fail => {
    const query = c.req.queries(), repo = c.req.query("repo"), pin = c.req.query("assignment");
    if ((query.repo?.length ?? 0) > 1 || (query.assignment?.length ?? 0) > 1 ||
        (pin !== undefined && (!digest(pin) || !repo || currentActor()?.kind !== "owner")))
      return { status: 404, code: "assignment_unconfirmed", error: NOT_HERE };
    if (pin === undefined) return locate(db, repoDir, id, repo);
    return locate(db, repoDir, id, repo, f => {
      try {
        const rec = f.rec as unknown as ProgramRecord;
        const actual = assignmentWork(ctx.sqlite, db, f.dir, rec);
        const request = displayedRequest(f.dir, rec);
        return !!actual && rec.spec_sha256?.slice(0, 16) === id && actual.assignment_sha256 === pin &&
          (actual.repo === repo || f.name === repo) && (actual.approval_history?.state === "retained" ||
            (request?.assignment?.assignment_sha256 === pin && actual.request_ref === request.assignment.request_ref &&
              actual.operator === request.assignment.owner));
      } catch { return false; }
    });
  };
  /** The status object as it came, with the folder's name, the goal's change id, and what its record says it should be doing and why it stopped. */
  const goalOf = (c: Checkout, p: Rec): GoalView => {
    const path = join(c.dir, ".loki", "milestones", `${String(p.program_id)}.json`);
    let rec: Rec = {}; try { rec = JSON.parse(readFileSync(path, "utf8")) as Rec; } catch { /* only the status is known */ }
    const { goal_sha256, ledger, ...status } = p;
    const currentGoal = digest(goal_sha256) && goal_sha256 === rec.spec_sha256 && typeof rec.goal === "string" &&
      goal_sha256 === programKey(rec.goal) && p.goal === rec.goal && p.program_id === goal_sha256.slice(0, 16);
    const request = displayedRequest(c.dir, rec as unknown as ProgramRecord);
    const rawLedger = object(ledger);
    let safeLedger: Rec | null = null;
    if (rawLedger) {
      const { outcome, ...rest } = rawLedger;
      const view = currentGoal ? goalOutcomeView(outcome, goal_sha256) : null;
      const accountable = request?.assignment ?? request;
      safeLedger = { ...rest, outcome: request === undefined || (accountable && view?.owner === accountable.owner &&
        view?.request_ref === accountable.request_ref && (!request?.assignment || view?.id === request.assignment.expectation_sha256)) ? view : null };
    }
    const outcome_required = rec.hub_request !== undefined || rawLedger?.outcome != null || (typeof p.program_id === "string" && /^[a-f0-9]{16}$/.test(p.program_id) && programOutcomePresent({ path }));
    let binding: Rec = {};
    if (request !== undefined) {
      binding = { request_unavailable: true };
      if (request && currentGoal) {
        const record = rec as unknown as ProgramRecord;
        try {
          const state = planOutcomeState({ path, rec: record });
          if (state.state === "absent" || (state.state === "confirmed" && hubGoalMatches(request, state.outcome))) {
            const consent = state.state === "confirmed" ? hubPlanConsent(record, state.outcome.id) : "awaiting";
            const revision = record.answers?.findLast(answer => answer.hub_plan_sha256 !== undefined)?.plan_revision;
            const retained = !request.assignment || consent === "awaiting" ||
              (ctx.sqlite && revision && state.state === "confirmed" && retainedGoalDecision(ctx.sqlite, request, revision, state.outcome.id) !== null);
            binding = { hub_request: { owner: request.owner, request_ref: request.request_ref, ...(request.assignment ? { assignment: request.assignment } : {}) },
              hub_consent: retained ? consent : "unconfirmed" };
          }
        } catch { /* Malformed or unavailable consent cannot authorize a continuation. */ }
      }
      if (safeLedger && binding.hub_consent !== "approved") safeLedger.outcome = null;
    }
    const g = { wanted: rec.wanted ?? null, stop_reason: rec.stop_reason ?? null, plan_waits: planWaits(rec as unknown as ProgramRecord), plan_until: (rec as unknown as ProgramRecord).plan?.shown?.until ?? null, asked_at: askedAt(rec as unknown as ProgramRecord), ...status, ...binding, ...(currentGoal ? { goal_sha256 } : {}), ledger: safeLedger, outcome_required };
    const asked = askedRepo(p.held), repo_folders = asked ? { name: asked, folders: foldersNamed(db, repoDir, asked, c.dir) } : null;
    // every repository this goal changes, so two open goals on one repository can be named (work.ts goalOverlaps)
    const record = rec as unknown as ProgramRecord;
    // A paired receiver is approved to be read and checked beside the change, never written.
    const approved = record.workspace_approval?.members ?? [], paired = !!record.hub_request?.assignment?.receiver_sha256;
    const read_only_repos = paired ? approved.filter((m) => m.alias !== ".").map((m) => m.repo) : [];
    const changes_repos = [...new Set([...Object.values(record.repos ?? {}).map((r) => originSlug(r.path)), ...approved.map((m) => m.repo)])]
      .filter((r): r is string => typeof r === "string" && !read_only_repos.includes(r));
    const outcome_breach = currentGoal ? openBreach(c.dir, path, record) : undefined;
    // read from the proposal each time: the card stops saying "accept it" once someone has decided, and a restart changes nothing
    const slug = outcome_breach && !outcome_breach.unread ? originSlug(c.dir) : null, org = slug ? tenantOf(db, slug) : null;
    if (outcome_breach && slug && org && ctx.sqlite && repairWaiting(ctx.sqlite, org, slug, String(p.program_id))) outcome_breach.proposed = true;
    // Every declared member, before any signed record exists. A part that never started a run is no work yet.
    const declared: [string, string][] = record.workspace_approval ? approved.map((m) => [m.alias, m.repo])
      : record.workspace ? [[".", record.workspace.home], ...Object.entries(record.workspace.members)] : [];
    const started = new Set((record.waves ?? []).flatMap((w) => Object.values(w.parts ?? {}))
      .filter((part) => part.run_id).map((part) => contractOf(part.repo ?? ".") ?? part.repo ?? "."));
    const workspace_repos = declared.map(([alias, repo]) => read_only_repos.includes(repo) ? { repo, access: "read_only" as const }
      : { repo, access: "change" as const, work: started.has(alias) ? "started" as const : "no_work_yet" as const });
    // The agreement follows the measured target: unconfirmed requests and records of another goal show neither.
    const { goal_sha256: agreedGoal, approval: _approval, deadline_unread: _unread, disputed, limits, ...terms } = record.agreement ?? { goal_sha256: undefined, approval: undefined };
    const readable = currentGoal && (request === undefined || binding.hub_consent === "approved") && (record.agreement === undefined || (agreedGoal === goal_sha256 && agreementTerms(terms) !== null && [disputed, limits].every((v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string")))));
    const start_agreement_state = !readable ? "unavailable" : record.agreement ? "recorded" : "none";
    const agreement_owner = start_agreement_state === "recorded" ? agreementOwner(record.agreement!) : null;
    return bucketedGoal({ ...g, ...(agreement_owner ? { agreement_owner } : {}), start_agreement_state, start_agreement: start_agreement_state === "recorded" ? record.agreement : null, changes_repos, ...(workspace_repos.length ? { workspace_repos } : {}), ...(read_only_repos.length ? { read_only_repos } : {}), ...(outcome_breach ? { outcome_breach } : {}), repo_folders, program_id: String(p.program_id), goal: String(p.goal), repo: c.name, origin: originSlug(c.dir), change_id: `program-${String(p.program_id)}` });
  };

  act.get("/v1/programs", async (c) => {
    const no = refuse(c); if (no) return no;
    const programs: GoalView[] = [], skipped: { repo: string; why: string }[] = [], at = goalCheckouts(db, repoDir), got = await Promise.all(at.map((x) => status.read(x.dir, true)));
    at.forEach((x, i) => {
      const a = got[i]!, why = [a === null ? STILL : "why" in a ? a.why : null, damagedIn(x.dir)].filter(Boolean).join(" ");
      if (a && "program" in a && a.program) programs.push({ ...withoutCurrentOutcome(goalOf(x, a.program)), read_at: a.read_at });
      if (why) skipped.push({ repo: x.name, why });
    });
    if (ctx.goals) ctx.goals.rows = programs; // the work list and its counts stand a goal's row for its parts from here on
    const kept = got.flatMap((a) => (a?.fresh === false ? [a.read_at] : [])).sort(); // answers from before: read_at is then the oldest of them
    c.header("Cache-Control", "no-store");
    return c.json({ read_at: kept[0] ?? new Date().toISOString(), fresh: !kept.length, programs, skipped });
  });

  act.get("/v1/programs/:id", async (c) => {
    const no = refuse(c); if (no) return no;
    const id = c.req.param("id") ?? "", f = readGoal(c, id);
    if ("error" in f) return c.json({ error: f.error, code: f.code }, f.status);
    const a = await status.read(f.dir);
    if (a === null) return c.json({ error: "Loki is still reading this goal's folder. It shows here when Loki answers.", code: "status_slow" }, 503);
    if ("why" in a) return c.json({ error: a.why, code: "status_failed" }, 502);
    if (a.program?.program_id !== id && !f.complete && f.rec.wanted === "stopped") return c.json({ error: `This goal is stopped${typeof f.rec.stop_reason === "string" && f.rec.stop_reason ? ` (${f.rec.stop_reason})` : ""}. Reopen the current goal from its original checkout before continuing.`, code: "goal_stopped" }, 409);
    if (a.program?.program_id !== id) return c.json({ error: `Loki shows one goal for each folder, and in ${f.name} that is not this one any more. Its record is kept there in .loki/milestones/${id}.json.`, code: "goal_not_current" }, 404);
    c.header("Cache-Control", "no-store");
    let g = goalOf(f, a.program);
    const parts = Array.isArray(g.parts) ? g.parts as Rec[] : [], by = partRuns(db, parts.flatMap((p) => (typeof p.run_id === "string" ? [p.run_id] : [])), String(g.change_id));
    const where = partWheres(db, ctx.sqlite, g, parts);
    ctx.prs?.also?.((Array.isArray(g.repos) ? g.repos as Rec[] : []).flatMap((r) => (typeof r.pull_request === "string" ? [r.pull_request] : []))); // no run names these, and the page says whose turn it is from their state
    const ledger = object(g.ledger), assignment = object(object(g.hub_request)?.assignment);
    const target = object(object(ledger?.outcome)?.observer)?.target;
    const workspace_checks = await workspaceChecks(f, id, typeof target === "string" ? target : "", ctx);
    // A program status snapshot cannot attest to a live Hub reservation.
    // Reopen the original operator, committed worker, approval and output
    // before offering the owner a local rehearsal or a measured result.
    const single = !!assignment && assignment.workspace_sha256 === undefined && assignment.receiver_sha256 === undefined;
    const paired = !!assignment && digest(assignment.receiver_sha256) && assignment.workspace_sha256 === undefined;
    const authority = (single || paired) && f.rec.complete === true && a.fresh !== false && ctx.sqlite && writerOwner(ctx,c) &&
      g.hub_consent === "approved"
      ? await retainedDeliveryAuthority(ctx.sqlite, f.dir, id) : null;
    const singleDelivery = authority?.single && authority.pin.assignment_sha256 === assignment?.assignment_sha256 &&
      (single ? authority.pin.scope_kind === "single_repository" && !workspace_checks :
        paired && authority.pin.scope_kind === "paired_receiver" && authority.pin.receiver_sha256 === assignment?.receiver_sha256 &&
        workspace_checks?.checked && !workspace_checks.held && workspace_checks.expectation_sha256 === assignment?.expectation_sha256 &&
        workspace_checks.composite_sha256 === authority.canonical) ? authority : undefined;
    if (ledger && assignment) {
      let projected: Rec | null = null;
      try {
        const state = planOutcomeState({ path: f.path, rec: f.rec as unknown as ProgramRecord });
        if (state.state === "confirmed" && state.outcome.id === assignment.expectation_sha256 &&
            state.outcome.goal_sha256 === g.goal_sha256 && g.hub_consent === "approved") {
          const expected = state.outcome, observer = expected.observer;
          projected = goalOutcomeView({ ...expected, observation: observer ? "unavailable" : "pending" }, expected.goal_sha256);
          const measuring = single || paired ? !!singleDelivery : !!assignment.workspace_sha256 && workspace_checks?.checked &&
            !workspace_checks.held && workspace_checks.expectation_sha256 === expected.id;
          if (measuring && observer && observer.environment !== "production" && a.fresh !== false && ctx.sqlite &&
              writerOwner(ctx, c)) {
            const review = await writerPlan(ctx.sqlite, f.dir, id, observer.environment, observer.target, singleDelivery);
            const receipt = review?.plan.receipt;
            if (receipt && receipt.assignment_sha256 === assignment.assignment_sha256 &&
                (single || paired ? receipt.scope_kind === singleDelivery?.pin.scope_kind &&
                  receipt.receiver_sha256 === assignment.receiver_sha256 && receipt.single_sha256 === singleDelivery?.pin.single_sha256 &&
                  receipt.composite_sha256 === singleDelivery?.canonical :
                  receipt.workspace_sha256 === assignment.workspace_sha256 && workspace_checks?.checked &&
                  receipt.composite_sha256 === workspace_checks.composite_sha256)) {
              const observed = await review?.observe?.();
              if (observed?.expectation_sha256 === expected.id && observed.goal_sha256 === expected.goal_sha256 &&
                  (!observed.measurement || observed.request_history?.state === "confirmed") &&
                  isDeepStrictEqual(readRecord(f.path), f.rec))
                projected = goalOutcomeView({ ...expected, ...observed }, expected.goal_sha256);
            }
          }
        }
      } catch { /* Keep only the agreement if the current receipt cannot be reopened. */ }
      g = bucketedGoal({ ...g, ledger: { ...ledger, outcome: projected } });
    }
    const outcome = object(object(g.ledger)?.outcome), measurement = object(outcome?.measurement);
    const replacement = object(outcome?.replacement), evidence = measurement ?? replacement;
    const matches = !workspace_checks || (workspace_checks.checked && !workspace_checks.held &&
      workspace_checks.expectation_sha256 === evidence?.expectation_sha256 &&
      workspace_checks.composite_sha256 === evidence?.composite_sha256 &&
      digest(workspace_checks.expectation_sha256) && digest(workspace_checks.composite_sha256));
    const expired = typeof measurement?.expires_at === "string" && Date.parse(measurement.expires_at) <= Date.now();
    const singleCurrent = singleDelivery?.(singleDelivery.pin);
    const display = a.fresh === false || !matches || (expired && outcome?.observation !== "missed") || ((single || paired) && !singleCurrent) ? withoutCurrentOutcome(g) : g;
    const binding = object(g.hub_request);
    const resume = a.fresh !== false && g.request_unavailable !== true && !binding?.assignment && digest(g.goal_sha256)
      ? readGoalResume(f.dir, g.goal) : null;
    const resumeRevision = resume && resume.pin.program_id === id && resume.pin.request_ref === binding?.request_ref &&
      isDeepStrictEqual(f.rec, resume.program.rec) ? resume.pin.revision : undefined;
    const rec = f.rec as unknown as ProgramRecord;
    const receiverResult = a.fresh !== false && ctx.sqlite && paired
      ? singleCurrent?.result_sha256 ?? await confirmedReceiverResult(ctx.sqlite, f.dir, rec) : undefined;
    const assigned = a.fresh !== false && digest(g.goal_sha256) && isDeepStrictEqual(readRecord(f.path), f.rec)
      ? assignmentWork(ctx.sqlite, db, f.dir, rec, receiverResult) : undefined;
    const assignment_work = assigned && singleDelivery?.single && singleCurrent && assigned.state === "done" &&
      assigned.item_id === singleCurrent.item_id && assigned.repo === singleDelivery.repo &&
      assigned.assignment_sha256 === singleDelivery.pin.assignment_sha256 &&
      (assigned.progress?.phase === "committed" || (paired && assigned.progress?.phase === "settled")) &&
      (!paired || assigned.receiver?.receiver_sha256 === singleDelivery.pin.receiver_sha256) &&
      assigned.progress.result_sha256 === singleCurrent.result_sha256
      ? { ...assigned, program_id: id, scope_kind: singleDelivery.pin.scope_kind, single_sha256: singleDelivery.pin.single_sha256,
          composite_sha256: singleDelivery.canonical, program_head: singleDelivery.single.head, base_sha: singleDelivery.single.base_sha }
      : assigned;
    const requiredAssignment = c.req.query("assignment");
    if (requiredAssignment !== undefined && (!assignment_work || assignment_work.assignment_sha256 !== requiredAssignment ||
        (object(binding?.assignment)?.assignment_sha256 !== requiredAssignment && assignment_work.approval_history?.state !== "retained")))
      return c.json({ error: NOT_HERE, code: "assignment_unconfirmed" }, 404);
    const saved_examples = ctx.sqlite && writerOwner(ctx, c) ? savedExamples(ctx.sqlite, db, f.dir, rec, id) : [];
    return c.json({ ...display, ...(saved_examples?.length !== 0 ? { saved_examples } : {}), assignment_work, resume_revision: resumeRevision, fresh: a.fresh !== false, workspace_checks, read_at: a.read_at, parts: parts.map((p, i) => ({ ...p, where: where[i] ?? null, run: (typeof p.run_id === "string" ? by.get(p.run_id) : undefined) ?? null })) });
  });

  type Acting = { c: Context; id: string; f: Found; body: Rec; done: (status: number, result: string, body: Rec, detail?: string) => Response };
  const action = (kind: "steer" | "answer" | "stop" | "plan", run: (a: Acting) => Promise<Response> | Response): void => {
    act.post(`/v1/programs/:id/${kind}`, async (c) => {
      const id = c.req.param("id") ?? "";
      const done: Acting["done"] = (st, result, body, detail) => { audit(db, { kind: `goal.${kind}`, target: `program-${id}`.slice(0, 300), result, detail: detail ?? (typeof body.code === "string" ? body.code : undefined) }); return c.json(body, st as 200); };
      if (!ctx.peerIsLoopback(c)) return done(403, "refused", FAR);
      if (!ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "loopback_only" });
      if (!sameOrigin(c)) return done(403, "refused", ORIGIN);
      const text = await c.req.text();
      if (text.length > STEER_BODY_MAX) return done(413, "refused", { error: "That is too long to send.", code: "body_too_large" });
      let body: Rec; try { if (kind === "plan" && repeatedName(text) !== null) throw new Error(); body = (text.trim() ? JSON.parse(text) : {}) as Rec; if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error(); } catch { return done(400, "refused", { error: "the body must be a JSON object", code: "invalid_json" }); }
      const f = locate(db, repoDir, id, typeof body.repo === "string" && body.repo ? body.repo : undefined);
      if ("error" in f) return done(f.status, "refused", { error: f.error, code: f.code });
      return run({ c, id, f, body, done });
    });
  };
  const driving = (f: Found, id: string): boolean => liveRuns(join(f.dir, ".loki", "runs")).some((r) => r.id === `prog-${id}`);
  const IDLE = (what: "message" | "answer"): string => `Nothing is working on this goal now. Continue the goal, and it reads your ${what} before the next round of parts.`;

  action("steer", async ({ id, f, body, done }) => {
    const clean = cleanSteerText(body.text);
    if (!clean.ok) return done(clean.status, "refused", { error: clean.code === "text_too_long" ? "Your message is over 2000 characters, so nothing was sent. Shorten it and send it again." : "Write something first.", code: clean.code });
    const no = unheard(f, id, "message"); if (no) return done(409, "refused", no);
    // the inbox belongs to whichever run reads it first, so it is used only while that can be nobody but the goal's driver
    const live = liveRuns(join(f.dir, ".loki", "runs")), drives = live.some((r) => r.id === `prog-${id}`);
    let rev: number | null = null, same = false;
    if (drives && live.length === 1) {
      const r = tellGoal(f.dir, id, clean, actorLabel(), hubSource(clean.sha256.slice(0, 16), `prog-${id}`));
      if (!r.ok) return done(r.status, r.status === 500 ? "error" : "refused", { error: r.error, code: r.code });
      rev = r.rev; same = rev === null;
    } else {
      const source = inHub(), rec = f.rec as unknown as ProgramRecord;
      same = (Array.isArray(rec.answers) ? rec.answers : []).some((a) => a.source === source && a.text === clean.body && a.wave === rec.waves.length + 1); // the same words are already waiting (a double click)
      const r = same ? null : await recordProgramAnswer(f.dir, clean.body, source);
      if (typeof r === "string") return done(500, "error", { error: "Your message could not be written in the goal's record, so nothing was sent. Send it again.", code: "write_failed" }, r);
    }
    status.forget(f.dir);
    return done(same ? 200 : 202, same ? "deduped" : "ok", { ok: true, ...(same ? { deduped: true } : rev === null ? {} : { rev }), applies: drives ? "Read before the next round of parts." : IDLE("message") }, JSON.stringify({ sha256: clean.sha256, chars: clean.chars, rev, preview: redactSecrets(clean.text).slice(0, 200) }));
  });

  const PLAN_HOW = ["change L1: <new words>", "drop L1: <why>", "add line: <words>", "go"];

  const planDisplay = (dir: string, path: string, rec: ProgramRecord, agreement: PlanOutcomeState = planOutcomeState({ path, rec })) => {
    const request = requestFor(dir, rec);
    const outcome = agreement.state === "confirmed" && (request === undefined || (request && hubGoalMatches(request, agreement.outcome)))
      ? goalOutcomeView(agreement.outcome, rec.spec_sha256) : null;
    const outcome_state = agreement.state === "confirmed" && !outcome ? "invalid" : agreement.state;
    const shown = rec.plan?.shown ?? null;
    let text = "";
    try { text = readFileSync(path.replace(/\.json$/, ".plan.md"), "utf8"); } catch { /* the record can still display its goal lines */ }
    const deadline = shown?.until ? Date.parse(shown.until) : Infinity;
    const pending = rec.answers?.some(a => !a.applied && readAsAnswer(a.text));
    const decided = !!request?.assignment && agreement.state === "confirmed" &&
      hubPlanConsent(rec, agreement.outcome.id) !== "awaiting";
    const reviewable = request !== null && !decided && planWaits(rec) && Date.now() < deadline && !pending;
    // The reviewed checkout set is part of the decision. Never display
    // arbitrary fields from a stored plan as evidence of current membership.
    const needsScope = reviewable && !!request && (!!request.assignment?.workspace_sha256 || !!request.assignment?.receiver_sha256 ||
      rec.workspace !== undefined || rec.workspace_approval !== undefined);
    const currentWriter = !request?.assignment?.workspace_sha256 || (!!ctx.sqlite && writerReviewCurrent(ctx.sqlite, rec));
    const receiverAssignment = request?.assignment?.receiver_sha256 && ctx.sqlite
      ? retainedOwnerGoal(ctx.sqlite, request.request_ref)?.goal_assignment : undefined;
    const currentReceiver = !receiverAssignment || !ctx.sqlite || !normalReceiver(ctx.sqlite, receiverAssignment) ||
      receiverReviewCurrent(ctx.sqlite, rec);
    const live = needsScope && currentWriter && currentReceiver ? captureWorkspaceApproval(dir, rec, childEnv()) : null;
    const roster = live && isDeepStrictEqual(live, rec.workspace_approval) ? live : null;
    const scope = !needsScope ? {} : roster ? { workspace_approval: roster } : { workspace_changed: true };
    const waiting = reviewable && (!needsScope || !!roster);
    const { lines, revision: displayed } = displayedGoalPlan(path, rec, text, outcome_state, digest(outcome?.id) ? outcome.id : null, request, roster);
    const revision = waiting ? displayed : null;
    const assigned = request?.assignment && agreement.state === "absent" ? assignedGoalOutcome(ctx.sqlite, request, dir) : null;
    const bound = request ? { hub_request: { owner: request.owner, request_ref: request.request_ref,
      ...(request.assignment ? { assignment: request.assignment } : {}) },
      ...(assigned ? { assigned_outcome: goalOutcomeView({ ...assigned, id: outcomeId(assigned), observation: "pending" }, rec.spec_sha256) } : {}) }
      : request === null ? { request_unavailable: true } : {};
    return { goal_sha256: rec.spec_sha256, ...bound, ...scope, outcome_state, ...(outcome ? { outcome } : {}), text, lines, shown: shown ? { at: shown.at, on: shown.on, waits: shown.waits, until: shown.until ?? null } : null, waiting, revision };
  };
  act.get("/v1/programs/:id/plan", async (c) => {
    const no = refuse(c); if (no) return no;
    const id = c.req.param("id") ?? "", f = readGoal(c, id);
    if ("error" in f) return c.json({ error: f.error, code: f.code }, f.status);
    c.header("Cache-Control", "no-store");
    const rec = f.rec as unknown as ProgramRecord;
    let decision_readback;
    try {
      const request = requestFor(f.dir, rec);
      if (ctx.sqlite && request) decision_readback = exactPlanDecision(ctx.sqlite, request, f.dir, rec);
    } catch { /* conflicting or unavailable evidence cannot offer a retry */ }
    const receiverResult = ctx.sqlite && rec.hub_request?.assignment?.receiver_sha256
      ? await confirmedReceiverResult(ctx.sqlite, f.dir, rec) : undefined;
    return c.json({ program_id: id, ...planDisplay(f.dir, f.path, rec), assignment_work: isDeepStrictEqual(readRecord(f.path), f.rec)
      ? assignmentWork(ctx.sqlite, db, f.dir, rec, receiverResult) : undefined,
      ...(decision_readback ? { decision_readback } : {}), how: PLAN_HOW });
  });

  action("plan", async ({ c, id, f, body, done }) => {
    const words = body.go === true ? "go" : typeof body.change === "string" ? body.change.trim() : "";
    const whose = actIds({}, { goal: id, work: `program-${id}`, run: `prog-${id}` }), ids = JSON.stringify({ ids: whose });
    if (body.go === true && body.change !== undefined) return done(400, "refused", { error: "Send either an edit or Go.", code: "ambiguous_plan_decision" }, ids);
    if (!readAsAnswer(words)) return done(400, "refused", { error: `Loki did not read a change in that. Write one of: ${PLAN_HOW.join(" | ")}`, code: "not_a_change" }, ids);
    if (!digest(body.revision)) return done(409, "refused", { error: "Refresh the plan before sending a decision.", code: "plan_revision_required" }, ids);
    const goal = f.rec.spec_sha256;
    if (!digest(goal)) return done(409, "refused", { error: "The goal record could not be confirmed.", code: "plan_changed" }, ids);
    if ((body.go !== true && (body.outcome !== undefined || body.outcome_id !== undefined || lineChanges(words).some(c => c.kind === "go"))) ||
        (body.outcome !== undefined && body.outcome_id !== undefined))
      return done(400, "refused", { error: "An outcome agreement can only accompany Go. Supply a new agreement or acknowledge an existing one.", code: "bad_plan_outcome" }, ids);
    const proposed = body.outcome === undefined ? null : outcomeInput(body.outcome, goal);
    if ((body.outcome !== undefined && !proposed) || (body.outcome_id !== undefined && !digest(body.outcome_id)))
      return done(400, "refused", { error: "The outcome agreement must name this goal and a valid metric, target, owner and window.", code: "bad_plan_outcome" }, ids);
    const acknowledged = digest(body.outcome_id) ? body.outcome_id : undefined;
    const request = requestFor(f.dir, f.rec as unknown as ProgramRecord);
    if (request === null) return done(409, "refused", { error: "The accepted Hub request is unavailable. Refresh the goal before deciding.", code: "goal_request_unconfirmed" }, ids);
    if (body.retain_only !== undefined) {
      if (body.retain_only !== true || typeof body.repo !== "string" || !body.repo ||
          Object.keys(body).sort().join(",") !== "go,outcome_id,repo,retain_only,revision" ||
          body.go !== true || !acknowledged || !request?.assignment || !ctx.sqlite)
        return done(400, "refused", { error: "Reopen the original assigned approval before recording its receipt.", code: "bad_plan_retention" }, ids);
      try {
        const sqlite = ctx.sqlite;
        const result = sqlite.transaction(() => {
          const before = readGoalResume(f.dir, (f.rec as unknown as ProgramRecord).goal);
          const pending = before && exactPlanDecision(sqlite, request, f.dir, before.program.rec);
          if (!before || !pending || pending.revision !== body.revision || pending.outcome_id !== acknowledged) return;
          if (pending.state === "pending_retention") {
            const decision = goalDecision(sqlite, request, pending.revision, pending.outcome_id);
            if (!currentOwnerStart(sqlite, request, f.dir) || decision.id !== null ||
                !isDeepStrictEqual(readGoalResume(f.dir, before.program.rec.goal), before)) return;
            const id = recordGoalOwnerAction(sqlite, { org: decision.org, kind: "goal.plan", target: decision.target, result: "ok", detail: decision.detail });
            if (retainedGoalDecision(sqlite, request, pending.revision, pending.outcome_id) !== id ||
                !isDeepStrictEqual(readGoalResume(f.dir, before.program.rec.goal), before))
              throw new Error("Plan approval was not retained");
          }
          return { ...pending, state: "retained" as const };
        }).immediate();
        if (result) return c.json({ ok: true, outcome_id: acknowledged, decision_readback: result });
      } catch { /* an interrupted receipt remains held for a fresh read */ }
      return done(409, "refused", { error: "The original approval receipt could not be confirmed. Refresh the plan and check the assignment before continuing.", code: "plan_retention_unconfirmed" }, ids);
    }
    if (request && body.go === true && (proposed ? !hubGoalMatches(request, proposed) : !acknowledged))
      return done(409, "refused", { error: "Agree on success for the original request before approving this plan.", code: "goal_request_mismatch" }, ids);
    // Never ask the browser to reconstruct the observer or to post a secret.
    // On first approval the exact stored proposal becomes the agreement. An
    // identical replay must still have the original attach semantics.
    let attach = proposed;
    if (request?.assignment && acknowledged) {
      const assigned = assignedGoalOutcome(ctx.sqlite, request, f.dir);
      if (!assigned || outcomeId(assigned) !== acknowledged)
        return done(409, "refused", { error: "The assigned result has changed. Read the original goal again.", code: "goal_request_mismatch" }, ids);
      const rec = f.rec as unknown as ProgramRecord;
      const prior = rec.answers?.find(a => a.plan_revision === body.revision);
      if (prior?.outcome_action === "attach" || planOutcomeState({ path: f.path, rec }).state === "absent") attach = assigned;
    }
    const choice = body.go === true ? (attach ? { outcome: attach } : acknowledged ? { outcome_id: acknowledged } : {}) : undefined;
    let saved: ReturnType<typeof recordPlanAnswer>;
    try {
      saved = recordPlanAnswer(f.path, goal, body.revision, words, inHub(), (rec, agreement) =>
        unheard({ ...f, rec: rec as unknown as Rec, complete: rec.complete === true }, id, "answer") ? null : planDisplay(f.dir, f.path, rec, agreement).revision, choice, childEnv());
    } catch {
      return done(500, "error", { error: "The Hub could not confirm the plan decision. Refresh the plan before sending it again.", code: "write_failed" }, ids);
    }
    if (saved === "changed") return done(409, "refused", { error: "The plan changed or stopped waiting. Refresh it before making a decision.", code: "plan_changed" }, ids);
    if (saved === "outcome_changed") return done(409, "refused", { error: "Refresh the plan and confirm its current outcome agreement before approving Go.", code: "plan_outcome_changed" }, ids);
    const expectedId = proposed ? outcomeId(proposed) : acknowledged;
    status.forget(f.dir);
    const applies = request ? body.go === true ? "Approval recorded for this plan. The worker must still confirm the request before building."
      : "Loki will show the revised plan for approval."
      : driving(f, id) ? "Loki will read your answer within 5 seconds. A changed line restarts planning. Go starts the build." : IDLE("answer");
    const response = { ok: true, ...(saved === "same" ? { deduped: true } : {}), ...(expectedId ? { outcome_id: expectedId } : {}), applies };
    if (request?.assignment && body.go === true) {
      // The file CAS can survive an interrupted audit write. Only an identical CAS replay may fill that gap.
      try {
        if (!ctx.sqlite || !expectedId) throw new Error("Missing assignment");
        retainGoalDecision(ctx.sqlite, request, body.revision, expectedId, f.dir, (f.rec as unknown as ProgramRecord).goal);
      } catch {
        return done(500, "error", { error: "The Hub could not confirm the assignment approval receipt. Refresh the original plan. Use Record approval receipt only if offered.", code: "write_failed" }, ids);
      }
      return c.json(response, 200);
    }
    const decision = request && body.go === true ? { request_ref: request.request_ref, revision: body.revision,
      outcome_id: expectedId } : undefined;
    return done(200, saved === "same" ? "deduped" : "ok", response, JSON.stringify({ ids: whose, preview: redactSecrets(words).slice(0, 200), decision }));
  });

  action("answer", async ({ id, f, body, done }) => {
    const no = unheard(f, id, "answer"); if (no) return done(409, "refused", no);
    if (body.folder !== undefined) { // the folder of a repository the goal is held on: only one this Hub offers now, for the name the goal asks about now
      const { name, dir } = (body.folder ?? {}) as { name?: unknown; dir?: unknown };
      const asked = f.rec.wanted === "held" ? askedRepo(f.rec.stop_reason) : null;
      if (!asked || name !== asked || typeof dir !== "string" || !foldersNamed(db, repoDir, asked, f.dir).includes(dir)) return done(400, "refused", { error: "That folder is not one the Hub offers for this goal now. Reload the page to see the folders.", code: "folder_not_offered" });
      const text = `repo ${asked}: ${dir}`, source = inHub(), answers = (f.rec as unknown as ProgramRecord).answers;
      const same = Array.isArray(answers) && answers.at(-1)?.source === source && answers.at(-1)?.text === text;
      const r = same ? null : await recordProgramAnswer(f.dir, text, source);
      if (typeof r === "string") return done(500, "error", { error: "The folder could not be written in the goal's record, so nothing was sent. Send it again.", code: "write_failed" }, r);
      status.forget(f.dir);
      return done(200, same ? "deduped" : "ok", { ok: true, ...(same ? { deduped: true } : {}) }, JSON.stringify({ repository: asked, folder: redactSecrets(dir).slice(0, 200) }));
    }
    const run = typeof body.run_id === "string" ? body.run_id : "", rec = f.rec as unknown as ProgramRecord;
    const part = programRunIds(rec).has(run) ? rec.waves.flatMap((w) => Object.values(w.parts)).findLast((p) => p.run_id === run) : undefined;
    if (!part) return done(404, "refused", { error: "That question does not belong to this goal any more. Reload the page to see what is open.", code: "part_not_found" });
    const clean: Clean = body.decide === true ? { ok: true, text: DECIDE_ANSWER, body: "", sha256: "", chars: 0 } : cleanSteerText(body.text);
    if (!clean.ok) return done(clean.status, "refused", { error: clean.code === "text_too_long" ? "Your answer is over 2000 characters, so nothing was sent. Shorten it and send it again." : "Write an answer first.", code: clean.code });
    const source = `loki answer ${run} (part ${part.id})`, same = (Array.isArray(rec.answers) ? rec.answers : []).some((a) => a.source === source && a.text === clean.text);
    const r = same ? null : await recordProgramAnswer(f.dir, clean.text, source);
    if (typeof r === "string") return done(500, "error", { error: "Your answer could not be written in the goal's record, so nothing was sent. Send it again.", code: "write_failed" }, r);
    status.forget(f.dir);
    const applies = driving(f, id) ? "Read before the next round of parts. Other parts go on." : IDLE("answer");
    return done(200, same ? "deduped" : "ok", { ok: true, ...(same ? { deduped: true } : {}), part: part.id, applies }, JSON.stringify({ run, part: part.id, preview: redactSecrets(clean.text).slice(0, 200) }));
  });

  action("stop", ({ id, f, done }) => {
    if (f.complete) return done(409, "refused", { error: "This goal is finished, so there is nothing to stop.", code: "goal_finished" });
    // issues_run.ts runRound: the driver reads the stop when it is about to start another part, and ends the other parts then; with one part there is no other
    const busy = (f.rec as unknown as ProgramRecord).waves.flatMap((w) => Object.values(w.parts ?? {})).filter((p) => p.state === "started").length;
    const effect = driving(f, id) ? `No new part starts. ${busy > 1 ? "The parts that are running may finish their work first, or be stopped before they do." : "A part that is running now finishes its own work first."}` : "Nothing was working on this goal. It stays stopped until you continue it.";
    if (f.rec.wanted === "stopped") return done(200, "deduped", { ok: true, deduped: true, effect });
    if (!setProgramFields(f.path, f.rec.spec_sha256, { wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" })) return done(500, "error", { error: "The goal's record could not be written, so it was not stopped. Try again.", code: "write_failed" });
    status.forget(f.dir);
    return done(200, "ok", { ok: true, effect });
  });
}
