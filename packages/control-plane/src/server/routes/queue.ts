// B1 WORK QUEUE: the durable queue in the Control Plane store (table queue_items, migration 0011) and its routes under /v1/queue.
// New file: no route or module owned a queue in the store (the file queue is loki-ts/src/commands/queue.ts, the trigger server's is in memory).
// Dark: mount() registers the routes only on a server started with LOKI_QUEUE=control; otherwise /v1/queue is a 404 and nothing here runs.
// Owner only: every route is declared `machine` in auth.ts ROUTE_SCOPES, so a scoped API token gets 403 before a handler runs.
//
// Every check-then-write is one immediate transaction (BEGIN IMMEDIATE takes the write lock before the first read), so two workers, or two
// servers on one SQLite file, never both lease one item and never pass the concurrency caps together. Two machines may share the store only
// through one server process per file on a local disk: SQLite locking over a network volume is not relied on (the v1 bound, plan decision 3).
// A lease is fenced by a token the server mints and returns once: heartbeat, complete and fail need it and state 'leased', so a worker whose
// lease expired and was taken by another gets 409 and can change nothing.
import { readCell } from "../../db/unreadable.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { Database } from "bun:sqlite";
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "hono";
import { validOrderContext } from "../../../../../loki-ts/src/util/context_pack.ts";
import { feedbackTestPin } from "../../../../../loki-ts/src/integrations/signal.ts";
import { hubGoalMatches, outcomeId, outcomeInput, outcomeObserver, programKey, prospectiveWorkspaceWriters, receiverCurrent, receiverDigest, workspaceWriterDigest, type OutcomeExpectation, type WorkspaceApprovalMember } from "../../../../../loki-ts/src/plan/record.ts";
import { parseOnce, signedRecordProblem } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { changeIdFor } from "../../../../../loki-ts/src/engine10/events.ts";
import { SPREAD_LONGEST_MS } from "../../../../../loki-ts/src/runner/endings.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { actorLabel, actorStore, awayStore, currentActor, HUB_SERVICE } from "../actor.ts";
import { LIVE_MS, liveWorker, placement, type WorkerRegion } from "./runners.ts";
import { recordAction, recordGoalOwnerAction } from "../audit.ts";
import { stoppedFor } from "../stopper.ts";
import { clearStartRevision, recordStartRevision, startRevisionOf, startRevisionText, targetHead } from "../start_revision.ts";
import { REPAIR_ASK_AGAIN, repairLeaseReview } from "../follow.ts";
import { checkCaps, reachedRepos } from "../../db/caps.ts";
import { heldByRegion, storeRefusal } from "../../db/tenancy.ts";
import { dbOf, hasColumn, hasTable } from "../../db/migrate.ts";
import { PgDatabase } from "../../db/pg.ts";
import { configuredReceiverAttestation, type ReceiverOutput } from "../receiver_attestation.ts";
import { workspaceOf } from "../../../../../loki-ts/src/plan/orders.ts";
import { heldTo } from "../../db/company.ts";
import { REPO_LEFT, GOAL_REVIEW, RETAINED_GOAL, consentWithdrawn, onlyBeforeRecords, ownerOrg, regionalPollKey, repoOrgOf, resolveToken, revokeToken, startRight, tenantOf, tokenScopesNow } from "../../db/tenancy.ts";
import { browserEnded, isLoopbackHost, tenancyOn } from "../auth.ts";
import { leaseCredentials, revokeEndedLeases } from "../lease_credential.ts";
import { campaignTick, dropStopped } from "./campaigns.ts";
import { actRefusal } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import { canStart, goalWorkspaceCheckoutPin, goalWorkspaceIdentity, inspectRetainedGoalOutput, originOk, planningCheckpoint, recordRoundWait, retainedCompositeDigest, retainedGoalCheckouts, retainedGoalOutputCurrent, retainedPairedOutput, retainedReceiverBytesMatch, startBrief, type WorkerOutput } from "./start.ts";
import { sameOrigin } from "./session_control.ts";
import { checkMany, childEnv, retainedIssueRun, runFlags, type LocalIssueBatchPin, type RunOpts } from "../spawn.ts";
import { resolveRepo } from "../repos.ts";
import { loadEvents } from "../runs.ts";
import { githubRepoFromUrl, readOriginUrl } from "../../../../../loki-ts/src/util/engine_origin.ts";
import { approvedSlugOnHost, ghHost } from "../../../../../loki-ts/src/util/code_host.ts";
import { safeGitSpawn } from "../../../../../loki-ts/src/util/safe_git.ts";
import { footprintOf, meets, type Footprint } from "../../../../../loki-ts/src/ship/footprint.ts";
import { switchOn } from "./switches.ts";
import { STOP_BOUND_S, stopOrderOf, type StopOrder } from "../../../../../loki-ts/src/util/run_control.ts";
import { cleanSteerText } from "./steer.ts";

export const queueOn = (env: Record<string, string | undefined>): boolean => (env.LOKI_QUEUE ?? "").trim().toLowerCase() === "control";

// HUB-QUEUE: "answer" is a BLOCKED answer saved on the Hub for a run that ran elsewhere; the worker of its repository runs `loki answer <run>`.
// F5 (#828): "part" is one attempt of one part of a program whose driver runs on another machine (loki-ts/src/plan/driver.ts startProgram, remote).
export const KINDS = ["start", "trigger.job", "task", "answer", "part", "scan", "look", "proof"] as const;
/** What a lease takes when it names no kinds: never a stored task item of the removed instruction campaigns. */
const DEFAULT_LEASE_KINDS = ["start", "trigger.job"] as const;
/** HUB-QUEUE: an answer item's ref: answer:<run id> (the run id shape control.ts accepts). */
export const ANSWER_REF_RE = /^answer:([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
/** #955: a run handed from another machine to a runner: ref run:<run id>, request.resume says where its branch and record are on origin. The runner goes
 *  on with that same run, so its record stays one record. */
export const RUN_REF_RE = /^run:(e10-[A-Za-z0-9-]{1,80})$/;
/** An app check item's ref: proof:<source>/<run>. */
const PROOF_REF_RE = /^proof:([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
export function resumeProblem(ref: string, request: unknown, repo: string | null): string | null {
  const r = (request as { resume?: Record<string, unknown> } | null)?.resume;
  if (!r || typeof r !== "object") return "a handed over run needs request.resume";
  if (r.run_id !== RUN_REF_RE.exec(ref)?.[1]) return "request.resume.run_id must be the run its ref names";
  if (!partOriginOk(r.origin)) return "request.resume.origin must be a git address with no credential in it";
  if (repo === null) return "a handed over run needs its repository";
  if (!repo.startsWith("checkout.local/") && normRepo(githubRepoFromUrl(r.origin) ?? "") !== repo) return `request.resume.origin is not ${repo} on GitHub`;
  if (r.branch !== `loki/${r.run_id}` || r.evidence !== `refs/loki/evidence/${r.run_id}`) return "request.resume names another branch or evidence ref than the run's own";
  if (typeof r.head !== "string" || !/^[0-9a-f]{40,64}$/.test(r.head)) return "request.resume.head must be a commit";
  if (typeof r.source !== "string" || !/^[0-9a-f]{16}$/.test(r.source)) return "request.resume.source must be the run's source id";
  if (r.change_id !== undefined && (typeof r.change_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(r.change_id))) return "request.resume.change_id is not a change id";
  return null;
}
/** F5 (#828): a part item's ref and dedupe key, the same deterministic string: part:<program key, 16 hex>:<part id>:a<attempt>. */
export const PART_REF_RE = /^part:([0-9a-f]{16}):([A-Za-z0-9][A-Za-z0-9._-]{0,63}):a([1-9][0-9]{0,4})$/;
/** The git URL a part worker clones: https, ssh or an absolute path (a local or mounted bare repository); never a transport helper, never a credential. */
export const partOriginOk = (u: unknown): u is string => typeof u === "string" && u.length <= 500 && /^(?:https:\/\/|ssh:\/\/|git@[A-Za-z0-9.-]+:|\/)/.test(u) && !/[\s\x00-\x1f\x7f]/.test(u) && !/^https:\/\/[^/]*@/.test(u);
export const STATES = ["queued", "leased", "done", "failed", "cancelled"] as const;
const OPEN = "('queued', 'leased')", TERMINAL = "('done', 'failed', 'cancelled')";

export interface QueueLimits { maxActive: number; maxActivePerRepo: number; maxOpen: number; retentionDays: number; maxReleases?: number }
const int = (raw: string | undefined, dflt: number, lo: number, hi: number): number => {
  const n = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isFinite(n) && n >= lo && n <= hi ? n : dflt;
};
/** Server-side caps, from the server's env (a lease request cannot raise them). Defaults: 4 leased at once (MAX_PARALLEL of `loki queue`),
 *  1 per repository (review S4: a second run of one repository needs its own checkout), 10000 open items, finished items kept 30 days. An out-of-range value keeps the default. */
export function queueLimits(env: Record<string, string | undefined> = process.env): QueueLimits {
  return {
    maxActive: int(env.LOKI_QUEUE_MAX_ACTIVE, 4, 1, 1000),
    maxActivePerRepo: int(env.LOKI_QUEUE_MAX_ACTIVE_PER_REPO, 1, 1, 1000), // review S4: one run per repository unless the operator raises it
    maxOpen: int(env.LOKI_QUEUE_MAX_OPEN, 10_000, 1, 1_000_000),
    retentionDays: int(env.LOKI_QUEUE_RETENTION_DAYS, 30, 1, 3650),
    maxReleases: int(env.LOKI_QUEUE_MAX_RELEASES, 20, 1, 1000), // review 2 item 1: hand-backs of one item before it fails
  };
}

type Row = {
  id: string; kind: string; repo: string | null; org_id?: string | null; ref: string; request: string; change_id: string | null; dedupe_key: string | null; state: string;
  priority: number; attempts: number; max_attempts: number; lease_owner: string | null; lease_actor?: string | null; lease_epoch?: number; lease_token_sha256: string | null; lease_expires_at: string | null;
  created_at: string; updated_at: string; leased_at: string | null; finished_at: string | null; last_error: string | null; result: string | null; trace_id?: string | null;
  held_reason?: string | null; held_cause?: string | null; held_at?: string | null; not_now_since?: string | null; losses?: number; last_checkpoint?: string | null; // migration 0032; absent on a store without it
};
const parseJson = (s: string | null): unknown => { if (s === null) return null; try { return JSON.parse(s); } catch { return null; } };
/** The public shape of an item. Never the lease token or its hash. */
function visibleRequest(row: Row) {
  const request = parseJson(row.request);
  if (row.kind === "goal") {
    const local = (request as { local_goal?: Record<string, unknown> } | null)?.local_goal;
    if (local && typeof local === "object") {
      delete local.checkout_binding_sha256;
      delete local.dependency_sha256;
    }
  }
  return request;
}
export const itemOut = (r: Row) => ({
  id: r.id, kind: r.kind, repo: r.repo, ref: redactSecrets(r.ref), request: visibleRequest(r), change_id: r.change_id, dedupe_key: r.dedupe_key, state: r.state,
  priority: r.priority, attempts: r.attempts, max_attempts: r.max_attempts, lease_owner: r.lease_owner, lease_expires_at: r.lease_expires_at,
  created_at: r.created_at, updated_at: r.updated_at, leased_at: r.leased_at, finished_at: r.finished_at, last_error: r.last_error === null ? null : redactSecrets(r.last_error), result: parseJson(r.result), trace_id: r.trace_id ?? null,
  ...(isOperation(r) ? { provider_reconciliation: true,
    provider_review: r.held_cause === "unknown_act" || (r.state === "leased" && !!r.lease_expires_at && Date.parse(r.lease_expires_at) <= Date.now()) } : {}),
  held_reason: r.held_reason ?? null, held_cause: r.held_cause ?? null, held_at: r.held_at ?? null, not_now_since: r.not_now_since ?? null,
  not_before: r.state === "queued" ? r.lease_expires_at : null, losses: r.losses ?? 0,
  ...(r.state === "cancelled" && r.lease_expires_at ? { worker_may_run_until: r.lease_expires_at, worker_may_run: Date.parse(r.lease_expires_at) > Date.now() } : {}), // judged by the Hub's clock
  ending: r.state === "queued" && (r.held_reason ?? null) !== null ? "held" : r.state === "queued" && r.lease_expires_at !== null && Date.parse(r.lease_expires_at) > Date.now() ? "not_now" : null,
});
export type QueueItemOut = ReturnType<typeof itemOut>;

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const hubRetryKey = (org: string | null, id: string): string => "hub-retry:" + sha(JSON.stringify([org, id]));
export const hubRetryReserved = (sqlite: Database, org: string | null, id: string): boolean =>
  hasTable(sqlite, "queue_operation_keys") && !!sqlite.query("select 1 from queue_operation_keys where digest = ?").get(sha(hubRetryKey(org, id)));
/** For a direct spawn, a lost response cannot safely authorize a second process. */
export const reserveDirectHubRetry = (sqlite: Database, org: string | null, id: string): boolean =>
  hasTable(sqlite, "queue_operation_keys") &&
  !!sqlite.query("insert into queue_operation_keys (digest) values (?) on conflict do nothing").run(sha(hubRetryKey(org, id))).changes;

const START_REQUEST_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const startReceiptKeyFor = (seat: readonly (string | null)[], value: string): string =>
  `rq-ui-${sha(JSON.stringify([seat, value.toLowerCase()]))}`;
type StartReceipt = {
  state: "recorded" | "accepted" | "refused";
  mode: "local" | "queued" | "remote" | "wide" | "change_update";
  repo?: string;
  item_id?: string;
  work_id?: string;
  wide_id?: string;
  goal_request?: import("../../../../../loki-ts/src/plan/record.ts").HubGoalRequest;
  goal_assignment?: GoalAssignment;
  goal_expectation?: OutcomeExpectation;
  update_result?: "updated" | "not_updated" | "up_to_date";
  issue_batch?: { issues: { number: number; status: "started" | "queued" | "skipped" | "refused"; reason: null; code: null; item_id?: string }[]; poll?: string };
  issue_local?: LocalIssueBatchPin & { org: string | null };
};
type StartReceiptScope = readonly ["playbook" | "change_update" | "issue_batch", string];
export const issueBatchScope = ["issue_batch", "v1"] as const;
/** A transport receipt belongs to the actor who sent it. Repository and queue placement can change without creating a second reservation. */
const startReceiptId = (value: string, scope?: StartReceiptScope): string | null => {
  if (!START_REQUEST_UUID.test(value)) return null;
  const a = currentActor();
  if (a?.kind === "service") return null;
  const seat = a?.kind === "user" ? [a.orgId, a.userId] : ["owner"];
  return startReceiptKeyFor(scope ? [...seat, ...scope] : seat, value);
};

/** Server-internal check for a trusted receipt association. Never returns queue request data. */
export function acceptedStartFor(sqlite: Database, org: string, user: string, request: string, item: string): boolean {
  if (!START_REQUEST_UUID.test(request) || !hasColumn(sqlite, "queue_operation_keys", "start_receipt")) return false;
  const id = startReceiptKeyFor([org, user], request);
  const row = sqlite.query("select start_receipt from queue_operation_keys where digest = ?")
    .get(sha(hubRetryKey(null, id))) as { start_receipt: string | null } | null;
  const receipt = parseJson(row?.start_receipt ?? null) as StartReceipt | null;
  return receipt?.mode === "queued" && receipt.state === "accepted" && receipt.item_id === item;
}
export const hasStartReceipts = (sqlite: Database | null | undefined): boolean =>
  !!sqlite && hasColumn(sqlite, "queue_operation_keys", "start_receipt");
export function reserveStartReceipt(sqlite: Database | null | undefined, value: unknown, scope?: StartReceiptScope): { id: string | null } | { refused: QueueResult } {
  if (value === undefined) return { id: null };
  const id = typeof value === "string" ? startReceiptId(value, scope) : null;
  if (!id) return { refused: { status: 400, body: { error: "request_id must be a UUID for a person’s start.", code: "bad_request_id" } } };
  if (!sqlite || !(scope ? hasStartReceipts(sqlite) : hasTable(sqlite, "queue_operation_keys"))) return { refused: { status: 409, body: { error: "This Hub cannot keep the start request identity.", code: "start_request_unavailable" } } };
  if (!reserveDirectHubRetry(sqlite, null, id)) return { refused: { status: 409, body: { error: "This request was already reserved. Check the original request before starting another.", code: "start_request_reserved" } } };
  return { id };
}
/** A receipt records transport acceptance, never successful execution. Store only exact references. */
export function keepStartReceipt(sqlite: Database | null | undefined, id: string | null, body: StartReceipt): void {
  if (!id || !sqlite || !hasColumn(sqlite, "queue_operation_keys", "start_receipt")) return;
  sqlite.query("update queue_operation_keys set start_receipt = ? where digest = ?")
    .run(JSON.stringify(body), sha(hubRetryKey(null, id)));
}

/** Retain the scoped local issue intent before starting the process. An intent alone proves no dispatch. */
export function keepIssueStartIntent(sqlite: Database | null | undefined, id: string | null,
    body: Pick<StartReceipt, "repo" | "issue_batch" | "issue_local">): boolean {
  if (!id) return true;
  if (!sqlite) return false;
  try {
    return sqlite.query("update queue_operation_keys set start_receipt=? where digest=? and start_receipt is null")
      .run(JSON.stringify({ ...body, mode: "local", state: "recorded" }), sha(hubRetryKey(null, id))).changes === 1;
  } catch { return false; }
}

/** Callers must scope permission to the current destination before reading a named operation. */
export function readOperationReceipt(sqlite: Database | null | undefined, value: string, scope?: StartReceiptScope): StartReceipt | { state: "unconfirmed" } | null {
  const id = startReceiptId(value, scope);
  if (!id || !sqlite || !hasTable(sqlite, "queue_operation_keys")) return null;
  const hasReceipt = hasStartReceipts(sqlite);
  const row = sqlite.query(`select ${hasReceipt ? "start_receipt" : "null as start_receipt"} from queue_operation_keys where digest = ?`)
    .get(sha(hubRetryKey(null, id))) as { start_receipt: string | null } | null;
  return row ? (parseJson(row.start_receipt) as StartReceipt | null) ?? { state: "unconfirmed" } : null;
}

type LocalGoal = NonNullable<StartReceipt["goal_request"]>;
/** Server-side references to a job the worker already holds. The owner
 *  separately approves the plan. No bearer token or lease secret is copied. */
export type GoalAssignment = {
  org: string; repo: string; project: string; item: string; requester: string; invocation: string; change: string;
  trace_id: string; request_sha256: string; goal_sha256: string; expectation_sha256: string; lease_epoch: number; worker_claim_sha256: string;
  receiver_sha256?: string;
  workspace_sha256?: string;
};

const OFFLINE_GOAL_CLAIM = "goal.worker_claim";
const OFFLINE_CLAIM_STAGE = "offline goal claim";
const LOCAL_CLAIM_STAGE = "local goal claim";
const offlineGoalClaims = (sqlite: Database, a: Pick<GoalAssignment,"org" | "item">) =>
  sqlite.query("select actor, result, detail from actions where org_id=? and target=? and kind=? limit 2")
    .all(a.org, a.item, OFFLINE_GOAL_CLAIM) as { actor: string; result: string; detail: string | null }[];

// A role restored after withdrawal is a different authorization, even
// when both the username and the repository still match the old grant.
function singleMemberGrant(sqlite: Database, org: string, user: string, role: "operator" | "viewer", repo: string) {
  const latest = sqlite.query(`select id,actor,kind from actions where org_id=? and target=? and result='ok'
    and kind in ('member.scope','member.set','member.remove') order by id desc limit 1`)
    .get(org, user) as { id: number; actor: string; kind: string } | null;
  if (latest?.kind !== "member.scope") return;
  const [scope, extra] = sqlite.query(`select s.scope,s.subject,s.set_by from member_scopes s
    join memberships m on m.org_id=s.org_id and m.user_id=s.user_id
    where s.org_id=? and s.user_id=? and m.role=? limit 2`).all(org, user, role) as
    { scope: string; subject: string; set_by: string }[];
  return !extra && scope?.scope === "repository" && scope.subject === repo && scope.set_by === latest.actor ? latest : undefined;
}

/** Owner-selected, read-only dependency for the local enterprise exercise.
 * Permission to start work in the primary repo does not grant it in a peer. */
export function offlineReceiverCurrent(sqlite: Database, a: {
  org: string; project: string; repo: string; host: string; item_id: string; installation_id: number; repository_id: number;
  actor: string; approval_id: string; receiver_scope_id?: number; receiver_sha256?: string;
  receiver_actor?: string; receiver_grant_id?: number;
}): boolean {
  const rows = sqlite.query("select id,actor,result,detail from actions where org_id=? and target=? and kind='goal.receiver_scope' limit 2")
    .all(a.org, a.item_id) as { id: number; actor: string; result: string; detail: string }[];
  if (!rows.length) return a.receiver_sha256 === undefined && a.receiver_scope_id === undefined &&
    a.receiver_actor === undefined && a.receiver_grant_id === undefined;
  const audit = rows[0];
  if (!audit?.detail || rows.length !== 1 || audit.id !== a.receiver_scope_id || audit.actor !== "owner" ||
      audit.result !== "bound" || a.host !== "github.enterprise.test") return false;
  try {
    const p = parseOnce(audit.detail, "receiver scope") as Record<string, unknown>;
    if (Object.keys(p).length !== 10 || p.org !== a.org || p.project !== a.project || p.host !== a.host ||
        p.installation_id !== a.installation_id || !Number.isSafeInteger(a.installation_id) || a.installation_id <= 0 ||
        typeof p.repository_id !== "number" || !Number.isSafeInteger(p.repository_id) || p.repository_id <= 0 ||
        p.repository_id === a.repository_id || p.base_ref !== "refs/heads/main" ||
        typeof p.repo !== "string" || !REPO_RE.test(p.repo) || normRepo(p.repo) !== p.repo ||
        p.repo === a.repo || p.repo.split("/")[0] !== a.repo.split("/")[0] ||
        typeof p.head !== "string" || !/^(?!0+$)[0-9a-f]{40}$/.test(p.head) ||
        typeof p.tree !== "string" || !/^(?!0+$)[0-9a-f]{40}$/.test(p.tree) ||
        p.receiver_sha256 !== a.receiver_sha256 || receiverDigest(a.host, p.repo, p.base_ref, p.head) !== a.receiver_sha256)
      return false;
    if (typeof a.receiver_actor !== "string" || !a.receiver_actor || a.receiver_actor === a.actor ||
        typeof a.receiver_grant_id !== "number" || !Number.isSafeInteger(a.receiver_grant_id)) return false;
    const operator = singleMemberGrant(sqlite, a.org, a.actor, "operator", a.repo);
    const viewer = singleMemberGrant(sqlite, a.org, a.receiver_actor, "viewer", p.repo);
    return !!operator && !!viewer && String(operator.id) === a.approval_id && viewer.id === a.receiver_grant_id &&
      operator.id < viewer.id && viewer.id < audit.id && operator.actor === viewer.actor &&
      tenantOf(dbOf(sqlite), p.repo) === a.org &&
      !!sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(a.org, a.project, p.repo) &&
      !sqlite.query("select 1 from actions where kind='repo.scope_changed' and result='recorded' and target in (?,?) and id>? limit 1")
        .get(a.repo, p.repo, audit.id);
  } catch { return false; }
}

type OfflineGoalIntake = Pick<GoalAssignment, "org" | "repo" | "project" | "item" | "requester" | "invocation" | "change" |
  "trace_id" | "request_sha256" | "expectation_sha256" | "receiver_sha256">;
type OfflinePairedAdmission = Pick<OfflineGoalIntake, "org" | "repo" | "project" | "requester" | "invocation" | "change"> &
  { host: "github.enterprise.test"; receiver_sha256: string; approval_id: string };
const pairedAdmission = new AsyncLocalStorage<{ sqlite: Database; scope: OfflinePairedAdmission; active: boolean }>();
const pairedReservation = (a: OfflinePairedAdmission) => JSON.stringify({ scope: "offline_local_worker", host: a.host,
  org: a.org, repo: a.repo, project: a.project, requester: a.requester, invocation: a.invocation, change: a.change,
  receiver_sha256: a.receiver_sha256, approval_id: a.approval_id });
const pairedUnavailable = (): QueueResult => ({ status: 409, body: {
  code: "goal_assignment_unavailable", error: "The original paired intake authorization is unavailable.",
} });
function pairedIntakeCurrent(sqlite: Database, a: OfflinePairedAdmission): boolean {
  const actor = currentActor();
  if (actor?.kind !== "user" || actor.orgId !== a.org || actor.userId !== a.requester || !actor.scopes.includes("work:start")) return false;
  const db = dbOf(sqlite);
  const grant = sqlite.query("select id from actions where org_id=? and target=? and kind='member.scope' and result='ok' order by id desc limit 1")
    .get(a.org, a.requester) as { id: number } | null;
  return !!grant && String(grant.id) === a.approval_id && heldTo(db, a.org, a.requester)?.repos?.join() === a.repo &&
    startRight(db, a.org, a.requester, [a.repo]) === "ok" &&
    !!sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(a.org, a.project, a.repo);
}

/** Reserve the synthetic intake before its queued receipt becomes visible. This only restricts its first lease. */
export async function withOfflinePairedAdmission<T>(sqlite: Database, scope: OfflinePairedAdmission, send: () => Promise<T>): Promise<T> {
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || sqlite instanceof PgDatabase || pairedAdmission.getStore())
    throw new Error("A separate local rehearsal is required.");
  const permit = { sqlite, scope: { ...scope }, active: true };
  try { return await pairedAdmission.run(permit, send); }
  finally { permit.active = false; }
}

function offlineGoalAdmissionCurrent(sqlite: Database, a: OfflineGoalIntake): boolean {
  const admissions = sqlite.query("select detail from actions where org_id=? and target=? and kind='learning.offline_admission' and actor='service:offline-rehearsal' and result='bound' limit 2")
    .all(a.org, a.item) as { detail: string | null }[];
  const admission = parseJson(admissions[0]?.detail ?? null) as Record<string, unknown> | null;
  if (admissions.length !== 1 || admission?.host !== "github.enterprise.test" || admission.org !== a.org ||
      admission.repo !== a.repo || admission.project !== a.project || admission.item_id !== a.item ||
      admission.change !== a.change || admission.actor !== a.requester || admission.invocation_id !== a.invocation ||
      admission.trace_id !== a.trace_id || admission.request_sha256 !== a.request_sha256 ||
      admission.expectation_sha256 !== a.expectation_sha256 || admission.receiver_sha256 !== a.receiver_sha256 ||
      !offlineReceiverCurrent(sqlite, admission as Parameters<typeof offlineReceiverCurrent>[1])) return false;
  const [reserved, extra] = sqlite.query("select id,actor,result,detail from actions where org_id=? and target=? and kind='goal.paired_reserved' limit 2")
    .all(a.org, a.item) as { id: number; actor: string; result: string; detail: string }[];
  return !!a.receiver_sha256 && !!reserved && !extra && typeof admission.approval_id === "string" &&
    typeof admission.receiver_grant_id === "number" && reserved.id > admission.receiver_grant_id &&
    typeof admission.receiver_scope_id === "number" && reserved.id < admission.receiver_scope_id &&
    reserved.actor === `user:${a.requester}@${a.org}` && reserved.result === "reserved" &&
    reserved.detail === pairedReservation({ ...a, host: "github.enterprise.test", receiver_sha256: a.receiver_sha256, approval_id: admission.approval_id }) &&
    heldTo(dbOf(sqlite), a.org, a.requester)?.repos?.join() === a.repo;
}

/** Stable assignment identity can be reopened after completion. It grants no current lease. */
function goalAssignmentIdentity(sqlite: Database, a: GoalAssignment): LocalGoal["assignment"] {
  const { org, repo, project, item, requester, invocation, change, trace_id, request_sha256, goal_sha256,
    expectation_sha256, lease_epoch, worker_claim_sha256 } = a;
  const scope = a.receiver_sha256 !== undefined ? { receiver_sha256: a.receiver_sha256 } :
    a.workspace_sha256 !== undefined ? { workspace_sha256: a.workspace_sha256 } : {};
  if (Object.keys(a).length !== 13 + Object.keys(scope).length ||
      (a.workspace_sha256 !== undefined && (a.receiver_sha256 !== undefined || typeof a.workspace_sha256 !== "string" ||
        !/^(?!0+$)[a-f0-9]{64}$/.test(a.workspace_sha256))) ||
      (a.receiver_sha256 !== undefined && (typeof a.receiver_sha256 !== "string" || !/^(?!0+$)[a-f0-9]{64}$/.test(a.receiver_sha256))) ||
      ![org, repo, project, item, change, requester].every(x => typeof x === "string" && x.length > 0) ||
      requester === "owner" || !Number.isSafeInteger(lease_epoch) || lease_epoch < 1 ||
      !/^[a-f0-9]{32}$/.test(trace_id) || ![request_sha256, goal_sha256, expectation_sha256, worker_claim_sha256]
        .every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)) ||
      !acceptedStartFor(sqlite, org, requester, invocation, item)) return;
  const assignment_sha256 = sha(JSON.stringify({ org, repo, project, item, requester, invocation, change, trace_id,
    request_sha256, goal_sha256, expectation_sha256, lease_epoch, worker_claim_sha256, ...scope }));
  return { owner: requester, request_ref: "req-" + invocation, expectation_sha256, assignment_sha256, ...scope };
}

function goalAssignmentOfLease(sqlite: Database, a: GoalAssignment): LocalGoal["assignment"] {
  const assignment = goalAssignmentIdentity(sqlite, a);
  if (!assignment) return;
  const { org, repo, project, item, requester, change, trace_id, goal_sha256, lease_epoch } = a;
  const db = dbOf(sqlite);
  if (stoppedFor(sqlite, { org, goal: goal_sha256.slice(0, 16) }) || queueSettings(sqlite).halted ||
      tenantOf(db, repo) !== org || startRight(db, org, requester, [repo]) !== "ok" ||
      !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(org, project, repo)) return;
  const row = sqlite.query(`select lease_expires_at,lease_owner,lease_actor from queue_items where org_id=? and id=? and repo=?
      and ref=? and trace_id=? and lease_epoch=? and kind in ('start','goal') and state='leased' and lease_token_sha256 is not null`)
    .get(org, item, repo, change, trace_id, lease_epoch) as { lease_expires_at: string; lease_owner: string; lease_actor: string } | null;
  if (!row || !(Date.parse(row.lease_expires_at) > Date.now())) return;
  if (a.receiver_sha256 && sqlite.query("select 1 from queue_items where id=? and kind='goal'").get(item)) {
    const receiver = savedReceiver(sqlite, item);
    if (!receiver || receiver.receiver_sha256 !== a.receiver_sha256 ||
        !writerBudget(sqlite, receiver.members, requester)) return;
  }
  if (a.workspace_sha256) {
    const grant = savedWriters(sqlite, item);
    if (!grant || grant.workspace_sha256 !== a.workspace_sha256 || !writerBudget(sqlite, grant.members, requester)) return;
  }
  return authorizedGoalWorker(sqlite, org, item, row) ? assignment : undefined;
}

function authorizedGoalWorker(sqlite: Database, org: string, item: string, row: Pick<Row, "lease_owner" | "lease_actor">) {
  if (!row.lease_actor || !row.lease_owner) return false;
  const db = dbOf(sqlite);
  const agents = sqlite.query("select id from api_tokens where org_id=? and name=? and role='worker' and user_id is null")
    .all(org, row.lease_owner) as { id: string }[];
  const active = agents.find(t => row.lease_actor === workerBinding(org, t.id) && tokenScopesNow(db, t.id)?.includes("queue:work"));
  if (!active || !actorStore.run({ kind: "service", role: "worker", orgId: org, tokenId: active.id,
    userId: null, label: `service:${row.lease_owner}@${org}`, scopes: ["queue:work"], repos: null, company: null }, () => {
    const scope = regionalScope(sqlite, org, new Date());
    return !!sqlite.query(`select 1 from queue_items where id=? and ${scope.sql}`).get(item, ...scope.args);
  })) return false;
  return true;
}

export function liveGoalAssignment(sqlite: Database, a: GoalAssignment): LocalGoal["assignment"] {
  const assignment = goalAssignmentOfLease(sqlite, a);
  if (!assignment) return;
  const [saved, duplicate] = offlineGoalClaims(sqlite, a);
  const detail = parseJson(saved?.detail ?? null) as Record<string, unknown> | null;
  if (!saved || duplicate || saved.result !== "bound") return;
  if (detail?.scope === "local_goal_worker") return process.env.LOKI_HUB_GOALS === "1" && localGoalClaimCurrent(sqlite, a) ? assignment : undefined;
  if (a.workspace_sha256) return;
  if (detail?.scope !== "offline_local_worker" || !offlineGoalAdmissionCurrent(sqlite, a) ||
      !Object.entries(a).every(([k, v]) => detail[k] === v)) return;
  const lease = sqlite.query("select lease_owner from queue_items where id=? and lease_epoch=? and state='leased'")
    .get(a.item, a.lease_epoch) as { lease_owner: string } | null;
  if (!lease || detail.worker !== lease.lease_owner || saved.actor !== `service:${lease.lease_owner}@${a.org}`) return;
  return assignment;
}

function retainedAgreement(receipt: StartReceipt, goal: LocalGoal): OutcomeExpectation | null {
  const agreement = outcomeInput(receipt.goal_expectation, goal.goal_sha256);
  return agreement && hubGoalMatches(goal, agreement) ? agreement : null;
}

function matchesLocalGoal(receipt: StartReceipt | null, goal: LocalGoal): boolean {
  const saved = receipt?.goal_request;
  return receipt?.state === "accepted" && receipt.mode === "local" && saved?.request_ref === goal.request_ref &&
    saved.owner === "owner" && goal.owner === "owner" && saved.goal_sha256 === goal.goal_sha256 &&
    saved.checkout_sha256 === goal.checkout_sha256 && JSON.stringify(saved.assignment) === JSON.stringify(goal.assignment);
}

/** Internal evidence only. Never expose this receipt via a scoped user's transport endpoint. */
export function retainedOwnerGoal(sqlite: Database, invocation: string): StartReceipt | null {
  if (!START_REQUEST_UUID.test(invocation) || !hasStartReceipts(sqlite)) return null;
  const key = startReceiptKeyFor(["owner"], invocation);
  const row = sqlite.query("select start_receipt from queue_operation_keys where digest=?")
    .get(sha(hubRetryKey(null, key))) as { start_receipt: string | null } | null;
  if (!row?.start_receipt) return null;
  try {
    const saved = parseOnce(row.start_receipt, "local owner receipt") as StartReceipt;
    const goal = saved.goal_request, a = saved.goal_assignment;
    if (!goal?.assignment || !a || goal.request_ref !== invocation || a.invocation !== invocation ||
        a.goal_sha256 !== goal.goal_sha256 || !matchesLocalGoal(saved, goal) || !retainedAgreement(saved, goal) ||
        JSON.stringify(goalAssignmentIdentity(sqlite, a)) !== JSON.stringify(goal.assignment)) return null;
    return saved;
  } catch { return null; }
}

/** Internal worker check. Both the operator's queued receipt and the owner's
 *  separate acceptance of this particular lease must still be present. */
export function acceptedLeasedGoal(sqlite: Database, goal: LocalGoal, assignment: GoalAssignment): boolean {
  if (!goal.assignment || goal.request_ref !== assignment.invocation || goal.goal_sha256 !== assignment.goal_sha256) return false;
  const saved = retainedOwnerGoal(sqlite, goal.request_ref);
  return matchesLocalGoal(saved, goal) && !!saved?.goal_assignment &&
    JSON.stringify(liveGoalAssignment(sqlite, assignment)) === JSON.stringify(goal.assignment) &&
    JSON.stringify(liveGoalAssignment(sqlite, saved.goal_assignment)) === JSON.stringify(goal.assignment);
}

/** A local goal belongs to the machine owner. A queue reservation is insufficient. */
export function acceptedGoalStart(sqlite: Database | null | undefined, goal: LocalGoal, checkout: string): boolean {
  if (currentActor()?.kind !== "owner" || !sqlite) return false;
  const receipt = readOperationReceipt(sqlite, goal.request_ref);
  if (!receipt || receipt.state === "unconfirmed" || !matchesLocalGoal(receipt, goal)) return false;
  if (!receipt.goal_assignment) return !goal.assignment && !receipt.goal_expectation;
  const a = receipt.goal_assignment;
  if (!acceptedLeasedGoal(sqlite, goal, a)) return false;
  try {
    const claim = parseJson(offlineGoalClaims(sqlite, a)[0]?.detail ?? null) as Record<string, unknown> | null;
    return claim?.scope === "offline_local_worker" ||
      (claim?.scope === "local_goal_worker" && localCheckoutMatches(sqlite, a, checkout, goal.checkout_sha256));
  } catch { return false; }
}

export function assignedGoalOutcome(sqlite: Database | null | undefined, goal: LocalGoal, checkout: string): OutcomeExpectation | null {
  if (!goal.assignment || !acceptedGoalStart(sqlite, goal, checkout)) return null;
  const receipt = readOperationReceipt(sqlite, goal.request_ref);
  return receipt?.state === "accepted" ? retainedAgreement(receipt, goal) : null;
}

/** Asked by the loopback worker routes before they read progress. It can only add the wait a held round already proves. */
export function restoreRoundWait(sqlite: Database, item: string, checkout: string): void {
  try {
    const actor = currentActor();
    if (process.env.LOKI_HUB_GOALS !== "1" || actor?.kind !== "service" || actor.role !== "worker" || !actor.scopes.includes("queue:work")) return;
    const row = sqlite.query("select * from queue_items where id=? and org_id=? and kind='goal' and state='leased'")
      .get(item, actor.orgId) as Row | null;
    const a = row && localAssignmentFor(sqlite, row), pin = row && localItemPin(sqlite, row);
    if (!a || !pin) return;
    const request = retainedOwnerGoal(sqlite, a.invocation)?.goal_request, home = realpathSync(checkout);
    if (!request?.assignment || !localCheckoutMatches(sqlite, a, home, request.checkout_sha256)) return;
    recordRoundWait(sqlite, a, { checkout: home, goal: pin.goal, provider: pin.provider,
      env: { ...childEnv(), LOKI_MODEL_OVERRIDE: pin.model ?? undefined } });
  } catch { /* the reader keeps its own answer */ }
}

/** Read-only progress for the exact admitted item. Historical receipts cannot start a worker. */
export function goalAssignmentProgress(sqlite: Database, item: string) {
  return readGoalProgress(sqlite, item, "person");
}

/** The live worker list is process-local. Keep unresolved assignments visible
 * across restarts, without turning a historical claim into a live offer. */
export function goalRecoveryInbox(sqlite: Database, live: ReadonlySet<string>, checkout?: string, item?: string) {
  if (currentActor()?.kind !== "owner") return { recovery_unavailable: true };
  try {
    return sqlite.transaction(() => {
      const limit = 50;
      // A known item can be older than both bounded inbox tails. An exact
      // lookup must not reveal another checkout, a withdrawn grant or even
      // a redacted summary of an uncorroborated item.
      const empty = { recovery: [], recovery_more: false, recent_decisions: [], recent_more: false };
      let exact: Row | undefined;
      if (item !== undefined) {
        if (!checkout || live.has(item)) return empty;
        const row = sqlite.query("select * from queue_items where kind='goal' and id=?").get(item) as Row | null;
        if (!row?.org_id || !row.repo) return empty;
        const pin = localItemPin(sqlite, row);
        if (!pin || !authorizedGoalWorker(sqlite, row.org_id, item, row)) return empty;
        if (row.state === "done" || row.state === "cancelled") {
          if (row.state === "done") {
            const progress = goalAssignmentProgress(sqlite, item);
            if (progress?.phase === "committed") {
              const completed_assignment = retainedWorkerCompletion(sqlite, checkout, row, pin, progress);
              return completed_assignment ? { ...empty, completed_assignment } : empty;
            }
          }
          const kind = row.state === "done" ? "settlement" : "planning_closure";
          const receipt = retainedOwnerDecision(sqlite, item, kind, checkout);
          return receipt ? { ...empty, recent_decisions: [{ item_id: item, kind, confirmed: true, ...receipt }] } : empty;
        }
        if (row.state !== "leased" && !(row.state === "queued" && row.held_cause === "unknown_act")) return empty;
        const home = goalCheckoutPin(checkout, row.repo), writers = savedRoster(sqlite, item);
        if (!home || !goalLeaseReceipt(sqlite, row, home.checkout_sha256, home.checkout_identity_sha256) ||
            writers === null || (writers && !sameWriterCheckouts(checkout, writers))) return empty;
        exact = row;
      }
      const rows = exact ? [exact] : (sqlite.query(`select * from queue_items where kind='goal' and
        (state='leased' or (state='queued' and (lease_epoch > 0 or held_cause='unknown_act')))
        order by updated_at desc, id limit ?`).all(limit + 1 + live.size) as Row[]).filter(r => !live.has(r.id));
      const recovery = rows.slice(0, limit).map(row => {
        let closable: ReturnType<typeof closeReview>;
        try { closable = closeReview(sqlite, row, new Date().toISOString()); } catch { /* unreadable evidence offers no decision */ }
        const summary = { item_id: row.id, repo: row.repo, updated_at: row.updated_at, ...(closable ? { close_without_replay: closable } : {}) };
        // Keep a reference to a disputed item even when no current grant can
        // corroborate its original operator. Never infer a new assignment.
        try {
          const pin = localItemPin(sqlite, row);
          if (pin) {
            const review = checkout && unsettledGoal(row) ? executionReview(sqlite, row.id, checkout) : undefined;
            const closing = checkout && !review && unsettledGoal(row) ? planningCloseCandidate(sqlite, row.id, checkout) : undefined;
            const refs = review?.progress ?? closing?.progress ?? goalAssignmentProgress(sqlite, row.id);
            const saved = refs && retainedOwnerGoal(sqlite, pin.invocation);
            const a = saved?.goal_assignment, approved = saved?.goal_request?.assignment;
            const bound = a && approved && a.item === row.id && a.org === row.org_id && a.repo === row.repo &&
              a.requester === pin.requester && a.goal_sha256 === programKey(pin.goal) &&
              a.lease_epoch === row.lease_epoch && a.worker_claim_sha256 === refs?.worker_claim_sha256;
            return { ...summary, operator: pin.requester, request_ref: "req-" + pin.invocation,
              phase: review || closing ? "reconcile" : refs?.phase ?? "reconcile", ...(bound ? {
                program_id: a.goal_sha256.slice(0,16), assignment_sha256: approved.assignment_sha256,
                ...(review?.kind === "settlement" ? { settlement: review.preview } : {}),
                ...(review?.kind === "missing" ? { output_hold: review.hold } : {}),
                ...(closing ? { planning_close: closing.preview } : {}),
              } : {}) };
          }
        } catch { /* Uncorroborated identities stay private. */ }
        return { ...summary, phase: "unknown" };
      });
      if (exact) return { ...empty, recovery: recovery.filter(row => row.phase !== "unknown") };
      return { recovery, recovery_more: rows.length > limit, ...recentOwnerDecisions(sqlite, checkout) };
    })();
  } catch { return { recovery_unavailable: true }; }
}

/** Finish uses only the original service's current execution, never a user readback. */
function workerGoalProgress(sqlite: Database, item: string) {
  return readGoalProgress(sqlite, item, "worker");
}

/** Identical briefs share a program target. Retain unreadable rows and any
 * claim on this item, request or assignment for exact checks before acting.
 * Both database adapters translate these guarded JSON paths. */
export const goalPlanCandidate = `target=? and kind='goal.plan' and result='ok' and
  (coalesce(json_extract(case when json_valid(detail) then detail end, '$.item'), '') in ('', ?) or
   coalesce(json_extract(case when json_valid(detail) then detail end, '$.decision.request_ref'), '') in ('', ?) or
   coalesce(json_extract(case when json_valid(detail) then detail end, '$.decision.assignment_sha256'), '') in ('', ?))`;

/** Historical identity only. A live operation must also reopen both checkouts. */
export function pairedGoalPins(row: Record<string, unknown>) {
  const { checkout_identity_sha256, receiver_checkout_identity_sha256, receiver_checkout_sha256 } = row;
  const valid = (v: unknown): v is string => typeof v === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(v);
  if (!valid(checkout_identity_sha256) || !valid(receiver_checkout_identity_sha256) || !valid(receiver_checkout_sha256) ||
      checkout_identity_sha256 === receiver_checkout_identity_sha256 || receiver_checkout_sha256 === row.checkout_sha256) return;
  return { checkout_identity_sha256, receiver_checkout_identity_sha256, receiver_checkout_sha256 };
}

function readGoalProgress(sqlite: Database, item: string, audience: "person" | "worker" | "recovery",
    terminalRead?: { checkout: string } | { receipt: string; digest: string }) {
  const actor = currentActor();
  if (!actor || (audience === "worker" ? actor.kind !== "service" || actor.role !== "worker" || !actor.scopes.includes("queue:work")
      : actor.kind === "service")) return;
  if (audience === "recovery" && actor.kind !== "owner") return;
  type Phase = "claimed" | "accepted" | "planning" | "approved" | "resuming" | "executing" | "committed" | "settled" | "reconcile" | "cancelled";
  type Fields = Record<string, unknown>;
  type Action = { id: number; ts: string; actor: string; kind: string; result: string; detail: string | null };
  const object = (raw: unknown): Fields | undefined => raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Fields : undefined;
  const details = (row: Action): Fields | undefined => {
    try { return row.detail ? object(parseOnce(row.detail, "goal progress")) : undefined; } catch { return undefined; }
  };
  const same = (got: Fields | undefined, want: Fields) => !!got &&
    Object.keys(got).length === Object.keys(want).length && Object.entries(want).every(([k, v]) => got[k] === v);
  const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  const watch = (v: unknown): v is string => typeof v === "string" && /^rq-[0-9]{14}-[a-f0-9]{8}$/.test(v);
  const clock = new Date().toISOString();
  const instant = (v: string | null): v is string => !!v && Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString() === v && v <= clock;
  try {
    return sqlite.transaction(() => {
      const row = sqlite.query("select * from queue_items where id=? and kind in ('start','goal')").get(item) as (Row & { lease_epoch: number }) | null;
      if (!row?.org_id || !row.repo || !row.lease_owner || !instant(row.leased_at) ||
          (actor.kind !== "owner" && (actor.orgId !== row.org_id || (actor.repos !== null && !actor.repos.includes(row.repo))))) return;
      const { org_id: org, repo, lease_owner: worker, leased_at: leasedAt } = row, service = `service:${worker}@${org}`;
      if (actor.kind === "service" && ((terminalRead ? row.state !== "done" : row.state !== "leased") || actor.label !== service ||
          row.lease_actor !== workerBinding(org, actor.tokenId))) return;
      const claimRows = sqlite.query("select id,ts,actor,kind,result,detail from actions where org_id=? and target=? and kind=? limit 2")
        .all(org, item, OFFLINE_GOAL_CLAIM) as Action[];
      const [claimRow] = claimRows;
      if (claimRows.length !== 1 || !claimRow || claimRow.actor !== service || claimRow.result !== "bound" ||
          !instant(claimRow.ts) || claimRow.ts < leasedAt) return;
      const claim = details(claimRow);
      if (!claim) return;
      const { scope, admission_sha256, worker: claimedWorker, checkout_sha256, provider, model, scope_revision, ...assignment } = claim;
      const a = assignment as unknown as GoalAssignment;
      const local = scope === "local_goal_worker";
      if (terminalRead && "checkout" in terminalRead && (!local || checkout_sha256 !== terminalRead.checkout)) return;
      if ((!local && scope !== "offline_local_worker") || !digest(admission_sha256) || claimedWorker !== worker ||
          a.org !== org || a.repo !== repo || a.item !== item || a.change !== row.ref ||
          a.trace_id !== row.trace_id || a.lease_epoch !== row.lease_epoch ||
          (actor.kind === "user" && actor.userId !== a.requester) ||
          (local ? !digest(checkout_sha256) || typeof provider !== "string" || (model !== null && typeof model !== "string") ||
            typeof scope_revision !== "number" || !Number.isSafeInteger(scope_revision) || scope_revision < 1
            : [checkout_sha256, provider, model, scope_revision].some(v => v !== undefined))) return;
      const db = dbOf(sqlite), binding = goalAssignmentIdentity(sqlite, a);
      if (!binding || tenantOf(db, repo) !== org || startRight(db, org, a.requester, [repo]) !== "ok" ||
          !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(org, a.project, repo) ||
          !(local ? localGoalClaimCurrent(sqlite, a) : offlineGoalAdmissionCurrent(sqlite, a))) return;
      if (!local) {
        const admissions = sqlite.query(`select id,ts,actor,kind,result,detail from actions where org_id=? and target=?
          and kind='learning.offline_admission' and actor='service:offline-rehearsal' and result='bound' limit 2`)
          .all(org, item) as Action[];
        const [admitted] = admissions;
        if (admissions.length !== 1 || !admitted || !details(admitted) || admitted.id >= claimRow.id ||
            !instant(admitted.ts) || admitted.ts > leasedAt) return;
      }
      const heartbeat = local ? "local goal claim" : OFFLINE_CLAIM_STAGE;
      const stage = sqlite.query("select id,ts,actor,kind,result,detail from actions where org_id=? and target=? and kind='queue.stage' and result=? limit 2")
        .all(org, item, heartbeat) as Action[];
      if (stage.length !== 1 || !stage[0] || stage[0].actor !== service || stage[0].id >= claimRow.id ||
          !instant(stage[0].ts) || stage[0].ts < leasedAt || stage[0].ts > claimRow.ts ||
          !same(details(stage[0]), { owner: worker, stage: heartbeat, lease_epoch: a.lease_epoch })) return;
      const base = { lease_epoch: a.lease_epoch, worker_claim_sha256: a.worker_claim_sha256 };
      const progress = (phase: Phase, updated_at: string, refs?: {
        start_watch?: string; resume_watch?: string; plan_revision?: string; hub_plan_sha256?: string; result_sha256?: string; review_sha256?: string; heads_sha256?: string;
        terminal?: { assignment_sha256: string; outcome_id: string; output_sha256: string; receipt_target: string; receipt_digest: string };
      }) => ({ ...base, phase, updated_at, ...refs });
      const reconcile = () => progress("reconcile", claimRow.ts);
      const closedPlan = local && row.kind === "goal" && row.state === "cancelled" && row.result === CLOSED_PLAN;
      if (row.state === "cancelled" && !closedPlan) {
        if (dispatchedGoal(sqlite, row)) return reconcile();
        const cancelled = sqlite.query("select id,ts,actor,kind,result,detail from actions where org_id=? and target=? and kind='queue.cancel' and result='cancelled' limit 2")
          .all(org, item) as Action[];
        const [ended] = cancelled;
        return cancelled.length === 1 && ended && ended.id > claimRow.id && instant(row.finished_at) &&
          ended.ts === row.finished_at && details(ended)?.owner === worker
          ? progress("cancelled", row.finished_at) : reconcile();
      }
      if (closedPlan) {
        if (!instant(row.finished_at) || !authorizedGoalWorker(sqlite, org, item, row)) return reconcile();
      } else if (audience === "recovery") {
        if (!local || !unsettledGoal(row) || !authorizedGoalWorker(sqlite, org, item, row)) return;
      } else if (row.state !== "done" && (row.state !== "leased" || !liveGoalAssignment(sqlite, a))) return;
      const target = "program-" + a.goal_sha256.slice(0, 16);
      const actions = sqlite.query(`select id,ts,actor,kind,result,detail from actions where org_id=? and
        ((target=? and kind in ('goal.start','goal.drive','goal.plan_wait','goal.resume')) or (${goalPlanCandidate}))
        order by id`).all(org, item, target, item, a.invocation, binding.assignment_sha256) as Action[];
      // A goal can plan again after a round: a recorded wait, the Go for it, one resume and its drive. The latest Go is the one in force.
      const follows: Record<string, string[]> = { "goal.start": ["goal.drive"], "goal.drive": ["goal.plan_wait", "goal.plan"],
        "goal.plan_wait": ["goal.plan"], "goal.plan": ["goal.plan", "goal.resume"], "goal.resume": ["goal.drive"] };
      if (!actions.length) return row.state === "done" ? reconcile() : progress("claimed", claimRow.ts);
      if (actions.some((r, i) => !(i ? follows[actions[i - 1]!.kind]?.includes(r.kind) : r.kind === "goal.start") || r.result !== (r.kind === "goal.plan_wait" ? "held" : "ok") ||
          r.actor !== (r.kind === "goal.drive" || r.kind === "goal.plan_wait" ? service : "owner") || !instant(r.ts) ||
          r.id <= claimRow.id || r.ts < (actions[i - 1]?.ts ?? claimRow.ts))) return reconcile();
      const saved = retainedOwnerGoal(sqlite, a.invocation), goal = saved?.goal_request;
      if (!goal?.assignment || goal.assignment.assignment_sha256 !== binding.assignment_sha256 ||
          !digest(goal.checkout_sha256) || (local && goal.checkout_sha256 !== checkout_sha256)) return reconcile();
      const [start, planDrive, ...later] = actions;
      const startData = start && details(start);
      if (!start || !startData || !watch(startData.watch_id) || typeof startData.provider !== "string" ||
          (startData.model !== null && typeof startData.model !== "string") ||
          (local && (startData.provider !== provider || startData.model !== model))) return reconcile();
      const start_watch = startData.watch_id;
      const writers = a.workspace_sha256 ? savedWriters(sqlite, item) : undefined;
      const checkouts = a.receiver_sha256 ? pairedGoalPins(startData) :
        writers?.workspace_sha256 && writers.workspace_sha256 === a.workspace_sha256
          ? { workspace_checkout_sha256: writers.workspace_checkout_sha256 } : undefined;
      if ((a.receiver_sha256 || a.workspace_sha256) && !checkouts) return reconcile();
      const identity = { assignment_sha256: binding.assignment_sha256, request_ref: a.invocation, goal_sha256: a.goal_sha256,
        checkout_sha256: goal.checkout_sha256, provider: startData.provider, model: startData.model, ...checkouts };
      const driveMatches = (drive: Action, accepted: Action, id: string) => same(details(drive), {
        accepted_action: accepted.id, watch_id: id, assignment_sha256: binding.assignment_sha256,
      });
      if (!same(startData, { ...identity, watch_id: start_watch }) ||
          (planDrive && !driveMatches(planDrive, start, start_watch))) return reconcile();
      if (closedPlan) {
        const closed = planDrive && later.every(r => r.kind === "goal.plan_wait") && planningFence(sqlite, row, binding.assignment_sha256, start_watch);
        return closed ? progress("cancelled", row.finished_at!, { start_watch, review_sha256: closed.review_sha256 }) : reconcile();
      }
      let approval: Action | undefined, resume: Action | undefined, execution: Action | undefined;
      let plan_revision: string | undefined, resume_watch: string | undefined, hub_plan_sha256: string | undefined, round_wait: string | undefined;
      const revisions = new Set<string>(), watches = new Set([start_watch]);
      for (const next of later) {
        const data = details(next);
        if (next.kind === "goal.plan") {
          const decision = object(data?.decision), revision = decision?.revision;
          if (!digest(revision) || revisions.has(revision) || !same(decision, { request_ref: a.invocation, revision,
              outcome_id: a.expectation_sha256, assignment_sha256: binding.assignment_sha256 }) ||
              !same(data, { decision, operator: a.requester, checkout_sha256: goal.checkout_sha256, item, goal_sha256: a.goal_sha256 })) return reconcile();
          revisions.add(revision);
          round_wait = undefined;
          approval = next; plan_revision = revision;
          resume = execution = undefined; resume_watch = hub_plan_sha256 = undefined;
        } else if (next.kind === "goal.plan_wait") {
          if (data?.assignment_sha256 !== binding.assignment_sha256 || data.accepted_action !== (resume ?? start).id) return reconcile();
          // A later round waits again. The earlier Go and its drive answer nothing from here on.
          if (resume) { round_wait = next.ts; approval = resume = execution = undefined;
            plan_revision = resume_watch = hub_plan_sha256 = undefined; }
        } else if (next.kind === "goal.resume") {
          const to = data?.watch_id, pin = data?.hub_plan_sha256;
          if (!watch(to) || watches.has(to) || !digest(pin) ||
              !same(data, { ...identity, watch_id: to, approval_action: approval!.id, plan_revision, hub_plan_sha256: pin })) return reconcile();
          watches.add(to);
          resume = next; resume_watch = to; hub_plan_sha256 = pin;
        } else {
          if (!driveMatches(next, resume!, resume_watch!)) return reconcile();
          execution = next;
        }
      }
      if (!approval) return row.state === "done" ? reconcile() :
        progress(planDrive ? "planning" : "accepted", round_wait ?? (planDrive ?? start).ts, { start_watch });
      if (!resume) return row.state === "done" ? reconcile() : progress("approved", approval.ts, { start_watch, plan_revision });
      const refs = { start_watch, resume_watch: resume_watch!, plan_revision: plan_revision!, hub_plan_sha256: hub_plan_sha256! };
      if (row.state !== "done") return progress(execution ? "executing" : "resuming", (execution ?? resume).ts, refs);
      if (!execution || row.attempts !== 0 || !row.result || !instant(row.finished_at) || row.finished_at < execution.ts) return reconcile();
      if (local && (row.lease_epoch !== 1 || row.lease_token_sha256 !== null || row.lease_expires_at !== null ||
          row.losses || row.last_error || row.held_at || row.held_reason || row.held_cause)) return reconcile();
      const output = goalOutputFor(sqlite, row, row.result, { ...refs, worker_claim_sha256: a.worker_claim_sha256 });
      if (!output) return reconcile();
      const terminal = digest(output.heads_sha256) ? { ...refs, heads_sha256: output.heads_sha256 } : refs;
      const completed = sqlite.query("select id,ts,actor,kind,result,detail from actions where org_id=? and target=? and kind='queue.complete' limit 2")
        .all(org, item) as Action[];
      if (local && !completed.length) {
        const [settled, extra] = sqlite.query("select id,ts,actor,kind,result,detail from actions where org_id=? and target=? and kind='queue.goal_settled' limit 2")
          .all(org, item) as Action[];
        const identity = settlementIdentity(sqlite, row, row.result, binding.assignment_sha256, !!a.receiver_sha256);
        if (!identity || !settled || extra || settled.id <= execution.id || settled.ts !== row.finished_at ||
            (a.receiver_sha256 && settled.id <= identity.anchor) ||
            settled.actor !== "owner" || settled.result !== "settled" || !same(details(settled), identity)) return reconcile();
        return progress("settled", settled.ts, { ...terminal, result_sha256: identity.result_sha256, review_sha256: identity.review_sha256 });
      }
      const [end] = completed, endData = end && details(end), commit = object(endData?.goal);
      const result_sha256 = sha(row.result), receipt_target = commit?.receipt_target, receipt_digest = commit?.receipt_digest;
      if (terminalRead && "receipt" in terminalRead &&
          (receipt_target !== terminalRead.receipt || receipt_digest !== terminalRead.digest)) return reconcile();
      if (local && receipt_target !== goalReceiptKey(row, "finish")) return reconcile();
      if (completed.length !== 1 || !end || end.id <= execution.id || end.ts !== row.finished_at || end.actor !== service ||
          end.result !== "done" || endData?.owner !== worker || !digest(receipt_target) || !digest(receipt_digest) ||
          !same(commit, { assignment_sha256: binding.assignment_sha256, watch_id: resume_watch, result_sha256, receipt_target, receipt_digest })) return reconcile();
      const receipts = sqlite.query("select id,ts,actor,result from actions where org_id=? and target=? and kind='queue.finish_receipt' limit 2")
        .all(org, receipt_target) as Pick<Action, "id" | "ts" | "actor" | "result">[];
      if (receipts.length !== 1 || !receipts[0] || receipts[0].id <= execution.id || receipts[0].id >= end.id ||
          receipts[0].ts !== end.ts || receipts[0].actor !== service || receipts[0].result !== receipt_digest) return reconcile();
      const ownerProof = local && audience === "person" && actor.kind === "owner" ? {
        assignment_sha256: binding.assignment_sha256, outcome_id: a.expectation_sha256,
        output_sha256: result_sha256, receipt_target, receipt_digest,
      } : undefined;
      return progress("committed", end.ts, { ...terminal, result_sha256, ...(ownerProof ? { terminal: ownerProof } : {}) });
    })();
  } catch { return undefined; }
}

/** Exact retained output for the execution already established by the progress reader. */
function goalOutputFor(sqlite: Database, row: Row, resultText: string, refs: {
  worker_claim_sha256: string; resume_watch?: string; plan_revision?: string; hub_plan_sha256?: string;
}, expiry?: PairedAudit) {
  const { org_id: org, id, repo, lease_owner: worker, lease_epoch } = row;
  if (!org || !repo || !worker || !["start", "goal"].includes(row.kind) ||
      (!["leased", "done"].includes(row.state) && !(currentActor()?.kind === "owner" && unsettledGoal(row)) &&
       !(row.kind === "start" && row.state === "queued" && pairedMachineOwner(sqlite) && pairedExpiry(row, expiry)))) return;
  type Action = { id: number; ts: string; actor: string; kind: string; result: string; detail: string | null };
  type Fields = Record<string, unknown>;
  const hex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  const head = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(v);
  const moment = (value: string) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  const fields = (text: string | null): Fields | undefined => {
    const value = text && parseOnce(text, "goal output");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
  };
  const service = `service:${worker}@${org}`;
  try {
    if (!hex(refs.worker_claim_sha256) || !hex(refs.plan_revision) || !hex(refs.hub_plan_sha256) ||
        typeof refs.resume_watch !== "string" || !/^rq-[0-9]{14}-[a-f0-9]{8}$/.test(refs.resume_watch)) return;
    const history = sqlite.query(`select id,ts,actor,kind,result,detail from actions where org_id=? and target=? and
      kind in ('goal.worker_claim','goal.drive','goal.output','queue.complete','queue.goal_settled') order by id`).all(org, id) as Action[];
    // Claim, the planning drive, one drive for each approved round, the output, then the end. The last drive made the output.
    const tail = row.state === "done" ? 2 : 1;
    const [bound] = history, drives = history.slice(1, -tail), runDrive = drives.at(-1), kept = history.at(-tail);
    const completed = row.state === "done" ? history.at(-1) : undefined;
    const ownerReadback = row.kind === "goal" && completed?.kind === "queue.goal_settled";
    if ((row.kind === "goal" ? drives.length < 2 : drives.length !== 2) || !bound || !runDrive || !kept ||
        bound.kind !== "goal.worker_claim" || bound.result !== "bound" ||
        drives.some(d => d.kind !== "goal.drive" || d.result !== "ok") || kept.kind !== "goal.output" || kept.result !== "recorded" ||
        history.some((a, i) => a.actor !== (i === history.length - 1 && ownerReadback ? "owner" : service) || !moment(a.ts) || a.ts < (history[i - 1]?.ts ?? a.ts)) ||
        kept.ts > new Date().toISOString() ||
        (row.state === "done" && (!completed || completed.ts !== row.finished_at ||
          (ownerReadback ? completed.result !== "settled" : completed.kind !== "queue.complete" || completed.result !== "done")))) return;
    const claim = fields(bound.detail), drive = fields(runDrive.detail), output = fields(kept.detail), result = fields(resultText);
    if (!claim || !drive || !output || !result || claim.worker !== worker || claim.worker_claim_sha256 !== refs.worker_claim_sha256 ||
        claim.org !== org || claim.repo !== repo || claim.item !== id || claim.trace_id !== row.trace_id ||
        claim.change !== row.ref || claim.lease_epoch !== lease_epoch ||
        drive.watch_id !== refs.resume_watch || !hex(drive.assignment_sha256)) return;
    const { integrated_head, composite_sha256 } = output;
    const writers = claim.workspace_sha256;
    if (writers !== undefined && (claim.scope !== "local_goal_worker" || !hex(writers) || claim.receiver_sha256 !== undefined ||
        output.workspace_sha256 !== writers || !hex(output.heads_sha256) || /^0+$/.test(output.heads_sha256))) return;
    if (!head(integrated_head) || !hex(composite_sha256) || (claim.receiver_sha256 !== undefined &&
        (!hex(claim.receiver_sha256) || (claim.scope === "local_goal_worker"
          ? row.kind !== "goal" || savedReceiver(sqlite, id)?.receiver_sha256 !== claim.receiver_sha256
          : claim.scope !== "offline_local_worker" || row.kind !== "start")))) return;
    const exact = { assignment_sha256: drive.assignment_sha256, watch_id: refs.resume_watch,
      claim_sha256: refs.worker_claim_sha256, plan_revision: refs.plan_revision, hub_plan_sha256: refs.hub_plan_sha256,
      integrated_head, composite_sha256, ...(claim.receiver_sha256 !== undefined ? { receiver_sha256: claim.receiver_sha256 } : {}),
      ...(writers !== undefined ? { workspace_sha256: writers, heads_sha256: output.heads_sha256 } : {}) };
    const same = (got: Fields, want: Fields) => Object.keys(got).length === Object.keys(want).length &&
      Object.entries(want).every(([key, value]) => got[key] === value);
    if (!same(output, exact)) return;
    if (claim.scope === "local_goal_worker") return same(result, exact) ? exact : undefined;
    if (claim.scope === "offline_local_worker" && result.receiver_sha256 === claim.receiver_sha256 &&
        Object.keys(result).length === (claim.receiver_sha256 === undefined ? 4 : 6) &&
        (claim.receiver_sha256 === undefined || (!!kept.detail && result.output_sha256 === sha(kept.detail))) &&
        hex(result.merge_sha256) && hex(result.artifact_sha256) && head(result.merge_commit) && result.claim_sha256 === exact.claim_sha256) return exact;
    return;
  } catch { return undefined; }
}

/** Read back a local result for the same worker before committing its finish.
 * This never creates an execution handle or retries an uncertain drive. */
export function reopenWorkerOutput(sqlite: Database, a: GoalAssignment) {
  const refs = workerGoalProgress(sqlite, a.item);
  if (!refs || refs.phase === "reconcile" || refs.lease_epoch !== a.lease_epoch ||
      refs.worker_claim_sha256 !== a.worker_claim_sha256) return null;
  const rows = sqlite.query("select detail from actions where org_id=? and target=? and kind='goal.output' limit 2")
    .all(a.org, a.item) as { detail: string | null }[];
  if (rows.length === 0) return { phase: refs.phase, refs };
  const row = sqlite.query("select * from queue_items where id=? and org_id=? and kind='goal' and state='leased'")
    .get(a.item, a.org) as Row | null;
  if (!row || refs.phase !== "executing" || rows.length !== 1 || !rows[0]?.detail) return null;
  const output = goalOutputFor(sqlite, row, rows[0].detail, refs);
  return output ? { phase: refs.phase, refs, output } : null;
}

function readStartReceipt(ctx: RouteCtx, c: Context): Response {
  const sqlite = ctx.sqlite;
  const actor = currentActor();
  const headers = { "cache-control": "no-store" };
  const missing = () => c.json({ error: "No start receipt for this sign-in.", code: "start_receipt_missing" }, 404, headers);
  if (!sqlite || !actor || actor.kind === "service") return missing();
  const playbook = c.req.query("playbook");
  const issues = c.req.query("issues");
  if (playbook !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(playbook)) return missing();
  const repo = issues === undefined ? null : normRepo(issues);
  if (issues !== undefined && (playbook !== undefined || !repo || !REPO_RE.test(repo) ||
      (actor.kind === "user" && (tenantOf(ctx.db, repo) !== actor.orgId || (actor.repos !== null && !actor.repos.includes(repo)))))) return missing();
  const receipt = readOperationReceipt(sqlite, c.req.param("id") ?? "", repo ? issueBatchScope : playbook ? ["playbook", playbook] : undefined);
  if (!receipt) return missing();
  if (receipt.state === "unconfirmed") return repo ? missing() : c.json(receipt, 200, headers);
  if (repo && (!receipt.repo || normRepo(receipt.repo) !== repo || !receipt.issue_batch || !["local", "queued"].includes(receipt.mode))) return missing();
  if (actor.kind === "user" && receipt.repo &&
      (tenantOf(ctx.db, receipt.repo) !== actor.orgId || (actor.repos !== null && !actor.repos.includes(receipt.repo.toLowerCase())))) return missing();
  const { repo: _repo, goal_request: _goalRequest, goal_assignment: _goalAssignment, goal_expectation: _goalExpectation,
    issue_local: local, ...result } = receipt;
  const issueIntent = repo && receipt.mode === "local" && receipt.state === "recorded";
  if (repo && receipt.mode === "local" && (receipt.state === "accepted" || issueIntent) && local) {
    const batch = receipt.issue_batch;
    const watch = /^\/v1\/start-requests\/(rq-[0-9]{14}-[a-f0-9]{8})$/.exec(batch?.poll ?? "")?.[1];
    const original = resolveRepo(ctx.db, repo);
    const issue_runs: { number: number; state: "exact"; source_id: string; run_id: string }[] = [];
    if (watch && original?.dir && original.key === "github.com/" + repo && local.host === "github.com" &&
        local.org === (tenantOf(ctx.db, repo) ?? null) && Array.isArray(batch?.issues) && batch.issues.length <= 100) {
      try {
        const rows = sqlite.query(`select e.source_id, e.run_id, r.tampered, r.conflict, r.origin_host,
          lower(json_extract(e.data,'$.issue_ref')) as issue
          from events e join runs r on r.source_id=e.source_id and r.run_id=e.run_id
          where r.org_id is ? and lower(r.origin_repo)=?
            and e.seq=0 and e.type='run.started' and json_extract(e.data,'$.hub_issue_request')=?
            and json_extract(e.data,'$.origin_host')=? and lower(json_extract(e.data,'$.origin_repo'))=? limit 201`)
          .all(local.org, repo, watch, local.host, repo) as
          { source_id: string; run_id: string; issue: string; tampered: number; conflict: number; origin_host: string | null }[];
        if (rows.length < 201) for (const { number, status } of batch.issues) {
          if (status !== "started" || !Number.isSafeInteger(number) || number <= 0 ||
              batch.issues.filter(i => i.number === number).length !== 1) continue;
          const exact = rows.filter(r => r.issue === `${repo}#${number}`);
          const candidate = exact.length === 1 ? exact[0] : undefined;
          if (candidate && candidate.tampered === 0 && candidate.conflict === 0 && candidate.origin_host === local.host &&
              retainedIssueRun(original.dir, local, repo, watch, number, candidate.source_id, candidate.run_id))
            issue_runs.push({ number, state: "exact", source_id: candidate.source_id, run_id: candidate.run_id });
        }
      } catch { /* A retained acceptance can be shown without a confirmed run. */ }
    }
    if (!issueIntent || (issue_runs.length > 0 && issue_runs.length === batch?.issues.filter(i => i.status === "started").length))
      return c.json({ ...result, state: "accepted", issue_runs }, 200, headers);
  }
  if (issueIntent) return c.json({ state: "unconfirmed" }, 200, headers);
  if (receipt.mode === "remote" && receipt.state === "recorded" && receipt.repo && receipt.work_id && receipt.item_id) {
    const repo = normRepo(receipt.repo);
    // Local execution pins both these values before launch. No date or title is part of the join.
    const exact = sqlite.query("select source_id, run_id from runs where org_id is ? and lower(origin_repo) in (?, ?) and change_id = ? and started_by = ? limit 2")
      .all(tenantOf(ctx.db, repo), repo, `github.com/${repo}`, receipt.work_id, `queue:${receipt.item_id}`) as { source_id: string; run_id: string }[];
    if (exact.length === 1) return c.json({ ...result, state: "accepted", ...exact[0] }, 200, headers);
  }
  return c.json(result, 200, headers);
}
/** review N2: two hex digests compared in constant time. */
const sameHash = (a: string, b: string): boolean => { const x = Buffer.from(a, "hex"), y = Buffer.from(b, "hex"); return x.length === y.length && x.length > 0 && timingSafeEqual(x, y); };
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KEY_RE = /^[A-Za-z0-9._:#/@+=-]{1,200}$/;
// A request names what to run. Anything that looks like a credential or a reply capability (a Slack response_url) is refused, never stored.
const SECRETISH = /token|secret|password|passwd|credential|authorization|api[_-]?key|response_url|cookie/i;
function secretKey(v: unknown, depth = 0): string | null {
  if (depth > 6 || v === null || typeof v !== "object") return null;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (SECRETISH.test(k)) return k;
    const inner = secretKey(x, depth + 1);
    if (inner) return inner;
  }
  return null;
}

/** The issue forms a start item may hold: owner/repo#N or #N (N from 1). The owner starts with a letter or digit; no part is "." or "..". */
/** review S3: a repository name as the queue compares it: lower case, no .git suffix. */
export const normRepo = (r: string): string => r.toLowerCase().replace(/\.git$/, "");
const canonicalStartRef = (ref: string): string => { const m = /^([^#]+)#(.+)$/.exec(ref); return m ? `${normRepo(m[1]!)}#${m[2]}` : ref; };

/** GAP-PODS: a brief (text) start item: ref brief:<16 hex of sha256(repo, newline, brief)>, request.brief the text, repo the GitHub repository it runs in.
 *  The worker runs `loki start <brief>` in a clone of that repository. The text is one argv element: never dash-leading, no control characters but
 *  newline and tab, at most 8000 characters. */
export const BRIEF_REF_RE = /^brief:[0-9a-f]{16}$/;
// The signals route owns approval readback. Neither a public enqueue nor a worker
// can request extra proof by supplying a matching "via" string or a request flag.
const feedbackReaders = new WeakMap<Database, (org: string, proposal: string, item: string) => boolean>();
export function bindFeedbackReader(sqlite: Database, reader: (org: string, proposal: string, item: string) => boolean) {
  feedbackReaders.set(sqlite, reader);
}
function feedbackProof(sqlite: Database, row: Row) {
  if (row.state !== "leased" || !row.org_id || row.kind !== "start" || !BRIEF_REF_RE.test(row.ref)) return {};
  try {
    const request = parseOnce(row.request, "queued brief") as { via: string; brief: string };
    const pin = feedbackTestPin({ ...row, request });
    if (pin && row.repo && row.ref === briefRef(row.repo, request.brief) &&
        feedbackReaders.get(sqlite)?.(row.org_id, request.via.slice("signal:".length), row.id))
      return { prior_test_request: pin };
  } catch { /* Missing or ambiguous evidence cannot opt a run into prior-test collection. */ }
  return {};
}
export function localFeedbackProof(sqlite: Database, id: string, repo: string, work: string, trace: string, brief: string): boolean {
  const row = sqlite.query("select * from queue_items where id=? and repo=? and change_id=? and trace_id=?")
    .get(id, normRepo(repo), work, trace) as Row | null;
  return !!row && (parseJson(row.request) as { brief?: unknown } | null)?.brief === brief &&
    "prior_test_request" in feedbackProof(sqlite, row);
}
export const briefRef = (repo: string, brief: string): string => `brief:${sha(`${normRepo(repo)}\n${brief}`).slice(0, 16)}`;
export function briefTextOk(brief: unknown): brief is string {
  return typeof brief === "string" && brief.trim() !== "" && brief.length <= 8000 && !brief.trim().startsWith("-") && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(brief);
}

export function startRefOk(ref: string): boolean {
  const m = /^(?:([A-Za-z0-9][A-Za-z0-9_.-]{0,99})\/([A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}))?#([1-9][0-9]{0,9})$/.exec(ref);
  return !!m && m[2] !== "." && m[2] !== "..";
}

/** One actions row per state change, in the caller's transaction (the same table and shape audit.ts writes for owner actions). */
function record(sqlite: Database, at: string, kind: string, id: string, result: string, detail: Record<string, unknown>): void {
  recordAction(sqlite, { ts: at, kind: `queue.${kind}`, target: id, result, detail: redactSecrets(JSON.stringify(detail)) });
}

// F4 (#828): the Hub's queue settings, a global halt and caps on open (queued plus leased) items, global or per organisation. Kept as rows of the
// actions table (kind hub.queue_settings, target "*" or an organisation id; the newest row of a target is its setting), so every server on one store
// reads the same value inside its own transaction and the history of who halted or capped is the audit trail. The retention sweep in enqueue
// removes only queue.% rows, never these. No row: not halted and no cap (the server's own LOKI_QUEUE_MAX_OPEN still applies).
const SETTINGS_KIND = "hub.queue_settings";
const SETTINGS_LOST = "the queue settings could not be read; turn the halt off to hand work out again";
// regions decide where work runs, not where the Hub keeps records.
export type QueueSettings = { regions?: WorkerRegion[] | null; halted: boolean; reason: string | null; max_open: number | null; at: string | null; by: string | null };
export function queueSettings(sqlite: Database, target = "*"): QueueSettings {
  return settingsOf(settingsRow(sqlite, target), target);
}
function settingsRow(sqlite: Database, target: string) {
  return sqlite.query("select id, ts, actor, detail from actions where kind = ? and target = ? order by id desc limit 1").get(SETTINGS_KIND, target) as { id: number; ts: string; actor: string; detail: string | null } | null;
}
function settingsOf(r: ReturnType<typeof settingsRow>, target: string): QueueSettings {
  const d = (r ? parseJson(r.detail) : null) as { halted?: unknown; reason?: unknown; max_open?: unknown; regions?: unknown } | null;
  // a setting that cannot be read hands nothing out: the Hub reads as halted, and an organisation takes nothing new, until it is saved again
  if (r && typeof d?.halted !== "boolean") return { ...(target === "*" ? {} : { regions: null }), halted: target === "*", reason: target === "*" ? SETTINGS_LOST : null, max_open: target === "*" ? null : 0, at: r.ts, by: r.actor };
  const cap = d && Number.isInteger(d.max_open) && (d.max_open as number) >= 0 ? (d.max_open as number) : null;
  return { ...(d?.regions !== undefined ? { regions: placement(d.regions) } : {}), halted: d?.halted === true, reason: typeof d?.reason === "string" ? d.reason : null, max_open: cap, at: r?.ts ?? null, by: r?.actor ?? null };
}
/** Set the global halt or a cap. Body: { halt?: boolean, reason?: string, max_open?: integer >= 0 or null (no cap), org?: id }. With org, set max_open or regions
 *  (the halt is global). A field left out keeps its value. Answers the settings now in force. */
export function setQueueSettings(sqlite: Database, b: Record<string, unknown>, o: { now?: Date } = {}): QueueResult {
  const org = b.org === undefined || b.org === null ? null : typeof b.org === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(b.org) ? b.org : undefined;
  if (org === undefined) return bad("org must be an organisation id");
  if (b.halt !== undefined && typeof b.halt !== "boolean") return bad("halt must be true or false");
  if (org && (b.halt !== undefined || b.reason !== undefined)) return bad("the halt is global: set it without org");
  if (b.reason !== undefined && (typeof b.reason !== "string" || b.reason.length > 500)) return bad("reason must be a string of at most 500 characters");
  const cap = b.max_open === undefined ? undefined : b.max_open === null ? null : Number.isInteger(b.max_open) && (b.max_open as number) >= 0 && (b.max_open as number) <= 1_000_000 ? (b.max_open as number) : NaN;
  if (Number.isNaN(cap)) return bad("max_open must be an integer from 0 to 1000000, or null for no cap");
  const regions = b.regions === undefined ? undefined : placement(b.regions);
  if (regions === null || (regions && (!org || regions.some(p => p.repos.some(r => r !== normRepo(r)))))) return bad("Regional enrollment requires an organisation and unique regions, repositories and worker token IDs.");
  if (b.halt === undefined && cap === undefined && !regions) return bad("give halt or max_open");
  const now = (o.now ?? new Date()).toISOString(), target = org ?? "*";
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    if (org && !sqlite.query("select 1 from orgs where id = ?").get(org)) { out = { status: 404, body: { error: `no organisation ${org}`, code: "org_not_found" } }; return; }
    const cur = queueSettings(sqlite, target);
    if (org && regions && regions.some(p => p.repos.some(repo => tenantOf(dbOf(sqlite), repo) !== org) ||
        p.workers.some(id => !liveWorker(sqlite, org, id, o.now ?? new Date())))) {
      out = bad("Each regional repository and active worker must belong to this organisation.");
      return;
    }
    if (org && regions) {
      const open = sqlite.query(`select repo, request from queue_items where org_id = ? and state in ${OPEN}`).all(org) as Pick<Row, "repo" | "request">[];
      if (open.some(item => {
        const pinned = (parseJson(item.request) as { region?: string } | null)?.region;
        const assigned = regions.find(p => item.repo && p.repos.includes(item.repo))?.region;
        const previous = cur.regions?.find(p => item.repo && p.repos.includes(item.repo))?.region;
        return assigned !== pinned || (previous !== undefined && assigned !== previous);
      })) {
        out = { status: 409, body: { code: "placement_conflict", error: "Finish existing work before assigning a repository a new region." } };
        return;
      }
    }
    const halted = b.halt === undefined ? cur.halted : (b.halt as boolean);
    const reason = !halted ? null : typeof b.reason === "string" ? b.reason : b.halt === undefined ? cur.reason : null;
    const next = { ...(regions !== undefined || cur.regions !== undefined ? { regions: regions ?? cur.regions } : {}), halted, reason, max_open: cap === undefined ? cur.max_open : cap };
    const detail = redactSecrets(JSON.stringify(next));
    // recordAction reserves 2000 characters including the optional away marker.
    if (org && (detail.length > 1980 || detail !== JSON.stringify(next))) {
      out = bad("The regional settings cannot be stored intact. Reduce the enrollment size or remove secret-like values.");
      return;
    }
    recordAction(sqlite, { ts: now, kind: SETTINGS_KIND, target, result: "ok", detail, org });
    if (org && cur.regions?.length && hasStartReceipts(sqlite)) {
      const keys = cur.regions.flatMap(r => r.workers.map(id => regionalPollKey(org, id)));
      if (keys.length) sqlite.query("delete from queue_operation_keys where digest in (select value from json_each(?))").run(JSON.stringify(keys));
    }
    out = { status: 200, body: { target, settings: queueSettings(sqlite, target) } };
  }).immediate();
  return out;
}
/** The 429 for an enqueue over a stored cap, or null. The global cap counts every open item; with tenancy on, the organisation the item's
 *  repository belongs to is checked against its own cap over its open items. Called inside the enqueue transaction. */
function capRefusal(sqlite: Database, repo: string | null): QueueResult | null {
  const g = queueSettings(sqlite, "*");
  if (g.max_open !== null) {
    const n = (sqlite.query(`select count(*) n from queue_items where state in ${OPEN}`).get() as { n: number }).n;
    if (n >= g.max_open) return { status: 429, body: { error: `the Hub caps open queue items at ${g.max_open} and ${n} are open; retry when some finish`, code: "queue_quota", max_open: g.max_open } };
  }
  if (repo === null || !tenancyOn(process.env)) return null;
  const org = tenantOf(dbOf(sqlite), repo), max = org ? queueSettings(sqlite, org).max_open : null;
  if (max === null) return null;
  const n = (sqlite.query(`select count(*) n from queue_items where state in ${OPEN} and org_id = ?`).get(org) as { n: number }).n;
  return n < max ? null : { status: 429, body: { error: `organisation ${org} caps open queue items at ${max} and ${n} are open; retry when some finish`, code: "queue_quota", org, max_open: max } };
}

/** What a token of one organisation may not put in an item of its own repository, or null: the address, the run or the words of another's. A runner takes work
 *  of every organisation with one git and GitHub sign-in, so the repository of the item alone does not hold it to its organisation. The owner may. */
function scopedRefusal(sqlite: Database, org: string, kind: string, ref: string, repo: string, rq: Record<string, unknown>): QueueResult | null {
  const no: QueueResult = { status: 403, body: { error: `this token may start work only for organisation ${org}'s repositories`, code: "repo_not_in_org" } }, db = dbOf(sqlite);
  const resume = kind === "start" && RUN_REF_RE.test(ref) ? rq.resume as { origin: string; run_id: string } | undefined : undefined;
  const origin = kind === "part" ? rq.origin as string : resume?.origin, run = kind === "part" ? rq.run_id : kind === "answer" || kind === "proof" ? rq.run : resume?.run_id;
  if (origin !== undefined && normRepo(githubRepoFromUrl(origin) ?? "") !== repo) return no;
  // by the run's id alone: that is how a runner finds the folder it goes on in
  if (typeof run === "string" && sqlite.query("select 1 x from runs where run_id = ? and coalesce(org_id, '') != ? limit 1").get(run, org)) return no;
  const said = kind === "trigger.job" ? rq.spec : kind === "start" && BRIEF_REF_RE.test(ref) ? rq.brief : undefined;
  if (typeof said !== "string") return null;
  for (const m of said.matchAll(/([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})(?:#|\/(?:issues|pull)\/)[0-9]/g)) {
    const held = repoOrgOf(db, normRepo(m[1]!));
    if (held && held !== org) return no;
  }
  // one word is no brief: `loki start` reads it as an issue, a link or a file of the runner
  return kind === "start" && !/\s/.test(said.trim()) ? bad("say in a few words what should be built or fixed; name an issue as owner/repo#N", "bad_brief") : null;
}

export type HubRetryIdentity = { id: string; fingerprint: string; org: string | null };
export type EnqueueIn = { kind?: unknown; ref?: unknown; repo?: unknown; request?: unknown; dedupe_key?: unknown; priority?: unknown; max_attempts?: unknown };
export type QueueResult = { status: 200 | 201 | 400 | 403 | 404 | 409 | 429 | 503; body: Record<string, unknown> };
const bad = (error: string, code = "bad_request"): QueueResult => ({ status: 400, body: { error, code } });

// Authentication can precede a concurrent SCIM change. Check again under the write lock.
function offboarded(sqlite: Database, org: string | null, by?: unknown): boolean {
  const actor = currentActor();
  if (actor?.kind === "user" && !sqlite.query("select 1 from memberships where org_id = ? and user_id = ?").get(actor.orgId, actor.userId)) return true;
  return typeof by === "string" && !!sqlite.query("select 1 from identities where org_id = ? and user_id = ? and active = 0").get(org, by);
}

/** Enqueue one item. Idempotent on dedupe_key while an item with that key is open (200 with deduped true; a different kind, ref or repo under the
 *  same key is a 409). Refused with 429 when the open items reach maxOpen. Finished items older than the retention are removed here, 100 at a time. */
export function enqueue(sqlite: Database, b: EnqueueIn, o: { now?: Date; limits?: QueueLimits; internal?: { changeId: string }; retryIdentity?: HubRetryIdentity; /** a person's words for the run, from the Hub's own send back only */ note?: { text: string; by: string }; /** #860: the organisation of the token that asked; its repositories only */ org?: string | null; localGoal?: LocalGoalIntake } = {}): QueueResult {
  const lim = o.limits ?? queueLimits();
  if (typeof b.kind !== "string" || !(KINDS as readonly string[]).includes(b.kind) || b.kind === "task" || ((b.kind === "look" || b.kind === "proof") && !o.internal)) return bad(`kind must be one of ${DEFAULT_LEASE_KINDS.join(", ")}`);
  if (typeof b.ref !== "string" || b.ref.trim() === "" || b.ref.length > 2000) return bad("ref must be a non-empty string of at most 2000 characters");
  const repo = b.repo === undefined || b.repo === null ? null : typeof b.repo === "string" && REPO_RE.test(b.repo) ? normRepo(b.repo) : undefined;
  if (o.org && (!repo || tenantOf(dbOf(sqlite), repo) !== o.org || !(heldRepos()?.includes(repo) ?? true))) return { status: 403, body: { error: `this token may start work only for organisation ${o.org}'s repositories`, code: "repo_not_in_org" } };
  if (repo === undefined) return bad("repo must be owner/repo or null");
  if (b.request !== undefined && (b.request === null || typeof b.request !== "object" || Array.isArray(b.request))) return bad("request must be a JSON object");
  const request: Record<string, unknown> = { ...(b.request as Record<string, unknown> | undefined) }, asking = currentActor();
  if (request.local_goal !== undefined || "local_goal" in b) return bad("Use the scoped Hub goal start for this request.");
  if (o.localGoal) {
    if (process.env.LOKI_HUB_GOALS !== "1" || b.kind !== "start" || !repo || asking?.kind !== "user" ||
        !o.org || asking.orgId !== o.org || o.retryIdentity || o.internal || b.dedupe_key !== undefined) return bad("Invalid local goal intake.");
    const { writers, receiver, ...local } = o.localGoal;
    if (writers && receiver) return bad("Invalid local goal intake.");
    request.local_goal = writers ? { ...local, workspace_sha256: writers.workspace_sha256 } :
      receiver ? { ...local, receiver_sha256: receiver.receiver_sha256 } : local;
  }
  // #862: the signed-in person who asked, said by the Hub and never by the request; the worker's run is theirs, so it counts toward their spend cap. Only the
  // owner's token may name somebody else (chat and the tracker hold it, #956), as for a stop (stopOf)
  if (asking && asking.kind !== "owner") delete request.by;
  if (asking?.kind === "user" && asking.userId) request.by = asking.userId;
  // a note reaches the run as a direction of a person, so a request that brings its own is not believed: only the Hub's send back sets one
  delete request.note;
  delete request.note_by;
  // The target head the adder saw. Kept beside the item (start_revision.ts), never in its request.
  const addedHead = b.kind === "start" && !o.localGoal ? targetHead(request.start_revision) : null;
  delete request.start_revision;
  if (o.note) {
    request.note = o.note.text;
    request.note_by = o.note.by;
  }
  // The Hub pins the export signer and account before the first lease. A restart
  // without the configured signer must never fall back to an unsigned receipt.
  if (request.provider_payment !== undefined && request.provider_operation_id === undefined) return bad("A payment needs a stable provider operation ID.");
  if (request.settlement_pin !== undefined) return bad("Only the Hub pins a settlement source.");
  if (request.provider_operation_id !== undefined && (settlementConfigured() || request.provider_payment !== undefined)) {
    const source = settlementSource(), payment = request.provider_payment;
    if (!source || !validPayment(payment)) return bad("A signed payment needs an operator-configured settlement source, amount_minor and currency.");
    request.settlement_pin = source.pin;
  }
  const sk = secretKey(request);
  if (sk) return bad(`request field '${sk}' looks like a credential or a reply address; the queue never stores one`, "secret_refused");
  let requestText = JSON.stringify(request);
  if (requestText.length > 16_000) return bad("request is over 16000 characters");
  // review S6: the redactor ingest uses. A ref or request it would change holds a secret-looking value: refused, so nothing secret is stored and
  // what runs is never silently altered (the caller removes the value and enqueues again).
  if (redactSecrets(b.ref) !== b.ref || redactSecrets(requestText) !== requestText) return bad("a secret-looking value (a token, a key or a password) was found in the ref or the request; remove it and enqueue again", "secret_refused");
  const operation = request.provider_operation_id;
  if (operation !== undefined && (typeof operation !== "string" || !/^[a-z0-9][a-z0-9_-]{0,95}$/.test(operation) ||
      b.kind !== "start" || !repo || !hasEndings(sqlite) || !hasTable(sqlite, "queue_operation_keys") || (b.max_attempts !== undefined && b.max_attempts !== 1) ||
      (b.dedupe_key !== undefined && b.dedupe_key !== `provider-op:${operation}`)))
    return bad("A provider operation requires a repository, a stable lowercase ID and a single attempt.");
  const requestedKey = operation !== undefined ? `provider-op:${operation}` : b.dedupe_key === undefined || b.dedupe_key === null ? null : typeof b.dedupe_key === "string" && KEY_RE.test(b.dedupe_key) ? b.dedupe_key : undefined;
  if (requestedKey === undefined) return bad("dedupe_key must be 1 to 200 of A-Z a-z 0-9 . _ : # / @ + = -");
  let key: string | null = requestedKey;
  if (operation === undefined && key?.startsWith("provider-op:")) return bad("Reserved provider operation key.");
  if (key?.startsWith("hub-retry:")) return bad("Reserved Hub retry key.");
  if (key?.startsWith("local-goal:")) return bad("Reserved Hub goal key.");
  const priority = b.priority === undefined ? 0 : Number.isInteger(b.priority) && Math.abs(b.priority as number) <= 100 ? (b.priority as number) : NaN;
  if (Number.isNaN(priority)) return bad("priority must be an integer from -100 to 100");
  const maxAttempts = operation !== undefined || o.localGoal ? 1 : b.max_attempts === undefined ? 3 : Number.isInteger(b.max_attempts) && (b.max_attempts as number) >= 1 && (b.max_attempts as number) <= 10 ? (b.max_attempts as number) : NaN;
  if (Number.isNaN(maxAttempts)) return bad("max_attempts must be an integer from 1 to 10");
  const kind = b.kind, now = (o.now ?? new Date()).toISOString();
  // review S3: one issue is one item however its repository was spelled (case, a .git suffix): owner/repo#N is stored as the normalized repository.
  const ref = kind === "start" ? canonicalStartRef(b.ref.trim()) : b.ref.trim();
  // review M2: what reaches a command line. kind start: the worker runs `loki start <ref>`, so the ref is an issue (owner/repo#N or #N, the forms
  // `loki queue add` accepts), never a flag, a path or free text. kind trigger.job: the trigger server runs request.spec through its own
  // valid_spec and handle_job_event (one argv element); it is refused here too when it could not pass there (dash-leading, control characters).
  const briefItem = kind === "start" && BRIEF_REF_RE.test(ref);
  if (briefItem) {
    const text = (request as { brief?: unknown }).brief;
    if (!briefTextOk(text)) return bad("a brief start item carries request.brief: 1 to 8000 characters, not starting with a dash, no control characters", "bad_brief");
    if (repo === null || repo.startsWith("checkout.local/") || ref !== briefRef(repo, text)) return bad("a brief start item needs the GitHub repository it runs in and ref brief:<hash of that repository and the brief>", "bad_brief");
  }
  const handedOver = kind === "start" && RUN_REF_RE.test(ref);
  if (handedOver) {
    const why = resumeProblem(ref, request, repo);
    if (why !== null) return bad(why, "bad_resume");
  }
  if (kind === "start" && !briefItem && !handedOver && !startRefOk(ref)) return bad("a start item's ref must be an issue: owner/repo#N or #N (a flag, a path or free text is refused)", "bad_ref");
  // review S2: an owner/repo#N item belongs to that repository; a bare #N item to one checkout with no GitHub origin (checkout.local/<hash>, set by
  // `loki queue`), so a bare issue number is never shared between checkouts.
  if (kind === "start" && !briefItem && !handedOver) {
    const named = /^([^#]+)#/.exec(ref)?.[1] ?? null;
    if (named ? repo !== named : !(repo ?? "").startsWith("checkout.local/")) return bad(named ? `a start item for ${named} must have repo ${named}` : "a bare #N start item needs the repo of its checkout (checkout.local/<id>)", "bad_repo");
  }
  if (kind === "answer") {
    const rq = request as { run?: unknown; answer?: unknown; decide?: unknown };
    const m = ANSWER_REF_RE.exec(ref);
    if (!m || repo === null || repo.startsWith("checkout.local/") || rq.run !== m[1]) return bad("an answer item needs ref answer:<run id>, the run's owner/repo and request.run", "bad_answer");
    if (rq.decide === true ? rq.answer !== undefined : typeof rq.answer !== "string" || rq.answer.trim() === "" || rq.answer.length > 4000) return bad("an answer item carries either request.answer (1 to 4000 characters) or request.decide true", "bad_answer");
  }
  if (kind === "part") { // F5 (#828): the driver's deterministic key is the ref, so a restarted driver gets the same item back (dedupe below), never a second one
    const m = PART_REF_RE.exec(ref), rq = request as Record<string, unknown>, issue = rq.issue as { title?: unknown; body?: unknown; order_context?: unknown } | null | undefined;
    if (!m || key !== ref || repo === null) return bad("a part item needs ref and dedupe_key part:<program key>:<part>:a<attempt> and its repository", "bad_part");
    if (rq.program !== `prog-${m[1]}` || rq.part !== m[2] || rq.attempt !== Number(m[3]) || rq.branch !== `loki/p-${m[1]}/${m[2]}/a${m[3]}`) return bad("a part item's program, part, attempt and branch must match its ref", "bad_part");
    if (!partOriginOk(rq.origin) || typeof rq.base_sha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(rq.base_sha) || typeof rq.run_id !== "string" || !/^e10-[A-Za-z0-9-]{1,80}$/.test(rq.run_id)) return bad("a part item needs the origin to fetch from (https, ssh or an absolute path, no credential), the base commit and the run id", "bad_part");
    if (typeof rq.change_id !== "string" || !/^program-[0-9a-f]{16}$/.test(rq.change_id) || typeof rq.provider !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(rq.provider)) return bad("a part item needs the program's change id and provider", "bad_part");
    if (!issue || typeof issue.title !== "string" || typeof issue.body !== "string" || issue.title.trim() === "" || typeof rq.slice !== "string" || rq.slice.trim() === "") return bad("a part item carries its task (slice) and its issue file (title and body, its tagged goal lines word for word)", "bad_part");
    if (issue.order_context !== undefined && !validOrderContext(issue.order_context, issue.title, m[2])) return bad("invalid order context for this part", "bad_part");
  }
  if (kind === "scan") { // a scan of one repository's dependency files (routes/holes.ts); only a worker that asks for kind scan by name takes it
    if (repo === null || repo.startsWith("checkout.local/") || ref !== `scan:${repo}`) return bad("a scan item needs ref scan:<owner/name> and that repository", "bad_scan");
  }
  if (kind === "look") { // one read-only look (routes/looks.ts, the only writer); only a runner that asks for kind look by name takes it
    if (repo === null || repo.startsWith("checkout.local/") || !/^look:look-[0-9a-f]{16}$/.test(ref) || typeof (request as { text?: unknown }).text !== "string") return bad("a look item needs its look's ref, repository and text", "bad_look");
  }
  if (kind === "proof") { // one check of a built run's app, asked for by a person (routes/proof_page.ts); only a runner that asks for kind proof takes it
    const rq = request as { source?: unknown; run?: unknown; head?: unknown };
    const m = PROOF_REF_RE.exec(ref);
    if (!m || repo === null || repo.startsWith("checkout.local/") || rq.source !== m[1] || rq.run !== m[2] || typeof rq.head !== "string" || maxAttempts !== 1) return bad("a proof item needs its run's ref, repository and head", "bad_proof");
  }
  if (kind === "trigger.job") {
    const spec = (request as { spec?: unknown }).spec;
    if (typeof spec !== "string" || spec.trim() === "" || spec.trim().startsWith("-") || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(spec)) return bad("a trigger.job request needs a spec that does not begin with a dash and has no control characters", "bad_spec");
    // re-review nit: request.job_id is the trigger server's own id (secrets.token_urlsafe(12): 16 of A-Z a-z 0-9 _ -). It keys that server's job
    // status, its reply targets (a Slack or Linear reply goes to the target stored under it) and the proof window, so its shape is checked here
    // and the item's dedupe key must be trigger:<job_id>; the store cannot hold a job_id that names something else.
    const jobId = (request as { job_id?: unknown }).job_id;
    if (typeof jobId !== "string" || !/^[A-Za-z0-9_-]{16}$/.test(jobId) || key !== `trigger:${jobId}`) return bad("a trigger.job request needs the trigger server's job_id (16 of A-Z a-z 0-9 _ -) and dedupe_key trigger:<job_id>", "bad_job_id");
  }
  if (o.org && repo) { const no = scopedRefusal(sqlite, o.org, kind, ref, repo, request); if (no) return no; }
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const tenant = tenantOf(dbOf(sqlite), repo);
    const retry = o.retryIdentity;
    const reservations = hasTable(sqlite, "queue_operation_keys");
    if (retry) {
      if (kind !== "start" || !reservations || (retry.org !== null && retry.org !== tenant)) {
        out = { status: 409, body: { code: "retry_unavailable", error: "A durable retry could not be reserved for this organisation." } };
        return;
      }
      key = hubRetryKey(tenant, retry.id);
      request.retry_fingerprint = sha(JSON.stringify([retry.fingerprint, ref, o.internal?.changeId, request]));
      requestText = JSON.stringify(request);
    }
    const regions = tenant ? queueSettings(sqlite, tenant).regions : undefined;
    const region = regions?.find(p => repo && p.repos.includes(repo))?.region;
    if (regions === null || request.region_org !== undefined || (request.region !== undefined && (!region || request.region !== region))) {
      out = { status: 403, body: { error: "The requested region is not approved for this repository.", code: "region_denied" } };
      return;
    }
    if (region) {
      request.region = region;
      request.region_org = tenant; // org_id can be reassigned when project membership changes
      requestText = JSON.stringify(request);
      if (requestText.length > 16_000) { out = bad("request is over 16000 characters"); return; }
    }
    if ((o.org && tenant !== o.org) || offboarded(sqlite, tenant, request.by)) { out = { status: 403, body: { error: "user deactivated" } }; return; }
    const elsewhere = tenant ? storeRefusal(sqlite, tenant) : null; // region pin: work of an organisation pinned elsewhere is not taken here
    if (elsewhere) { out = { status: 403, body: { error: `${elsewhere}.`, code: "region_pinned" } }; return; }
    if (o.localGoal) {
      const pin = repo && tenant && localIntakePin(sqlite, tenant, repo, requestText, o.localGoal.writers, o.localGoal.receiver);
      if (!pin || !o.localGoal.checkout_binding_sha256 || !dependencyReady(sqlite, pin) || !briefItem || pin.requester !== request.by || pin.grant.ts > now ||
          (pin.writers && !writerBudget(sqlite, pin.writers.members, pin.requester)) ||
          (pin.receiver && !writerBudget(sqlite, pin.receiver.members, pin.requester))) {
        out = { status: 403, body: { code: "goal_scope", error: "A current operator grant for this project and goal is required." } };
        return;
      }
      key = pin.key;
    }
    // Retention first, so a refused enqueue (a replay, a conflict, a full queue) still removes old rows (review N1): finished items
    // older than LOKI_QUEUE_RETENTION_DAYS, 100 per enqueue (indexed on state and finished_at). The audit rows of the queue are the admin's to keep or
    // prune like every other (#992, db/prune.ts applyRetention).
    const cutoff = new Date(Date.parse(now) - lim.retentionDays * 86_400_000).toISOString();
    const expired = sqlite.query(`select id, dedupe_key, state from queue_items where state in ${TERMINAL} and finished_at < ? and (result is null or result not like '{"closed_without_replay":%')
      ${reservations ? "" : "and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:')"} limit 100`).all(cutoff) as Pick<Row, "id" | "dedupe_key" | "state">[];
    for (const item of expired) {
      // the row is what says a fix ended (holes.ts importedRows): store that on the finding before the row goes, or it reads fixing again
      if (item.state !== "done") sqlite.query("update scan_findings set state = 'open', item_id = null where item_id = ? and state = 'fixing'").run(item.id);
      if (isOperation(item)) sqlite.query("insert into queue_operation_keys (digest) values (?) on conflict do nothing").run(sha(item.dedupe_key!));
      sqlite.query("delete from queue_items where id = ?").run(item.id);
    }
    if (operation !== undefined && sqlite.query("select 1 from queue_operation_keys where digest = ?").get(sha(key!))) {
      out = { status: 409, body: { code: "operation_reserved", error: "This operation has already been reserved. Review its provider history." } };
      return;
    }
    // review M3: the dedupe key is the caller's idempotency key for one item. It is remembered for finished items too, for as long as the row is
    // kept (LOKI_QUEUE_RETENTION_DAYS), so a replayed enqueue of an item that already ran answers with that item and creates nothing.
    if (key) {
      const have = sqlite.query("select * from queue_items where dedupe_key = ? order by rowid desc limit 1").get(key) as (Row & { org_id: string | null }) | null;
      if (have) {
        // A key is one organisation's: a repository's new holder is never handed, or told about, the former holder's item.
        const ours = have.org_id === tenant;
        const sameRetry = !retry || (ours &&
          (parseJson(have.request) as { retry_fingerprint?: unknown } | null)?.retry_fingerprint === request.retry_fingerprint);
        out = ours && sameRetry && have.kind === kind && have.ref === ref && have.repo === repo && (operation === undefined || have.request === requestText)
          ? { status: 200, body: { item: itemOut(have), deduped: true } }
          : { status: 409, body: { error: retry ? "This request identity already belongs to different work." :
            "an item already holds this dedupe_key with a different kind, ref or repo", code: "dedupe_conflict",
            ...(!retry && ours ? { item: itemOut(have) } : {}) } };
        return;
      }
    }
    if (retry && sqlite.query("select 1 from queue_operation_keys where digest = ?").get(sha(key!))) {
      out = { status: 409, body: { code: "retry_reserved", error: "This retry was already reserved and its queue item has expired." } };
      return;
    }
    // One open start item per issue and repository, as the file queue holds a ref once: a second add answers with the open one.
    let replaces: string | null = null;
    if (kind === "start") {
      const open = sqlite.query(`select * from queue_items where ref = ? and kind in ('start','goal') and repo is ? and org_id is ? and state in ${OPEN} limit 1`).get(ref, repo, tenant) as Row | null;
      // The held request of a person who lost the permission never runs. Somebody who has the right now asks again, and that replaces it.
      // What may already have been sent is never replaced: a person checks it first, however the asker's permission stands.
      if (open && open.kind === "start" && open.state === "queued" && !isOperation(open) && asking?.kind !== "service" && askWithdrawn(sqlite, open)) {
        if (open.held_cause === "unknown_act" || sentOutside(sqlite, open.id)) {
          out = { status: 409, body: { error: open.held_reason ?? LOST_AFTER_SEND, code: "reconciliation_required", item: itemOut(open) } };
          return;
        }
        replaces = open.id; // cancelled only once nothing below refuses the new one
      } else if (open) {
        out = retry || o.localGoal || open.kind === "goal"
          ? { status: 409, body: { error: "This work already has an open queue item.", code: "already_queued" } }
          : operation !== undefined || isOperation(open)
          ? { status: 409, body: { error: "This issue already has an open item. Reconcile the existing operation first.", code: "operation_conflict" } }
          : { status: 200, body: { item: itemOut(open), deduped: true } };
        return;
      }
    }
    const open = (sqlite.query(`select count(*) n from queue_items where state in ${OPEN}`).get() as { n: number }).n;
    if (open >= lim.maxOpen) { out = { status: 429, body: { error: `the queue holds ${open} open items (limit ${lim.maxOpen}); retry later`, code: "queue_full" } }; return; }
    const capped = capRefusal(sqlite, repo); // F4 (#828): the stored caps (POST /v1/queue/settings)
    if (capped) { out = capped; return; }
    if (replaces) {
      sqlite.query("update queue_items set state = 'cancelled', finished_at = ?, updated_at = ? where id = ? and state = 'queued'").run(now, now, replaces);
      record(sqlite, now, "cancel", replaces, "cancelled", { was: "queued", why: "asked again after the earlier asker's permission was withdrawn" });
    }
    const id = `q-${randomUUID()}`;
    const joined = handedOver ? (request as { resume: { change_id?: string } }).resume.change_id : undefined;
    const changeId = o.internal ? o.internal.changeId : joined ? joined : kind === "part" ? (request as { change_id: string }).change_id /* a part joins its program's change */ : changeIdFor({ issueRef: ref, originRepo: repo, runId: id });
    if (retry) sqlite.query("insert into queue_operation_keys (digest) values (?)").run(sha(key!));
    // A distinct stored kind also fails closed on older Hubs that lease ordinary starts.
    const storedKind = o.localGoal ? "goal" : kind;
    if (o.localGoal?.writers) sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)")
      .run(writerKey(id), JSON.stringify(o.localGoal.writers));
    if (o.localGoal?.receiver) sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)")
      .run(receiverKey(id), JSON.stringify(o.localGoal.receiver));
    sqlite.query(`insert into queue_items (id, kind, repo, ref, request, change_id, dedupe_key, state, priority, attempts, max_attempts, created_at, updated_at, org_id, trace_id)
      values (?, ?, ?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?, ?)`).run(id, storedKind, repo, ref, requestText, changeId, key,
      kind === "part" ? goalPriority(sqlite, tenant, (request as { program: string }).program) ?? priority : priority, maxAttempts, now, now, tenant, randomBytes(16).toString("hex"));
    if (addedHead) recordStartRevision(sqlite, { id, org_id: tenant }, addedHead, "enqueue");
    record(sqlite, now, "enqueue", id, "ok", { kind: storedKind, ref: clip(ref, 300), repo, dedupe_key: key });
    out = { status: 201, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row), deduped: false } };
  }).immediate();
  return out;
}

/** Whether queue_items has the endings columns (migration 0032); checked once per handle, so a store without them behaves as in 13.4.0. */
const endingCols = new WeakMap<Database, boolean>();
export function hasEndings(sqlite: Database): boolean {
  let v = endingCols.get(sqlite);
  if (v === undefined) {
    v = hasColumn(sqlite, "queue_items", "held_reason");
    endingCols.set(sqlite, v);
  }
  return v;
}
const HOLD_CAUSES = ["access_refused", "login_expired", "lost_three_times", "not_now_24h", "unknown_act", "target_moved"] as const;
const NOT_NOW_TOTAL_MS = 24 * 3600_000, LOSSES_TO_HOLD = 3;

/** Whether queue_items has the lease_epoch column (migration 0031); checked once per handle, so a store without it still leases. */
const epochCols = new WeakMap<Database, boolean>();
export function hasLeaseEpoch(sqlite: Database): boolean {
  let v = epochCols.get(sqlite);
  if (v === undefined) {
    v = hasColumn(sqlite, "queue_items", "lease_epoch");
    epochCols.set(sqlite, v);
  }
  return v;
}

const retainedGoal = (sqlite: Database, row: Row) => row.kind === "goal" || !!row.org_id && !!sqlite.query(
  `select 1 from queue_items where id = ? and ${RETAINED_GOAL}`).get(row.id);

function outputBeforeExpiry(at: string, expires: string | null): boolean {
  return !!expires && Number.isFinite(Date.parse(expires)) && new Date(expires).toISOString() === expires &&
    Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at && at < expires;
}

const NO_RECEIVER_OUTPUT = { reason: "missing_authorized_output", disposition: "reconcile_without_replay" } as const;

/** Fence the token but keep the worker, actor, epoch and lease start for reconciliation. */
function reviewGoal(sqlite: Database, id: string, now: string, transition: string, stop?: StopOrder): QueueResult {
  // Clearing the live deadline must not make a receiver output recorded
  // outside its lease newly eligible for owner settlement.
  const output = sqlite.query(`select q.request, q.lease_expires_at, a.ts, a.kind from queue_items q join actions a
    on a.org_id=q.org_id and a.target=q.id
    where q.id=? and ((q.kind='goal' and a.kind='goal.output') or
      (q.kind='start' and a.kind='goal.finish_intent')) order by a.id desc limit 1`)
    .get(id) as { request: string; lease_expires_at: string | null; ts: string; kind: string } | null;
  const request = output && parseJson(output.request) as { local_goal?: { receiver_sha256?: string } } | null;
  const error = output && (output.kind === "goal.finish_intent" || request?.local_goal?.receiver_sha256) &&
      !outputBeforeExpiry(output.ts, output.lease_expires_at)
    ? "The receiver output could not be confirmed within the original worker lease." : null;
  const expiredCancel = !output && transition === "cancel" && stop &&
    sqlite.query(`select 1 from queue_items where id=? and kind='goal' and state='leased'
      and lease_expires_at <= ?`).get(id, now);
  sqlite.query(`update queue_items set state = 'queued', lease_token_sha256 = null, lease_expires_at = null,
    updated_at = ?, held_reason = ?, held_cause = 'unknown_act', held_at = ?, last_error = coalesce(last_error, ?) where id = ?`)
    .run(now, GOAL_REVIEW, now, error, id);
  const row = sqlite.query("select * from queue_items where id = ?").get(id) as Row;
  // An execution can leave files behind before the trusted output reaches the Hub.
  // Bind its absence at expiry. Later bytes cannot turn this event into permission.
  // A row with no organisation cannot show that no drive ran, so it is bound too.
  const missing = !output && (transition === "expire" || expiredCancel) && row.kind === "goal" &&
    (parseJson(row.request) as { local_goal?: { receiver_sha256?: string } } | null)?.local_goal?.receiver_sha256 &&
    (!row.org_id || sqlite.query(`select 1 from actions r join actions d on d.org_id=r.org_id and d.target=r.target
      and d.id>r.id and d.kind='goal.drive' and d.result='ok'
      where r.org_id=? and r.target=? and r.kind='goal.resume' and r.result='ok' limit 1`).get(row.org_id, id));
  if (missing && expiredCancel) {
    // The lease ended first. Preserve the caller's stop request separately
    // from the same Hub-owned expiry fence a worker poll would have written.
    record(sqlite, now, "cancel_requested", id, "held", { stop });
    transition = "expire";
  }
  const detail = { cause: "unknown_act", reason: GOAL_REVIEW, transition, ...(missing ? { output_hold: NO_RECEIVER_OUTPUT } : {}) };
  if (transition === "expire") {
    // A poll in another tenant can trigger the global sweep. The timer belongs
    // to the Hub, independent of the triggering actor and transport.
    actorStore.exit(() => awayStore.exit(() => recordAction(sqlite, {
      ts: now, actor: HUB_SERVICE, org: row.org_id, kind: "queue.hold", target: id, result: "held", detail: JSON.stringify(detail),
    })));
  } else record(sqlite, now, "hold", id, "held", { ...detail, ...(stop ? { stop } : {}) });
  return { status: 200, body: { held: true, item: itemOut(row) } };
}

/** Only a standalone SQLite restart grants recovery time. A PostgreSQL Hub
 * joining a shared store cannot infer that any worker went offline. */
export function standStill(sqlite: Database, now: Date, lifeSeconds = 300): number {
  if (sqlite instanceof PgDatabase) return 0;
  const until = new Date(now.getTime() + lifeSeconds * 1000).toISOString();
  return sqlite.query(`update queue_items set lease_expires_at = ? where state = 'leased' and kind <> 'goal' and lease_expires_at < ? and not ${RETAINED_GOAL}
    and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:' or lease_expires_at > ?)`).run(until, until, now.toISOString()).changes;
}

/** A given lease_epoch that is not the row's is a worker from an older lease: 409 stale_epoch. Not given: as before. */
const staleEpoch = (r: Row, given: unknown): QueueResult | null => {
  if (given === undefined || given === null) return null;
  const have = r.lease_epoch;
  if (have === undefined || given === have) return null;
  return { status: 409, body: { error: "this lease was taken again since; the epoch is stale", code: "stale_epoch" } };
};

const isOperation = (row: Pick<Row, "dedupe_key">) => row.dedupe_key?.startsWith("provider-op:") === true;

// The worker may have crossed the provider boundary before any reply. One lease
// exhausts the budget, even when the worker reports a normal hand-back.
function reviewOperation(sqlite: Database, id: string, now: string): QueueResult {
  const reason = "The provider may have completed this operation. Review its receipt before closing it.";
  sqlite.query(`update queue_items set state = 'queued', attempts = 1, lease_owner = null, lease_token_sha256 = null,
    lease_expires_at = null, leased_at = null, updated_at = ?, held_reason = ?, held_cause = 'unknown_act',
    held_at = ? where id = ?`).run(now, reason, now, id);
  record(sqlite, now, "hold", id, "held", { cause: "unknown_act", reason });
  return { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
}

const LOST_AFTER_SEND = "The runner was lost after its run began sending outside (a push or a pull request). Another run could send it twice. Check the repository, then release or cancel this item.";
const sentOutside = (sqlite: Database, id: string): boolean => !!sqlite.query(`select 1 from runs r join events e on e.source_id = r.source_id and e.run_id = r.run_id
  where r.started_by = ? and e.type in ('act.intent', 'pr.opened') limit 1`).get(`queue:${id}`);
const WITHDRAWN = "The permission of the person who asked for this was withdrawn after the request. A person who has the right now can ask for it again.";
const BEFORE_RECORDS = "This was asked for before this Hub kept permission records. Ask for it again, or cancel it and add it again.";
/** Why the request no longer stands, or null. */
function askWithdrawn(sqlite: Database, r: Pick<Row, "request" | "org_id" | "created_at">): string | null {
  const by = (parseJson(r.request) as { by?: unknown } | null)?.by;
  if (typeof by !== "string" || !r.org_id || !consentWithdrawn(sqlite, r.org_id, by, r.created_at)) return null;
  return onlyBeforeRecords(sqlite, r.org_id, by, r.created_at) ? BEFORE_RECORDS : WITHDRAWN;
}

/** The review exists even when no run was ingested or no worker has polled
 * since expiry. Reading Needs you does not mutate leases. */
export function providerReviews(sqlite: Database, now: number) {
  if (!hasEndings(sqlite)) return [];
  return sqlite.query(`select id, repo, change_id, case when state = 'leased' then lease_expires_at else held_at end as at
    from queue_items where substr(dedupe_key,1,12) = 'provider-op:' and
    ((state = 'queued' and held_cause = 'unknown_act') or (state = 'leased' and lease_expires_at <= ?))`)
    .all(new Date(now).toISOString()) as { id: string; repo: string; change_id: string | null; at: string }[];
}

type Payment = { amount_minor: number; currency: string };
function validPayment(value: unknown): value is Payment {
  const v = value as Payment | null;
  return !!v && Object.keys(v).length === 2 && Number.isSafeInteger(v.amount_minor) && v.amount_minor > 0 &&
    typeof v.currency === "string" && /^[A-Z]{3}$/.test(v.currency);
}
const settlementConfigured = () => process.env.LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY !== undefined || process.env.LOKI_QUEUE_SETTLEMENT_ACCOUNT !== undefined;
function settlementSource() {
  const key = process.env.LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY, account = process.env.LOKI_QUEUE_SETTLEMENT_ACCOUNT;
  return key && /^[a-f0-9]{64}$/.test(key) && account && /^[A-Za-z0-9_-]{1,96}$/.test(account)
    ? { key, account, pin: sha(JSON.stringify([account, key])) } : null;
}
type ProviderReceipt = { operation: string; receipt: string; [field: string]: unknown };
type Settlement = { sha256: string; observed_at: string; pin: string; reservation: string } & (
  { outcome: "settled"; settled_at: string } |
  { outcome: "permanently_voided"; voided_at: string; never_settled: true; delayed_execution_blocked: true }
);
function signedSettlement(row: Record<string, unknown>, item: Row, request: Record<string, unknown>): Settlement | null {
  const source = settlementSource(), payment = request.provider_payment;
  const { operation, receipt, observed_at, signature } = row;
  const voided = row.status === "permanently_voided";
  // Absence, rejection and a temporary cancellation say nothing about delayed work.
  if (voided ? Object.keys(row).length !== 13 || row.never_settled !== true || row.delayed_execution_blocked !== true
             : Object.keys(row).length !== 11 || row.status !== "settled") return null;
  const eventAt = voided ? row.voided_at : row.settled_at;
  if (!source || request.settlement_pin !== source.pin || !validPayment(payment) ||
      row.repo !== item.repo || row.account !== source.account || row.item !== item.id ||
      row.amount_minor !== payment.amount_minor || row.currency !== payment.currency ||
      typeof operation !== "string" || typeof receipt !== "string" || typeof signature !== "string" || !/^[a-f0-9]{128}$/.test(signature) ||
      typeof eventAt !== "string" || typeof observed_at !== "string" || !item.held_at) return null;
  const event = Date.parse(eventAt), observed = Date.parse(observed_at), heldAt = Date.parse(item.held_at), now = Date.now();
  if (!(Date.parse(item.created_at) <= event && event <= observed && heldAt <= observed && (!voided || heldAt <= event) &&
      observed <= now && now - observed <= 15 * 60_000) ||
      new Date(event).toISOString() !== eventAt || new Date(observed).toISOString() !== observed_at) return null;
  const order = [source.account, item.id, item.repo, operation, payment.amount_minor, payment.currency];
  const message = JSON.stringify(voided
    ? ["loki.queue.permanent_void.v1", ...order, "permanently_voided", receipt, eventAt, observed_at, "never_settled", true, "delayed_execution_blocked", true]
    : ["loki.queue.settlement.v1", ...order, "settled", receipt, eventAt, observed_at]);
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(source.key, "hex").toString("base64url") }, format: "jwk" });
  if (!verify(null, Buffer.from(message), key, Buffer.from(signature, "hex"))) return null;
  // Keep one receipt namespace across both outcomes, including pre-upgrade settlements.
  const proof = { sha256: sha(message), observed_at, pin: source.pin,
    reservation: sha(JSON.stringify(["settled-receipt", source.account, receipt])) };
  return voided
    ? { ...proof, outcome: "permanently_voided", voided_at: eventAt, never_settled: true, delayed_execution_blocked: true }
    : { ...proof, outcome: "settled", settled_at: eventAt };
}

function privateReceiptDirectory() {
  const directory = process.env.LOKI_QUEUE_RECEIPTS_DIR;
  if (!directory || !isAbsolute(directory) || !constants.O_NOFOLLOW || !process.getuid) return null;
  try {
    const dir = lstatSync(directory);
    return dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077) ? { directory, dir } : null;
  } catch { return null; }
}

/** An operator provisioned, read-only export of terminal provider receipts. Only
 * the Hub sets the directory. Neither an item nor a caller chooses a path. */
async function localReceipt(repo: string, operation: string): Promise<ProviderReceipt | null> {
  const source = privateReceiptDirectory();
  if (!source) return null;
  const { directory, dir } = source;
  const path = join(directory, sha(JSON.stringify([repo, operation])) + ".json");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.uid !== dir.uid || (file.mode & 0o077) || file.size < 1 || file.size > 4096) return null;
    const data = Buffer.alloc(file.size);
    if (readSync(fd, data, 0, data.length, 0) !== data.length) return null;
    const row = JSON.parse(data.toString("utf8"));
    if (!row || row.repo !== repo || row.operation !== operation) return null;
    if (row.status === "settled" && Object.keys(row).length === 4) return { operation, receipt: row.receipt };
    // Never reduce a negative or malformed export to the unsigned legacy pair.
    return (row.status === "settled" && Object.keys(row).length === 11) ||
      (row.status === "permanently_voided" && Object.keys(row).length === 13) ? row : null;
  } finally { closeSync(fd); }
}

/** Local provider boundary. Only a trusted lookup can close the review. No HTTP
 * caller or worker can declare its own payment successful or authorize replay. */
export async function reconcileOperation(sqlite: Database, id: string,
    lookup: (repo: string, operation: string) => Promise<ProviderReceipt | null>, automaticPin?: string): Promise<QueueResult> {
  const pending: QueueResult = { status: 409, body: { code: "reconciliation_required", error: "A matching provider receipt is required." } };
  const approved = (row: Row) => automaticPin === undefined ||
    (process.env.LOKI_QUEUE_AUTO_RECONCILE === "1" && settlementSource()?.pin === automaticPin &&
      (parseJson(row.request) as { settlement_pin?: unknown } | null)?.settlement_pin === automaticPin);
  sqlite.transaction(() => {
    const expired = sqlite.query("select * from queue_items where id = ? and state = 'leased' and lease_expires_at <= ?")
      .get(id, new Date().toISOString()) as Row | null;
    if (expired && isOperation(expired) && approved(expired)) reviewOperation(sqlite, id, expired.lease_expires_at!);
  }).immediate();
  const review = (): Row | null => sqlite.query("select * from queue_items where id = ? and state = 'queued' and held_cause = 'unknown_act'").get(id) as Row | null;
  const r = review();
  if (!r?.repo || !isOperation(r) || !approved(r)) return pending;
  const operation = r.dedupe_key!.slice("provider-op:".length);
  if ((parseJson(r.request) as { provider_operation_id?: unknown } | null)?.provider_operation_id !== operation ||
      r.max_attempts !== 1 || r.attempts !== 1) return pending;
  let found;
  try { found = await lookup(r.repo, operation); } catch { return pending; }
  if (!found || found.operation !== operation || typeof found.receipt !== "string" ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(found.receipt) || redactSecrets(found.receipt) !== found.receipt) return pending;
  return sqlite.transaction((): QueueResult => {
    const current = review();
    if (!current || !approved(current) || current.dedupe_key !== r.dedupe_key || current.repo !== r.repo || current.held_at !== r.held_at ||
        current.request !== r.request || current.attempts !== 1 || current.max_attempts !== 1) return pending;
    const now = new Date().toISOString();
    const request = JSON.parse(current.request);
    let evidence: Settlement | null | undefined;
    if (request.settlement_pin !== undefined || request.provider_payment !== undefined || settlementConfigured() || Object.keys(found).length !== 2) {
      try { evidence = signedSettlement(found, current, request); } catch { return pending; }
      if (!evidence ||
          !hasTable(sqlite, "queue_operation_keys") ||
          !sqlite.query("insert into queue_operation_keys (digest) values (?) on conflict do nothing").run(evidence.reservation).changes) return pending;
    }
    const voided = evidence?.outcome === "permanently_voided";
    if (voided) sqlite.query("insert into queue_operation_keys (digest) values (?) on conflict do nothing").run(sha(current.dedupe_key!));
    const result = { operation, receipt: found.receipt, evidence, ...(voided ? { outcome: "permanently_voided" } : {}) };
    sqlite.query(`update queue_items set state = ?, finished_at = ?, updated_at = ?, result = ?,
      held_reason = null, held_at = null, held_cause = null where id = ?`).run(voided ? "cancelled" : "done", now, now, JSON.stringify(result), id);
    record(sqlite, now, "reconcile", id, voided ? "permanently_voided" : "done",
      { operation, ...(automaticPin ? { automatic: true } : {}), ...(evidence ? { outcome: evidence.outcome, sha256: evidence.sha256 } : {}) });
    return { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
}

/** Owner-enabled, read-only provider lookup. Keep scanning past missing exports.
 * The cursor is disposable. Every decision is made against the durable hold
 * and a fresh signature in reconcileOperation, even after a Hub restart. */
export function paymentReconciler(sqlite: Database, stopped: () => boolean = () => false) {
  let cursor = "", running = false;
  return async (): Promise<void> => {
    if (running || stopped() || process.env.LOKI_QUEUE_AUTO_RECONCILE !== "1") return;
    const source = settlementSource();
    if (!source || !privateReceiptDirectory() || !hasEndings(sqlite) || !hasTable(sqlite, "queue_operation_keys")) return;
    running = true;
    try {
      const batch = sqlite.query(`select id from queue_items where id > ? and kind = 'start' and max_attempts = 1
        and substr(dedupe_key,1,12) = 'provider-op:' and
        ((state = 'queued' and held_cause = 'unknown_act') or (state = 'leased' and lease_expires_at <= ?))
        and json_extract(case when json_valid(request) then request end, '$.settlement_pin') = ?
        order by id limit 1024`).all(cursor, new Date().toISOString(), source.pin) as { id: string }[];
      // One bounded snapshot. Yield between groups so missing receipts do
      // not consume the entire freshness window or stall interactive use.
      for (const [index, { id }] of batch.entries()) {
        if (index && index % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        if (stopped() || process.env.LOKI_QUEUE_AUTO_RECONCILE !== "1" || settlementSource()?.pin !== source.pin) return;
        cursor = id;
        await reconcileOperation(sqlite, id, localReceipt, source.pin);
      }
      if (batch.length < 1024) cursor = "";
    } finally { running = false; }
  };
}

/** Returns expired leases to queued with one more loss, and holds an item at its third (a store from before 13.5.0 counts an attempt and fails it at max_attempts). Called inside the lease transaction only. */
function sweepExpired(sqlite: Database, now: string, except: string | null = null): void {
  const expired = sqlite.query(`select id, kind, attempts, max_attempts, lease_owner, ref, dedupe_key, ${RETAINED_GOAL} as retained_goal
    from queue_items where state = 'leased' and lease_expires_at <= ? and id is not ?`).all(now, except) as
    (Pick<Row, "id" | "kind" | "attempts" | "max_attempts" | "lease_owner" | "ref" | "dedupe_key"> & { retained_goal: number | boolean })[];
  const endings = hasEndings(sqlite);
  for (const e of expired) {
    if (isOperation(e)) { reviewOperation(sqlite, e.id, now); continue; }
    if (e.kind === "goal" || e.retained_goal) { reviewGoal(sqlite, e.id, now, "expire"); continue; }
    // The next run of a GitHub issue reads its open pull request and goes on with it. Nothing else finds what a lost run already sent.
    if (endings && !/^[^#\s]+\/[^#\s]+#\d+$/.test(e.ref) && sentOutside(sqlite, e.id)) {
      sqlite.query(`update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null,
        updated_at = ?, held_reason = ?, held_cause = 'unknown_act', held_at = ? where id = ?`).run(now, LOST_AFTER_SEND, now, e.id);
      record(sqlite, now, "expire", e.id, "held", { owner: e.lease_owner, cause: "unknown_act", reason: LOST_AFTER_SEND });
      continue;
    }
    // a look or an app check ends with its first lost lease (max_attempts 1): it may have been paid already, and a person asks again with one press
    if (endings && e.kind !== "look" && e.kind !== "proof") {
      // an expired lease is a loss, not an attempt: three losses with no new checkpoint in between hold the item for a person
      const losses = ((sqlite.query("select losses n from queue_items where id = ?").get(e.id) as { n: number } | null)?.n ?? 0) + 1, holds = losses >= LOSSES_TO_HOLD, stage = holds ? stageOf(sqlite, e.id) : null;
      const why = `Lost three times with no new checkpoint${stage ? `, at stage ${stage}` : ""}.`;
      sqlite.query(`update queue_items set state = 'queued', losses = ?, lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null, updated_at = ?,
        held_reason = ?, held_cause = ?, held_at = ?, last_error = ? where id = ?`).run(losses, now, holds ? why : null, holds ? "lost_three_times" : null, holds ? now : null,
        clip(`lease held by ${e.lease_owner ?? "?"} expired (loss ${losses})`, 500), e.id);
      record(sqlite, now, "expire", e.id, holds ? "held" : "requeued", { owner: e.lease_owner, losses, attempts: e.attempts, max_attempts: e.max_attempts });
      continue;
    }
    const attempts = e.attempts + 1, give = attempts >= e.max_attempts;
    sqlite.query(`update queue_items set state = ?, attempts = ?, lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, updated_at = ?,
      finished_at = ?, last_error = ? where id = ?`).run(give ? "failed" : "queued", attempts, now, give ? now : null,
      clip(`lease held by ${e.lease_owner ?? "?"} expired (attempt ${attempts} of ${e.max_attempts})`, 500), e.id);
    record(sqlite, now, "expire", e.id, give ? "failed" : "requeued", { owner: e.lease_owner, attempts, max_attempts: e.max_attempts });
  }
  for (const e of expired) dropStopped(sqlite, e.id, now);
}

/** The lease pick's clause (one ? for now): no newer provider-wait hand-back of this item whose not_before is still ahead (queue.release rows, deferred). */
/** F5 (#828): the lease pick's clause (one ? for now). A queued item's lease_expires_at is null, except after a provider-wait hand-back, where it holds the
 *  provider's reset (not_before): no worker leases the item before then. The column is indexed with state (queue_items_lease), so the pick stays cheap. */
const DEFERRED_UNTIL = "(lease_expires_at is null or lease_expires_at <= ?)";
const NOT_STOPPED = "not exists (select 1 from stops s where s.lifted_at is null and (s.kind = 'all' or (s.kind = 'org' and s.target = queue_items.org_id) or (s.kind = 'goal' and substr(queue_items.ref, 1, length(s.target) + 6) = 'part:' || s.target || ':' and (s.org_id is null or s.org_id = queue_items.org_id)) or (s.kind = 'run' and (queue_items.ref = 'run:' || s.target or (queue_items.kind = 'proof' and json_extract(queue_items.request, '$.run') = s.target)) and (s.org_id is null or s.org_id = queue_items.org_id))))";
export type LeaseIn = { goal?: unknown; payment?: unknown; operation_id?: unknown; owner?: unknown; kinds?: unknown; repo?: unknown; lease_seconds?: unknown; /** what this runner can do beyond the kinds it names */ can?: unknown };
/** The stored footprint of one item, or null (no table, no row, a row that cannot be read). */
function footprintRow(sqlite: Database, org: string, id: string): Footprint | null {
  const r = sqlite.query("select files from footprints where org_id = ? and item_id = ?").get(org, id) as { files: string } | null;
  const files = r ? parseJson(r.files) : null;
  return Array.isArray(files) && files.length ? { files: files.map(String) } : null;
}

/** Switch "footprint": keeps the files a queued brief is likely to touch, when this machine has a checkout of its repository. A checkout here belongs to
 *  the organisation that owns the Hub, so only its items are read. A failure prints one line and changes nothing about the enqueue. */
function keepFootprint(sqlite: Database, id: string, repo: string, brief: string): void {
  try {
    if (!hasTable(sqlite, "footprints")) return;
    const item = sqlite.query("select org_id from queue_items where id = ?").get(id) as { org_id: string | null } | null;
    const owner = ownerOrg(dbOf(sqlite)) ?? "", org = item?.org_id || owner;
    if (!item || org !== owner || !switchOn(sqlite, org, "footprint")) return;
    for (const { realpath } of sqlite.query("select realpath from local_repos").all() as { realpath: string }[]) {
      if (githubRepoFromUrl(readOriginUrl(realpath))?.toLowerCase() !== repo.toLowerCase()) continue;
      const fp = footprintOf(brief, realpath);
      if (fp) sqlite.query("insert into footprints (org_id, item_id, repo, files, at) values (?, ?, ?, ?, ?) on conflict (org_id, item_id) do nothing").run(org, id, repo, JSON.stringify(fp.files), new Date().toISOString());
      return;
    }
  } catch (e) {
    console.error(`footprint not kept for ${id}: ${redactSecrets((e as Error).message)}`);
  }
}

/** Switch "footprint": among the queued items of repositories with a leased item, `skip` meets a leased one's files and `free` meets none, so it may be
 *  leased past the per-repository cap. An item without a footprint, or beside a leased one without it, is in neither: today's rule holds for it. */
function sameFiles(sqlite: Database, full: readonly string[], kinds: readonly string[], org: string | undefined, repo: string | null | undefined, now: string): { skip: string[]; free: string[]; waits: { repo: string; behind: string; shared: string[] } | null } {
  const out: { skip: string[]; free: string[]; waits: { repo: string; behind: string; shared: string[] } | null } = { skip: [], free: [], waits: null };
  if (!hasTable(sqlite, "footprints")) return out;
  const leased = sqlite.query("select id, repo, org_id from queue_items where state = 'leased' and repo is not null").all() as { id: string; repo: string; org_id: string | null }[];
  if (!leased.length) return out;
  const owner = ownerOrg(dbOf(sqlite)) ?? "";
  const busy = new Map<string, { id: string; fp: Footprint | null }[]>();
  for (const l of leased) busy.set(l.repo, [...(busy.get(l.repo) ?? []), { id: l.id, fp: footprintRow(sqlite, l.org_id || owner, l.id) }]);
  const queued = sqlite.query(`select id, repo, org_id from queue_items where state = 'queued' and kind in (${kinds.map(() => "?").join(", ")})${hasEndings(sqlite) ? " and held_reason is null" : ""} and ${DEFERRED_UNTIL} order by priority desc, created_at`).all(...kinds, now) as { id: string; repo: string | null; org_id: string | null }[];
  const on = new Map<string, boolean>(); // read once per organisation: on Postgres each read is a round trip, and a queue has thousands of rows
  for (const q of queued) {
    if (q.repo === null || (repo !== undefined && q.repo !== repo) || (org !== undefined && q.org_id !== org)) continue;
    const beside = busy.get(q.repo), mine = q.org_id || owner;
    if (!beside) continue;
    if (!on.has(mine)) on.set(mine, switchOn(sqlite, mine, "footprint"));
    if (!on.get(mine)) continue;
    const fp = footprintRow(sqlite, mine, q.id);
    if (!fp) continue;
    const hit = beside.map((l) => ({ behind: l.id, shared: l.fp ? meets(fp, l.fp) : [] })).find((h) => h.shared.length);
    if (hit) { out.skip.push(q.id); out.waits ??= { repo: q.repo, ...hit }; } else if (full.includes(q.repo) && beside.every((l) => l.fp)) out.free.push(q.id);
  }
  return out;
}

/** The newest app check queued for a run, or null. change_id is the claim it was queued for. */
export function proofItem(sqlite: Database, source: string, run: string): { id: string; change_id: string | null; state: string; result: unknown; last_error: string | null } | null {
  const r = sqlite.query("select id, change_id, state, result, last_error from queue_items where kind = 'proof' and ref = ? order by rowid desc limit 1").get(`proof:${source}/${run}`) as { id: string; change_id: string | null; state: string; result: string | null; last_error: string | null } | null;
  return r ? { ...r, result: parseJson(r.result) } : null;
}

/** Lease the next item: highest priority, then oldest. One immediate transaction: expired leases are swept, the overall and per-repository caps are
 *  counted, and the item is taken, so no two callers can pass a cap together or take one item. `repo` present (a string or null) limits the lease
 *  to that repository's items (null: items with no repository); absent, any repository. Nothing to take is a 200 with item null and the reason. */
// #828: org, when given, limits the pick to that organisation's items (a worker token's; org_id, #991).
/** Apply the same owner-approved placement to the worker pick and its depth.
 * A pinned job never falls back to the ordinary pool after enrollment changes. */
function regionalScope(sqlite: Database, org: string | undefined, now: Date) {
  const actor = currentActor();
  const regions = org ? queueSettings(sqlite, org).regions : undefined;
  const worker = org && actor?.kind === "service" && actor.role === "worker" && actor.orgId === org &&
    regions?.find(p => p.workers.includes(actor.tokenId));
  const pin = "json_extract(case when json_valid(request) then request end, '$.region')";
  const pinOrg = "json_extract(case when json_valid(request) then request end, '$.region_org')";
  const blocked = { sql: "1 = 0", args: [] as string[] };
  if (regions === null || (actor?.kind === "service" && actor.role === "worker" &&
      (!org || org !== actor.orgId || !liveWorker(sqlite, org, actor.tokenId, now)))) return blocked;
  // Match the current project assignment as well as the queue stamp. A changed
  // tenant cannot inherit work pinned in the old tenant, even in the same region.
  const current = `coalesce(queue_items.org_id, '') = coalesce(
    (select min(p.org_id) from project_repos p where lower(p.repo) = queue_items.repo and p.repo like '%/%'),
    (select id from orgs where owner = 1), '')`;
  if (worker) return { sql: `${current} and ${pinOrg} = queue_items.org_id and ${pin} = ? and repo in (${worker.repos.map(() => "?").join(",")})`, args: [worker.region, ...worker.repos] };
  // An owner request spans organisations. Shield even old items lacking a pin.
  const policies = org ? [regions] : (sqlite.query("select distinct target from actions where kind = ? and target <> '*'").all(SETTINGS_KIND) as { target: string }[])
    .map(row => queueSettings(sqlite, row.target).regions);
  if (policies.includes(null)) return blocked;
  const protectedRepos = policies.flatMap(policy => policy?.flatMap(p => p.repos) ?? []);
  const ordinary = protectedRepos.length ? ` and (repo is null or repo not in (${protectedRepos.map(() => "?").join(",")}))` : "";
  return { sql: `${current} and (request is null or (json_valid(request) and ${pin} is null and ${pinOrg} is null))${ordinary}`, args: protectedRepos };
}

const workerBinding = (org: string, id: string): string => "worker:" + sha(org + ":" + id);

type WorkerIdentity = { token_id: string; org: string; region: string };
const identitySlug = /^[a-z0-9][a-z0-9-]{0,39}$/;
function workerIdentity(sqlite: Database, now: Date): WorkerIdentity | null {
  const actor = currentActor(), db = dbOf(sqlite);
  if (actor?.kind !== "service" || actor.role !== "worker" || !actor.scopes.includes("queue:work") ||
      !/^[a-f0-9]{12}$/.test(actor.tokenId) || !identitySlug.test(actor.orgId) ||
      !liveWorker(sqlite, actor.orgId, actor.tokenId, now) || !tokenScopesNow(db, actor.tokenId, now)?.includes("queue:work")) return null;
  const rows = queueSettings(sqlite, actor.orgId).regions?.filter(p => p.workers.includes(actor.tokenId));
  if (rows?.length !== 1 || !rows[0]!.repos.some(repo => tenantOf(db, repo) === actor.orgId &&
      (actor.repos === null || actor.repos.includes(repo)))) return null;
  return { token_id: actor.tokenId, org: actor.orgId, region: rows[0]!.region };
}
const workerIdentityHold = (): QueueResult => ({ status: 409,
  body: { error: "The pinned worker identity or regional enrollment could not be confirmed.", code: "worker_identity_changed" } });

type WorkerPoll = { at: number; org: string | null; revision: number | null; region: string | null; repo: string | null | undefined; kinds: string[]; tries: boolean; split: boolean };
const workerPolls = new WeakMap<Database, Map<string, WorkerPoll>>();

// One replaceable observation per enrolled credential, written only during
// lease polling. Store a selector index and capability flags, never a token,
// name, repository, checkout or list of past polls. A restored copy or new
// database writer needs a fresh poll. Unplaced runners remain process-local.
const POLL_BUCKET = 10_000;
function pollStore(sqlite: Database): string | null {
  if (!hasStartReceipts(sqlite)) return null;
  if (sqlite instanceof PgDatabase) {
    const row = sqlite.query(`select current_database() db, 'queue_operation_keys'::regclass::oid::text rel,
      extract(epoch from pg_postmaster_start_time())::text started`).get();
    return row ? sha(JSON.stringify(row)) : null;
  }
  if (sqlite.filename === ":memory:") return "memory";
  try {
    const file = statSync(sqlite.filename, { bigint: true });
    return file.isFile() ? sha([file.dev, file.ino, file.birthtimeNs].join(":")) : null;
  } catch { return null; }
}
function pollText(store: string, key: string, region: WorkerRegion, revision: number, poll: WorkerPoll) {
  // Round down so repeated identical polls do not write on every request.
  const at = Math.floor(poll.at / POLL_BUCKET) * POLL_BUCKET;
  const selector = poll.repo === undefined ? -1 : poll.repo === null ? -2 : region.repos.indexOf(poll.repo);
  const values = [at, selector === -1 && poll.repo !== undefined ? -2 : selector, poll.kinds, poll.tries, poll.split];
  return JSON.stringify([...values, sha(JSON.stringify([store, key, region, revision, values]))]);
}
function storePoll(sqlite: Database, key: string, region: WorkerRegion, revision: number, poll: WorkerPoll) {
  const store = pollStore(sqlite);
  if (!store) return;
  sqlite.query(`insert into queue_operation_keys (digest,start_receipt) values (?,?)
    on conflict (digest) do update set start_receipt=excluded.start_receipt
    where queue_operation_keys.start_receipt is null or queue_operation_keys.start_receipt <> excluded.start_receipt`)
    .run(key, pollText(store, key, region, revision, poll));
}

const authorizedWorkerIds = (sqlite: Database, org: string, region: WorkerRegion, now: Date): string[] =>
  region.workers.filter(id => liveWorker(sqlite, org, id, now) && tokenScopesNow(dbOf(sqlite), id, now)?.includes("queue:work"));
/** Whether each worker holds a lease that has not run out. An enrolled worker does one item at a time, so a holder has no free slot. */
function workersBusy(sqlite: Database, org: string, ids: string[], now: Date): boolean[] {
  if (!hasColumn(sqlite, "queue_items", "lease_actor")) return ids.map(() => false);
  const held = sqlite.query("select 1 from queue_items where state = 'leased' and lease_actor = ? and lease_expires_at > ?");
  return ids.map(id => !!held.get(workerBinding(org, id), now.toISOString()));
}

function regionalWorkers(sqlite: Database, org: string, region: WorkerRegion, revision: number, now: Date): (WorkerPoll | null)[] {
  const keys = authorizedWorkerIds(sqlite, org, region, now).map(id => regionalPollKey(org, id));
  const store = keys.length ? pollStore(sqlite) : null;
  if (!store) return keys.map(() => null);
  const rows = sqlite.query(`select digest,start_receipt from queue_operation_keys
    where digest in (select value from json_each(?)) and length(start_receipt) <= 512`)
    .all(JSON.stringify(keys)) as { digest: string; start_receipt: string }[];
  const observations = new Map(rows.map(r => [r.digest, r.start_receipt]));
  return keys.map((key): WorkerPoll | null => {
    const text = observations.get(key), data = parseJson(text ?? null);
    if (!Array.isArray(data) || data.length !== 6) return null;
    const [at, selector, kinds, tries, split] = data;
    if (!Number.isSafeInteger(at) || at > now.getTime() || now.getTime() - at > LIVE_MS ||
        !Number.isInteger(selector) || selector < -2 || selector >= region.repos.length ||
        !Array.isArray(kinds) || !kinds.length || !kinds.every(k => KINDS.includes(k)) ||
        typeof tries !== "boolean" || typeof split !== "boolean") return null;
    const repo = selector === -1 ? undefined : selector === -2 ? null : region.repos[selector];
    const poll = { at, org, revision, region: region.region, repo, kinds, tries, split };
    return text === pollText(store, key, region, revision, poll) ? poll : null;
  });
}

/** An ordinary poll cannot stand in for a protected repository even when it requested every repo. */
export function runnerTakesProof(sqlite: Database, org: string | null, repo: string, now: Date = new Date(), env: Record<string, string | undefined> = process.env): boolean {
  const polls = workerPolls.get(sqlite), db = dbOf(sqlite), name = normRepo(repo);
  if (tenantOf(db, name) !== org) return false;
  const policy = org ? settingsRow(sqlite, org) : null;
  const regions = policy && org ? settingsOf(policy, org).regions : undefined;
  if (regions === null) return false;
  const quietMs = int(env.LOKI_HUB_RUNNER_QUIET_MIN, 10, 1, 10_080) * 60_000;
  const matches = (p: WorkerPoll | null) => p !== null && p.at <= now.getTime() && now.getTime() - p.at <= quietMs &&
    p.kinds.includes("proof") && (p.repo === undefined || p.repo === name);
  const region = regions?.find(p => p.repos.includes(name));
  if (region && policy && org) return regionalWorkers(sqlite, org, region, policy.id, now).some(matches);
  if (!polls) return false;
  for (const [id, poll] of polls) {
    if (poll.region !== null || !matches(poll)) continue;
    if (poll.org === null) return true;
    if (org && poll.org === org && poll.revision === (policy?.id ?? null) && liveWorker(sqlite, org, id, now) &&
        tokenScopesNow(db, id, now)?.includes("queue:work")) return true;
  }
  return false;
}

/** Current queue credentials, recent authenticated polls and live leases. free_slots counts idle workers: each recently asked for build work here and
 *  holds nothing. A provider usage limit is not checked, so an idle worker may still wait before it takes work. It is null (unknown) when none is known
 *  idle and some worker has neither a lease nor a recent poll. */
export function regionalCapacity(sqlite: Database, org: string, repos: string[], now: Date) {
  const policy = settingsRow(sqlite, org);
  if (!policy) return [];
  const regions = settingsOf(policy, org).regions;
  if (regions === null) return null;
  const db = dbOf(sqlite);
  return (regions ?? []).flatMap(region => {
    const assigned = region.repos.filter(repo => repos.includes(repo) && tenantOf(db, repo) === org);
    if (!assigned.length) return [];
    const workers = regionalWorkers(sqlite, org, region, policy.id, now);
    const covers = (poll: WorkerPoll | null): poll is WorkerPoll => !!poll && (poll.repo === undefined || (poll.repo !== null && assigned.includes(poll.repo)));
    const polling = workers.filter(covers).length;
    const busy = workersBusy(sqlite, org, authorizedWorkerIds(sqlite, org, region, now), now);
    const ready = workers.filter((poll, i) => !busy[i] && covers(poll) && poll.kinds.includes("start")).length;
    const unknown = !workers.length || workers.some((poll, i) => !busy[i] && !poll);
    return [{ region: region.region, repos: assigned.length, authorized: workers.length, recently_polling: polling, free_slots: ready > 0 || !unknown ? ready : null }];
  });
}

function workerWait(sqlite: Database, row: Row, now: Date): string | null {
  if (row.state !== "queued" || row.held_reason || !row.org_id || !row.repo) return null;
  const req = parseJson(row.request) as { region?: unknown; region_org?: unknown } | null;
  const policy = settingsRow(sqlite, row.org_id);
  const regions = settingsOf(policy, row.org_id).regions;
  const region = regions?.find(p => p.repos.includes(row.repo!));
  if (regions === null) return "The worker placement policy could not be read.";
  if (!region && req?.region == null && req?.region_org == null) return null;
  if (!policy || !region || req?.region !== region.region || req?.region_org !== row.org_id || tenantOf(dbOf(sqlite), row.repo) !== row.org_id)
    return "This item's placement no longer matches its repository and organisation. Review its regional assignment.";
  const label = region.region;
  if (queueSettings(sqlite).halted) return "Queue dispatch is halted.";
  if (hasTable(sqlite, "stops") && !sqlite.query(`select 1 from queue_items where id = ? and ${NOT_STOPPED}`).get(row.id))
    return "Queue dispatch is stopped for this work.";
  const workers = regionalWorkers(sqlite, row.org_id, region, policy.id, now);
  if (!workers.length) return `No workers are currently authorized in ${label}.`;
  if (workersBusy(sqlite, row.org_id, authorizedWorkerIds(sqlite, row.org_id, region, now), now).every(Boolean))
    return `Every authorized worker in ${label} is working on something else. Free workers take waiting work in priority order, oldest first.`;
  const fresh = workers.filter((poll): poll is WorkerPoll => poll !== null);
  if (!fresh.length) return `The Hub store has no recent poll from an authorized worker in ${label} under the current settings. Available capacity is unknown.`;
  if (row.dedupe_key?.startsWith("provider-op:")) return `Workers have polled in ${label}. Provider-operation capacity is unknown.`;
  const match = fresh.some(poll => (poll.repo === undefined || poll.repo === row.repo) && poll.kinds.includes(row.kind) &&
    (poll.tries || !row.request?.includes('"tries":')) && (poll.split || !row.request?.includes('"split":')));
  return match ? `Matching workers have polled in ${label}. Dispatch still depends on queue limits and policy.`
    : `Recent workers in ${label} did not request this repository and work type with the required capabilities.`;
}

// An operation ID is scoped to its caller. Keep receipts in the same transaction as the change.
function receiptKey(operation: unknown): string | null {
  if (typeof operation !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(operation)) return null;
  const actor = currentActor();
  const caller = actor?.kind === "service" ? workerBinding(actor.orgId, actor.tokenId) : actorLabel();
  return sha(JSON.stringify([caller, operation]));
}

const goalOperationId = (phase: "lease" | "finish", repo: string, item: string) =>
  sha(JSON.stringify(["loki.local-goal/1", phase, repo, item]));

function goalReceiptKey(row: Row, phase: "lease" | "finish") {
  if (!row.repo || !row.lease_actor) return null;
  return sha(JSON.stringify([row.lease_actor, goalOperationId(phase, row.repo, row.id)]));
}

/** Old or incomplete lease acknowledgements are never assigned to a different checkout. */
type GoalCheckoutPin = { checkout_sha256: string; checkout_identity_sha256: string };
const intakeCheckoutPin = (org: string, repo: string, invocation: string, pin: GoalCheckoutPin) =>
  sha(JSON.stringify(["loki.goal.intake-checkout/1", org, repo, invocation, pin.checkout_sha256, pin.checkout_identity_sha256]));

// Older, already-issued leases still carry their own checkout proof. A new
// lease must never turn today's checkout into the missing original consent.
function admittedCheckout(row: Row, checkout: GoalCheckoutPin, issued = false) {
  const request = parseJson(row.request) as { local_goal?: LocalGoalIntake } | null;
  const intake = request?.local_goal;
  if (!intake || !row.org_id || !row.repo) return false;
  if (issued && intake.checkout_binding_sha256 === undefined) return true;
  return typeof intake.invocation === "string" &&
    intake.checkout_binding_sha256 === intakeCheckoutPin(row.org_id, row.repo, intake.invocation, checkout);
}

const goalCheckoutKey = (leaseReceipt: string) => sha(JSON.stringify(["loki.goal.lease.checkout/1", leaseReceipt]));
function goalLeaseReceipt(sqlite: Database, row: Row, checkout: string, physical?: string) {
  if (row.kind !== "goal" || row.lease_epoch !== 1 || !row.org_id || !row.lease_owner || !row.leased_at) return;
  const key = goalReceiptKey(row, "lease");
  if (!key) return;
  const [issued, duplicate] = sqlite.query(`select id,org_id,actor,ts,result,detail from actions
    where target=? and kind='queue.lease_receipt' limit 2`).all(key) as {
    id: number; org_id: string; actor: string; ts: string; result: string; detail: string | null;
  }[];
  if (!issued?.detail || duplicate || issued.org_id !== row.org_id || issued.actor !== `service:${row.lease_owner}@${row.org_id}` ||
      issued.result !== "leased" || issued.ts !== row.leased_at ||
      issued.detail !== JSON.stringify({ item_id: row.id, lease_epoch: row.lease_epoch })) return;
  const saved = sqlite.query("select start_receipt from queue_operation_keys where digest=?")
    .get(goalCheckoutKey(key)) as { start_receipt: string | null } | null;
  if (!saved?.start_receipt) return;
  const parsed = parseOnce(saved.start_receipt, "goal lease checkout") as (GoalCheckoutPin & { request_sha256?: string }) | null;
  const identity = parsed?.checkout_identity_sha256;
  const grant = savedRoster(sqlite, row.id);
  if (grant === null) return;
  if (typeof identity !== "string" || !/^[a-f0-9]{64}$/.test(identity) || (physical !== undefined && identity !== physical) ||
      !admittedCheckout(row, { checkout_sha256: checkout, checkout_identity_sha256: identity }, parsed?.request_sha256 === undefined) ||
      saved.start_receipt !== JSON.stringify({ lease_receipt: key, item_id: row.id, lease_epoch: row.lease_epoch, checkout_sha256: checkout,
        checkout_identity_sha256: identity, ...(grant ? { workspace_checkout_sha256: grant.workspace_checkout_sha256 } : {}),
        ...((parseJson(row.request) as { local_goal?: LocalGoalIntake } | null)?.local_goal?.checkout_binding_sha256 !== undefined
          ? { request_sha256: sha(row.request) } : {}) })) return;
  return { ...issued, identity };
}

function localWorkerName(sqlite: Database, org: string | undefined, now: Date) {
  const actor = currentActor();
  if (!org || actor?.kind !== "service" || actor.role !== "worker" || actor.orgId !== org ||
      !actor.scopes.includes("queue:work") || !tokenScopesNow(dbOf(sqlite), actor.tokenId, now)?.includes("queue:work")) return;
  const identity = sqlite.query("select name from api_tokens where org_id=? and id=? and role='worker' and user_id is null")
    .get(org, actor.tokenId) as { name: string } | null;
  if (identity?.name && actor.label === `service:${identity.name}@${org}`) return identity.name;
  return;
}

// Both status and lease use the same exclusion. A previous drive must never
// become eligible merely because a queue row was returned to its first state.
function untouchedLocalGoal(sqlite: Database, row: Row) {
  if (row.state !== "queued" || row.lease_epoch !== 0 || row.lease_owner || row.lease_actor || row.leased_at ||
      row.lease_token_sha256 || row.lease_expires_at || row.finished_at || row.result !== null || row.last_error ||
      row.held_reason || row.held_cause || row.held_at || row.losses || row.not_now_since || !row.repo) return false;
  const lease = receiptKey(goalOperationId("lease", row.repo, row.id));
  const finish = receiptKey(goalOperationId("finish", row.repo, row.id));
  return !!lease && !!finish && !sqlite.query(`select 1 from actions where
    (target=? and (kind like 'goal.%' or (kind like 'queue.%' and kind <> 'queue.enqueue'))) or
    (target=? and kind='queue.lease_receipt') or (target=? and kind='queue.finish_receipt') limit 1`)
    .get(row.id, lease, finish);
}

const pairedLease = new AsyncLocalStorage<{ sqlite: Database; scope: OfflineGoalIntake; workerTokenId: string; operationId: string; active: boolean }>();

/** The synthetic paired intake nominates its original local worker. Public polling cannot select it. */
export async function withOfflinePairedLease<T>(sqlite: Database, scope: OfflineGoalIntake, workerTokenId: string,
    operationId: string, send: () => Promise<T>): Promise<T> {
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || sqlite instanceof PgDatabase || pairedLease.getStore())
    throw new Error("A separate local rehearsal is required.");
  const permit = { sqlite, scope: { ...scope }, workerTokenId, operationId, active: true };
  try { return await pairedLease.run(permit, send); }
  finally { permit.active = false; }
}

export function lease(sqlite: Database, b: LeaseIn, o: { now?: Date; limits?: QueueLimits; org?: string; localCheckout?: string; workerPin?: WorkerIdentity } = {}): QueueResult {
  const receipt = receiptKey(b.operation_id);
  if (b.operation_id !== undefined && (!receipt || !hasLeaseEpoch(sqlite))) return bad("Expected an operation ID and lease epochs.");
  const lim = o.limits ?? queueLimits();
  if (typeof b.owner !== "string" || b.owner.trim() === "" || b.owner.length > 200) return bad("owner must be a non-empty string of at most 200 characters");
  // A distinct selector also makes older Hubs refuse instead of leasing an unrelated start.
  const paymentOnly = Array.isArray(b.kinds) && b.kinds.length === 1 && b.kinds[0] === "payment";
  const goalOnly = Array.isArray(b.kinds) && b.kinds.length === 1 && b.kinds[0] === "goal";
  const goal = b.goal as { item: string } | undefined;
  if (goalOnly !== (goal !== undefined) || (goalOnly && (!goal || !receipt || b.lease_seconds !== 120 ||
      Object.keys(goal).length !== 1 || typeof goal.item !== "string" || !/^q-[0-9a-f-]{36}$/.test(goal.item) ||
      Object.keys(b).some(k => !["owner","kinds","goal","repo","operation_id","lease_seconds"].includes(k)))))
    return bad("Expected one local goal item, repository, operation ID and 120-second lease.");
  if (goalOnly && (!o.localCheckout || !o.org || process.env.LOKI_HUB_GOALS !== "1"))
    return { status: 403, body: { error: "Local goal workers must use the enabled loopback Hub." } };
  const payment = b.payment as (Payment & { item: string; operation: string; pin: string }) | undefined;
  if (paymentOnly !== (payment !== undefined) || (paymentOnly && (!payment || !hasLeaseEpoch(sqlite) ||
      typeof payment.item !== "string" || !/^q-[0-9a-f-]{36}$/.test(payment.item) ||
      typeof payment.operation !== "string" || !/^[a-z0-9][a-z0-9_-]{0,95}$/.test(payment.operation) ||
      !validPayment({ amount_minor: payment.amount_minor, currency: payment.currency }) ||
      typeof payment.pin !== "string" || payment.pin !== settlementSource()?.pin)))
    return bad("Expected a single payment matching the configured settlement source.");
  // "idle" beside the kinds: this worker has nothing to take and only says it is ready. A Hub that does not know the word refuses the list and leases nothing.
  const idle = Array.isArray(b.kinds) && b.kinds.length > 1 && b.kinds.includes("idle") && b.operation_id === undefined;
  const asked = idle ? (b.kinds as unknown[]).filter((k) => k !== "idle") : b.kinds;
  const kinds = goalOnly ? ["goal"] : paymentOnly ? ["start"] : asked === undefined ? [...DEFAULT_LEASE_KINDS] : Array.isArray(asked) && asked.length > 0 && asked.every((k) => (KINDS as readonly string[]).includes(k as string)) ? (asked as string[]) : null;
  if (!kinds) return bad(`kinds must be a non-empty list of ${KINDS.join(", ")}`);
  const hasRepo = Object.prototype.hasOwnProperty.call(b, "repo");
  const repo = !hasRepo || b.repo === null ? null : typeof b.repo === "string" && REPO_RE.test(b.repo) ? normRepo(b.repo) : undefined;
  if (repo === undefined || ((paymentOnly || goalOnly) && !repo)) return bad("repo must be owner/repo or null");
  if (goal && (!repo || b.operation_id !== goalOperationId("lease", repo, goal.item)))
    return bad("Expected the original lease operation for this goal.");
  let checkout: GoalCheckoutPin | null = null;
  if (goalOnly) {
    if (!hasStartReceipts(sqlite)) return { status: 409, body: { error: "The Hub cannot retain an exact goal checkout.", code: "goal_unavailable" } };
    checkout = goalCheckoutPin(o.localCheckout!, repo!);
    if (!checkout) return { status: 403, body: { error: "Local goal worker unavailable.", code: "goal_unavailable" } };
  }
  const secs = b.lease_seconds === undefined ? 300 : Number.isInteger(b.lease_seconds) && (b.lease_seconds as number) >= 1 && (b.lease_seconds as number) <= 3600 ? (b.lease_seconds as number) : NaN;
  if (Number.isNaN(secs)) return bad("lease_seconds must be an integer from 1 to 3600");
  let owner = b.owner.trim();
  let out: QueueResult = { status: 200, body: { item: null, reason: "empty" } };
  sqlite.transaction(() => {
    // Re-read the clock after acquiring the store lock, including on Postgres.
    const t = o.now ?? new Date(), now = t.toISOString();
    if (o.workerPin) {
      const found = workerIdentity(sqlite, t);
      if (!found || found.token_id !== o.workerPin.token_id || found.org !== o.workerPin.org || found.region !== o.workerPin.region) {
        out = workerIdentityHold(); return;
      }
    }
    if (offboarded(sqlite, null)) { out = { status: 403, body: { error: "user deactivated" } }; return; }
    if (receipt && sqlite.query("select 1 from actions where kind = 'queue.lease_receipt' and target = ?").get(receipt)) {
      out = { status: 409, body: { code: "lease_ack_lost", error: "Already leased. Check the previous assignment before polling again." } };
      return;
    }
    const actor = currentActor();
    const paired = pairedLease.getStore(), scoped = paired?.scope;
    if (paired && (!paired.active || !scoped || paired.sqlite !== sqlite || process.env.LOKI_ENTERPRISE_SIMULATION !== "1" ||
        o.org !== scoped.org || repo !== scoped.repo || actor?.kind !== "service" || actor.tokenId !== paired.workerTokenId ||
        localWorkerName(sqlite, o.org, t) !== owner || b.operation_id !== paired.operationId || !receipt ||
        !Array.isArray(b.kinds) || b.kinds.length !== 1 || b.kinds[0] !== "start" || paymentOnly || goalOnly ||
        !scoped.receiver_sha256 || !offlineGoalAdmissionCurrent(sqlite, scoped) ||
        !acceptedStartFor(sqlite, scoped.org, scoped.requester, scoped.invocation, scoped.item) ||
        tenantOf(dbOf(sqlite), scoped.repo) !== scoped.org || startRight(dbOf(sqlite), scoped.org, scoped.requester, [scoped.repo]) !== "ok" ||
        !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(scoped.org, scoped.project, scoped.repo))) {
      out = { status: 409, body: { error: "The original paired work or worker is unavailable.", code: "goal_assignment_unavailable" } };
      return;
    }
    if (goalOnly) {
      const worker = localWorkerName(sqlite, o.org, t);
      if (!worker) {
        out = { status: 403, body: { error: "A current scoped worker is required." } };
        return;
      }
      owner = worker;
    }
    if (!goalOnly && !paymentOnly && !paired) {
      const worker = actor?.kind === "service" && actor.role === "worker" && actor.orgId === o.org &&
        actor.scopes.includes("queue:work") && liveWorker(sqlite, actor.orgId, actor.tokenId, t) ? actor : null;
      const ordinaryOwner = (!actor || actor.kind === "owner") && !o.org && kinds.includes("proof") && !(hasRepo && repo === null);
      if (worker || ordinaryOwner) {
        const policy = worker ? settingsRow(sqlite, worker.orgId) : null;
        const region = worker && policy ? settingsOf(policy, worker.orgId).regions?.find(p => p.workers.includes(worker.tokenId)) : null;
        const poll = { at: t.getTime(), org: worker?.orgId ?? null, revision: policy?.id ?? null, region: region?.region ?? null,
          repo: hasRepo ? repo : undefined, kinds: [...new Set(kinds)],
          tries: Array.isArray(b.can) && b.can.includes("tries"), split: Array.isArray(b.can) && b.can.includes("split") };
        if (region && worker && policy) {
          if (tokenScopesNow(dbOf(sqlite), worker.tokenId, t)?.includes("queue:work"))
            storePoll(sqlite, regionalPollKey(worker.orgId, worker.tokenId), region, policy.id, poll);
        } else {
          const key = worker?.tokenId ?? `owner:${repo ?? "*"}`;
          let polls = workerPolls.get(sqlite);
          if (!polls) { polls = new Map(); workerPolls.set(sqlite, polls); }
          polls.delete(key);
          if (polls.size >= 10_000) polls.delete(polls.keys().next().value!);
          polls.set(key, poll);
        }
      }
    }
    if (idle) { out = { status: 200, body: { item: null, reason: "idle" } }; return; }
    sweepExpired(sqlite, now);
    // F4 (#828): while the owner has halted the Hub nothing is leased; a worker gets this answer and keeps polling, and enqueue still works
    const halt = queueSettings(sqlite, "*");
    if (halt.halted) { out = { status: 200, body: { item: null, reason: "halted", ...(halt.reason ? { halt_reason: halt.reason } : {}) } }; return; }
    // B2: top every running campaign up to its concurrency before the pick (a savepoint of its own; a failure changes nothing here)
    campaignTick(sqlite, now, null, lim);
    const active = (sqlite.query("select count(*) n from queue_items where state = 'leased'").get() as { n: number }).n;
    if (active >= lim.maxActive) { out = { status: 200, body: { item: null, reason: "limit_total", active, max_active: lim.maxActive } }; return; }
    const full = (sqlite.query("select repo from queue_items where state = 'leased' and repo is not null group by repo having count(*) >= ?").all(lim.maxActivePerRepo) as { repo: string }[]).map((r) => r.repo);
    const waitsFor = reachedRepos(sqlite, t), capped = [...waitsFor.keys()]; // #862: work of a project that has spent its month, or is pinned elsewhere, waits
    if (hasRepo && repo !== null && waitsFor.has(repo)) { out = { status: 200, body: { item: null, reason: waitsFor.get(repo), repo } }; return; }
    const files = sameFiles(sqlite, full, kinds, o.org, hasRepo ? repo : undefined, now);
    const waitsBody = files.waits ? { item: null, reason: "waits_same_files", ...files.waits } : null;
    if (hasRepo && repo !== null && full.includes(repo) && !files.free.length) { out = { status: 200, body: waitsBody ?? { item: null, reason: "limit_repo", repo, max_active_per_repo: lim.maxActivePerRepo } }; return; }
    const marks = (l: readonly string[]): string => l.map(() => "?").join(", ");
    const orFree = files.free.length ? ` or id in (${marks(files.free)})` : "";
    // a held item gave its place to the others of its campaign: let go again it waits for one, so no more of a campaign run at once than it was given
    const wide = hasTable(sqlite, "campaign_items") ? (sqlite.query("select ci.campaign_id id from campaign_items ci join campaigns c on c.id = ci.campaign_id join queue_items q on q.id = ci.queue_item_id where ci.state = 'queued' and q.state = 'leased' group by ci.campaign_id, c.concurrency having count(*) >= c.concurrency").all() as { id: string }[]).map((r) => r.id) : [];
    const notWide = wide.length ? `not exists (select 1 from campaign_items ci where ci.queue_item_id = queue_items.id and ci.campaign_id in (${wide.map(() => "?").join(", ")}))` : "";
    const notCapped = capped.length ? ` and (repo is null or repo not in (${capped.map(() => "?").join(", ")}))` : "";
    const kindIn = kinds.map(() => "?").join(", "), fullIn = full.map(() => "?").join(", ");
    // A signed payment cannot go to a legacy worker or to a Hub restarted
    // without its original account and key. Leave unrelated work eligible.
    const capabilities = Array.isArray(b.can) ? b.can : [];
    const pin = settlementConfigured() && privateReceiptDirectory() ? settlementSource()?.pin : undefined;
    const legacy = "(json_extract(request, '$.settlement_pin') is null and json_extract(request, '$.provider_payment') is null)";
    const eligible = !capabilities.includes("provider_operation") ? "false" : !settlementConfigured() ? legacy :
      pin && capabilities.includes("provider_payment_v1") ? `json_extract(request, '$.settlement_pin') = '${pin}'` : "false";
    const where = [`state = 'queued'`, `kind in (${kindIn})`, ...(hasRepo ? [repo === null ? "repo is null" : "repo = ?"] : []), ...(full.length && (!hasRepo || files.free.length) ? [`(repo is null or repo not in (${fullIn})${orFree})`] : []),
      ...(files.skip.length ? [`id not in (${marks(files.skip)})`] : []),
      ...(notCapped ? [notCapped.replace(" and ", "")] : []),
      ...(notWide ? [notWide] : []),
      ...(o.org !== undefined ? ["org_id = ?"] : []),
      ...(hasTable(sqlite, "stops") ? [NOT_STOPPED] : []), // a stopped scope hands out nothing, also what is queued after the stop
      ...(hasEndings(sqlite) ? ["held_reason is null"] : []), // a held item waits for a person and is never leased
      // an item handed back after its campaign was stopped or paused does not run again while the campaign is (a stopped one's is cancelled, dropStopped)
      ...(hasTable(sqlite, "campaign_items") ? ["not exists (select 1 from campaign_items ci join campaigns c on c.id = ci.campaign_id where ci.queue_item_id = queue_items.id and ci.state = 'queued' and c.state in ('stopped', 'paused'))"] : []),
      ...(scoped ? ["id = ? and ref = ? and trace_id = ? and attempts = 0 and lease_epoch = 0 and lease_owner is null and lease_actor is null and leased_at is null and lease_token_sha256 is null and lease_expires_at is null and held_cause is null and result is null and finished_at is null and last_error is null",
        "not exists (select 1 from actions where org_id=queue_items.org_id and target=queue_items.id and (kind in ('queue.lease','queue.hold','queue.complete') or (kind like 'goal.%' and kind not in ('goal.paired_reserved','goal.receiver_scope'))))"] :
        [`not ${RETAINED_GOAL}`]),
      ...(Array.isArray(b.can) && b.can.includes("tries") ? [] : [`(request is null or request not like '%"tries":%')`]), // an older runner would run it once
      ...(Array.isArray(b.can) && b.can.includes("split") ? [] : [`(request is null or request not like '%"split":%')`]), // an older runner would build it as one run
      `(dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:' or case when json_valid(request) then ${eligible} else false end)`,
      DEFERRED_UNTIL]; // F5 (#828): an item handed back for a provider wait is not leased before its not_before
    const placement = regionalScope(sqlite, o.org, t);
    where.push(placement.sql);
    const args: string[] = [...kinds, ...(hasRepo && repo !== null ? [repo] : []), ...(full.length && (!hasRepo || files.free.length) ? [...full, ...files.free] : []), ...files.skip, ...capped, ...wide, ...(o.org !== undefined ? [o.org] : []),
      ...(scoped ? [scoped.item, scoped.change, scoped.trace_id] : []), now, ...placement.args];
    // One local lease owns all its explicitly reviewed checkouts. Even an
    // ordinary single-repository worker must respect a held writer's fence.
    const reserved = reservedWriters(sqlite, o.org);
    if (!reserved) { out = { status: 409, body: { error: "Review the incomplete workspace reservation.", code: "workspace_unconfirmed" } }; return; }
    if (reserved.length) {
      where.push(`(repo is null or repo not in (${marks(reserved)}))`);
      args.push(...reserved);
    }
    if (payment) {
      where.push("id = ? and dedupe_key = ? and attempts = 0 and max_attempts = 1 and lease_epoch = 0");
      args.push(payment.item, `provider-op:${payment.operation}`);
    }
    if (goal) {
      where.push("id = ? and attempts = 0 and max_attempts = 1 and lease_epoch = 0");
      args.push(goal.item);
    }
    const pinned = [...heldByRegion(sqlite).keys()]; // region pin: nothing of these organisations is leased, with a repository or without
    const notPinned = pinned.length ? `(org_id is null or org_id not in (${marks(pinned)}))` : "";
    if (notPinned) {
      where.push(notPinned);
      args.push(...pinned);
    }
    // An unavailable repair must not block unrelated work behind it. Only look up a delivery for a repair.
    const order = `from queue_items where ${where.join(" and ")} order by priority desc, created_at, rowid`;
    let pick = sqlite.query(`select * ${order} limit 1`).get(...args) as Row | null;
    const intake = pick && goal ? localItemPin(sqlite, pick) : undefined;
    const writers = intake?.writers ?? intake?.receiver;
    if (pick && goal && (!intake || !dependencyReady(sqlite, intake) || !checkout || !admittedCheckout(pick, checkout) || !untouchedLocalGoal(sqlite, pick))) {
      out = { status: 409, body: { error: "The original goal request or access changed.", code: "goal_stale" } };
      return;
    }
    if (pick && payment) {
      const req = parseJson(pick.request) as Record<string, unknown> | null;
      if (req?.provider_operation_id !== payment.operation || req.settlement_pin !== payment.pin ||
          !validPayment(req.provider_payment) || req.provider_payment.amount_minor !== payment.amount_minor ||
          req.provider_payment.currency !== payment.currency) {
        out = bad("The payment does not match this item.");
        return;
      }
    }
    // Refused work is held and passed over, so it never blocks what waits behind it.
    if (pick && !goal && !scoped) {
      let review: ReturnType<typeof repairLeaseReview> | undefined;
      let remaining: { id: string }[] | undefined;
      while (pick) {
        const request = parseJson(pick.request) as { via?: unknown; by?: unknown } | null;
        let why: string | null = askWithdrawn(sqlite, pick);
        if (!why && pick.kind === "start" && typeof request?.via === "string" && request.via.startsWith("repair:")) {
          try { why = (review ??= repairLeaseReview(dbOf(sqlite)))(pick, request.via.slice("repair:".length), request.by); }
          catch { why = "The repair approval could not be checked."; }
        }
        if (!why) break;
        // Materialize only identifiers and only after a refusal. Preserve the original queue order.
        remaining ??= (sqlite.query(`select id ${order}`).all(...args) as { id: string }[]).slice(1).reverse();
        if (why !== "wait" && hasEndings(sqlite)) {
          sqlite.query("update queue_items set held_reason = ?, held_at = ?, held_cause = 'access_refused', updated_at = ? where id = ? and state = 'queued' and coalesce(held_cause, '') <> 'unknown_act'")
            .run(why, now, now, pick.id);
          record(sqlite, now, "hold", pick.id, "held", { cause: "access_refused", reason: why });
        }
        const next = remaining.pop();
        pick = next ? sqlite.query("select * from queue_items where id = ? and state = 'queued'").get(next.id) as Row | null : null;
      }
    }
    if (!pick) {
      const waiting = full.length > 0 && !!sqlite.query(`select 1 from queue_items where state = 'queued' and kind in (${kindIn})${hasRepo ? (repo === null ? " and repo is null" : " and repo = ?") : ""}${notCapped}${notPinned ? ` and ${notPinned}` : ""}${hasEndings(sqlite) ? " and held_reason is null" : ""} limit 1`).get(...kinds, ...(hasRepo && repo !== null ? [repo] : []), ...capped, ...pinned);
      const elsewhere = pinned.length > 0 && !!sqlite.query(`select 1 from queue_items where state = 'queued' and kind in (${kindIn})${hasRepo ? (repo === null ? " and repo is null" : " and repo = ?") : ""}${o.org !== undefined ? " and org_id = ?" : ""} and org_id in (${marks(pinned)}) limit 1`)
        .get(...kinds, ...(hasRepo && repo !== null ? [repo] : []), ...(o.org !== undefined ? [o.org] : []), ...pinned);
      const behind = notWide !== "" && !!sqlite.query(`select 1 from queue_items where state = 'queued'${hasEndings(sqlite) ? " and held_reason is null" : ""} and ${notWide.replace("not exists", "exists")} limit 1`).get(...wide);
      out = { status: 200, body: waitsBody ?? { item: null, reason: waiting ? "limit_repo" : [...waitsFor.values()].includes("spend_cap") ? "spend_cap" : elsewhere ? "region_pin" : behind ? "limit_campaign" : "empty" } };
      return;
    }
    const token = randomBytes(24).toString("base64url"), expires = new Date(t.getTime() + secs * 1000).toISOString();
    const hasActor = hasColumn(sqlite, "queue_items", "lease_actor");
    if (actor && actor.kind !== "owner" && (pick.org_id !== actor.orgId ||
        (actor.repos !== null && !actor.repos.includes(pick.repo ?? "")) || ((actor.kind === "user" || actor.role === "worker") && !hasActor))) {
      out = { status: 403, body: { error: "Cannot bind this lease to the authenticated user." } };
      return;
    }
    const regional = (parseJson(pick.request) as { region?: string } | null)?.region;
    if (regional && (!hasActor || actor?.kind !== "service" || tenantOf(dbOf(sqlite), pick.repo) !== actor.orgId)) {
      out = { status: 403, body: { error: "Regional worker required." } };
      return;
    }
    const binding = actor?.kind === "service" && actor.role === "worker" ? workerBinding(actor.orgId, actor.tokenId) : actorLabel();
    if (goal && checkout) {
      const current = goalCheckoutPin(o.localCheckout!, repo!);
      if (writers && (!intake || !writerBudget(sqlite, writers.members, intake.requester, t) ||
          writers.members.some(m => capped.includes(m.repo) || reserved.includes(m.repo) ||
          sqlite.query("select 1 from queue_items where state='leased' and repo=? limit 1").get(m.repo)) ||
          !sameWriterCheckouts(o.localCheckout!, writers, true))) {
        out = { status: 409, body: { error: "A workspace member changed or is unavailable.", code: "workspace_unavailable" } };
        return;
      }
      if (!current || current.checkout_sha256 !== checkout.checkout_sha256 ||
          current.checkout_identity_sha256 !== checkout.checkout_identity_sha256) {
        out = { status: 403, body: { error: "The goal checkout changed before leasing.", code: "goal_unavailable" } };
        return;
      }
    }
    const n = sqlite.query(`update queue_items set state = 'leased', lease_owner = ?${hasActor ? ", lease_actor = ?" : ""}, lease_token_sha256 = ?, lease_expires_at = ?, leased_at = ?, updated_at = ?${hasLeaseEpoch(sqlite) ? ", lease_epoch = lease_epoch + 1" : ""}
      where id = ? and state = 'queued' and ${scoped ? "lease_epoch = 0" : `not ${RETAINED_GOAL}`}`).run(clip(owner, 200), ...(hasActor ? [binding] : []), sha(token), expires, now, now, pick.id).changes;
    if (n !== 1) { out = { status: 503, body: { error: "the item changed while it was being leased", code: "lease_race" } }; return; }
    if (receipt) {
      const identity = { item_id: pick.id, lease_epoch: (pick.lease_epoch ?? 0) + 1 };
      // This key is disjoint from operator start receipts. Neither checkout digest belongs in the public audit stream.
      if (pick.kind === "goal")
        sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)")
          .run(goalCheckoutKey(receipt), JSON.stringify({ lease_receipt: receipt, ...identity, ...checkout,
            ...(writers ? { workspace_checkout_sha256: writers.workspace_checkout_sha256 } : {}), request_sha256: sha(pick.request) }));
      recordAction(sqlite, { ts: now, kind: "queue.lease_receipt", target: receipt, result: "leased", org: pick.org_id,
        ...(pick.kind === "goal" ? { detail: JSON.stringify(identity) } : {}) });
    }
    record(sqlite, now, "lease", pick.id, "ok", { owner, repo: pick.repo, attempts: pick.attempts, lease_seconds: secs });
    const leased = sqlite.query("select * from queue_items where id = ?").get(pick.id) as Row;
    out = { status: 200, body: { item: itemOut(leased), lease_token: token, lease_expires_at: expires,
      ...(hasLeaseEpoch(sqlite) ? { lease_epoch: leased.lease_epoch } : {}), ...feedbackProof(sqlite, leased) } };
  }).immediate();
  return out;
}

function visibleToCaller(row: Row): boolean {
  const actor = currentActor();
  return !actor || actor.kind === "owner" || (actor.orgId === row.org_id && (actor.repos === null || actor.repos.includes(row.repo ?? "")));
}

function currentLeaseScope(sqlite: Database, r: Row, now: Date): boolean {
  const actor = currentActor();
  const access = regionalScope(sqlite, actor && actor.kind !== "owner" ? actor.orgId : undefined, now);
  const worker = actor?.kind === "service" && actor.role === "worker";
  const bound = worker ? r.lease_actor === workerBinding(actor.orgId, actor.tokenId) : !r.lease_actor?.startsWith("worker:");
  return bound && !!sqlite.query(`select 1 from queue_items where id = ? and ${access.sql}`).get(r.id, ...access.args);
}

const held = (sqlite: Database, id: string, token: unknown, now: Date): Row | QueueResult => {
  const r = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
  if (!r) return { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
  if (!visibleToCaller(r))
    return { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
  if (r.state === "leased" && !currentLeaseScope(sqlite, r, now))
    return { status: 409, body: { error: "Worker or regional enrollment changed.", code: "lease_lost" } };
  if (typeof token !== "string" || r.state !== "leased" || !r.lease_token_sha256 || !sameHash(sha(token), r.lease_token_sha256)) {
    const stop = r.state === "cancelled" ? stopOrderOf(parseJson(r.result)) : null; // #958: the worker writes it into the run it stops
    return { status: 409, body: { error: `this lease is no longer held (item is ${r.state})`, code: "lease_lost", state: r.state, ...(stop ? { stop } : {}) } };
  }
  if (isOperation(r) && !(r.lease_expires_at && Date.parse(r.lease_expires_at) > now.getTime())) {
    reviewOperation(sqlite, id, now.toISOString());
    return { status: 409, body: { error: "The operation expired. Review the provider receipt.", code: "lease_lost" } };
  }
  if (!(r.lease_expires_at && Date.parse(r.lease_expires_at) > now.getTime()) && retainedGoal(sqlite, r)) {
    reviewGoal(sqlite, id, now.toISOString(), "expire");
    return { status: 409, body: { error: GOAL_REVIEW, code: "lease_lost" } };
  }
  return r;
};
const isResult = (x: Row | QueueResult): x is QueueResult => "status" in x && "body" in x;

type WriterGrant = { workspace_sha256: string; workspace_checkout_sha256: string; access_sha256: string; members: WorkspaceApprovalMember[] };
const writerKey = (id: string) => sha(JSON.stringify(["loki.goal.writer-grant/1", id]));
const writerIntake = (grant: WriterGrant) => sha(JSON.stringify(["loki.goal.writer-intake/1",
  grant.workspace_sha256, grant.workspace_checkout_sha256, grant.access_sha256]));

// The internal roster digest binds both original checkouts. Only the receiver
// digest enters the assignment, so this can never grant a second writer.
export type ReceiverGrant = WriterGrant & { receiver_sha256: string };
const receiverKey = (id: string) => sha(JSON.stringify(["loki.goal.receiver-grant/1", id]));
const receiverIntake = (g: ReceiverGrant) => sha(JSON.stringify(["loki.goal.receiver-intake/1",
  g.receiver_sha256, g.workspace_sha256, g.workspace_checkout_sha256, g.access_sha256]));

// Undefined means an unrelated destination. Null withholds that destination,
// including a peer addressed as the primary or an ambiguous configuration.
function receiverPolicy(org: string, project: string, repo: string) {
  const text = process.env.LOKI_HUB_GOAL_RECEIVER;
  if (text === undefined) return;
  if (!text || text.length > 4096) return null;
  try {
    const p = parseOnce(text, "local receiver") as Record<string, unknown>;
    if (!p || typeof p !== "object" || Object.keys(p).sort().join(",") !== "base_ref,head,org,project,receiver,repo" ||
        typeof p.org !== "string" || !p.org.trim() || typeof p.project !== "string" || !p.project.trim() ||
        typeof p.repo !== "string" || !REPO_RE.test(p.repo) || normRepo(p.repo) !== p.repo ||
        typeof p.receiver !== "string" || !REPO_RE.test(p.receiver) || normRepo(p.receiver) !== p.receiver ||
        p.receiver === p.repo || typeof p.base_ref !== "string" || !p.base_ref.startsWith("refs/heads/") ||
        typeof p.head !== "string" || !/^(?!0+$)[0-9a-f]{40}$/.test(p.head)) return null;
    if (repo !== p.repo && repo !== p.receiver) return;
    if (p.org !== org || p.project !== project || p.repo !== repo || process.env.LOKI_HUB_GOALS !== "1" ||
        process.env.LOKI_HUB_GOAL_WRITERS === "1") return null;
    return { receiver: p.receiver, base_ref: p.base_ref, head: p.head };
  } catch { return null; }
}

// Only the Hub supplies the trusted observer. Missing policy leaves the
// result unmeasured. A broken policy or a partial roster must hold intake.
function configuredObserver(org: string, project: string, repositories: string[], receiver?: string) {
  const policy = process.env.LOKI_HUB_GOAL_OBSERVER;
  if (policy === undefined) return null;
  if (!policy || policy.length > 8192) return;
  try {
    const p = parseOnce(policy, "goal observer") as Record<string, unknown>;
    if (!p || typeof p !== "object" || Object.keys(p).length !== (receiver === undefined ? 4 : 5) ||
        p.receiver_sha256 !== receiver ||
        typeof p.org !== "string" || !p.org || typeof p.project !== "string" || !p.project ||
        !Array.isArray(p.repositories) || !p.repositories.length || new Set(p.repositories).size !== p.repositories.length ||
        !p.repositories.every(r => typeof r === "string" && REPO_RE.test(r) && normRepo(r) === r)) return;
    const o = outcomeObserver(p.observer);
    if (!o || o.environment === "production") return;
    // A single-repository request outside this policy retains its previous
    // unmeasured semantics. Never split off a member of a protected roster.
    if (repositories.length === 1 && (p.org !== org || !p.repositories.includes(repositories[0]))) return null;
    if (p.org === org && p.project === project && JSON.stringify(p.repositories) === JSON.stringify(repositories)) return o;
    return;
  } catch { return; }
}

// A paired policy must explicitly identify the unchanged peer. An observer
// for two writers cannot be reused for a receiver, even in the same project.
function rosterObserver(org: string, project: string, members: WorkspaceApprovalMember[], receiver?: string) {
  return configuredObserver(org, project, members.map(m => m.repo), receiver);
}

function observerSummary(observer: NonNullable<OutcomeExpectation["observer"]>) {
  const { target, environment, max_age_s, min_samples } = observer;
  return { observer_sha256: sha(JSON.stringify(observer)), target, environment, max_age_s, min_samples };
}

/** Omission means no configured measurement. Null withholds a single
 * start when the only valid option is a workspace or configuration repair. */
export function localObserverOption(org: string, project: string, repo: string) {
  const o = configuredObserver(org, project, [repo]);
  return o === null ? {} : { observer: o ? observerSummary(o) : null };
}

// An enrolled reader is a separate viewer. A worker receives one primary
// assignment and no workspace, peer name, reader identity, key or checkout.
// Undefined is unrelated. Null withholds an affected or ambiguous destination.
function dependencyAuthority(sqlite: Database, org: string, project: string, repo: string, requester: string) {
  if (process.env.LOKI_HUB_RECEIVER_ATTESTATION_SHA256 === undefined) return;
  try {
    const policy = configuredReceiverAttestation();
    if (!policy) return null;
    if (repo !== policy.repo && repo !== policy.receiver) return;
    if (org !== policy.org || project !== policy.project || requester !== policy.requester || repo !== policy.repo ||
        process.env.LOKI_HUB_GOALS !== "1" || process.env.LOKI_HUB_GOAL_WRITERS !== "1" ||
        process.env.LOKI_HUB_GOAL_RECEIVER !== undefined || process.env.LOKI_WORKSPACES !== "0" || ghHost() !== policy.host) return null;
    const { reader, receiver } = policy, db = dbOf(sqlite);
    const operator = singleMemberGrant(sqlite, org, requester, "operator", repo);
    const viewer = singleMemberGrant(sqlite, org, reader, "viewer", receiver);
    if (operator?.id !== policy.scope_action || viewer?.id !== policy.reader_scope_action ||
        operator.actor === `user:${requester}@${org}` || viewer.actor === `user:${reader}@${org}` ||
        offboarded(sqlite, org, requester) || offboarded(sqlite, org, reader) ||
        startRight(db, org, requester, [repo]) !== "ok" || startRight(db, org, reader, [receiver], role => role === "viewer") !== "ok") return null;
    const placement = queueSettings(sqlite, org).regions;
    if (placement === null) return null;
    const region = placement?.find(r => r.repos.includes(repo));
    const rights = [];
    for (const [slug, user] of [[repo, requester], [receiver, reader]] as const) {
      if (tenantOf(db, slug) !== org || placement?.find(r => r.repos.includes(slug)) !== region ||
          !isDeepStrictEqual(heldTo(db, org, user)?.repos, [slug]) ||
          !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(org, project, slug)) return null;
      const change = sqlite.query("select id from actions where target=? and kind='repo.scope_changed' and result='recorded' order by id desc limit 1")
        .get(slug) as { id: number } | null;
      rights.push([slug, change?.id ?? 0]);
    }
    const observer = configuredObserver(org, project, [repo]);
    if (!observer || observerSummary(observer).observer_sha256 !== policy.observer_sha256 ||
        createHash("sha256").update(Buffer.from(observer.public_key, "hex")).digest("hex") === policy.reader_key_sha256 ||
        !policy.current()) return null;
    const intake_sha256 = sha(JSON.stringify(["loki.goal.attested-dependency/1", policy.enrollment_sha256,
      rights, region?.region ?? null, region?.workers.slice().sort() ?? []]));
    return { policy, intake_sha256 };
  } catch { return null; }
}

export function localDependencyOption(sqlite: Database, org: string, project: string, repo: string, requester: string) {
  const bound = dependencyAuthority(sqlite, org, project, repo, requester);
  if (!bound) return bound;
  return bound.policy.peer() && writerBudget(sqlite, [{ repo }], requester) &&
    writerBudget(sqlite, [{ repo: bound.policy.receiver }], bound.policy.reader)
    ? { read_only: true as const, intake_sha256: bound.intake_sha256 } : null;
}

// A secondary member may have no queue row of its own. Consult its project,
// person and shared team caps even when reachedRepos() has no entry for it.
function writerBudget(sqlite: Database, members: Pick<WorkspaceApprovalMember, "repo">[], person: string, at = new Date()) {
  const db = dbOf(sqlite);
  return members.every(({repo}) => checkCaps(db, {person, repo}, at).stop === null);
}

export function writerHome(checkout: string) {
  if (process.env.LOKI_HUB_GOAL_RECEIVER !== undefined ||
      process.env.LOKI_HUB_GOAL_WRITERS !== "1" || process.env.LOKI_HUB_GOALS !== "1") return;
  try { return approvedSlugOnHost(readOriginUrl(checkout)); } catch { return; }
}

/** Every member must be visible to the same scoped operator and project.
 * Never widen a lease across regional, organization or budget boundaries. */
function workspaceAccess(sqlite: Database, org: string, project: string, repo: string, requester: string,
    members: WorkspaceApprovalMember[], mode: "writers" | "receiver") {
  if (process.env.LOKI_HUB_GOALS !== "1" ||
      (mode === "writers" && (process.env.LOKI_HUB_GOAL_WRITERS !== "1" || process.env.LOKI_HUB_GOAL_RECEIVER !== undefined)) ||
      !workspaceWriterDigest(members) || members[0]?.repo !== repo || members[0].host !== ghHost()) return;
  if (mode === "receiver") {
    const policy = receiverPolicy(org, project, repo), peer = members[1];
    if (!policy || members.length !== 2 || !peer || peer.repo !== policy.receiver ||
        peer.base_ref !== policy.base_ref || peer.start_sha !== policy.head) return;
  }
  const actor = currentActor(), db = dbOf(sqlite), scope = heldTo(db, org, requester);
  const repos = members.map(m => m.repo);
  if (!scope || !repos.every(r => scope.repos.includes(r)) || startRight(db, org, requester, repos) !== "ok" ||
      (actor?.kind === "user" && (actor.orgId !== org || actor.userId !== requester || !repos.every(r => actor.repos?.includes(r)))) ||
      (actor?.kind === "service" && (actor.orgId !== org || actor.role !== "worker" ||
        (actor.repos !== null && !repos.every(r => actor.repos?.includes(r)))))) return;
  const placement = queueSettings(sqlite, org).regions;
  if (placement === null) return;
  const region = placement?.find(r => r.repos.includes(repo));
  const rights = [];
  for (const slug of repos) {
    if (tenantOf(db, slug) !== org || placement?.find(r => r.repos.includes(slug)) !== region ||
        !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(org, project, slug)) return;
    const change = sqlite.query("select id from actions where target=? and kind='repo.scope_changed' and result='recorded' order by id desc limit 1")
      .get(slug) as { id: number } | null;
    rights.push([slug, change?.id ?? 0]);
  }
  const peer = members[1];
  const observer = rosterObserver(org, project, members, mode === "receiver" && peer ?
    receiverDigest(peer.host, peer.repo, peer.base_ref, peer.start_sha) : undefined);
  const grant = sqlite.query("select id from actions where org_id=? and target=? and kind='member.scope' and result='ok' order by id desc limit 1")
    .get(org, requester) as { id: number } | null;
  if (observer === undefined || !grant || !Number.isSafeInteger(grant.id) || grant.id < 1) return;
  return sha(JSON.stringify([mode === "writers" ? "loki.goal.writer-access/2" : "loki.goal.receiver-access/1",
    org, project, requester, grant.id, rights, region?.region ?? null,
    region?.workers.slice().sort() ?? [], observer]));
}

function workspaceGrant(sqlite: Database, checkout: string, org: string, project: string, repo: string, requester: string,
    mode: "writers" | "receiver"): WriterGrant | undefined {
  try {
    if (mode === "writers" ? writerHome(checkout) !== repo : !receiverPolicy(org, project, repo)) return;
    const members = prospectiveWorkspaceWriters(checkout);
    const workspace_sha256 = members && workspaceWriterDigest(members);
    if (!members || !workspace_sha256) return;
    const access_sha256 = workspaceAccess(sqlite, org, project, repo, requester, members, mode);
    if (!access_sha256 || !writerBudget(sqlite, members, requester)) return;
    const current = goalWorkspaceCheckoutPin(checkout, workspace_sha256);
    if (!current) return;
    return { workspace_sha256, workspace_checkout_sha256: current.workspace_checkout_sha256, access_sha256, members };
  } catch { return; }
}

export function localWriterOption(sqlite: Database, checkout: string, org: string, project: string, repo: string, requester: string) {
  const grant = workspaceGrant(sqlite, checkout, org, project, repo, requester, "writers");
  if (!grant) return;
  const o = rosterObserver(org, project, grant.members);
  if (o === undefined) return;
  return { workspace_sha256: grant.workspace_sha256, members: grant.members, intake_sha256: writerIntake(grant),
    ...(o ? { observer: observerSummary(o) } : {}) };
}

function receiverGrant(sqlite: Database, checkout: string, org: string, project: string, repo: string, requester: string) {
  const policy = receiverPolicy(org, project, repo);
  if (!policy) return policy;
  const grant = workspaceGrant(sqlite, checkout, org, project, repo, requester, "receiver");
  const peer = grant?.members[1];
  if (!grant || !peer) return null;
  return { ...grant, receiver_sha256: receiverDigest(peer.host, peer.repo, peer.base_ref, peer.start_sha) };
}

export function localReceiverOption(sqlite: Database, checkout: string, org: string, project: string, repo: string, requester: string) {
  const grant = receiverGrant(sqlite, checkout, org, project, repo, requester);
  if (!grant) return grant;
  const o = rosterObserver(org, project, grant.members, grant.receiver_sha256);
  if (o === undefined) return null;
  return { receiver_sha256: grant.receiver_sha256, intake_sha256: receiverIntake(grant), members: grant.members,
    ...(o ? { observer: observerSummary(o) } : {}) };
}

export function savedReceiver(sqlite: Database, id: string): ReceiverGrant | null | undefined {
  const row = sqlite.query("select start_receipt from queue_operation_keys where digest=?").get(receiverKey(id)) as {start_receipt: string | null} | null;
  if (!row) return;
  try {
    if (!row.start_receipt) return null;
    const grant = parseOnce(row.start_receipt, "receiver grant") as ReceiverGrant;
    const valid = (v: string) => typeof v === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(v);
    if (!grant || Object.keys(grant).length !== 5 || !valid(grant.workspace_sha256) ||
        !valid(grant.workspace_checkout_sha256) || !valid(grant.access_sha256) ||
        workspaceWriterDigest(grant.members) !== grant.workspace_sha256 || grant.members.length !== 2) return null;
    const peer = grant.members[1]!;
    return grant.receiver_sha256 === receiverDigest(peer.host, peer.repo, peer.base_ref, peer.start_sha) ? grant : null;
  } catch { return null; }
}

export function savedWriters(sqlite: Database, id: string): WriterGrant | null | undefined {
  const row = sqlite.query("select start_receipt from queue_operation_keys where digest=?").get(writerKey(id)) as {start_receipt: string | null} | null;
  if (!row) return;
  try {
    const grant = row.start_receipt && parseOnce(row.start_receipt, "workspace grant") as WriterGrant;
    return grant && typeof grant === "object" && Object.keys(grant).length === 4 &&
      workspaceWriterDigest(grant.members) === grant.workspace_sha256 && typeof grant.workspace_checkout_sha256 === "string" &&
      /^(?!0+$)[0-9a-f]{64}$/.test(grant.workspace_checkout_sha256) && typeof grant.access_sha256 === "string" ? grant : null;
  } catch { return null; }
}

/** Hold every participating repo while the worker can write or an interrupted
 * write remains unresolved. A missing roster must never free other writers. */
function savedRoster(sqlite: Database, item: string) {
  const writers = savedWriters(sqlite, item), receiver = savedReceiver(sqlite, item);
  if (writers === null || receiver === null || (writers && receiver)) return null;
  return writers ?? receiver;
}

function reservedWriters(sqlite: Database, org?: string) {
  const open = sqlite.query(`select * from queue_items where kind='goal' and state in ('leased','queued')${org ? " and org_id=?" : ""}`)
    .all(...(org ? [org] : [])) as Row[];
  const repos = new Set<string>();
  for (const row of open) {
    if (row.state !== "leased" && row.held_cause !== "unknown_act") continue;
    const local = (parseJson(row.request) as { local_goal?: {workspace_sha256?: string; receiver_sha256?: string} } | null)?.local_goal;
    const grant = savedRoster(sqlite, row.id);
    if (!local || grant === null || (grant && "receiver_sha256" in grant
      ? grant.receiver_sha256 !== local.receiver_sha256 || local.workspace_sha256 !== undefined
      : grant?.workspace_sha256 !== local.workspace_sha256 || local.receiver_sha256 !== undefined)) return;
    for (const member of grant?.members ?? []) repos.add(member.repo);
  }
  return [...repos];
}

function sameWriterCheckouts(checkout: string, grant: WriterGrant, original = false) {
  const pin = original ? goalWorkspaceCheckoutPin(checkout, grant.workspace_sha256) : goalWorkspaceIdentity(checkout);
  if (!matchesWriterPins(grant, pin)) return false;
  if (!("receiver_sha256" in grant)) return true;
  const env = { ...process.env, LOKI_KNOWLEDGE_HOME: "0" };
  return typeof grant.receiver_sha256 === "string" &&
    receiverCurrent(checkout, workspaceOf(checkout, env), grant.receiver_sha256, env);
}

// Only a committed single-writer output can be submitted to the independent
// reader. Both the owner's request and the operator's status use this tuple.
function dependencyReport(sqlite: Database, row: Row, pin: NonNullable<ReturnType<typeof localItemPin>>,
    composite_sha256: string) {
  if (!pin.dependency_sha256 || !row.result || !row.finished_at || row.state !== "done" || pin.writers || pin.receiver) return;
  const bound = dependencyAuthority(sqlite, pin.org, pin.project, pin.repo, pin.requester);
  if (!bound || bound.intake_sha256 !== pin.dependency_sha256) return;
  const result = parseOnce(row.result, "dependency output") as WorkerOutput;
  const { policy } = bound;
  const output: ReceiverOutput = { item: row.id, program: programKey(pin.goal).slice(0, 16),
    assignment_sha256: result.assignment_sha256, integrated_head: result.integrated_head, result_sha256: sha(row.result),
    composite_sha256, finished_at: row.finished_at };
  const current = () => {
    // Renewals can advance the observation window, never the enrolled
    // identity, permissions, output or operator's original terms.
    const latest = dependencyAuthority(sqlite, pin.org, pin.project, pin.repo, pin.requester);
    return latest?.intake_sha256 === pin.dependency_sha256 && !!latest &&
      writerBudget(sqlite, [{ repo: policy.receiver }], policy.reader) && !!latest.policy.joint(output);
  };
  const request = { schema: "loki.receiver-request/1" as const, enrollment_sha256: policy.enrollment_sha256,
    receiver_sha256: policy.receiver_sha256, installation_sha256: policy.installation_sha256,
    reader_scope_action: policy.reader_scope_action, ...output };
  return { request, current };
}

export function requestedDependency(sqlite: Database, checkout: string, row: Row,
    pin: NonNullable<ReturnType<typeof localItemPin>>, progress: ReturnType<typeof goalAssignmentProgress>) {
  if (!pin.dependency_sha256) return;
  const actor = currentActor();
  const unknown = { read_only: true, state: "unconfirmed" } as const;
  if (actor?.kind !== "user" || actor.userId !== pin.requester || actor.orgId !== pin.org ||
      !actor.repos?.includes(pin.repo) || pin.org !== row.org_id || pin.repo !== row.repo) return unknown;
  if (row.state !== "done") return dependencyReady(sqlite, pin) && (row.state === "queued" || row.state === "leased")
    ? { read_only: true, state: "required" } as const : unknown;
  try {
    if (!row.result || progress?.phase !== "committed" || progress.result_sha256 !== sha(row.result)) return unknown;
    const result = parseOnce(row.result, "dependency output") as WorkerOutput;
    const a = localAssignmentFor(sqlite, row);
    const original = retainedOwnerGoal(sqlite, pin.invocation)?.goal_request;
    if (!a || !original?.assignment || original.assignment.assignment_sha256 !== result.assignment_sha256 ||
        !localCheckoutMatches(sqlite, a, checkout, original.checkout_sha256)) return unknown;
    const canonical = retainedCompositeDigest(checkout, programKey(pin.goal).slice(0, 16), result.composite_sha256);
    return canonical && dependencyReport(sqlite, row, pin, canonical)?.current()
      ? { read_only: true, state: "confirmed" } as const : unknown;
  } catch { return unknown; }
}

// Called only after retainedDeliveryAuthority has opened the original
// assignment, authenticated finish, composite file and signed result.
export function reviewedDependency(sqlite: Database, item: string, org: string, expected: Omit<ReceiverOutput, "finished_at" | "item">) {
  if (currentActor()?.kind !== "owner") return null;
  try {
    const row = sqlite.query("select * from queue_items where id=? and org_id=? and kind='goal' and state='done'")
      .get(item, org) as Row | null;
    const pin = row && localItemPin(sqlite, row);
    if (!row || !pin || !row.finished_at) return null;
    if (!pin.dependency_sha256) return;
    const report = dependencyReport(sqlite, row, pin, expected.composite_sha256);
    if (!report || report.request.program !== expected.program ||
        report.request.assignment_sha256 !== expected.assignment_sha256 ||
        report.request.result_sha256 !== expected.result_sha256 ||
        report.request.integrated_head !== expected.integrated_head) return null;
    return report;
  } catch { return null; }
}

/** Only on an exact requester detail read. The assignment's approved
 * starting commits are history, never an offer or a new execution grant. */
export function requestedReceiver(sqlite: Database, checkout: string, row: Row,
    pin: NonNullable<ReturnType<typeof localItemPin>>, progress: ReturnType<typeof goalAssignmentProgress>) {
  const actor = currentActor(), grant = pin.receiver;
  if (!grant || actor?.kind !== "user" || actor.orgId !== pin.org || actor.userId !== pin.requester ||
      row.kind !== "goal" || row.repo !== pin.repo || row.org_id !== pin.org ||
      !isDeepStrictEqual(rosterObserver(pin.org, pin.project, grant.members, grant.receiver_sha256), pin.agreement.observer ?? null) ||
      !grant.members.every(m => actor.repos?.includes(m.repo))) return null;
  try {
    const view = { receiver_sha256: grant.receiver_sha256, members: grant.members };
    if (row.lease_epoch === 0)
      return sameWriterCheckouts(checkout, grant, true) ? view : null;
    if (row.lease_epoch !== 1 || !authorizedGoalWorker(sqlite, pin.org, row.id, row)) return null;
    const home = goalCheckoutPin(checkout, pin.repo);
    if (!home || !goalLeaseReceipt(sqlite, row, home.checkout_sha256, home.checkout_identity_sha256) ||
        !sameWriterCheckouts(checkout, grant, !progress || progress.phase === "claimed")) return null;
    if (row.state === "done") {
      const a = localAssignmentFor(sqlite, row), request = a && retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
      if (!row.result || !a || !request || (progress?.phase !== "committed" && progress?.phase !== "settled") ||
          progress.result_sha256 !== sha(row.result) ||
          !retainedReceiverBytesMatch(sqlite, checkout, a, pin.goal, request, progress, row.result)) return null;
    }
    return view;
  } catch { return null; }
}
function matchesWriterPins(grant: WriterGrant, pin: ReturnType<typeof goalWorkspaceIdentity>) {
  return !!pin && pin.workspace_checkout_sha256 === grant.workspace_checkout_sha256 &&
    pin.members.length === grant.members.length && grant.members.every(({ alias, host, repo }, i) =>
      pin.members[i]?.alias === alias && pin.members[i]?.host === host && pin.members[i]?.repo === repo);
}

type LocalGoalJob = { checkout: string; goal: string; provider: string; model: string | null };
type LocalGoalSpec = Pick<GoalAssignment, "org" | "repo" | "project" | "item" | "requester" | "invocation" | "lease_epoch">;
type LocalGoalIntake = { project: string; agreement: OutcomeExpectation; invocation: string; checkout_binding_sha256: string; dependency_sha256?: string; writers?: WriterGrant; receiver?: ReceiverGrant };

/** Pin the authenticated scope at intake. Removing and restoring the same
 * access never authorizes an earlier item, even before its first lease. */
function localIntakePin(sqlite: Database, org: string, repo: string, text: string, writers?: WriterGrant | null, receiver?: ReceiverGrant | null) {
  const input = parseJson(text) as Record<string, unknown> | null;
  if (!input || input.via !== "start" || Object.keys(input).some(k =>
      !["brief","provider","model","by","via","local_goal","region","region_org"].includes(k))) return;
  const { brief: goal, provider, by: requester } = input, model = input.model ?? null;
  const local = input.local_goal as (Omit<LocalGoalIntake, "writers" | "receiver"> & { workspace_sha256?: string; receiver_sha256?: string }) | undefined;
  if (!local || writers === null || receiver === null || (writers && receiver) || local.workspace_sha256 !== writers?.workspace_sha256 ||
      local.receiver_sha256 !== receiver?.receiver_sha256 ||
      (local.checkout_binding_sha256 !== undefined && (typeof local.checkout_binding_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(local.checkout_binding_sha256))) ||
      Object.keys(local).length !== (writers || receiver ? 4 : 3) + Number(local.checkout_binding_sha256 !== undefined) + Number(local.dependency_sha256 !== undefined) || typeof goal !== "string" || !briefTextOk(goal) || goal.trim() !== goal ||
      typeof requester !== "string" || requester === "owner" || typeof provider !== "string" || !provider ||
      (model !== null && typeof model !== "string") || input.model === null || offboarded(sqlite, org, requester)) return;
  const { project, invocation } = local;
  if (typeof project !== "string" || !project || typeof invocation !== "string" ||
      !START_REQUEST_UUID.test(invocation) || invocation !== invocation.toLowerCase()) return;
  const agreement = outcomeInput(local.agreement, programKey(goal));
  if (!agreement || agreement.observer || agreement.owner !== requester || agreement.request_ref !== "req-" + invocation) return;
  const flags = runFlags({ provider, ...(model !== null ? { model } : {}) });
  if (!flags.ok || flags.provider !== provider || (flags.model ?? null) !== model) return;
  const db = dbOf(sqlite), scope = heldTo(db, org, requester);
  const grant = sqlite.query("select id, actor, ts from actions where org_id=? and target=? and kind='member.scope' and result='ok' order by id desc limit 1")
    .get(org, requester) as { id: number; actor: string; ts: string } | null;
  const member = sqlite.query("select role, created_at from memberships where org_id=? and user_id=?").get(org, requester);
  const limits = sqlite.query("select scope,subject,set_by,set_at from member_scopes where org_id=? and user_id=? order by scope,subject")
    .all(org, requester) as { set_by: string; set_at: string }[];
  if (!grant || !member || !scope?.repos.includes(repo) || !Number.isSafeInteger(grant.id) ||
      !limits.length || limits.some(row => row.set_by !== grant.actor || row.set_at > grant.ts) ||
      grant.id < 1 || grant.actor === `user:${requester}@${org}` || startRight(db, org, requester, [repo]) !== "ok" ||
      tenantOf(db, repo) !== org || !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(org, project, repo)) return;
  const host = ghHost();
  if (!host) return;
  if (!receiver && receiverPolicy(org, project, repo) !== undefined) return;
  const roster = receiver ?? writers;
  const dependency = dependencyAuthority(sqlite, org, project, repo, requester);
  if (dependency === null || dependency?.intake_sha256 !== local.dependency_sha256 ||
      (dependency && (roster || !local.checkout_binding_sha256))) return;
  if (roster && (workspaceWriterDigest(roster.members) !== roster.workspace_sha256 ||
      workspaceAccess(sqlite, org, project, repo, requester, roster.members, receiver ? "receiver" : "writers") !== roster.access_sha256)) return;
  if (receiver) {
    const peer = receiver.members[1]!;
    if (receiver.receiver_sha256 !== receiverDigest(host, peer.repo, peer.base_ref, peer.start_sha)) return;
  }
  const observer = roster ? rosterObserver(org, project, roster.members, receiver?.receiver_sha256) :
    configuredObserver(org, project, [repo]);
  if (observer === undefined) return;
  if (observer) agreement.observer = observer;
  // Roster access already commits to its observer. Bind single requests here
  // so a rotation, removal, or newly applied observer cannot change the terms
  // after submission. No trusted key or caller-supplied policy in the job.
  const policy = roster ? [roster] : observer ? [outcomeId(agreement)] : [];
  const key = "local-goal:" + sha(JSON.stringify([org, host, repo, text, grant, scope, member, limits, ...policy]));
  return { org, repo, requester, project, invocation, provider, model, goal, agreement, grant, key, writers, receiver, dependency_sha256: local.dependency_sha256 };
}

function dependencyReady(sqlite: Database, pin: NonNullable<ReturnType<typeof localIntakePin>>) {
  return !pin.dependency_sha256 || localDependencyOption(sqlite, pin.org, pin.project, pin.repo,
    pin.requester)?.intake_sha256 === pin.dependency_sha256;
}

export function localItemPin(sqlite: Database, row: Row) {
  if (row.kind !== "goal" || !row.repo || !row.org_id || !row.change_id || row.max_attempts !== 1 || row.attempts !== 0 ||
      !row.trace_id || !/^[a-f0-9]{32}$/.test(row.trace_id) ||
      sqlite.query("select 1 from actions where org_id=? and target=? and kind='learning.offline_admission'").get(row.org_id, row.id)) return;
  const pin = localIntakePin(sqlite, row.org_id, row.repo, row.request, savedWriters(sqlite, row.id), savedReceiver(sqlite, row.id));
  if (!pin || row.dedupe_key !== pin.key || row.ref !== briefRef(row.repo, pin.goal) || pin.grant.ts > row.created_at ||
      stoppedFor(sqlite, { org: pin.org, goal: programKey(pin.goal).slice(0, 16) })) return;
  const key = startReceiptKeyFor([pin.org, pin.requester], pin.invocation);
  const receipt = sqlite.query("select start_receipt from queue_operation_keys where digest=?")
    .get(sha(hubRetryKey(null, key))) as { start_receipt: string } | null;
  if (!receipt?.start_receipt) return;
  const saved = parseOnce(receipt.start_receipt, "operator receipt") as StartReceipt;
  if (saved?.mode !== "queued" || saved.state !== "accepted" || saved.repo !== row.repo ||
      saved.item_id !== row.id || saved.work_id !== row.change_id) return;
  return { ...pin, receipt: receipt.start_receipt };
}

/** Rebuild a local claim from the scoped operator receipt, original queue
 * bytes and worker heartbeat. No secret, prompt or folder is in the action. */
function localClaimProof(sqlite: Database, row: Row, spec: LocalGoalSpec, pins: {
  checkout_sha256: string; provider: string; model: string | null; expectation_sha256: string;
}) {
  const { org, repo, project, item, requester, invocation, lease_epoch } = spec;
  const { checkout_sha256, provider, model, expectation_sha256 } = pins;
  const { lease_owner: worker, trace_id, ref: change } = row;
  const pin = localItemPin(sqlite, row);
  if (!pin || !worker || !row.lease_actor || !row.leased_at || !trace_id || row.id !== item ||
      row.lease_epoch !== lease_epoch || pin.org !== org || pin.repo !== repo || pin.project !== project ||
      pin.requester !== requester || pin.invocation !== invocation || pin.provider !== provider || pin.model !== model ||
      !/^[a-f0-9]{64}$/.test(checkout_sha256) || outcomeId(pin.agreement) !== expectation_sha256) return;
  if (row.state === "leased" && !dependencyReady(sqlite, pin)) return;
  const { goal, grant } = pin;
  const [stage, more] = sqlite.query("select id,actor,ts,detail from actions where org_id=? and target=? and kind='queue.stage' and result=? limit 2")
    .all(org, item, LOCAL_CLAIM_STAGE) as { id: number; actor: string; ts: string; detail: string }[];
  const actor = `service:${worker}@${org}`;
  const issued = goalLeaseReceipt(sqlite, row, checkout_sha256);
  if (!issued || issued.id <= grant.id || !stage || issued.id >= stage.id) return;
  if (!stage || more || stage.actor !== actor || stage.id <= grant.id || stage.ts < row.leased_at ||
      stage.ts > new Date().toISOString() || stage.detail !== JSON.stringify({ owner: worker, stage: LOCAL_CLAIM_STAGE, lease_epoch })) return;
  const core = { org, repo, project, item, requester, invocation, change, trace_id, request_sha256: sha(row.request),
    goal_sha256: programKey(goal), expectation_sha256, lease_epoch };
  const admission_sha256 = sha(JSON.stringify([core, pin.receipt, pin.key, checkout_sha256, issued.identity, provider, model]));
  const worker_claim_sha256 = sha(JSON.stringify(["local_goal_worker", admission_sha256, stage, row.lease_actor, row.leased_at]));
  const assignment = { ...core, worker_claim_sha256, ...(pin.writers ? { workspace_sha256: pin.writers.workspace_sha256 } :
    pin.receiver ? { receiver_sha256: pin.receiver.receiver_sha256 } : {}) };
  const detail = JSON.stringify({ scope: "local_goal_worker", ...assignment, admission_sha256, worker, checkout_sha256,
    provider, model, scope_revision: grant.id });
  if (detail.length > 2000 || !goalAssignmentIdentity(sqlite, assignment)) return;
  return { assignment, detail, actor, stage, goal };
}

/** Historical corroboration only. A current lease is checked separately. */
export function localGoalClaimCurrent(sqlite: Database, a: GoalAssignment): boolean {
  try {
    const row = sqlite.query("select * from queue_items where id=? and org_id=?").get(a.item, a.org) as Row | null;
    const [claim, extra] = sqlite.query("select id,ts,actor,result,detail from actions where org_id=? and target=? and kind=? limit 2")
      .all(a.org, a.item, OFFLINE_GOAL_CLAIM) as { id: number; ts: string; actor: string; result: string; detail: string }[];
    if (!row || !claim || extra || claim.result !== "bound" || !goalAssignmentIdentity(sqlite, a)) return false;
    const pins = parseOnce(claim.detail, "local worker") as Parameters<typeof localClaimProof>[3] & { scope: string };
    if (pins.scope !== "local_goal_worker") return false;
    const proof = localClaimProof(sqlite, row, a, pins);
    return !!proof && claim.actor === proof.actor && claim.id > proof.stage.id && claim.ts >= proof.stage.ts &&
      claim.ts <= new Date().toISOString() && claim.detail === proof.detail &&
      Object.keys(a).length === Object.keys(proof.assignment).length &&
      Object.entries(proof.assignment).every(([k, v]) => a[k as keyof GoalAssignment] === v);
  } catch { return false; }
}

function checkoutPin(checkout: string, repo: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isAbsolute(checkout) || realpathSync(checkout) !== checkout ||
      approvedSlugOnHost(readOriginUrl(checkout), env) !== repo) return null;
  return sha(checkout);
}

/** Keep physical identity private and independent of branch movement, index writes and timestamps that change during execution. */
export function goalCheckoutPin(checkout: string, repo: string, env: NodeJS.ProcessEnv = process.env): GoalCheckoutPin | null {
  try {
    const identity = (dir: string) => {
      const st = statSync(realpathSync(dir), { bigint: true });
      const birth = st.birthtimeNs > 0n ? st.birthtimeNs : st.birthtimeMs * 1_000_000n;
      return st.isDirectory() && st.ino > 0n && birth > 0n ? [String(st.dev), String(st.ino), String(birth)].join(":") : null;
    };
    const root = identity(checkout);
    if (!root) return null;
    const checkout_sha256 = checkoutPin(checkout, repo, env);
    if (!checkout_sha256) return null;
    const git = safeGitSpawn(checkout, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8" });
    if (git.status !== 0) return null;
    const dirs = git.stdout.trimEnd().split("\n");
    if (dirs.length !== 3 || dirs.some(dir => !isAbsolute(dir)) || realpathSync(dirs[0]!) !== checkout) return null;
    const identities = dirs.map(identity);
    if (identities.includes(null) || identities[0] !== root || identity(checkout) !== root) return null;
    return { checkout_sha256, checkout_identity_sha256: sha(JSON.stringify(["loki.goal.checkout/1", identities])) };
  } catch { return null; }
}

/** Single-repository admission must be possible on the same checkout the
 * local worker will pin. Readiness says nothing about worker capacity. */
function servingCheckout(checkout: string, repo: string) {
  try { return goalCheckoutPin(realpathSync(checkout), repo); }
  catch { return null; }
}
export function localGoalCheckoutReady(checkout: string, repo: string): boolean {
  return servingCheckout(checkout, repo) !== null;
}

/** Read-only worker restart. Never issue another lease or recreate a token.
 * Both process memories may have disappeared since the terminal transaction. */
export function localGoalStatus(sqlite: Database, item: string, body: Record<string, unknown>, checkout: string) {
  try {
    const actor = currentActor(), { repo, lease_operation_id, finish_operation_id } = body;
    if (process.env.LOKI_HUB_GOALS !== "1" || actor?.kind !== "service" || actor.role !== "worker" ||
        Object.keys(body).length !== 3 || !/^q-[0-9a-f-]{36}$/.test(item) ||
        typeof repo !== "string" || !REPO_RE.test(repo) || normRepo(repo) !== repo ||
        lease_operation_id !== goalOperationId("lease", repo, item) ||
        finish_operation_id !== goalOperationId("finish", repo, item)) return;
    const physical = goalCheckoutPin(realpathSync(checkout), repo);
    if (!physical) return;
    return sqlite.transaction(() => {
      const now = new Date(), org = actor.orgId, worker = localWorkerName(sqlite, org, now);
      if (!worker || offboarded(sqlite, null)) return;
      const placement = regionalScope(sqlite, org, now);
      const row = sqlite.query(`select * from queue_items where id=? and org_id=? and repo=? and kind='goal'
        and ${placement.sql}`).get(item, org, repo, ...placement.args) as Row | null;
      if (!row || !visibleToCaller(row)) return;
      const intake = localItemPin(sqlite, row);
      if (!intake) return;
      const identity = { item_id: item, repo, lease_epoch: row.lease_epoch, lease_operation_id, finish_operation_id,
        ...(intake.receiver ? { receiver_sha256: intake.receiver.receiver_sha256 } : {}) };
      const roster = intake.writers ?? intake.receiver;
      if ((row.state !== "done" && !dependencyReady(sqlite, intake)) ||
          !admittedCheckout(row, physical, row.lease_epoch === 1) ||
          (roster && !sameWriterCheckouts(checkout, roster, row.lease_epoch === 0))) return { ...identity, state: "reconcile" };
      if (untouchedLocalGoal(sqlite, row) && !queueSettings(sqlite).halted &&
          !queueSettings(sqlite, org).halted) return { ...identity, state: "ready" };
      if (row.lease_owner !== worker || !currentLeaseScope(sqlite, row, now)) return;
      const uncertain = { ...identity, state: "reconcile" };
      if (!goalLeaseReceipt(sqlite, row, physical.checkout_sha256, physical.checkout_identity_sha256)) return uncertain;
      if (row.state === "leased") {
        // A worker can lose its response on either side of the first
        // heartbeat. Continue the original epoch only while exclusively held.
        if (row.lease_epoch !== 1 || !row.lease_token_sha256 || !row.lease_expires_at ||
            !(Date.parse(row.lease_expires_at) > now.getTime()) || row.result !== null || row.finished_at ||
            row.last_error || row.losses || row.held_reason || row.held_cause ||
            queueSettings(sqlite).halted || queueSettings(sqlite, org).halted ||
            sqlite.query("select 1 from actions where kind='queue.finish_receipt' and target=?").get(goalReceiptKey(row, "finish"))) return uncertain;
        let phase = "leased", assignment: string | undefined;
        const touched = sqlite.query("select id from actions where org_id=? and target=? and kind like 'goal.%' limit 1")
          .get(org, item);
        if (touched) {
          const a = localAssignmentFor(sqlite, row);
          const opened = a && reopenWorkerOutput(sqlite, a);
          if (!a || !opened || (opened.phase === "executing" && !("output" in opened && opened.output))) return uncertain;
          assignment = liveGoalAssignment(sqlite, a)?.assignment_sha256;
          if (!assignment) return uncertain;
          phase = "output" in opened && opened.output ? "output" : opened.phase;
          if (intake.receiver && "output" in opened && opened.output) {
            const request = retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
            if (!request || !retainedReceiverBytesMatch(sqlite, checkout, a, intake.goal, request, opened.refs, JSON.stringify(opened.output)))
              return uncertain;
          }
        } else if (retainedOwnerGoal(sqlite, intake.invocation)) return uncertain;
        // The pin goes stale with any competing renewal, handoff or phase
        // change. Status discloses neither the lease nor the queued brief.
        const continuation = sha(JSON.stringify(["loki.goal.continue/1", identity, row.lease_actor,
          row.lease_token_sha256, row.lease_expires_at, physical.checkout_identity_sha256, intake.key, phase, assignment]));
        return { ...identity, state: "active" as const, phase, continuation, assignment_sha256: assignment };
      }
      if (row.state !== "done" || row.lease_epoch !== 1 || row.lease_token_sha256 !== null ||
          row.lease_expires_at !== null || !row.result || row.last_error || row.held_reason || row.losses) return uncertain;
      const proof = readGoalProgress(sqlite, item, "worker", { checkout: physical.checkout_sha256 });
      if ((proof?.phase !== "committed" && proof?.phase !== "settled") || proof.result_sha256 !== sha(row.result)) return uncertain;
      if (intake.receiver) {
        const a = localAssignmentFor(sqlite, row), request = a && retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
        if (!a || !request || !retainedReceiverBytesMatch(sqlite, checkout, a, intake.goal, request, proof, row.result)) return uncertain;
      }
      // The progress reader verified the exact output against claim, watch,
      // signed engine identity and terminal receipt. Preserve stored key order.
      const output = parseOnce(row.result, "committed goal") as { assignment_sha256: string };
      if (JSON.stringify(output) !== row.result) return uncertain;
      return { ...identity, state: proof.phase, assignment_sha256: output.assignment_sha256,
        ...(proof.phase === "settled" ? { review_sha256: proof.review_sha256 } : {}),
        output, result_sha256: proof.result_sha256 };
    })();
  } catch { return undefined; }
}

function localAssignmentFor(sqlite: Database, row: Row): GoalAssignment | null {
  if (!row.org_id) return null;
  const claim = sqlite.query("select detail from actions where org_id=? and target=? and kind=?")
    .get(row.org_id, row.id, OFFLINE_GOAL_CLAIM) as { detail: string } | null;
  if (!claim?.detail) return null;
  const { scope, admission_sha256, worker, checkout_sha256, provider, model, scope_revision, ...assignment } =
    parseOnce(claim.detail, "claimed local assignment") as Record<string, unknown>;
  const a = assignment as unknown as GoalAssignment;
  return scope === "local_goal_worker" && a.item === row.id && a.org === row.org_id && localGoalClaimCurrent(sqlite, a) ? a : null;
}

function dispatchedGoal(sqlite: Database, row: Row) {
  return (row.kind === "goal" || row.kind === "start") && !!row.org_id &&
    !!sqlite.query("select 1 from actions where org_id=? and target=? and kind in ('goal.drive','goal.output') limit 1")
      .get(row.org_id, row.id);
}

function unsettledGoal(row: Row) {
  return row.kind === "goal" && row.lease_epoch === 1 && row.result === null && row.finished_at === null &&
    !row.losses && !row.last_error && (row.state === "leased" && !!row.lease_token_sha256 &&
      !!row.lease_expires_at && Date.parse(row.lease_expires_at) <= Date.now() ||
      row.state === "queued" && !row.lease_token_sha256 && !row.lease_expires_at &&
      row.held_cause === "unknown_act" && row.held_reason === GOAL_REVIEW && !!row.held_at);
}

const CLOSED_PLAN = JSON.stringify({ planning_closed: true });

/** Only the planning drive returned to its first unanswered review. Any
 * additional drive, output or uncertain transition makes that inconclusive. */
function planningFence(sqlite: Database, row: Row, assignment_sha256: string, start_watch: string) {
  const lease = goalReceiptKey(row, "lease"), finish = goalReceiptKey(row, "finish");
  const closed = row.state === "cancelled";
  if (!lease || !finish || !row.org_id || !row.lease_owner || row.lease_epoch !== 1 ||
      sqlite.query("select 1 from actions where target=? and kind='queue.finish_receipt'").get(finish)) return;
  const events = sqlite.query(`select id,ts,actor,kind,result,detail from actions where org_id=? and target=?
    and kind in ('goal.start','goal.drive','goal.plan_wait','goal.resume','goal.output','queue.hold',
      'queue.complete','queue.cancel','queue.goal_settled','queue.goal_planning_closed') order by id limit 6`)
    .all(row.org_id, row.id) as { id: number; ts: string; actor: string; kind: string; result: string; detail: string }[];
  const decision = closed ? events.pop() : undefined;
  const [start, drive, wait, hold] = events;
  if (events.length > 4 || start?.kind !== "goal.start" || drive?.kind !== "goal.drive" || wait?.kind !== "goal.plan_wait" ||
      wait.result !== "held" || wait.actor !== drive.actor || !wait.detail || wait.ts < drive.ts ||
      new Date(wait.ts).toISOString() !== wait.ts || wait.ts > new Date().toISOString()) return;
  const saved = parseOnce(wait.detail, "planning checkpoint") as Record<string, unknown>;
  if (saved.assignment_sha256 !== assignment_sha256 || saved.accepted_action !== start.id || saved.start_watch !== start_watch ||
      typeof saved.plan_revision !== "string" || !/^[0-9a-f]{64}$/.test(saved.plan_revision)) return;
  if (hold && (hold.kind !== "queue.hold" || hold.result !== "held" || hold.ts < wait.ts ||
      new Date(hold.ts).toISOString() !== hold.ts || hold.ts > new Date().toISOString() ||
      hold.detail !== JSON.stringify({ cause: "unknown_act", reason: GOAL_REVIEW, transition: "expire" }))) return;
  if (!closed && (hold ? row.state !== "queued" || row.held_at !== hold.ts :
      row.state !== "leased" || !row.lease_expires_at || row.lease_expires_at < wait.ts ||
      new Date(row.lease_expires_at).toISOString() !== row.lease_expires_at)) return;
  const review_sha256 = sha(JSON.stringify(["loki.goal.close-planning/1", row.org_id, row.id, row.repo, row.trace_id,
    row.lease_owner, row.lease_epoch, lease, finish, assignment_sha256, events]));
  const identity = { assignment_sha256, review_sha256, start_watch, plan_revision: saved.plan_revision, checkpoint: wait.id };
  if (closed && (row.result !== CLOSED_PLAN || row.lease_token_sha256 || row.lease_expires_at || row.held_at || row.held_cause ||
      decision?.kind !== "queue.goal_planning_closed" || decision.result !== "cancelled" || decision.actor !== "owner" ||
      decision.ts !== row.finished_at || decision.ts < (hold ?? wait).ts || decision.detail !== JSON.stringify(identity))) return;
  return { ...identity, wait, accepted_action: start.id };
}

function planningCloseCandidate(sqlite: Database, item: string, checkout: string) {
  if (currentActor()?.kind !== "owner" || process.env.LOKI_HUB_GOALS !== "1" || queueSettings(sqlite).halted) return;
  const row = sqlite.query("select * from queue_items where id=? and kind='goal'").get(item) as Row | null;
  if (!row?.org_id || !row.lease_owner || !unsettledGoal(row) || queueSettings(sqlite, row.org_id).halted) return;
  const a = localAssignmentFor(sqlite, row), pin = localItemPin(sqlite, row);
  if (!a || !pin || a.receiver_sha256 !== pin.receiver?.receiver_sha256) return;
  const request = retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
  if (!request?.assignment || !localCheckoutMatches(sqlite, a, checkout, request.checkout_sha256)) return;
  const progress = readGoalProgress(sqlite, item, "recovery");
  if (progress?.phase !== "planning" || !progress.start_watch) return;
  const assignment_sha256 = request.assignment.assignment_sha256, start_watch = progress.start_watch;
  const fence = planningFence(sqlite, row, assignment_sha256, start_watch);
  if (!fence) return;
  const { wait, accepted_action, ...identity } = fence;
  const unchanged = () => {
    const roster = pin.writers ?? pin.receiver;
    if (roster && (!writerBudget(sqlite, roster.members, pin.requester) ||
        !sameWriterCheckouts(checkout, roster, true))) return false;
    if (pin.receiver && !retainedGoalCheckouts(sqlite, a, checkout)) return false;
    const checkpoint = planningCheckpoint(checkout, pin.goal, request, pin.provider, pin.model);
    return !!checkpoint && wait.detail === JSON.stringify({ assignment_sha256, accepted_action, start_watch,
      plan_revision: checkpoint.plan_revision, record_sha256: checkpoint.record_sha256 });
  };
  if (!unchanged()) return;
  const preview = { review_sha256: identity.review_sha256, worker: row.lease_owner, lease_epoch: 1,
    plan_revision: identity.plan_revision, start_watch };
  return { identity, progress, preview, row, unchanged };
}

/** Release a planning-only reservation. Never replay work, reassign the old
 * goal, erase its record, or report a successful worker completion. */
export function closeGoalPlanning(sqlite: Database, checkout: string, assignment: string, item: string, review: string, readOnly: boolean) {
  if (currentActor()?.kind !== "owner" || !/^[a-f0-9]{64}$/.test(assignment) || !/^[a-f0-9]{64}$/.test(review)) return;
  const receipt = () => {
    const decision = retainedOwnerDecision(sqlite, item, "planning_closure", checkout);
    if (decision?.assignment_sha256 !== assignment || decision.review_sha256 !== review) return;
    return { closed: true, item_id: item, assignment_sha256: assignment, review_sha256: review };
  };
  try {
    if (readOnly) return sqlite.transaction(receipt)();
    return sqlite.transaction(() => {
      const candidate = planningCloseCandidate(sqlite, item, checkout);
      if (candidate?.identity.assignment_sha256 !== assignment || candidate.identity.review_sha256 !== review) return;
      const now = new Date().toISOString(), row = candidate.row;
      const changed = sqlite.query(`update queue_items set state='cancelled',result=?,finished_at=?,updated_at=?,
        lease_token_sha256=null,lease_expires_at=null,held_at=null,held_reason=null,held_cause=null
        where id=? and org_id=? and kind='goal' and lease_epoch=1 and state=? and updated_at=? and result is null
        and finished_at is null and ((state='leased' and lease_expires_at<=?) or (state='queued' and held_cause='unknown_act'))`)
        .run(CLOSED_PLAN, now, now, item, row.org_id!, row.state, row.updated_at, now).changes;
      if (changed !== 1) return;
      recordGoalOwnerAction(sqlite, { ts: now, org: row.org_id!, kind: "queue.goal_planning_closed", target: item,
        result: "cancelled", detail: JSON.stringify(candidate.identity) });
      const saved = receipt();
      if (!saved || !candidate.unchanged()) throw new Error("Cannot reopen the planning closure");
      return saved;
    }).immediate();
  } catch { return; }
}

/** Bind the original operation keys and last fence. This is an owner record,
 * separate from a worker's original finish receipt. */
function settlementIdentity(sqlite: Database, row: Row, result: string, assignment_sha256: string, receiver: boolean) {
  const lease = goalReceiptKey(row, "lease"), finish = goalReceiptKey(row, "finish");
  if (row.kind !== "goal" || !row.org_id || !row.lease_owner || !lease || !finish || row.lease_epoch !== 1 ||
      sqlite.query("select 1 from actions where target=? and kind='queue.finish_receipt'").get(finish)) return;
  const anchor = sqlite.query(`select id,ts,actor,kind,result,detail from actions where org_id=? and target=?
    and kind in ('goal.output','queue.hold','queue.cancel','queue.complete') order by id desc limit 1`)
    .get(row.org_id, row.id) as { id: number; ts: string; actor: string; kind: string; result: string; detail: string } | null;
  if (!anchor || !["goal.output", "queue.hold"].includes(anchor.kind) ||
      (row.state === "queued" && (anchor.kind !== "queue.hold" || row.held_at !== anchor.ts)) ||
      (row.state === "leased" && anchor.kind !== "goal.output")) return;
  if (receiver) {
    // One output, optionally followed by one hold. A later hold cannot
    // supersede a conflicting end, or move an output inside the lease.
    const [output, hold, extra] = sqlite.query(`select id,ts,actor,kind,result,detail from actions where org_id=? and target=?
      and kind in ('goal.output','queue.hold','queue.cancel','queue.complete','queue.fail','queue.release',
        'queue.expire','queue.unhold','queue.goal_planning_closed','queue.paired_settled') order by id limit 3`)
      .all(row.org_id, row.id) as (typeof anchor)[];
    if (extra || output?.kind !== "goal.output" || (hold ?? output).id !== anchor.id ||
        (row.state === "leased" && !outputBeforeExpiry(output.ts, row.lease_expires_at))) return;
    if (hold) {
      const detail = parseOnce(hold.detail, "goal hold") as { cause?: string; reason?: string; transition?: string } | null;
      if (hold.kind !== "queue.hold" || hold.result !== "held" || hold.ts < output.ts ||
          new Date(hold.ts).toISOString() !== hold.ts || hold.ts > (row.finished_at ?? new Date().toISOString()) ||
          detail?.cause !== "unknown_act" || detail.reason !== GOAL_REVIEW ||
          !["cancel", "expire", "hold", "fail", "release"].includes(detail.transition ?? "") ||
          (detail.transition === "expire" && (hold.actor !== HUB_SERVICE ||
            hold.detail !== JSON.stringify({ cause: "unknown_act", reason: GOAL_REVIEW, transition: "expire" })))) return;
    }
  }
  const result_sha256 = sha(result);
  const review_sha256 = sha(JSON.stringify(["loki.goal.settlement/1", row.org_id, row.id, row.repo, row.trace_id,
    row.lease_owner, row.lease_epoch, lease, finish, assignment_sha256, result_sha256,
    anchor.id, anchor.ts, anchor.actor, anchor.kind, anchor.result, anchor.detail]));
  return { assignment_sha256, review_sha256, result_sha256, worker: row.lease_owner, lease_epoch: 1, anchor: anchor.id };
}

/** Owner preview only. Never dispatch, renew or infer an absent output. */
function executionReview(sqlite: Database, item: string, checkout: string) {
  if (currentActor()?.kind !== "owner" || process.env.LOKI_HUB_GOALS !== "1" || queueSettings(sqlite).halted) return;
  const row = sqlite.query("select * from queue_items where id=? and kind='goal'").get(item) as Row | null;
  if (!row?.org_id || !row.lease_owner || !unsettledGoal(row) || queueSettings(sqlite, row.org_id).halted) return;
  const a = localAssignmentFor(sqlite, row), pin = localItemPin(sqlite, row);
  if (!a || !pin || a.receiver_sha256 !== pin.receiver?.receiver_sha256 || stoppedFor(sqlite, { org: a.org, goal: a.goal_sha256.slice(0, 16) })) return;
  const request = retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
  if (!request?.assignment || !localCheckoutMatches(sqlite, a, checkout, request.checkout_sha256)) return;
  const progress = readGoalProgress(sqlite, item, "recovery");
  if (progress?.phase !== "executing" || !progress.resume_watch || !progress.plan_revision || !progress.hub_plan_sha256) return;
  const kept = sqlite.query("select detail from actions where org_id=? and target=? and kind='goal.output'")
    .get(a.org, item) as { detail: string } | null;
  if (!kept && pin.receiver) {
    // Reconstruct the same hold before the expiry sweep and on later Hub restarts.
    // No checkout file, even a signed one, is evidence of a timely Hub admission.
    const finish = goalReceiptKey(row, "finish");
    if (!finish || pin.receiver.receiver_sha256 !== request.assignment.receiver_sha256 ||
        sqlite.query("select 1 from actions where target=? and kind='queue.finish_receipt'").get(finish)) return;
    const [event, extra] = sqlite.query(`select kind,ts,actor,result,detail from actions where org_id=? and target=?
      and kind in ('queue.hold','queue.cancel','queue.complete','queue.fail','queue.release','queue.expire',
        'queue.unhold','queue.goal_planning_closed','queue.goal_settled','queue.paired_settled') limit 2`)
      .all(a.org, item) as { kind: string; ts: string; actor: string; result: string; detail: string }[];
    if (row.state === "leased") {
      if (event) return;
    } else if (extra || event?.kind !== "queue.hold" || event.result !== "held" || event.actor !== HUB_SERVICE ||
        event.ts !== row.held_at || event.ts < progress.updated_at || event.ts > new Date().toISOString() ||
        event.detail !== JSON.stringify({ cause: "unknown_act", reason: GOAL_REVIEW, transition: "expire",
          output_hold: NO_RECEIVER_OUTPUT })) return;
    return { kind: "missing" as const, progress, a, request, goal: pin.goal, hold: { ...NO_RECEIVER_OUTPUT, worker: row.lease_owner,
      lease_epoch: 1 as const, plan_revision: progress.plan_revision, resume_watch: progress.resume_watch,
      receiver: { receiver_sha256: pin.receiver.receiver_sha256, members: pin.receiver.members } } };
  }
  if (!kept?.detail) return;
  const output = goalOutputFor(sqlite, row, kept.detail, progress);
  if (!output || JSON.stringify(output) !== kept.detail || output.assignment_sha256 !== request.assignment.assignment_sha256) return;
  const identity = settlementIdentity(sqlite, row, kept.detail, request.assignment.assignment_sha256, !!pin.receiver);
  if (!identity) return;
  const refs = { resume_watch: progress.resume_watch, plan_revision: progress.plan_revision, hub_plan_sha256: progress.hub_plan_sha256 };
  if (pin.receiver?.receiver_sha256 !== output.receiver_sha256 || request.assignment.receiver_sha256 !== output.receiver_sha256) return;
  if (pin.receiver && !retainedReceiverBytesMatch(sqlite, checkout, a, pin.goal, request, refs, kept.detail)) return;
  if (pin.writers && (pin.writers.workspace_sha256 !== output.workspace_sha256 || typeof output.heads_sha256 !== "string")) return;
  const preview = { review_sha256: identity.review_sha256, result_sha256: identity.result_sha256, worker: row.lease_owner, lease_epoch: 1,
    integrated_head: output.integrated_head, composite_sha256: output.composite_sha256, plan_revision: refs.plan_revision,
    ...(pin.receiver ? { receiver: { receiver_sha256: pin.receiver.receiver_sha256, members: pin.receiver.members } } : {}),
    ...(pin.writers ? { workspace: { workspace_sha256: pin.writers.workspace_sha256, members: pin.writers.members },
      heads_sha256: output.heads_sha256 } : {}) };
  return { kind: "settlement" as const, a, request, goal: pin.goal, progress, refs, row, preview, identity, result: kept.detail };
}

function settlementCandidate(sqlite: Database, item: string, checkout: string) {
  const review = executionReview(sqlite, item, checkout);
  return review?.kind === "settlement" ? review : undefined;
}

/** A local seal may exist without the Hub ever admitting it. This read cannot turn one into the other. */
async function missingGoalEvidence(sqlite: Database, checkout: string, item: string, assignment: string) {
  try {
    const before = executionReview(sqlite, item, checkout);
    if (before?.kind !== "missing" || before.request.assignment?.assignment_sha256 !== assignment ||
        !retainedGoalCheckouts(sqlite, before.a, checkout)) return;
    const { plan_revision, resume_watch, receiver } = before.hold;
    const hub_plan_sha256 = before.progress.hub_plan_sha256;
    if (!hub_plan_sha256) return;
    const refs = { plan_revision, resume_watch, hub_plan_sha256 };
    const observed = await inspectRetainedGoalOutput(sqlite, checkout, before.a, before.goal, before.request, refs);
    const after = executionReview(sqlite, item, checkout);
    if (after?.kind !== "missing" || !isDeepStrictEqual(before, after) ||
        !retainedGoalCheckouts(sqlite, before.a, checkout)) return;
    const matched = observed && retainedGoalOutputCurrent(sqlite, checkout, before.a, before.goal, before.request, refs, observed);
    return { state: matched ? "local_only" : "unconfirmed", item_id: item, assignment_sha256: assignment,
      plan_revision, resume_watch, receiver_sha256: receiver.receiver_sha256 };
  } catch { return; }
}

/** Recover a signed local output without impersonating the worker. A lost
 * reply can be reopened using the same owner, assignment and review pins. */
export async function settleGoal(sqlite: Database, checkout: string, assignment: string, item: string, review: string, readOnly: boolean) {
  if (currentActor()?.kind !== "owner" || !/^[a-f0-9]{64}$/.test(assignment) || !/^[a-f0-9]{64}$/.test(review)) return;
  if (pairedRead.getStore()) return;
  if (pairedOwnerItem(sqlite, item)) {
    const proof = await retainedPairedRead(sqlite, checkout, item, { assignment, review, readOnly });
    if (proof?.state !== "settled" || proof.assignment_sha256 !== assignment || proof.review_sha256 !== review) return;
    return { settled: true, item_id: item, assignment_sha256: assignment, review_sha256: review, result_sha256: proof.result_sha256 };
  }
  const receipt = () => {
    const decision = retainedOwnerDecision(sqlite, item, "settlement", checkout);
    if (decision?.assignment_sha256 !== assignment || decision.review_sha256 !== review || !decision.result_sha256) return;
    return { settled: true, item_id: item, assignment_sha256: assignment, review_sha256: review, result_sha256: decision.result_sha256 };
  };
  try {
    if (readOnly) return sqlite.transaction(receipt)();
    const before = sqlite.transaction(() => settlementCandidate(sqlite, item, checkout))();
    if (!before || before.identity.assignment_sha256 !== assignment || before.identity.review_sha256 !== review) return;
    const verified = await inspectRetainedGoalOutput(sqlite, checkout, before.a, before.goal, before.request, before.refs);
    if (!verified || JSON.stringify(verified) !== before.result) return;
    return sqlite.transaction(() => {
      const fresh = settlementCandidate(sqlite, item, checkout);
      if (!fresh || fresh.identity.review_sha256 !== review || fresh.identity.assignment_sha256 !== assignment ||
          fresh.result !== before.result || !retainedGoalOutputCurrent(sqlite, checkout, fresh.a, fresh.goal, fresh.request, fresh.refs, verified)) return;
      const now = new Date().toISOString(), r = fresh.row;
      const updated = sqlite.query(`update queue_items set state='done',result=?,finished_at=?,updated_at=?,
        lease_token_sha256=null,lease_expires_at=null,held_at=null,held_reason=null,held_cause=null
        where id=? and org_id=? and kind='goal' and lease_epoch=1 and state=? and updated_at=? and result is null
        and finished_at is null and ((state='leased' and lease_expires_at<=?) or (state='queued' and held_cause='unknown_act'))`)
        .run(fresh.result, now, now, item, fresh.a.org, r.state, r.updated_at, now).changes;
      if (updated !== 1) return;
      recordGoalOwnerAction(sqlite, { ts: now, org: fresh.a.org, kind: "queue.goal_settled", target: item, result: "settled",
        detail: JSON.stringify(fresh.identity) });
      const saved = receipt();
      if (!saved) throw new Error("Cannot reopen the owner settlement");
      return saved;
    }).immediate();
  } catch { return; }
}

/** A direct finish, including one from a rejoined worker, must independently
 * reopen the approved output. No write lock is held during receipt checks. */
async function inspectGoalFinish(sqlite: Database, item: string, checkout: string, body: Record<string, unknown>) {
  try {
    const row = sqlite.query("select * from queue_items where id=? and kind='goal' and state in ('leased','done')").get(item) as Row | null;
    if (row?.state === "done") {
      const repo = row.repo;
      if (!repo || !savedReceiver(sqlite, item)) return;
      // The original operation receipt authenticates this replay in finish().
      // Corroborate the same bytes as work-goal status without recovering a lease.
      return (result: string) => {
        const current = localGoalStatus(sqlite, item, { repo, lease_operation_id: goalOperationId("lease", repo, item),
          finish_operation_id: body.operation_id }, checkout);
        return current?.state === "committed" && "output" in current && JSON.stringify(current.output) === result;
      };
    }
    if (!row?.lease_token_sha256 || row.lease_epoch !== body.lease_epoch || typeof body.lease_token !== "string" ||
        !sameHash(sha(body.lease_token), row.lease_token_sha256) || !currentLeaseScope(sqlite, row, new Date())) return;
    const a = localAssignmentFor(sqlite, row), pin = localItemPin(sqlite, row);
    const request = a && retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
    if (!a || !pin || !request?.assignment || !localCheckoutMatches(sqlite, a, checkout, request.checkout_sha256)) return;
    const opened = reopenWorkerOutput(sqlite, a);
    if (!opened || !("output" in opened) || !opened.output || JSON.stringify(body.result) !== JSON.stringify(opened.output)) return;
    const { resume_watch, plan_revision, hub_plan_sha256 } = opened.refs;
    if (!resume_watch || !plan_revision || !hub_plan_sha256) return;
    const refs = { resume_watch, plan_revision, hub_plan_sha256 };
    const verified = await inspectRetainedGoalOutput(sqlite, checkout, a, pin.goal, request, refs);
    if (!verified || JSON.stringify(verified) !== JSON.stringify(opened.output)) return;
    return (result: string) => JSON.stringify(verified) === result && localCheckoutMatches(sqlite, a, checkout, request.checkout_sha256) &&
      retainedGoalOutputCurrent(sqlite, checkout, a, pin.goal, request, refs, verified);
  } catch { return; }
}

/** Rotate the ephemeral handle on an authenticated rejoin. The durable
 * worker, epoch, expiry, claim, plan, watches and operation keys do not move. */
export function continueLocalGoal(sqlite: Database, item: string, body: Record<string, unknown>, checkout: string) {
  try {
    const { continuation, ...request } = body;
    if (typeof continuation !== "string" || !/^[a-f0-9]{64}$/.test(continuation)) return;
    return sqlite.transaction(() => {
      const row = sqlite.query("select * from queue_items where id=? and kind='goal' and state='leased'").get(item) as Row | null;
      if (!row?.lease_token_sha256 || !row.lease_actor || !row.lease_expires_at || !row.org_id) return;
      const status = localGoalStatus(sqlite, item, request, checkout);
      if (!status || !("continuation" in status) || status.state !== "active" ||
          !("phase" in status) || !("assignment_sha256" in status) ||
          status.continuation !== continuation || !(Date.parse(row.lease_expires_at) > Date.now())) return;
      const token = randomBytes(24).toString("base64url"), now = new Date().toISOString();
      const changed = sqlite.query(`update queue_items set lease_token_sha256=?, updated_at=?
        where id=? and org_id=? and state='leased' and lease_actor=? and lease_token_sha256=? and
        lease_epoch=1 and lease_expires_at=? and lease_expires_at>?`)
        .run(sha(token), now, item, row.org_id, row.lease_actor, row.lease_token_sha256, row.lease_expires_at, now).changes;
      if (changed !== 1) return;
      recordAction(sqlite, { org: row.org_id, kind: "queue.goal_rejoined", ts: now, target: item,
        result: "continued", detail: JSON.stringify({ lease_epoch: 1, phase: status.phase, assignment_sha256: status.assignment_sha256 }) });
      return { item: itemOut(row), lease_token: token, lease_epoch: 1, lease_expires_at: row.lease_expires_at,
        continuation, assignment_sha256: status.assignment_sha256 };
    }).immediate();
  } catch { return; }
}

/** A local worker offers one authenticated, already leased brief. Owner
 * acceptance and program execution are separate from this transaction. */
export function bindLocalGoalClaim(sqlite: Database, spec: LocalGoalSpec & LocalGoalJob & {
  workerCredential: string; leaseToken: string; agreement: OutcomeExpectation;
}): GoalAssignment | null {
  try {
    const actor = resolveToken(dbOf(sqlite), spec.workerCredential, new Date());
    if (actor?.kind !== "service") return null;
    return actorStore.run(actor, () => bindCurrentWorker(sqlite, spec));
  } catch { return null; }
}

function bindCurrentWorker(sqlite: Database, spec: LocalGoalSpec & LocalGoalJob & {
  leaseToken: string; agreement: OutcomeExpectation;
}): GoalAssignment | null {
  try {
    if (process.env.LOKI_HUB_GOALS !== "1") return null;
    const expected = outcomeInput(spec.agreement, programKey(spec.goal));
    if (!expected || expected.owner !== spec.requester || expected.request_ref !== "req-" + spec.invocation) return null;
    return sqlite.transaction(() => {
      const now = new Date(), actor = currentActor();
      if (actor?.kind !== "service" || actor.role !== "worker" || actor.orgId !== spec.org || !actor.scopes.includes("queue:work")) return null;
      const row = held(sqlite, spec.item, spec.leaseToken, now);
      if (isResult(row) || !row.lease_expires_at || !(Date.parse(row.lease_expires_at) > now.getTime()) ||
          !Number.isSafeInteger(spec.lease_epoch) || row.lease_epoch !== spec.lease_epoch) return null;
      const physical = goalCheckoutPin(spec.checkout, spec.repo);
      if (!physical) return null;
      const writers = savedRoster(sqlite, row.id);
      if (writers === null || (writers && !sameWriterCheckouts(spec.checkout, writers, !offlineGoalClaims(sqlite, spec).length))) return null;
      const { checkout_sha256, checkout_identity_sha256 } = physical;
      if (!goalLeaseReceipt(sqlite, row, checkout_sha256, checkout_identity_sha256)) return null;
      const proof = localClaimProof(sqlite, row, spec, { checkout_sha256, provider: spec.provider, model: spec.model, expectation_sha256: outcomeId(expected) });
      if (!proof || spec.goal !== proof.goal || proof.actor !== actor.label || !goalAssignmentOfLease(sqlite, proof.assignment)) return null;
      const a = proof.assignment;
      if (offlineGoalClaims(sqlite, a).length) return localGoalClaimCurrent(sqlite, a) ? a : null;
      if (sqlite.query("select 1 from actions where org_id=? and target=? and kind in ('goal.start','goal.drive','goal.resume')").get(a.org, a.item)) return null;
      recordAction(sqlite, { org: a.org, target: a.item, kind: OFFLINE_GOAL_CLAIM, result: "bound",
        actor: actor.label, ts: now.toISOString(), detail: proof.detail });
      if (!liveGoalAssignment(sqlite, a)) throw new Error("Local goal claim was not retained");
      return a;
    }).immediate();
  } catch { return null; }
}

/** Only the loopback rendezvous may offer an item. The authenticated actor,
 * stored operator request and current lease supply every field except checkout. */
export function offerLocalItem(sqlite: Database, item: string, credentials: { lease_token: string; lease_epoch: number }, checkout: string) {
  const actor = currentActor();
  if (process.env.LOKI_HUB_GOALS !== "1" || actor?.kind !== "service" || actor.role !== "worker" ||
      !actor.scopes.includes("queue:work")) return null;
  try {
    return sqlite.transaction(() => {
      const row = held(sqlite, item, credentials.lease_token, new Date());
      if (isResult(row) || row.org_id !== actor.orgId || !row.lease_owner || !row.lease_expires_at ||
          credentials.lease_epoch !== row.lease_epoch) return null;
      const pin = localItemPin(sqlite, row);
      if (!pin) return null;
      const assignment = bindCurrentWorker(sqlite, { ...pin, item, checkout, leaseToken: credentials.lease_token,
        lease_epoch: credentials.lease_epoch });
      if (!assignment) return null;
      return { assignment, agreement: pin.agreement, goal: pin.goal, provider: pin.provider, model: pin.model,
        lease_expires_at: row.lease_expires_at, worker: row.lease_owner };
    }).immediate();
  } catch { return null; }
}

type DecisionCheckouts = { repo: string; home: GoalCheckoutPin; writers: () => ReturnType<typeof goalWorkspaceIdentity> };
export function localCheckoutMatches(sqlite: Database, a: GoalAssignment, checkout: string, expected: unknown, observed?: DecisionCheckouts): boolean {
  if (observed && observed.repo !== a.repo) return false;
  const pin = observed?.home ?? goalCheckoutPin(checkout, a.repo);
  const grant = savedWriters(sqlite, a.item), receiver = savedReceiver(sqlite, a.item);
  if (receiver === null || receiver?.receiver_sha256 !== a.receiver_sha256 ||
      (receiver && (grant !== undefined || !sameWriterCheckouts(checkout, receiver))) ||
      grant === null || grant?.workspace_sha256 !== a.workspace_sha256 ||
      grant && !(observed ? matchesWriterPins(grant, observed.writers()) : sameWriterCheckouts(checkout, grant))) return false;
  const row = sqlite.query("select * from queue_items where id=? and org_id=? and kind='goal'").get(a.item, a.org) as Row | null;
  return !!pin && !!row && expected === pin.checkout_sha256 &&
    !!goalLeaseReceipt(sqlite, row, pin.checkout_sha256, pin.checkout_identity_sha256);
}

type DecisionKind = "planning_closure" | "settlement";

// An exact owner lookup may locate an ordinary worker finish. It is neither
// an owner settlement nor a business observation. Never scan the inbox for it.
function retainedWorkerCompletion(sqlite: Database, checkout: string, row: Row,
    pin: NonNullable<ReturnType<typeof localItemPin>>, progress: NonNullable<ReturnType<typeof goalAssignmentProgress>>) {
  const proof = progress.terminal;
  if (currentActor()?.kind !== "owner" || process.env.LOKI_HUB_GOALS !== "1" || row.state !== "done" ||
      !row.finished_at || !row.result || progress.phase !== "committed" || !proof || progress.updated_at !== row.finished_at ||
      proof.output_sha256 !== sha(row.result) || progress.result_sha256 !== proof.output_sha256 ||
      !progress.resume_watch || !progress.plan_revision || !progress.hub_plan_sha256 ||
      sqlite.query(`select 1 from actions where org_id=? and target=? and kind in
        ('queue.hold','queue.cancel','queue.fail','queue.release','queue.expire','queue.unhold',
         'queue.goal_planning_closed','queue.goal_settled','queue.paired_settled') limit 1`).get(pin.org, row.id)) return;
  const a = localAssignmentFor(sqlite, row), request = a && retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
  if (!a || !request?.assignment || request.assignment.assignment_sha256 !== proof.assignment_sha256 ||
      a.expectation_sha256 !== proof.outcome_id || a.worker_claim_sha256 !== progress.worker_claim_sha256 ||
      !localCheckoutMatches(sqlite, a, checkout, request.checkout_sha256)) return;
  // The worker's committed receipt already binds the verified output. Reopen
  // those exact checkout, approval, composite and child bytes before linking.
  const output = parseOnce(row.result, "committed goal") as WorkerOutput;
  const refs = { resume_watch: progress.resume_watch, plan_revision: progress.plan_revision, hub_plan_sha256: progress.hub_plan_sha256 };
  if (JSON.stringify(output) !== row.result || !retainedGoalOutputCurrent(sqlite, checkout, a, pin.goal, request, refs, output)) return;
  return { item_id: row.id, repo: pin.repo, program_id: a.goal_sha256.slice(0, 16),
    assignment_sha256: proof.assignment_sha256, result_sha256: proof.output_sha256, finished_at: row.finished_at };
}

// Shared by the exact reply endpoints and the owner inbox. This reopens
// historical decisions only. It does not authorize new work or delivery.
function retainedOwnerDecision(sqlite: Database, item: string, kind: DecisionKind, checkout: string, observed?: DecisionCheckouts) {
  if (currentActor()?.kind !== "owner" || process.env.LOKI_HUB_GOALS !== "1") return;
  const settlement = kind === "settlement";
  const row = sqlite.query("select * from queue_items where id=? and kind='goal' and state=?")
    .get(item, settlement ? "done" : "cancelled") as Row | null;
  if (!row?.result || !row.org_id || !row.finished_at || (observed && row.repo !== observed.repo) ||
      !authorizedGoalWorker(sqlite, row.org_id, item, row)) return;
  const progress = goalAssignmentProgress(sqlite, item);
  if (progress?.phase !== (settlement ? "settled" : "cancelled") || !progress.review_sha256 ||
      progress.updated_at !== row.finished_at || !!progress.result_sha256 !== settlement) return;
  const a = localAssignmentFor(sqlite, row), request = a && retainedOwnerGoal(sqlite, a.invocation)?.goal_request;
  if (!a || !request?.assignment || a.receiver_sha256 !== request.assignment.receiver_sha256 ||
      !localCheckoutMatches(sqlite, a, checkout, request.checkout_sha256, observed)) return;
  if (a.receiver_sha256 && settlement) {
    const pin = localItemPin(sqlite, row);
    if (!pin?.receiver || !retainedReceiverBytesMatch(sqlite, checkout, a, pin.goal, request, progress, row.result)) return;
  }
  return { assignment_sha256: request.assignment.assignment_sha256, review_sha256: progress.review_sha256,
    program_id: a.goal_sha256.slice(0, 16), repo: a.repo, finished_at: row.finished_at,
    ...(settlement ? { result_sha256: progress.result_sha256 } : {}) };
}

/** A lost tab discards the original request body. Discover only recent owner
 * decisions, never infer a settlement from a generic completed worker item.
 * Limit both indexed tails before filtering, including on a quiet Hub. */
function recentOwnerDecisions(sqlite: Database, checkout?: string) {
  if (currentActor()?.kind !== "owner") return {};
  try {
    const limit = 8;
    type Candidate = { kind: DecisionKind; item_id: string; finished_at: string };
    const candidates = new Map<string, Candidate>();
    const ambiguous = new Set<string>();
    const rows = sqlite.query(`select target as item_id, ts as finished_at,
      case when kind='queue.goal_settled' then 'settlement' else 'planning_closure' end as kind
      from (select target,ts,kind from actions order by id desc limit 256) tail
      where kind in ('queue.goal_settled','queue.goal_planning_closed')`).all() as Candidate[];
    for (const row of rows) {
      if (candidates.has(row.item_id)) ambiguous.add(row.item_id);
      candidates.set(row.item_id, row);
    }
    // The cancellation marker can survive a missing audit. In that case
    // retain a redacted, unconfirmed item instead of claiming closure.
    const closed = sqlite.query(`select id as item_id, finished_at, 'planning_closure' as kind from
      (select id,kind,finished_at,result from queue_items where state='cancelled' order by finished_at desc limit 32) tail
      where kind='goal' and result=?`).all(CLOSED_PLAN) as Candidate[];
    for (const row of closed) {
      const prior = candidates.get(row.item_id);
      if (prior && (prior.kind !== row.kind || prior.finished_at !== row.finished_at)) ambiguous.add(row.item_id);
      candidates.set(row.item_id, row);
    }
    if (!candidates.size) return {};
    // Cache physical reads only within this read-only snapshot. Never reuse
    // them to authorize a POST or another request.
    let observed: DecisionCheckouts | undefined;
    if (checkout) try {
      const repo = approvedSlugOnHost(readOriginUrl(checkout)), home = repo && goalCheckoutPin(checkout, repo);
      let writers: ReturnType<typeof goalWorkspaceIdentity> | undefined;
      if (repo && home) observed = { repo, home, writers: () => writers === undefined ? (writers = goalWorkspaceIdentity(checkout)) : writers };
    } catch { /* No checkout proof. Keep all decisions unconfirmed. */ }
    const recent_decisions = [...candidates.values()].sort((a, b) => b.finished_at.localeCompare(a.finished_at) ||
      a.item_id.localeCompare(b.item_id)).slice(0, limit).map(candidate => {
      const { item_id, kind, finished_at } = candidate;
      if (!/^q-[a-f0-9-]{36}$/.test(item_id) || new Date(finished_at).toISOString() !== finished_at ||
          Date.parse(finished_at) > Date.now()) throw new Error("Invalid decision identity");
      if (checkout && observed && !ambiguous.has(item_id)) try {
        const decision = retainedOwnerDecision(sqlite, item_id, kind, checkout, observed);
        if (decision?.finished_at === finished_at) return { item_id, kind, confirmed: true, ...decision };
      } catch { /* Unavailable evidence is never an owner acknowledgement. */ }
      return { item_id, kind, finished_at, confirmed: false };
    });
    return { recent_decisions, recent_more: candidates.size > limit };
  } catch { return { recent_unavailable: true }; }
}

/** A receiver is never a second writer. Reopen the original local worker
 * finish or its exact owner settlement, including both current permissions. */
export function terminalReceiverResult(sqlite: Database, checkout: string, a: GoalAssignment, request: LocalGoal) {
  const assignment = request.assignment;
  if (currentActor()?.kind !== "owner" || process.env.LOKI_HUB_GOALS !== "1" || !a.receiver_sha256 ||
      !assignment || assignment.receiver_sha256 !== a.receiver_sha256 || assignment.workspace_sha256 !== undefined ||
      a.workspace_sha256 !== undefined || request.request_ref !== a.invocation || a.lease_epoch !== 1) return null;
  try {
    return sqlite.transaction(() => {
      const row = sqlite.query("select * from queue_items where id=? and org_id=? and kind='goal' and state='done'")
        .get(a.item, a.org) as Row | null;
      if (!row?.result || row.repo !== a.repo || row.trace_id !== a.trace_id || queueSettings(sqlite).halted ||
          queueSettings(sqlite, a.org).halted || !authorizedGoalWorker(sqlite, a.org, a.item, row) ||
          !matchesLocalGoal(retainedOwnerGoal(sqlite, a.invocation), request) || !localGoalClaimCurrent(sqlite, a)) return null;
      const pin = localItemPin(sqlite, row);
      if (!pin?.receiver || pin.receiver.receiver_sha256 !== a.receiver_sha256 ||
          !writerBudget(sqlite, pin.receiver.members, a.requester)) return null;
      const progress = goalAssignmentProgress(sqlite, a.item);
      if (!progress || progress.worker_claim_sha256 !== a.worker_claim_sha256 || progress.result_sha256 !== sha(row.result)) return null;
      const receipt = progress.phase === "committed" ? retainedWorkerCompletion(sqlite, checkout, row, pin, progress) :
        progress.phase === "settled" ? retainedOwnerDecision(sqlite, a.item, "settlement", checkout) : undefined;
      if (!receipt || receipt.assignment_sha256 !== assignment.assignment_sha256 ||
          receipt.result_sha256 !== progress.result_sha256) return null;
      // Preserve the distinction between a worker receipt and owner review
      // even when both would name the same output bytes.
      return { result: row.result, progress };
    })();
  } catch { return null; }
}

/** Local rehearsal can consume an existing writer result only while the
 * initiating operator, worker, declared checkouts and original grant remain
 * current. This read never creates or restores an execution lease. */
export function terminalWriterResult(sqlite: Database, checkout: string, a: GoalAssignment, request: LocalGoal): string | null {
  if (currentActor()?.kind !== "owner" || !a || a.receiver_sha256 || !request.assignment || request.assignment.receiver_sha256 ||
      request.assignment.workspace_sha256 !== a.workspace_sha256 || request.request_ref !== a.invocation || a.lease_epoch !== 1 ||
      process.env.LOKI_HUB_GOALS !== "1" || process.env.LOKI_HUB_GOAL_WRITERS !== "1") return null;
  try {
    return sqlite.transaction(() => {
      const row = sqlite.query("select * from queue_items where id=? and org_id=? and kind='goal' and state='done'")
        .get(a.item, a.org) as Row | null;
      const saved = retainedOwnerGoal(sqlite, a.invocation);
      if (!row?.result || !row.finished_at || row.repo !== a.repo || row.trace_id !== a.trace_id || row.lease_epoch !== 1 ||
          row.lease_token_sha256 !== null || row.lease_expires_at !== null || row.held_at || row.held_reason || row.held_cause ||
          row.attempts !== 0 || row.losses || row.last_error || queueSettings(sqlite).halted || queueSettings(sqlite, a.org).halted ||
          stoppedFor(sqlite, { org: a.org, goal: a.goal_sha256.slice(0,16) }) || !matchesLocalGoal(saved, request) ||
          goalAssignmentIdentity(sqlite, a)?.assignment_sha256 !== request.assignment?.assignment_sha256 ||
          !authorizedGoalWorker(sqlite, a.org, a.item, row) || !localGoalClaimCurrent(sqlite, a) ||
          !localCheckoutMatches(sqlite, a, checkout, request.checkout_sha256)) return null;
      const grant = savedWriters(sqlite, a.item);
      if (grant === null || (a.workspace_sha256 ? grant?.workspace_sha256 !== a.workspace_sha256 : grant !== undefined) ||
          !writerBudget(sqlite, grant?.members ?? [{ repo: a.repo }], a.requester)) return null;
      const progress = goalAssignmentProgress(sqlite, a.item);
      // A single repository needs the worker's original committed finish.
      // An owner settlement on an isolated copy cannot stand in for it.
      if (!progress || (progress.phase !== "committed" && !(grant && progress.phase === "settled")) ||
          progress.result_sha256 !== sha(row.result) ||
          progress.worker_claim_sha256 !== a.worker_claim_sha256) return null;
      return row.result;
    })();
  } catch { return null; }
}

export function localGoalOfferMatches(sqlite: Database, a: GoalAssignment, job: LocalGoalJob): boolean {
  try {
    if (!liveGoalAssignment(sqlite, a)) return false;
    const claim = parseJson(offlineGoalClaims(sqlite, a)[0]?.detail ?? null) as Record<string, unknown> | null;
    if (claim?.scope === "offline_local_worker") return true;
    if (claim?.scope !== "local_goal_worker" || claim.provider !== job.provider || claim.model !== job.model ||
        job.goal.trim() !== job.goal || programKey(job.goal) !== a.goal_sha256) return false;
    return localCheckoutMatches(sqlite, a, job.checkout, claim.checkout_sha256);
  } catch { return false; }
}

function hasClaimHeartbeat(sqlite: Database, row: Row, now: Date, stage: string): boolean {
  return !!row.leased_at && row.lease_epoch !== undefined && !!sqlite.query(
    "select 1 from actions where target=? and kind='queue.stage' and result=? and actor=? and ts>=? and ts<=? and json_extract(case when json_valid(detail) then detail end, '$.lease_epoch')=?")
    .get(row.id, stage, actorLabel(), row.leased_at, now.toISOString(), row.lease_epoch);
}

/** Internal offline exercise only. No HTTP route takes claim data or signing pins. */
export function retainOfflineGoalClaim(sqlite: Database, a: GoalAssignment, proof: {
  agreement: OutcomeExpectation; signedClaim: string; key: KeyObject; trustSha256: string;
  workerCredential: string; leaseToken: string;
}): boolean {
  const { agreement, signedClaim, key, trustSha256, workerCredential, leaseToken } = proof;
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519" ||
      sha(key.export({ type: "spki", format: "pem" }).toString()) !== trustSha256 ||
      Buffer.byteLength(signedClaim) > 4000 || sha(signedClaim) !== a.worker_claim_sha256) return false;
  try {
    const claim = parseOnce(signedClaim, "offline claim") as Record<string, unknown>;
    const expected = outcomeInput(agreement, a.goal_sha256);
    if (!expected || outcomeId(expected) !== a.expectation_sha256 ||
        expected.owner !== a.requester || expected.request_ref !== "req-" + a.invocation ||
        signedRecordProblem(claim, "offline claim", key) || claim.schema !== "loki.enterprise-worker-claim/1" ||
        claim.scope !== "offline_local_worker" || claim.org !== a.org || claim.repo !== a.repo || claim.change !== a.change ||
        claim.item_id !== a.item || claim.invocation_id !== a.invocation || claim.trace_id !== a.trace_id ||
        claim.request_sha256 !== a.request_sha256 || claim.lease_epoch !== a.lease_epoch || claim.receiver_sha256 !== a.receiver_sha256 ||
        typeof claim.admission_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(claim.admission_sha256)) return false;
    return sqlite.transaction(() => {
      const now = new Date(), db = dbOf(sqlite), actor = resolveToken(db, workerCredential, now);
      if (actor?.kind !== "service" || actor.role !== "worker" || actor.orgId !== a.org || !actor.scopes.includes("queue:work") ||
          !offlineGoalAdmissionCurrent(sqlite, a) || !goalAssignmentOfLease(sqlite, a)) return false;
      return actorStore.run(actor, () => {
        const row = held(sqlite, a.item, leaseToken, now);
        if (isResult(row) || staleEpoch(row, a.lease_epoch) || row.lease_owner !== claim.worker ||
            !hasClaimHeartbeat(sqlite, row, now, OFFLINE_CLAIM_STAGE)) return false;
        const detail = JSON.stringify({ scope: "offline_local_worker", ...a, admission_sha256: claim.admission_sha256, worker: row.lease_owner });
        const prior = offlineGoalClaims(sqlite, a);
        if (prior.length) return prior.length === 1 && prior[0]!.actor === actor.label &&
          prior[0]!.result === "bound" && prior[0]!.detail === detail;
        recordAction(sqlite, { kind: OFFLINE_GOAL_CLAIM, result: "bound", org: a.org, target: a.item,
          actor: actor.label, ts: now.toISOString(), detail });
        return true;
      });
    }).immediate();
  } catch { return false; }
}

/** Extend a held lease. 409 lease_lost when the token does not hold the item (expired and taken, completed, cancelled). */
/** F5 (#828): a heartbeat may carry the worker's stage (running, pushing); a change of stage is one queue.stage actions row, so the item's stage is read
 *  from its newest such row (itemView) and repeated beats of one stage write nothing. */
export function heartbeat(sqlite: Database, id: string, b: { lease_token?: unknown; lease_epoch?: unknown; lease_seconds?: unknown; stage?: unknown; checkpoint?: unknown; checkpoint_n?: unknown; start_revision?: unknown }, o: { now?: Date } = {}): QueueResult {
  if (b.checkpoint !== undefined && b.checkpoint !== null && (typeof b.checkpoint !== "string" || !/^[0-9a-f]{7,64}$/.test(b.checkpoint))) return bad("checkpoint must be a commit id");
  const n = b.checkpoint_n ?? null;
  if (n !== null && !(Number.isSafeInteger(n) && (n as number) >= 0)) return bad("checkpoint_n must be a whole number of 0 or more");
  const secs = b.lease_seconds === undefined ? 300 : Number.isInteger(b.lease_seconds) && (b.lease_seconds as number) >= 1 && (b.lease_seconds as number) <= 3600 ? (b.lease_seconds as number) : NaN;
  if (Number.isNaN(secs)) return bad("lease_seconds must be an integer from 1 to 3600");
  if (b.stage !== undefined && (typeof b.stage !== "string" || !/^[a-z][a-z _-]{0,39}$/.test(b.stage))) return bad("stage must be 1 to 40 lower-case letters, spaces, _ or -");
  const t = o.now ?? new Date();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    // the holder's token is checked first: only ordinary work can renew an expired lease; the other items are swept after
    const r = held(sqlite, id, b.lease_token, o.now ?? new Date());
    sweepExpired(sqlite, t.toISOString(), id);
    if (isResult(r)) { out = r; return; }
    const stale = staleEpoch(r, b.lease_epoch);
    if (stale) { out = stale; return; }
    const seal = pairedIntent.getStore();
    let intent_sha256: string | undefined;
    if (seal && (b.stage !== undefined || b.checkpoint !== undefined || b.checkpoint_n !== undefined ||
        b.lease_epoch !== 1 || typeof b.lease_token !== "string" || !(intent_sha256 = seal(sqlite, r, b.lease_token)))) {
      out = pairedUnavailable();
      return;
    }
    if (b.stage === LOCAL_CLAIM_STAGE) {
      const actor = currentActor();
      if (actor?.kind !== "service" || actor.role !== "worker" || !r.lease_epoch || b.lease_epoch !== r.lease_epoch ||
          !r.lease_expires_at || !(Date.parse(r.lease_expires_at) > t.getTime())) {
        out = { status: 409, body: { code: "lease_lost", error: "A local goal requires a current worker lease and epoch." } };
        return;
      }
    }
    const expires = new Date(t.getTime() + secs * 1000).toISOString();
    sqlite.query("update queue_items set lease_expires_at = ?, updated_at = ? where id = ?").run(expires, t.toISOString(), id);
    // progress is a higher count of checkpoints than the item ever had (an older runner sends no count: an id never seen on the item); it starts the lost leases and the not-now stretch again
    const checkpoint = typeof b.checkpoint === "string" ? b.checkpoint : null;
    if ((checkpoint !== null || n !== null) && hasEndings(sqlite)) {
      const seen = checkpointSeen(sqlite, id, checkpoint ?? "");
      const grew = n !== null ? (n as number) > seen.best : !seen.known;
      if (grew || !seen.known) record(sqlite, t.toISOString(), "checkpoint", id, checkpoint ?? "", { owner: r.lease_owner, checkpoint, n });
      if (grew) sqlite.query("update queue_items set losses = 0, not_now_since = null where id = ?").run(id);
      if (checkpoint !== null) sqlite.query("update queue_items set last_checkpoint = ? where id = ?").run(checkpoint, id);
    }
    if (typeof b.stage === "string" && (b.stage === LOCAL_CLAIM_STAGE
        ? !hasClaimHeartbeat(sqlite, r, t, b.stage)
        : stageOf(sqlite, id) !== b.stage || (b.stage === OFFLINE_CLAIM_STAGE && !hasClaimHeartbeat(sqlite, r, t, b.stage))))
      record(sqlite, t.toISOString(), "stage", id, b.stage, { owner: r.lease_owner, stage: b.stage,
        ...(b.stage === OFFLINE_CLAIM_STAGE || b.stage === LOCAL_CLAIM_STAGE ? { lease_epoch: r.lease_epoch } : {}) });
    const start = b.start_revision !== undefined && r.kind === "start" ? { start_revision: recordStartRevision(sqlite, r, b.start_revision, "lease") } : {};
    out = { status: 200, body: { id, lease_expires_at: expires, ...(intent_sha256 ? { intent_sha256 } : {}), ...feedbackProof(sqlite, r), ...start } };
  }).immediate();
  return out;
}

type PairedFinish = Readonly<{ org: string; item: string; lease_epoch: number; assignment_sha256: string; receiver_sha256: string;
  receipt_target: string; receipt_digest: string; result: string }>;
const pairedFinish = new AsyncLocalStorage<(store: Database, actual: PairedFinish) => boolean>();

// The paired receiver is bound before the first claim. Losing a claim and
// its drives cannot turn that scoped item into an ordinary worker finish.
function needsGoalFinish(sqlite: Database, row: Row) {
  return retainedGoal(sqlite, row);
}

/** Internal, isolated rehearsal only. One request may reopen the exact
 * signed intent in the finish transaction. No credential, file name or
 * key is passed through HTTP, and a prior committed reply needs no permit. */
export async function withOfflinePairedFinish<T>(sqlite: Database, expected: PairedFinish & { intent: string },
    reopen: () => boolean, send: () => Promise<T>): Promise<T> {
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || sqlite instanceof PgDatabase || pairedFinish.getStore())
    throw new Error("A separate local rehearsal is required.");
  const pin = Object.freeze({ ...expected });
  let available = true;
  try {
    return await pairedFinish.run((store, actual) => {
      if (!available || store !== sqlite || process.env.LOKI_ENTERPRISE_SIMULATION !== "1" ||
          Object.keys(actual).some(k => actual[k as keyof PairedFinish] !== pin[k as keyof PairedFinish])) return false;
      available = false;
      try {
        const actor = currentActor();
        if (actor?.kind !== "service" || actor.role !== "worker" || actor.orgId !== actual.org ||
            typeof pin.intent !== "string" || Buffer.byteLength(pin.intent) > 64 * 1024) return false;
        const [seal, duplicate] = store.query("select actor,result,detail from actions where org_id=? and target=? and kind='goal.finish_intent' limit 2")
          .all(actual.org, actual.item) as { actor: string; result: string; detail: string }[];
        if (!seal || duplicate || seal.actor !== actor.label || seal.result !== "sealed" ||
            seal.detail !== JSON.stringify({ intent_sha256: sha(pin.intent), lease_epoch: actual.lease_epoch })) return false;
        const original = parseOnce(pin.intent, "sealed paired intent") as Record<string, unknown>;
        return original.receipt_target === actual.receipt_target && original.receipt_digest === actual.receipt_digest &&
          JSON.stringify(original.result) === actual.result && reopen() === true;
      } catch { return false; }
    }, send);
  } finally { available = false; }
}

type PairedDecision = { assignment: string; review: string; readOnly: boolean };
type PairedLossPin = { intent_sha256: string; result: string; receipt_target: string; program_sha256: string;
  consent_sha256: string; admission_sha256: string; output_sha256: string };
type PairedReadEvidence = { intent: string; key: KeyObject; trustSha256: string };
const pairedRead = new AsyncLocalStorage<{ sqlite: Database; item: string; proof: PairedReadEvidence; active: boolean }>();
const pairedIntent = new AsyncLocalStorage<(store: Database, row: Row, token: string) => string | undefined>();
const pairedIntentKey = (org: string, item: string, digest: string) =>
  sha(JSON.stringify(["loki.paired.finish-intent/1", org, item, digest]));

function verifiedPairedIntent({ intent: raw, key, trustSha256 }: PairedReadEvidence) {
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519" ||
      sha(key.export({ type: "spki", format: "pem" }).toString()) !== trustSha256 || Buffer.byteLength(raw) > 64 * 1024) return;
  const intent = parseOnce(raw, "paired recovery intent") as Record<string, unknown>;
  const result = intent.result as Record<string, unknown>;
  const read = intent.readback as Record<string, unknown>, artifact = read?.artifact as Record<string, unknown>;
  const pin = (value: unknown): value is string => typeof value === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(value);
  if (intent.schema !== "loki.enterprise-worker-finish-intent/1" || intent.scope !== "offline_local_worker" ||
      intent.worker_signer_sha256 !== trustSha256 || signedRecordProblem(intent, "paired recovery intent", key) ||
      !result || !pin(result.receiver_sha256) || !pin(result.output_sha256) || !pin(result.claim_sha256) ||
      !pin(intent.receipt_target) || !pin(intent.receipt_digest) || !pin(intent.program_sha256) || !pin(intent.consent_sha256) ||
      !pin(intent.admission_sha256) || !pin(result.merge_sha256) || !pin(result.artifact_sha256) ||
      read?.schema !== "loki.enterprise-merge-readback/1" || read.scope !== "private_local_git_readback" ||
      read.merge_report_sha256 !== result.merge_sha256 || read.admission_sha256 !== intent.admission_sha256 ||
      read.program_sha256 !== intent.program_sha256 || artifact?.archive_sha256 !== result.artifact_sha256 ||
      artifact.commit !== result.merge_commit ||
      (read.receiver as Record<string, unknown>)?.receiver_sha256 !== result.receiver_sha256) return;
  return { intent, result, pins: { intent_sha256: sha(raw), result: JSON.stringify(result), receipt_target: intent.receipt_target,
    program_sha256: intent.program_sha256, consent_sha256: intent.consent_sha256,
    admission_sha256: intent.admission_sha256, output_sha256: result.output_sha256 } };
}

/** An authenticated original worker heartbeat can retain a signed finish
 * intent before the lease is lost. The operation and key stay off the wire. */
export async function withOfflinePairedIntent<T>(sqlite: Database, item: string,
    proof: PairedReadEvidence & { operation_id: string; programTrustSha256: string }, send: () => Promise<T>): Promise<T> {
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || sqlite instanceof PgDatabase || pairedIntent.getStore())
    throw new Error("A separate local rehearsal is required.");
  const expected = { ...proof }, { offlineProgramConsent } = await import("./improve.ts");
  if (!/^(?!0+$)[a-f0-9]{64}$/.test(expected.programTrustSha256) || expected.programTrustSha256 === expected.trustSha256)
    throw new Error("Separate program trust is required.");
  let available = true;
  try {
    return await pairedIntent.run((store, row, token) => {
      if (!available || store !== sqlite || item !== row.id || process.env.LOKI_ENTERPRISE_SIMULATION !== "1") return;
      available = false;
      const actor = currentActor(), org = row.org_id;
      if (!org || row.kind !== "start" || row.lease_epoch !== 1 || row.lease_owner !== "offline-merge-worker" ||
          actor?.kind !== "service" || actor.role !== "worker" || actor.orgId !== org || !actor.scopes.includes("queue:work") ||
          row.lease_actor !== workerBinding(org, actor.tokenId) || actor.label !== `service:${row.lease_owner}@${org}`) return;
      try {
        const opened = verifiedPairedIntent(expected);
        if (!opened) return;
        const { intent, result, pins } = opened;
        if (receiptKey(expected.operation_id) !== pins.receipt_target ||
            sha(JSON.stringify([item, "complete", 1, token, result, null])) !== intent.receipt_digest ||
            sqlite.query("select 1 from actions where kind='queue.finish_receipt' and target=?").get(pins.receipt_target)) return;
        const progress = workerGoalProgress(sqlite, item);
        const output = progress?.phase === "executing" && goalOutputFor(sqlite, row, pins.result, progress);
        const [bound, extra] = offlineGoalClaims(sqlite, { org, item });
        if (!output || !output.receiver_sha256 || !bound?.detail || extra || bound.actor !== actor.label) return;
        const claim = parseOnce(bound.detail, "paired claim") as Record<string, unknown>;
        if (claim.admission_sha256 !== pins.admission_sha256 || typeof claim.invocation !== "string") return;
        const consent = offlineProgramConsent(dbOf(sqlite), item, claim.invocation, pins.program_sha256, { result: pins.result });
        if (consent.consent_sha256 !== pins.consent_sha256 || consent.output_sha256 !== pins.output_sha256 ||
            consent.assignment_sha256 !== output.assignment_sha256 || !(Date.parse(row.lease_expires_at ?? "") > Date.now())) return;
        const detail = JSON.stringify({ intent_sha256: pins.intent_sha256, lease_epoch: 1 });
        const [prior, duplicate] = sqlite.query("select actor,result,detail from actions where org_id=? and target=? and kind='goal.finish_intent' limit 2")
          .all(org, item) as { actor: string; result: string; detail: string }[];
        if (prior && (duplicate || prior.actor !== actor.label || prior.result !== "sealed" || prior.detail !== detail)) return;
      } catch { return; }
      // Retain the authenticated public proof in the same transaction as its seal.
      // A retry cannot recreate missing evidence or rotate either trust anchor.
      const intent_sha256 = sha(expected.intent);
      const digest = pairedIntentKey(org, item, intent_sha256);
      const bytes = JSON.stringify({ intent: expected.intent,
        worker_public_key: expected.key.export({ type: "spki", format: "pem" }).toString(), program_sha256: expected.programTrustSha256 });
      const sealed = () => store.query("select 1 from actions where org_id=? and target=? and kind='goal.finish_intent'").get(org, item);
      if (!sealed()) {
        if (store.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)").run(digest, bytes).changes !== 1)
          throw new Error("The original paired proof was not retained.");
        recordAction(sqlite, { org, kind: "goal.finish_intent", target: item, result: "sealed", detail: JSON.stringify({ intent_sha256, lease_epoch: 1 }) });
      }
      if (!sealed() || !store.query("select 1 from queue_operation_keys where digest=? and start_receipt=?").get(digest, bytes))
        throw new Error("The original paired proof changed.");
      return intent_sha256;
    }, send);
  } finally { available = false; }
}

/** Only the original post-finish check accepts a separate public proof.
 * Settlement always reopens server-owned evidence. */
export async function withOfflinePairedRead<T>(sqlite: Database, item: string, proof: PairedReadEvidence, read: () => Promise<T>): Promise<T> {
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || sqlite instanceof PgDatabase || pairedRead.getStore())
    throw new Error("A separate local rehearsal is required.");
  const permit = { sqlite, item, proof: { ...proof }, active: true };
  try { return await pairedRead.run(permit, read); }
  finally { permit.active = false; }
}

function pairedMachineOwner(sqlite: Database) {
  const actor = currentActor();
  return process.env.LOKI_ENTERPRISE_SIMULATION === "1" && process.env.LOKI_HUB_GOALS === "1" && !(sqlite instanceof PgDatabase) &&
    actor?.kind === "owner" && !actor.browser && actor.label === "owner";
}
// GET can signal an unresolved expiry even before the owner retires the
// worker. Opening evidence or settling still requires the retirement row.
function pairedOwnerItem(sqlite: Database, item: string, mode: "retired" | "observe" = "retired") {
  const observe = Number(mode === "observe");
  return pairedMachineOwner(sqlite) &&
    !!sqlite.query(`select 1 from queue_items q where q.kind='start' and q.id=? and q.lease_epoch=1 and
      q.lease_owner='offline-merge-worker' and
      ((q.state='queued' and q.held_cause='unknown_act') or
       (?=1 and q.state='leased' and q.lease_expires_at<=?) or (q.state='done' and
        exists (select 1 from actions a where a.org_id=q.org_id and a.target=q.id and a.kind='queue.paired_settled'))) and
      not exists (select 1 from actions a where a.org_id=q.org_id and a.target=q.id and a.kind='queue.complete') and
      (?=1 or exists (select 1 from actions a where a.org_id=q.org_id and a.target=q.id and a.kind='goal.worker_retired')) and
      exists (select 1 from actions a where a.org_id=q.org_id and a.target=q.id and a.kind='goal.paired_reserved')`)
      .get(item, observe, new Date().toISOString(), observe);
}

// Only the leased worker's existing signed intent can identify the output.
// The owner supplies a review digest, never a path, credential or proof.
function retainedPairedIntent(sqlite: Database, item: string) {
  try {
    if (!pairedMachineOwner(sqlite)) return;
    const [seal, duplicate] = sqlite.query(`select a.id,a.ts,a.org_id,a.detail,a.result,a.actor from actions a join queue_items q
      on q.org_id=a.org_id and q.id=a.target where q.id=? and a.kind='goal.finish_intent' limit 2`)
      .all(item) as { id: number; ts: string; org_id: string; detail: string; result: string; actor: string }[];
    if (!seal || duplicate || seal.result !== "sealed" || seal.actor !== "service:offline-merge-worker@" + seal.org_id) return;
    const { intent_sha256 } = parseOnce(seal.detail, "paired intent seal") as { intent_sha256: string };
    if (!/^[a-f0-9]{64}$/.test(intent_sha256) || seal.detail !== JSON.stringify({ intent_sha256, lease_epoch: 1 })) return;
    const digest = pairedIntentKey(seal.org_id, item, intent_sha256);
    const read = () => (sqlite.query("select start_receipt from queue_operation_keys where digest=?")
      .get(digest) as { start_receipt: string } | null)?.start_receipt;
    const bytes = read();
    if (!bytes || Buffer.byteLength(bytes) > 140 * 1024) return;
    const { intent, worker_public_key, program_sha256 } = parseOnce(bytes, "retained paired intent") as Record<string, string>;
    if (!intent || !worker_public_key || !program_sha256 || sha(intent) !== intent_sha256 ||
        !/^(?!0+$)[a-f0-9]{64}$/.test(program_sha256) || program_sha256 === sha(worker_public_key) ||
        bytes !== JSON.stringify({ intent, worker_public_key, program_sha256 })) return;
    const opened = verifiedPairedIntent({ intent, key: createPublicKey(worker_public_key), trustSha256: sha(worker_public_key) });
    if (opened) return { seal, pins: opened.pins, programTrust: program_sha256, current: () => read() === bytes };
    return;
  } catch { return; }
}

async function retainedPairedRead(sqlite: Database, checkout: string, item: string, decision?: PairedDecision) {
  const hold = { state: "reconcile" as const, item_id: item };
  try {
    if (!pairedOwnerItem(sqlite, item) || !isAbsolute(checkout) || realpathSync(checkout) !== checkout) return hold;
    const opened = retainedPairedIntent(sqlite, item);
    if (!opened) return hold;
    const { inspectOfflineLossConsent } = await import("./improve.ts");
    return await pairedLossReview(sqlite, item, checkout, opened.pins, opened.programTrust,
      () => pairedOwnerItem(sqlite, item) && opened.current(), inspectOfflineLossConsent, decision) ?? hold;
  } catch { return hold; }
}

type PairedAudit = { id: number; ts: string; actor: string; kind: string; result: string; detail: string };

// An expiry is evidence that the Hub fenced this assignment. Other holds
// (including cancellation and loss of permission) are not interchangeable.
function pairedExpiry(row: Row, hold: PairedAudit | undefined): hold is PairedAudit {
  return !!hold && hold.kind === "queue.hold" && hold.actor === "service:loki-hub" && hold.result === "held" &&
    hold.detail === JSON.stringify({ cause: "unknown_act", reason: GOAL_REVIEW, transition: "expire" }) &&
    row.lease_token_sha256 === null && row.lease_expires_at === null && (row.state === "done" ||
      (row.state === "queued" && row.held_at === hold.ts && row.held_reason === GOAL_REVIEW && row.held_cause === "unknown_act"));
}

// Explicit pre-finish retirement for the synthetic paired worker only. A
// general token revocation cannot supply this receipt, or settle any item.
async function retirePairedWorker(sqlite: Database, checkout: string, item: string, body: Record<string, unknown>): Promise<QueueResult> {
  try {
    const opened = retainedPairedIntent(sqlite, item);
    if (!opened || Object.keys(body).length !== 3 || body.lease_epoch !== 1 ||
        body.intent_sha256 !== opened.pins.intent_sha256 || typeof body.assignment_sha256 !== "string" ||
        !isAbsolute(checkout) || realpathSync(checkout) !== checkout) return pairedUnavailable();
    const { offlineProgramConsent, inspectOfflineLossConsent } = await import("./improve.ts");
    const { seal, pins } = opened, org = seal.org_id, db = dbOf(sqlite);
    const inspect = () => {
      const row = sqlite.query("select * from queue_items where id=? and org_id=? and kind='start' and state in ('leased','queued')")
        .get(item, org) as Row | null;
      if (!pairedMachineOwner(sqlite) || !opened.current() || !row?.lease_actor || row.lease_owner !== "offline-merge-worker" ||
          row.lease_epoch !== 1 || !row.leased_at || (row.state === "leased" && (!row.lease_token_sha256 ||
            !(Date.parse(row.lease_expires_at ?? "") > Date.now()) || row.held_at || row.held_cause || row.held_reason)) ||
          row.attempts !== 0 || row.losses || row.last_error || row.result !== null || row.finished_at !== null ||
          queueSettings(sqlite).halted || queueSettings(sqlite, org).halted ||
          sqlite.query("select 1 from queue_items where lease_actor=? and id<>? and state='leased'").get(row.lease_actor, item) ||
          sqlite.query("select 1 from actions where kind='queue.finish_receipt' and target=?").get(pins.receipt_target)) return;
      const [token, another] = sqlite.query("select id,revoked_at from api_tokens where org_id=? and name=? and role='worker' and user_id is null limit 2")
        .all(org, row.lease_owner) as { id: string; revoked_at: string | null }[];
      if (!token || another || workerBinding(org, token.id) !== row.lease_actor) return;
      const rows = sqlite.query(`select id,ts,actor,kind,result,detail from actions where org_id=? and target=?
        and (kind in ('queue.lease','goal.worker_claim','goal.output','goal.finish_intent','goal.worker_retired','queue.hold','queue.complete',
        'queue.cancel','queue.fail','queue.release','queue.goal_settled','queue.paired_settled')
        or (kind='queue.stage' and result=?)) order by id limit 8`).all(org, item, OFFLINE_CLAIM_STAGE) as PairedAudit[];
      const [lease, stage, claim, output, sealed] = rows;
      const expired = row.state === "queued";
      const hold = expired ? rows.find(entry => entry.kind === "queue.hold") : undefined;
      const retired = rows.find(entry => entry.kind === "goal.worker_retired");
      if (rows.length !== 5 + Number(expired) + Number(token.revoked_at !== null) ||
          !!retired !== (token.revoked_at !== null) || (expired && !pairedExpiry(row, hold)) ||
          lease?.kind !== "queue.lease" || lease.ts !== row.leased_at || lease.result !== "ok" ||
          stage?.kind !== "queue.stage" || stage.detail !== JSON.stringify({ owner: row.lease_owner, stage: OFFLINE_CLAIM_STAGE, lease_epoch: 1 }) ||
          claim?.kind !== "goal.worker_claim" || claim.result !== "bound" ||
          output?.kind !== "goal.output" || output.result !== "recorded" || sha(output.detail) !== pins.output_sha256 ||
          sealed?.kind !== "goal.finish_intent" || sealed.id !== seal.id || sealed.ts !== seal.ts || sealed.result !== seal.result ||
          sealed.detail !== seal.detail || rows.some((r,i) => (i < 5 && r.actor !== seal.actor) ||
            new Date(r.ts).toISOString() !== r.ts || r.ts < (rows[i-1]?.ts ?? row.leased_at!) || Date.parse(r.ts) > Date.now())) return;
      const leased = parseOnce(lease.detail, "paired lease") as Record<string, unknown>;
      if (leased.owner !== row.lease_owner || leased.repo !== row.repo || leased.attempts !== 0) return;
      const bound = parseOnce(claim.detail, "paired claim") as Record<string, unknown>;
      const written = parseOnce(output.detail, "paired output") as Record<string, unknown>;
      if (typeof bound.invocation !== "string" || bound.admission_sha256 !== pins.admission_sha256 ||
          typeof written.watch_id !== "string" || typeof written.plan_revision !== "string" || typeof written.hub_plan_sha256 !== "string") return;
      const saved = retainedOwnerGoal(sqlite, bound.invocation), a = saved?.goal_assignment;
      if (!a?.receiver_sha256 || a.org !== org || a.item !== item || a.lease_epoch !== 1 || a.repo !== row.repo ||
          a.change !== row.ref || a.trace_id !== row.trace_id || saved?.goal_request?.assignment?.assignment_sha256 !== body.assignment_sha256 ||
          !offlineGoalAdmissionCurrent(sqlite, a) || !Object.entries(a).every(([k,v]) => bound[k] === v) ||
          !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(org, a.project, a.repo) ||
          startRight(db, org, a.requester, [a.repo]) !== "ok" || tenantOf(db, a.repo) !== org ||
          stoppedFor(sqlite, { org, goal: a.goal_sha256.slice(0,16) })) return;
      const refs = { resume_watch: written.watch_id, plan_revision: written.plan_revision, hub_plan_sha256: written.hub_plan_sha256 };
      const outputProof = goalOutputFor(sqlite, row, pins.result, { ...refs, worker_claim_sha256: a.worker_claim_sha256 }, hold);
      if (!outputProof || outputProof.assignment_sha256 !== body.assignment_sha256) return;
      const detail = JSON.stringify({ worker: row.lease_owner, lease_epoch: 1 });
      if (retired && (retired.actor !== "owner" || retired.ts !== token.revoked_at ||
          retired.result !== "revoked" || retired.detail !== detail)) return;
      if (expired) {
        // Reopen the signed agreement as an owner. Never recreate a live
        // lease or let an expired worker use the pending-finish path.
        const consent = inspectOfflineLossConsent(db, item, a.invocation, pins.program_sha256, pins.result);
        if (consent.consent_sha256 !== pins.consent_sha256 || consent.output_sha256 !== pins.output_sha256 ||
            consent.assignment_sha256 !== body.assignment_sha256) return;
      } else if (retired) {
        // Revocation makes live consent unavailable. Reopen its exact signed
        // inputs without giving the retired worker any lease authority.
        const chain = sqlite.query(`select id,ts,actor,kind,target,org_id,result,detail from actions where org_id=? and
          ((target=? and kind in ('goal.worker_claim','goal.start','goal.drive','goal.resume')) or
          (${goalPlanCandidate})) order by id limit 7`).all(org, item, "program-" + a.goal_sha256.slice(0,16), item,
          a.invocation, outputProof.assignment_sha256) as (PairedAudit & {target:string; org_id:string})[];
        if (chain.length !== 6 || sha(JSON.stringify([pins.program_sha256, a.worker_claim_sha256, saved,
          ...chain.map(r => [r.id, r.ts, r.actor, r.kind, r.target, r.org_id, r.result,
            parseOnce(r.detail, "paired consent")])])) !== pins.consent_sha256) return;
      } else {
        const consent = offlineProgramConsent(db, item, a.invocation, pins.program_sha256, { result: pins.result });
        if (consent.consent_sha256 !== pins.consent_sha256 || consent.output_sha256 !== pins.output_sha256 ||
            consent.assignment_sha256 !== body.assignment_sha256) return;
      }
      return { a, refs, detail, id: token.id, retired, holdId: hold?.id };
    };
    const candidate = sqlite.transaction(() => {
      // A lost worker may have been the last poller. Fence only the exact
      // expired assignment here. A mismatched request rolls back the hold.
      const now = new Date().toISOString();
      const expired = sqlite.query(`select lease_expires_at from queue_items where id=? and org_id=? and
        kind='start' and state='leased' and lease_epoch=1 and lease_owner='offline-merge-worker' and
        lease_token_sha256 is not null and lease_expires_at<=? and held_at is null and held_reason is null
        and held_cause is null`).get(item, org, now) as { lease_expires_at: string } | null;
      if (!expired) return inspect();
      if (!outputBeforeExpiry(seal.ts, expired.lease_expires_at)) return;
      reviewGoal(sqlite, item, now, "expire");
      const fenced = inspect();
      if (!fenced?.holdId) throw new Error("The expired assignment could not be confirmed.");
      return fenced;
    }).immediate();
    if (!candidate) return pairedUnavailable();
    const proof = await retainedPairedOutput(sqlite, checkout, candidate.a, candidate.refs, pins, opened.programTrust);
    if (!proof) return pairedUnavailable();
    return sqlite.transaction((): QueueResult => {
      if (!proof()) return pairedUnavailable();
      const current = inspect();
      if (!current || current.id !== candidate.id || current.holdId !== candidate.holdId) return pairedUnavailable();
      let saved = current.retired;
      if (!saved) {
        if (candidate.retired) return pairedUnavailable();
        const at = new Date();
        if (revokeToken(db, { ref: current.id, orgId: org, at }) !== current.id) throw new Error("Worker changed.");
        const action = recordAction(sqlite, { org, ts: at.toISOString(), kind: "goal.worker_retired", target: item,
          result: "revoked", detail: current.detail });
        const checked = inspect()?.retired;
        if (!checked || checked.id !== action || checked.ts !== at.toISOString() || !proof()) throw new Error("Retirement unconfirmed.");
        saved = checked;
      }
      return { status: 200, body: { item_id: item, retired: true, lease_epoch: 1, intent_sha256: pins.intent_sha256,
        retired_at: saved.ts, action_id: saved.id } };
    }).immediate();
  } catch { return pairedUnavailable(); }
}

async function pairedLossReview(sqlite: Database, item: string, checkout: string, pin: PairedLossPin,
    programTrust: string, current: () => boolean,
    consentOf: typeof import("./improve.ts").inspectOfflineLossConsent, decision?: PairedDecision) {
  const db = dbOf(sqlite), result_sha256 = sha(pin.result), intent_sha256 = pin.intent_sha256;
  const inspect = () => {
    if (!current()) return;
    const row = sqlite.query("select * from queue_items where id=? and kind='start' and lease_epoch=1").get(item) as Row | null;
    if (!row?.org_id || !row.repo || !row.trace_id || !row.lease_actor || !row.leased_at || row.lease_owner !== "offline-merge-worker" ||
        row.attempts !== 0 || row.losses || row.last_error || row.lease_token_sha256 !== null || row.lease_expires_at !== null ||
        queueSettings(sqlite).halted || queueSettings(sqlite, row.org_id).halted ||
        sqlite.query("select 1 from actions where kind='queue.finish_receipt' and target=?").get(pin.receipt_target)) return;
    const org = row.org_id, service = `service:${row.lease_owner}@${org}`, done = row.state === "done";
    if (done ? row.result !== pin.result || !row.finished_at || row.held_at || row.held_cause || row.held_reason :
        row.state !== "queued" || row.result !== null || row.finished_at !== null || !row.held_at ||
        row.held_cause !== "unknown_act" || row.held_reason !== GOAL_REVIEW) return;
    const history = sqlite.query(`select id,ts,kind,actor,result,detail from actions where org_id=? and target=? and
      (kind in ('queue.lease','goal.worker_claim','goal.output','goal.finish_intent','goal.worker_retired','queue.hold',
      'queue.complete','queue.cancel','queue.fail','queue.release','queue.goal_settled','queue.paired_settled')
      or (kind='queue.stage' and result=?)) order by id limit 9`).all(org, item, OFFLINE_CLAIM_STAGE) as PairedAudit[];
    const expiryFirst = history[5]?.kind === "queue.hold";
    const expected = ["queue.lease","queue.stage","goal.worker_claim","goal.output","goal.finish_intent",
      ...(expiryFirst ? ["queue.hold","goal.worker_retired"] : ["goal.worker_retired","queue.hold"])];
    if (done) expected.push("queue.paired_settled");
    const now = new Date().toISOString();
    if (history.length !== expected.length || history.some((r, i) => r.kind !== expected[i] || !r.detail ||
        new Date(r.ts).toISOString() !== r.ts || r.ts > now || r.ts < (history[i - 1]?.ts ?? row.leased_at!) ||
        (i < 5 && r.actor !== service))) return;
    const [lease, stage, claim, output, seal, first, second, settled] = history;
    const retired = expiryFirst ? second : first, hold = expiryFirst ? first : second;
    if (!lease || !stage || !claim || !output || !seal || !retired || !hold ||
        lease.ts !== row.leased_at || lease.result !== "ok" || claim.result !== "bound" ||
        stage.detail !== JSON.stringify({ owner: row.lease_owner, stage: OFFLINE_CLAIM_STAGE, lease_epoch: 1 }) ||
        output.result !== "recorded" || sha(output.detail) !== pin.output_sha256 ||
        seal.result !== "sealed" || seal.detail !== JSON.stringify({ intent_sha256, lease_epoch: 1 }) ||
        retired.actor !== "owner" || retired.result !== "revoked" ||
        retired.detail !== JSON.stringify({ worker: row.lease_owner, lease_epoch: 1 }) ||
        !pairedExpiry(row, hold)) return;
    const tokens = sqlite.query("select id,revoked_at from api_tokens where org_id=? and name=? and role='worker' and user_id is null")
      .all(org, row.lease_owner) as { id: string; revoked_at: string | null }[];
    if (tokens.length !== 1 || !tokens[0] || tokens[0].revoked_at !== retired.ts || workerBinding(org, tokens[0].id) !== row.lease_actor) return;
    const leaseData = parseOnce(lease.detail, "paired lease") as Record<string, unknown>;
    const bound = parseOnce(claim.detail, "paired claim") as Record<string, unknown>;
    if (leaseData.owner !== row.lease_owner || leaseData.repo !== row.repo || leaseData.attempts !== 0 ||
        bound.admission_sha256 !== pin.admission_sha256 || typeof bound.invocation !== "string") return;
    const a = retainedOwnerGoal(sqlite, bound.invocation)?.goal_assignment;
    if (!a?.receiver_sha256 || a.org !== org || a.item !== item || a.repo !== row.repo || a.trace_id !== row.trace_id ||
        a.change !== row.ref || !offlineGoalAdmissionCurrent(sqlite, a) || tenantOf(db, a.repo) !== org ||
        startRight(db, org, a.requester, [a.repo]) !== "ok" || stoppedFor(sqlite, { org, goal: a.goal_sha256.slice(0, 16) }) ||
        !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(org, a.project, a.repo) ||
        !retainedGoalCheckouts(sqlite, a, checkout, { GH_HOST: "github.enterprise.test" })) return;
    const consent = consentOf(db, item, a.invocation, pin.program_sha256, pin.result);
    if (consent.consent_sha256 !== pin.consent_sha256 || consent.output_sha256 !== pin.output_sha256) return;
    const assignment_sha256 = consent.assignment_sha256;
    const review_sha256 = sha(JSON.stringify(["loki.offline-paired-settlement/1", org, item, row.repo, row.trace_id, row.lease_actor,
      assignment_sha256, intent_sha256, result_sha256, seal.id, seal.ts, retired.id, retired.ts, hold.id, hold.ts]));
    const detail = JSON.stringify({ assignment_sha256, review_sha256, result_sha256, intent_sha256, lease_epoch: 1 });
    if (done && (!settled || settled.actor !== "owner" || settled.result !== "settled" || settled.ts !== row.finished_at ||
        settled.detail !== detail)) return;
    return { done, org, detail, held_at: hold.ts, a, consent, identity: { item_id: item, assignment_sha256, review_sha256 } };
  };
  const candidate = sqlite.transaction(inspect)();
  if (!candidate || (decision && (decision.assignment !== candidate.identity.assignment_sha256 ||
      decision.review !== candidate.identity.review_sha256 || (decision.readOnly && !candidate.done)))) return;
  // Verify signatures outside the write transaction, then compare the same
  // accepted assignment, signed files, protected refs and authority inside.
  if (typeof candidate.consent.resume_watch_id !== "string") return;
  const proof = await retainedPairedOutput(sqlite, checkout, candidate.a, {
    resume_watch: candidate.consent.resume_watch_id, plan_revision: candidate.consent.plan_revision,
    hub_plan_sha256: candidate.consent.hub_plan_sha256 }, pin, programTrust);
  if (!proof) return;
  const finish = sqlite.transaction(() => {
    const fresh = inspect();
    if (!fresh || fresh.detail !== candidate.detail || !proof()) return;
    if (fresh.done) return { state: "settled" as const, ...fresh.identity, result_sha256 };
    if (!decision) return { state: "review" as const, ...candidate.identity };
    if (decision.readOnly || candidate.done) return;
    const now = new Date().toISOString();
    const n = sqlite.query(`update queue_items set state='done',result=?,finished_at=?,updated_at=?,
      held_at=null,held_reason=null,held_cause=null where id=? and org_id=? and kind='start' and lease_epoch=1
      and state='queued' and held_at=? and held_cause='unknown_act' and held_reason=? and lease_token_sha256 is null
      and lease_expires_at is null and result is null and finished_at is null`)
      .run(pin.result, now, now, item, candidate.org, candidate.held_at, GOAL_REVIEW).changes;
    if (n !== 1) throw new Error("The paired loss changed.");
    recordAction(sqlite, { ts: now, org: candidate.org, kind: "queue.paired_settled", target: item, result: "settled", detail: candidate.detail });
    const saved = inspect();
    if (!saved?.done || saved.detail !== candidate.detail || !proof()) throw new Error("Cannot reopen the paired owner settlement.");
    return { state: "settled" as const, ...candidate.identity, result_sha256 };
  });
  return decision && !decision.readOnly ? finish.immediate() : finish();
}

async function offlinePairedRead(sqlite: Database, item: string) {
  const permit = pairedRead.getStore();
  const actor = currentActor();
  if (!permit?.active || permit.sqlite !== sqlite || permit.item !== item || actor?.kind !== "owner" ||
      process.env.LOKI_ENTERPRISE_SIMULATION !== "1") return;
  const hold = { state: "reconcile" as const, item_id: item };
  try {
    const opened = verifiedPairedIntent(permit.proof);
    if (!opened) return hold;
    const { intent, result, pins } = opened;
    const { offlineProgramConsent } = await import("./improve.ts");
    if (!permit.active || process.env.LOKI_ENTERPRISE_SIMULATION !== "1") return hold;
    return sqlite.transaction(() => {
      const row = sqlite.query("select * from queue_items where id=? and kind='start' and state='done'").get(item) as Row | null;
      if (!row?.org_id || !row.repo || !row.lease_owner || !row.lease_actor || !row.finished_at || row.lease_epoch !== 1 ||
          row.attempts !== 0 || !row.result || row.result !== JSON.stringify(result) || row.lease_token_sha256 || row.lease_expires_at || row.held_cause) return hold;
      const progress = goalAssignmentProgress(sqlite, item), result_sha256 = sha(row.result);
      if (progress?.phase !== "committed" || progress.result_sha256 !== result_sha256 || progress.worker_claim_sha256 !== result.claim_sha256) return hold;
      const org = row.org_id;
      const owner = `service:${row.lease_owner}@${org}`;
      const actions = (kind: string, target = item) => sqlite.query("select id,ts,actor,result,detail from actions where org_id=? and target=? and kind=? order by id limit 3")
        .all(org, target, kind) as { id: number; ts: string; actor: string; result: string; detail: string | null }[];
      const leases = actions("queue.lease"), claim = actions("goal.worker_claim"), starts = actions("goal.start"), resumes = actions("goal.resume"),
        drives = actions("goal.drive"), outputs = actions("goal.output"), completions = actions("queue.complete"), finish = actions("queue.finish_receipt", intent.receipt_target as string);
      const counts = { leases: leases.length, claim: claim.length, starts: starts.length, resumes: resumes.length, drives: drives.length,
        outputs: outputs.length, completions: completions.length, finish_receipts: finish.length };
      if ([leases, claim, starts, resumes, outputs, completions, finish].some(rows => rows.length !== 1) || drives.length !== 2)
        return hold;
      const [lease] = leases, [bound] = claim, [end] = completions, [receipt] = finish;
      const leaseData = parseOnce(lease!.detail!, "paired lease") as Record<string, unknown>;
      const claimData = parseOnce(bound!.detail!, "paired claim") as Record<string, unknown>;
      const committed = (parseOnce(end!.detail!, "paired finish") as { goal: Record<string, unknown> }).goal;
      if (lease!.actor !== owner || lease!.result !== "ok" || lease!.ts !== row.leased_at || lease!.id >= bound!.id ||
          leaseData.owner !== row.lease_owner || leaseData.repo !== row.repo || leaseData.attempts !== 0 ||
          claimData.scope !== "offline_local_worker" || claimData.admission_sha256 !== intent.admission_sha256 || typeof claimData.invocation !== "string" ||
          claimData.receiver_sha256 !== result.receiver_sha256 || outputs[0]?.detail == null || sha(outputs[0].detail) !== result.output_sha256 ||
          committed?.receipt_target !== intent.receipt_target || committed.receipt_digest !== intent.receipt_digest ||
          receipt!.actor !== owner || receipt!.ts !== row.finished_at || receipt!.result !== intent.receipt_digest) return hold;
      const consent = offlineProgramConsent(dbOf(sqlite), item, claimData.invocation, intent.program_sha256 as string);
      if (consent.consent_sha256 !== intent.consent_sha256 || consent.output_sha256 !== result.output_sha256) return hold;
      return { state: "committed" as const, item_id: item, org: row.org_id, repo: row.repo, lease_epoch: row.lease_epoch,
        finished_at: row.finished_at, intent_sha256: pins.intent_sha256, result_sha256, receiver_sha256: result.receiver_sha256,
        output_sha256: result.output_sha256, program_sha256: intent.program_sha256, consent_sha256: consent.consent_sha256,
        receipt_target: intent.receipt_target, receipt_digest: intent.receipt_digest, counts };
    })();
  } catch { return hold; }
}

/** Finish a held item: done (complete) or failed (fail, terminal: a run that ran and failed is not retried by the queue). */
export function finish(sqlite: Database, id: string, how: "complete" | "fail", b: { operation_id?: unknown; lease_token?: unknown; lease_epoch?: unknown; result?: unknown; error?: unknown }, o: { now?: Date; goalOutputCurrent?: (result: string) => boolean } = {}): QueueResult {
  const receipt = receiptKey(b.operation_id);
  if (b.operation_id !== undefined && (!receipt || !hasLeaseEpoch(sqlite) || !Number.isSafeInteger(b.lease_epoch)
      || typeof b.lease_token !== "string")) return bad("Expected an operation ID, lease epoch and token.");
  const resultText = b.result === undefined || b.result === null ? null : redactSecrets(JSON.stringify(b.result));
  const look = (sqlite.query("select kind from queue_items where id = ?").get(id) as { kind: string } | null)?.kind === "look"; // its answer is what was asked for, kept whole
  if (!look && resultText !== null && resultText.length > 4000) return bad("result is over 4000 characters");
  if (b.result !== undefined && b.result !== null && secretKey(b.result)) return bad("result carries a field that looks like a credential", "secret_refused");
  const err = how === "fail" ? (typeof b.error === "string" && b.error.trim() ? clip(redactSecrets(b.error.trim()), 500) : "failed") : null;
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const digest = receipt ? sha(JSON.stringify([id, how, b.lease_epoch, b.lease_token, b.result, b.error])) : null;
    if (receipt && digest) {
      const previous = sqlite.query("select result from actions where kind = 'queue.finish_receipt' and target = ?").get(receipt) as { result: string } | null;
      if (previous) {
        const row = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
        const allowed = row && visibleToCaller(row) && !offboarded(sqlite, null) && sameHash(previous.result, digest)
          && currentLeaseScope(sqlite, row, o.now ?? new Date())
          && !staleEpoch(row, b.lease_epoch) && row.state === (how === "complete" ? "done" : "failed");
        if (row && allowed && needsGoalFinish(sqlite, row)) {
          // A matching operation ID proves receipt of a request, not the
          // terminal effect. Require the original service, output and commit.
          const progress = readGoalProgress(sqlite, id, "worker", { receipt, digest });
          if (how !== "complete" || !resultText || row.result !== resultText || row.lease_token_sha256 !== null ||
              row.lease_expires_at !== null || progress?.phase !== "committed" || progress.result_sha256 !== sha(resultText) ||
              (row.kind === "goal" && savedReceiver(sqlite, id) !== undefined && !o.goalOutputCurrent?.(resultText))) {
            out = { status: 409, body: { code: "goal_output_unconfirmed", error: "Cannot confirm the original goal completion." } };
            return;
          }
        }
        out = row && allowed
          ? { status: 200, body: { item: itemOut(row), replayed: true } }
          : { status: 409, body: { code: "operation_conflict", error: "Cannot confirm this completion." } };
        return;
      }
    }
    // review 2 item 4: every other expired lease is swept first. An ordinary item's own lease, expired but not yet swept, still lets its last holder
    // complete or fail it: nobody else has held the item since (a sweep would have cleared the token), so the result is the only one there is.
    sweepExpired(sqlite, now, id);
    const r = held(sqlite, id, b.lease_token, o.now ?? new Date());
    if (isResult(r)) { out = r; return; }
    const stale = staleEpoch(r, b.lease_epoch);
    if (stale) { out = stale; return; }
    if (isOperation(r)) { out = reviewOperation(sqlite, id, now); return; }
    const guarded = needsGoalFinish(sqlite, r);
    if (how === "fail" && guarded) { out = reviewGoal(sqlite, id, now, "fail"); return; }
    let goal: { assignment_sha256: string; watch_id: string; result_sha256: string; receipt_target: string; receipt_digest: string } | undefined;
    if (how === "complete" && guarded) {
      const refs = workerGoalProgress(sqlite, id);
      const proof = resultText && refs?.phase === "executing" ? goalOutputFor(sqlite, r, resultText, refs) : undefined;
      if (!receipt || !digest || !resultText || !proof || b.lease_epoch !== r.lease_epoch ||
          (r.kind === "goal" && (receipt !== goalReceiptKey(r, "finish") || !o.goalOutputCurrent?.(resultText))) ||
          (proof.receiver_sha256 !== undefined && r.kind !== "goal" && (r.kind !== "start" || !r.org_id || r.lease_epoch !== 1 ||
            typeof proof.receiver_sha256 !== "string" || !pairedFinish.getStore()?.(sqlite, {
              org: r.org_id, item: id, lease_epoch: r.lease_epoch, assignment_sha256: proof.assignment_sha256,
              receiver_sha256: proof.receiver_sha256, receipt_target: receipt, receipt_digest: digest, result: resultText,
            }) || !(Date.parse(r.lease_expires_at ?? "") > Date.now())))) {
        out = { status: 409, body: { error: "Cannot confirm the output of this goal. Review its original assignment.",
          code: "goal_output_unconfirmed" } };
        return;
      }
      goal = { assignment_sha256: proof.assignment_sha256, watch_id: proof.watch_id,
        result_sha256: sha(resultText), receipt_target: receipt, receipt_digest: digest };
    }
    sqlite.query(`update queue_items set state = ?, lease_token_sha256 = null, lease_expires_at = null, finished_at = ?, updated_at = ?, result = ?, last_error = coalesce(?, last_error) where id = ?`)
      .run(how === "complete" ? "done" : "failed", now, now, resultText, err, id);
    if (hasEndings(sqlite)) sqlite.query("update queue_items set not_now_since = null where id = ?").run(id);
    if (receipt && digest) recordAction(sqlite, { ts: now, kind: "queue.finish_receipt", target: receipt, result: digest, org: r.org_id });
    record(sqlite, now, how, id, how === "complete" ? "done" : "failed", { owner: r.lease_owner, ...(goal ? { goal } : {}), ...(err ? { error: err } : {}) });
    if (r.kind === "look") {
      // read from what was sent, not from the masked JSON text, which a mask may leave unreadable
      const said = (b.result ?? {}) as { answer?: unknown; why?: unknown; usd?: unknown; commit?: unknown };
      const answer = typeof said.answer === "string" ? redactSecrets(said.answer) : null;
      sqlite.query("update looks set state = ?, answer = ?, why = ?, usd = ?, commit_sha = ?, ended_at = ? where id = ? and state = 'running'")
        .run(answer === null ? "failed" : "done", answer, answer !== null ? null : typeof said.why === "string" ? clip(redactSecrets(said.why), 500) : err ?? "The runner gave no answer.", typeof said.usd === "number" ? said.usd : null, typeof said.commit === "string" && /^[0-9a-f]{4,64}$/.test(said.commit) ? said.commit : "", now, r.ref.slice("look:".length));
    }
    // B2: a campaign's item records its end and its campaign is topped up (a savepoint of its own; a failure changes nothing here)
    campaignTick(sqlite, now, id);
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

/** review S4: hand a held item back (another run is active in the worker's checkout): queued again, no attempt counted, one queue.release row.
 *  F5 (#828): with provider_wait true (the worker's provider hit a usage limit or its login expired) the hand-back is a non-counting infrastructure event:
 *  it never counts toward the release limit, and with not_before (an ISO time, the provider's reset) no worker leases the item before then. */
export function release(sqlite: Database, id: string, b: { payment_pin?: unknown; lease_token?: unknown; lease_epoch?: unknown; reason?: unknown; provider_wait?: unknown; ending?: unknown; not_before?: unknown }, o: { now?: Date; limits?: QueueLimits } = {}): QueueResult {
  if (b.ending !== undefined && b.ending !== null && b.ending !== "not_now") return bad("ending must be not_now");
  const now = (o.now ?? new Date()).toISOString(), maxReleases = (o.limits ?? queueLimits()).maxReleases ?? 20, wait = b.provider_wait === true || b.ending === "not_now";
  if (b.not_before !== undefined && b.not_before !== null && (!wait || typeof b.not_before !== "string" || Number.isNaN(Date.parse(b.not_before)))) return bad("not_before is an ISO time, given only with provider_wait true");
  const notBefore = wait && typeof b.not_before === "string" ? new Date(Math.min(Date.parse(b.not_before), Date.parse(now) + 7 * 86_400_000)).toISOString() : null; // a reset more than a week away is read as a week
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    sweepExpired(sqlite, now); // review 2 item 4: an expired lease is swept first, so it cannot be handed back without its attempt (409)
    const r = held(sqlite, id, b.lease_token, o.now ?? new Date());
    if (isResult(r)) { out = r; return; }
    const stale = staleEpoch(r, b.lease_epoch);
    if (stale) { out = stale; return; }
    if (b.payment_pin !== undefined) {
      // Spend this lease before the external call. Only a fresh, matching lease can
      // get the explicit acknowledgement. A lost reply can never be reissued.
      const req = parseJson(r.request) as Record<string, unknown> | null;
      if (!isOperation(r) || b.lease_epoch !== 1 || !hasLeaseEpoch(sqlite) || r.attempts !== 0 ||
          r.max_attempts !== 1 || !validPayment(req?.provider_payment) || req?.settlement_pin !== b.payment_pin ||
          b.payment_pin !== settlementSource()?.pin || !privateReceiptDirectory() || queueSettings(sqlite, "*").halted ||
          (hasTable(sqlite, "stops") && !sqlite.query(`select 1 from queue_items where id = ? and ${NOT_STOPPED}`).get(id))) {
        out = { status: 409, body: { error: "Payment dispatch unavailable. Do not resubmit.", code: "dispatch_refused" } };
        return;
      }
      const review = reviewOperation(sqlite, id, now);
      out = { status: 200, body: { ...review.body, dispatch_reserved: true } };
      return;
    }
    if (isOperation(r)) { out = reviewOperation(sqlite, id, now); return; }
    if (retainedGoal(sqlite, r)) { out = reviewGoal(sqlite, id, now, "release"); return; }
    if (wait && hasEndings(sqlite)) {
      // 24 hours of not-nows hold the item with the last reason. A passed wait for the provider's own reset starts the clock again; the short pause between two tries does not, or an item whose provider stays away would be tried for ever
      const waited = (sqlite.query("select ts, json_extract(case when json_valid(detail) then detail end, '$.not_before') nb from actions where kind = 'queue.release' and target = ? and result = 'deferred' order by id desc limit 1").get(id) as { ts: string; nb: string | null } | null) ?? null;
      const reset = waited !== null && waited.nb !== null && waited.nb <= now && Date.parse(waited.nb) - Date.parse(waited.ts) > SPREAD_LONGEST_MS;
      const since = reset ? now : r.not_now_since ?? now, reason = typeof b.reason === "string" && b.reason.trim() ? clip(redactSecrets(b.reason.trim()), 300) : "The provider is not answering.";
      if (Date.parse(now) - Date.parse(since) > NOT_NOW_TOTAL_MS) {
        sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null, updated_at = ?, held_reason = ?, held_cause = 'not_now_24h', held_at = ?, not_now_since = ? where id = ?").run(now, reason, now, since, id);
        record(sqlite, now, "hold", id, "held", { owner: r.lease_owner, cause: "not_now_24h", reason });
        out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row), held: true } };
        return;
      }
      sqlite.query("update queue_items set not_now_since = ? where id = ?").run(since, id);
    }
    if (wait) {
      sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = ?, leased_at = null, updated_at = ? where id = ?").run(notBefore, now, id); // not_before kept in lease_expires_at while queued (DEFERRED_UNTIL)
      record(sqlite, now, "release", id, "deferred", { owner: r.lease_owner, reason: typeof b.reason === "string" ? clip(b.reason, 300) : "the provider is waiting", not_before: notBefore });
      out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row), not_before: notBefore } };
      return;
    }
    // review 2 item 1: hand-backs are counted from this item's queue.release actions rows (no schema change; the rows are kept for the retention).
    // At LOKI_QUEUE_MAX_RELEASES (20) the item fails with the reason instead of going back once more.
    const released = (sqlite.query("select count(*) n from actions where kind = 'queue.release' and target = ? and result != 'deferred'").get(id) as { n: number }).n;
    if (released >= maxReleases) {
      const err = `handed back ${released} times because another loki run was active in its checkout; failed`;
      sqlite.query("update queue_items set state = 'failed', lease_token_sha256 = null, lease_expires_at = null, finished_at = ?, updated_at = ?, last_error = ? where id = ?").run(now, now, err, id);
      record(sqlite, now, "fail", id, "failed", { owner: r.lease_owner, error: err });
      out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
      return;
    }
    sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null, updated_at = ? where id = ?").run(now, id);
    record(sqlite, now, "release", id, "requeued", { owner: r.lease_owner, reason: typeof b.reason === "string" ? clip(b.reason, 300) : null });
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  if (out.status === 200) dropStopped(sqlite, id, now);
  return out;
}

/** Hold a leased item for a person: it stays queued with held_reason set, its lease is cleared, and no lease picks it until `unhold`. */
export function hold(sqlite: Database, id: string, b: { lease_token?: unknown; lease_epoch?: unknown; reason?: unknown; cause?: unknown; stage?: unknown }, o: { now?: Date } = {}): QueueResult {
  if (!hasEndings(sqlite)) return { status: 503, body: { error: "this store has no endings columns yet", code: "endings_unavailable" } };
  if (typeof b.reason !== "string" || b.reason.trim() === "" || b.reason.length > 500) return bad("reason must be a plain sentence of at most 500 characters");
  if (typeof b.cause !== "string" || !(HOLD_CAUSES as readonly string[]).includes(b.cause)) return bad(`cause must be one of ${HOLD_CAUSES.join(", ")}`);
  if (b.stage !== undefined && (typeof b.stage !== "string" || !/^[a-z][a-z _-]{0,39}$/.test(b.stage))) return bad("stage must be 1 to 40 lower-case letters, spaces, _ or -");
  const now = (o.now ?? new Date()).toISOString(), reason = clip(redactSecrets(b.reason.trim()), 300);
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    sweepExpired(sqlite, now, id);
    const r = held(sqlite, id, b.lease_token, o.now ?? new Date());
    if (isResult(r)) { out = r; return; }
    const stale = staleEpoch(r, b.lease_epoch);
    if (stale) { out = stale; return; }
    if (isOperation(r)) { out = reviewOperation(sqlite, id, now); return; }
    if (retainedGoal(sqlite, r)) { out = reviewGoal(sqlite, id, now, "hold"); return; }
    sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null, updated_at = ?, held_reason = ?, held_cause = ?, held_at = ? where id = ?").run(now, reason, b.cause as string, now, id);
    record(sqlite, now, "hold", id, "held", { owner: r.lease_owner, cause: b.cause, reason, ...(typeof b.stage === "string" ? { stage: b.stage } : {}) });
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  if (out.status === 200) dropStopped(sqlite, id, now);
  return out;
}

/** A person lets a held item go back in the queue: the held fields, the not-now clock and the count of losses are cleared; the action row names who. 409 when not held. */
export function unhold(sqlite: Database, id: string, o: { now?: Date; by?: string } = {}): QueueResult {
  if (!hasEndings(sqlite)) return { status: 503, body: { error: "this store has no endings columns yet", code: "endings_unavailable" } };
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const r = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
    if (!r) { out = { status: 404, body: { error: "queue item not found", code: "item_not_found" } }; return; }
    if (r.state !== "queued" || (r.held_reason ?? null) === null) { out = { status: 409, body: { error: "the item is not held", code: "not_held", state: r.state } }; return; }
    if (isOperation(r) || (r.held_cause === "unknown_act" && r.held_reason?.startsWith("The original lease actor is unknown."))) {
      out = { status: 409, body: { error: "Review the original operation before proceeding.", code: "reconciliation_required" } };
      return;
    }
    if (r.held_reason === GOAL_REVIEW || retainedGoal(sqlite, r)) {
      out = { status: 409, body: { error: GOAL_REVIEW, code: "reconciliation_required" } };
      return;
    }
    const gone = r.held_cause === "access_refused" ? askWithdrawn(sqlite, r) : null;
    if (gone) { out = { status: 409, body: { error: gone, code: "request_again" } }; return; }
    // An organisation that no longer has the repository cannot release its work back to a runner.
    if (r.repo && r.org_id && r.org_id !== ownerOrg(dbOf(sqlite)) && !sqlite.query("select 1 from project_repos where org_id = ? and lower(repo) = ?").get(r.org_id, r.repo.toLowerCase())) {
      out = { status: 409, body: { error: REPO_LEFT, code: "repository_left" } };
      return;
    }
    sqlite.query("update queue_items set held_reason = null, held_cause = null, held_at = null, not_now_since = null, losses = 0, lease_expires_at = null, updated_at = ? where id = ?").run(now, id);
    if (r.held_cause === "target_moved") clearStartRevision(sqlite, id);
    record(sqlite, now, "unhold", id, "queued", { by: o.by ?? actorLabel(), was: r.held_cause, at: now });
    const dropped = dropStopped(sqlite, id, now);
    out = { status: 200, body: { say: dropped ? "Its campaign is stopped, so it was cancelled and will not run." : "It is back in the queue. Loki goes on with it when its turn comes.", item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

/** How the queue stands on a run whose item went back to it: held for a person, unknown (nobody can tell whether something it sent arrived), or not now (Loki comes
 *  back to it by itself). item: the queue item; until: not before this time, when the item says so. */
export interface QueueEnd { provider_reconciliation?: boolean; /** the permission behind it was withdrawn: putting it back cannot help, and this says what can */ ask_again?: "work" | "repair" | "switch"; ending: "held" | "unknown" | "not_now"; item: string; why: string; since: string; until: string | null }
/** The reader every page asks: the item of a run is the one with its trace id, else the one with its change id (an item that starts or goes on with work; the parts of a
 *  goal share one change id, so they are never matched by it), and only within one organisation. Items are read once for all the runs of a request. */
export function queueEnds(sqlite: Database): (r: { traceId: string | null; changeId: string | null; orgId: string | null }) => QueueEnd | null {
  type Q = { dedupe_key: string | null; id: string; kind: string; change_id: string | null; trace_id: string | null; org_id: string | null; held_reason: string | null; held_cause: string | null; held_at: string | null; not_now_since: string | null; lease_expires_at: string | null; updated_at: string };
  const byTrace = new Map<string, Q>(), byChange = new Map<string, Q>();
  try {
    if (hasEndings(sqlite)) for (const q of sqlite.query("select id, kind, dedupe_key, change_id, trace_id, org_id, held_reason, held_cause, held_at, not_now_since, lease_expires_at, updated_at from queue_items where state = 'queued' order by created_at").all() as Q[]) {
      if (q.trace_id) byTrace.set(`${q.org_id ?? ""}/${q.trace_id}`, q);
      if (q.change_id && (q.kind === "start" || q.kind === "trigger.job")) byChange.set(`${q.org_id ?? ""}/${q.change_id}`, q);
    }
  } catch { /* a store without the queue has no endings to tell */ }
  return (r) => {
    const o = r.orgId ?? "", q = (r.traceId ? byTrace.get(`${o}/${r.traceId}`) : undefined) ?? (r.changeId ? byChange.get(`${o}/${r.changeId}`) : undefined);
    if (!q) return null;
    const ask_again = q.held_cause !== "access_refused" ? undefined : q.held_reason === WITHDRAWN || q.held_reason === BEFORE_RECORDS ? "work" as const
      : q.held_reason === REPAIR_ASK_AGAIN.repair ? "repair" as const : q.held_reason === REPAIR_ASK_AGAIN.switch ? "switch" as const : undefined;
    if (q.held_reason !== null) return { ...(isOperation(q) ? { provider_reconciliation: true } : {}), ...(ask_again ? { ask_again } : {}), ending: q.held_cause === "unknown_act" ? "unknown" : "held", item: q.id, why: q.held_reason, since: q.held_at ?? q.updated_at, until: null };
    const until = q.lease_expires_at, after = until ? ` It waits until ${until.slice(0, 16).replace("T", " ")} UTC at the earliest.` : "";
    return { ending: "not_now", item: q.id, why: q.not_now_since ? `Not now. Loki comes back to it by itself.${after}` : "It is in the queue. Loki goes on with it when its turn comes.", since: q.not_now_since ?? q.updated_at, until };
  };
}

/** Who stops an item: the request's own {by, from} when it comes with the owner's token (chat, the tracker and the command line hold it and name the
 *  person), else this request's actor from the Hub. A person or service with a token of its own is always recorded as itself (#860). */
export const stopOf = (b: unknown): StopOrder => {
  const caller = currentActor();
  return (!caller || caller.kind === "owner" ? stopOrderOf(b) : null) ?? { by: actorLabel(), from: "hub" };
};
/** Cancel a queued or leased item (a leased one's worker learns at its next heartbeat, 409 lease_lost, and stops its run). 409 when finished. The item's
 *  result keeps who stopped it and from where. */
// Goal priority. The priority of a goal's start item is the priority of its parts. A goal start item is a local goal, or a queued brief whose program the
// parts name; a goal started at a command line has no item here, so its parts keep their own. Only an organisation admin or the Hub owner sets one (the
// route below, and POST /v1/queue/items refuses any other actor a priority other than 0).
const mayRank = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind === "user" && a.scopes.includes("org:admin")); };
/** The program a goal start item builds (the parts' request.program), or null for any other row. */
function programOfStart(row: Pick<Row, "kind" | "request">): string | null {
  const q = parseJson(row.request) as { brief?: unknown; local_goal?: { agreement?: { goal_sha256?: unknown } } } | null;
  const goal = row.kind === "goal" ? q?.local_goal?.agreement?.goal_sha256 : row.kind === "start" && typeof q?.brief === "string" ? programKey(q.brief) : null;
  return typeof goal === "string" ? `prog-${goal.slice(0, 16)}` : null;
}
/** The priority an open goal start item of this organisation gives the parts of `program`, or null when none is open. */
function goalPriority(sqlite: Database, org: string | null, program: string): number | null {
  const rows = sqlite.query(`select kind, request, priority from queue_items where org_id is ? and kind in ('goal', 'start') and state in ${OPEN} order by created_at desc, rowid desc`).all(org) as Pick<Row, "kind" | "request" | "priority">[];
  return rows.find((r) => programOfStart(r) === program)?.priority ?? null;
}
export function setPriority(sqlite: Database, id: string, b: { priority?: unknown }, o: { now?: Date } = {}): QueueResult {
  if (!mayRank()) return { status: 403, body: { error: "Only an organisation admin or the Hub owner sets a priority.", code: "priority_admin_only" } };
  const n = b.priority;
  if (!Number.isInteger(n) || Math.abs(n as number) > 100) return bad("priority must be an integer from -100 to 100");
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const r = sqlite.query("select * from queue_items where id = ?").get(id) as (Row & { org_id: string | null }) | null;
    if (!r) { out = { status: 404, body: { error: "queue item not found", code: "item_not_found" } }; return; }
    if (r.state !== "queued" && r.state !== "leased") { out = { status: 409, body: { error: `item is already ${r.state}`, code: "item_finished", state: r.state } }; return; }
    const set = (row: string, was: number, goal?: string): void => {
      if (was === n) return;
      sqlite.query("update queue_items set priority = ?, updated_at = ? where id = ?").run(n as number, now, row);
      record(sqlite, now, "priority", row, "ok", { was, priority: n, ...(goal ? { goal_item: goal } : {}) });
    };
    set(r.id, r.priority);
    const program = programOfStart(r);
    if (program) for (const part of sqlite.query(`select id, priority from queue_items where org_id is ? and kind = 'part' and state in ${OPEN} and json_extract(request, '$.program') = ?`).all(r.org_id, program) as { id: string; priority: number }[]) set(part.id, part.priority, r.id);
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

/** Goal handover: an organisation admin moves a goal to another member. Every approval of a goal is pinned to the person who gave it, so nothing is
 *  rewritten: the old request is closed, which ends them all, and the new person starts the goal and approves it again. The item and the audit name
 *  both people. Refused while a worker holds it, and once planning has begun. */
export function handOver(sqlite: Database, id: string, b: { to?: unknown; reason?: unknown }, o: { now?: Date } = {}): QueueResult {
  if (!mayRank()) return { status: 403, body: { error: "Only an organisation admin or the Hub owner hands a goal over.", code: "handover_admin_only" } };
  const to = typeof b.to === "string" ? b.to.trim() : "", reason = typeof b.reason === "string" ? redactSecrets(b.reason.trim()) : "";
  if (!to || to === "owner" || reason.length > 500) return bad("a handover needs to (a member) and, if given, a reason of at most 500 characters", "bad_handover");
  const at = o.now ?? new Date(), now = at.toISOString();
  const no = (status: QueueResult["status"], error: string, code: string): QueueResult => ({ status, body: { error, code } });
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const r = sqlite.query("select * from queue_items where id = ?").get(id) as (Row & { org_id: string | null }) | null;
    if (!r) { out = no(404, "queue item not found", "item_not_found"); return; }
    if (r.kind !== "goal" || !r.org_id || !r.repo) { out = no(400, "only a goal is handed over", "not_a_goal"); return; }
    if (r.state === "done") { out = no(409, "item is already done", "item_finished"); return; }
    if (r.state === "leased" && !!r.lease_expires_at && Date.parse(r.lease_expires_at) > at.getTime()) { out = no(409, "A worker holds this goal. Cancel it or wait for the worker to finish.", "lease_live"); return; }
    // Its saved plan in the checkout names the first requester, and no worker takes it up for another: refused before anything is ended.
    if (dispatchedGoal(sqlite, r)) { out = no(409, "Planning has already begun for this goal, so it cannot be handed over. Its plan stays with the person who started it.", "goal_started"); return; }
    const last = sqlite.query("select detail from actions where kind = 'queue.handover' and target = ? and result = 'ok' order by id desc limit 1").get(id) as { detail: string } | null;
    const moved = (parseJson(last?.detail ?? null) as { to?: unknown } | null)?.to;
    const from = typeof moved === "string" ? moved : (parseJson(r.request) as { by?: unknown } | null)?.by;
    if (typeof from !== "string" || !from) { out = no(409, "This goal names no requester.", "no_requester"); return; }
    if (from === to) { out = no(409, "That person already has this goal.", "same_person"); return; }
    // Once handed over, the goal lives in the request its new person made: moving the old one would name a third person beside a live approval.
    const program = typeof moved === "string" ? programOfStart(r) : null;
    const open = program ? (sqlite.query("select id, kind, request from queue_items where org_id = ? and kind = 'goal' and id <> ? and state in ('queued','leased')").all(r.org_id, id) as Row[]).find((x) => programOfStart(x) === program) : undefined;
    if (open) { out = no(409, `This goal was handed over and started again as ${open.id}. Hand over that request.`, "handed_over"); return; }
    const writers = savedWriters(sqlite, id), receiver = savedReceiver(sqlite, id);
    if (writers === null || receiver === null) { out = no(409, "The repositories of this goal could not be read, so no one can be checked against them.", "goal_repositories_unknown"); return; }
    const repos = [...new Set([r.repo, ...(writers?.members ?? []).map((m) => m.repo), ...(receiver?.members ?? []).map((m) => m.repo)])];
    if (offboarded(sqlite, r.org_id, to) || startRight(dbOf(sqlite), r.org_id, to, repos) !== "ok") { out = no(403, "That member may not start work in every repository of this goal.", "handover_no_right"); return; }
    const by = actorLabel(), handover = { from, to, by, at: now, repositories: repos, ...(reason ? { reason } : {}) };
    // An open request is closed here. A closed one is left byte for byte: its record (a plan closed without replay) is checked exactly, so only the audit grows.
    if (r.state === "queued" || r.state === "leased") sqlite.query("update queue_items set state = 'cancelled', lease_token_sha256 = null, lease_expires_at = null, finished_at = ?, updated_at = ?, result = ? where id = ?")
      .run(now, now, JSON.stringify({ handover }), id);
    // The audit row keeps 2000 characters (14 of them for the away mark) and a cut row no longer reads as a handover: the list is shortened and
    // says how many there were, then the reason.
    const kept: Record<string, unknown> = { ...handover, was: r.state };
    const long = () => redactSecrets(JSON.stringify(kept)).length > 1986;
    for (let n = repos.length - 1; n >= 0 && long(); n--) Object.assign(kept, { repositories: repos.slice(0, n), repositories_total: repos.length });
    for (let n = reason.length >> 1; n > 0 && long(); n >>= 1) kept.reason = reason.slice(0, n);
    record(sqlite, now, "handover", id, "ok", kept);
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row), handover, next: "The new person starts the goal from the Hub and approves it again." } };
  }).immediate();
  return out;
}

export type Handover = { item: string; from: string; to: string; by: string; at: string; reason?: string };
function handoversOn(sqlite: Database, id: string): Handover[] {
  const rows = sqlite.query("select detail from actions where kind = 'queue.handover' and target = ? and result = 'ok' order by id").all(id) as { detail: string | null }[];
  return rows.flatMap((r) => {
    const d = parseJson(r.detail) as Partial<Handover> | null;
    return d && typeof d.from === "string" && typeof d.to === "string" && typeof d.by === "string" && typeof d.at === "string"
      ? [{ item: id, from: d.from, to: d.to, by: d.by, at: d.at, ...(typeof d.reason === "string" ? { reason: d.reason } : {}) }] : [];
  });
}
/** The other requests of the same goal in this organisation and repository: the same goal text, asked again. */
function sameGoal(sqlite: Database, row: Row & { org_id?: string | null }): Row[] {
  const program = programOfStart(row);
  if (!program || !row.repo) return [];
  return (sqlite.query("select * from queue_items where org_id is ? and repo = ? and kind in ('goal', 'start') and id <> ?").all(row.org_id ?? null, row.repo, row.id) as Row[])
    .filter((x) => programOfStart(x) === program);
}
/** Every handover of this goal, oldest first, so whoever continues it can open each earlier request and its history. */
export function goalHandovers(sqlite: Database, row: Row & { org_id?: string | null }): Handover[] {
  if (row.kind !== "goal" && row.kind !== "start") return [];
  const own = handoversOn(sqlite, row.id), all = [...own, ...sameGoal(sqlite, row).flatMap((x) => handoversOn(sqlite, x.id))];
  return all.sort((a, b) => a.at.localeCompare(b.at));
}
/** Goals handed to this person that they have not started yet. */
export function handedTo(sqlite: Database, scope: QueueScope, user: string): QueueResult {
  const where = ["kind = 'goal'", "id in (select target from actions where kind = 'queue.handover' and result = 'ok')"], args: (string | number)[] = [];
  restrictQueue(scope, where, args);
  const rows = sqlite.query(`select * from queue_items where ${where.join(" and ")} order by created_at desc, rowid desc`).all(...args) as (Row & { org_id: string | null })[];
  const items = rows.flatMap((r) => {
    const last = handoversOn(sqlite, r.id).at(-1);
    // Only a request made since the handover counts as their start: an earlier one of theirs, cancelled or finished, does not.
    if (last?.to !== user || sameGoal(sqlite, r).some((x) => x.created_at >= last.at && (parseJson(x.request) as { by?: unknown } | null)?.by === user)) return [];
    return [{ ...itemOut(r), handover: last }];
  });
  return { status: 200, body: { handed_to: "me", items, total: items.length, next_cursor: null } };
}

export function cancel(sqlite: Database, id: string, o: { now?: Date; stop?: StopOrder } = {}): QueueResult {
  const stop = o.stop ?? stopOf(null);
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const r = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
    if (!r) { out = { status: 404, body: { error: "queue item not found", code: "item_not_found" } }; return; }
    if (r.state !== "queued" && r.state !== "leased") { out = { status: 409, body: { error: `item is already ${r.state}`, code: "item_finished", state: r.state } }; return; }
    if (dispatchedGoal(sqlite, r)) {
      // Fencing an active worker stops future effects. It cannot prove that
      // the previous drive took no action, even if the Hub has restarted.
      out = r.held_cause === "unknown_act" && !r.lease_token_sha256
        ? { status: 409, body: { code: "reconciliation_required", error: "The worker stopped. Review the original output, or close this request without replay." } }
        : reviewGoal(sqlite, id, now, "cancel", stop);
      return;
    }
    if (isOperation(r) && r.held_cause === "unknown_act") {
      out = { status: 409, body: { code: "reconciliation_required", error: "Review the provider receipt before closing this operation." } };
      return;
    }
    if (isOperation(r) && r.state === "leased") {
      out = reviewOperation(sqlite, id, now);
      return;
    }
    // A cancelled part keeps the end of the lease it was cancelled under: its worker may run until it hears, and nothing is started beside it (itemOut).
    sqlite.query("update queue_items set state = 'cancelled', lease_token_sha256 = null, lease_expires_at = case when kind = 'part' and state = 'leased' then lease_expires_at end, finished_at = ?, updated_at = ?, result = ? where id = ?").run(now, now, JSON.stringify(stop), id);
    record(sqlite, now, "cancel", id, "cancelled", { was: r.state, owner: r.lease_owner, by: stop.by, from: stop.from });
    campaignTick(sqlite, now, id);
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

const UNFENCED = "Loki cannot say what the lost worker already did. The Hub refuses every later report from it, but it cannot stop a process still running on that machine, or a git push or API call made with that worker's own credentials. Check the repositories before starting new work.";
type ClosedRecord = { item_id: string; lease_epoch: number; assignment_sha256: string; review_sha256: string; worker: string | null;
  by: string; at: string; reason: string; effect: "unknown"; released_repositories: string[]; released_repositories_complete: boolean };

/** The repositories a goal holds, or null when its saved roster cannot be read. */
function heldRepositories(sqlite: Database, row: Row): string[] | null {
  const roster = savedRoster(sqlite, row.id);
  return roster === null || !row.repo ? null : [...new Set([row.repo, ...(roster?.members.map(m => m.repo) ?? [])])];
}
function mayClose(sqlite: Database, row: Row): boolean {
  const actor = currentActor();
  if (actor?.kind === "owner") return true;
  const repos = heldRepositories(sqlite, row);
  return actor?.kind === "user" && !!actor.userId && !!row.org_id && actor.orgId === row.org_id && !!repos &&
    repos.every(r => actor.repos === null || actor.repos.includes(r)) && startRight(dbOf(sqlite), row.org_id, actor.userId, repos) === "ok";
}
/** What a person reviews before closing a dispatched goal whose lease is over. It reads no checkout and needs no worker grant: a lost or
 *  removed worker must not leave the item with no way out. */
function closeReview(sqlite: Database, row: Row, now: string) {
  const over = row.state === "queued" ? !row.lease_token_sha256 && row.held_cause === "unknown_act" :
    row.state === "leased" && !!row.lease_expires_at && row.lease_expires_at <= now;
  if (!over || (row.kind !== "goal" && row.kind !== "start") || !row.org_id || !row.lease_epoch || row.result !== null || row.finished_at !== null ||
      !dispatchedGoal(sqlite, row)) return;
  const evidence = sqlite.query(`select id,ts,actor,kind,result,detail from actions where org_id=? and target=? and kind like 'goal.%'
    and kind <> 'goal.owner_attribution' order by id`).all(row.org_id, row.id) as { detail: string | null }[];
  const assignment = evidence.map(e => (parseJson(e.detail) as { assignment_sha256?: unknown } | null)?.assignment_sha256)
    .findLast((v): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
  if (!assignment) return;
  // A roster that cannot be read is said, in the reviewed evidence too: closing may free repositories this list does not name.
  const held = heldRepositories(sqlite, row), released_repositories = held ?? (row.repo ? [row.repo] : []), released_repositories_complete = held !== null;
  return { item_id: row.id, lease_epoch: row.lease_epoch, assignment_sha256: assignment, worker: row.lease_owner,
    review_sha256: sha(JSON.stringify(["loki.goal.close-without-replay/1", row.org_id, row.id, row.repo, row.trace_id, row.lease_owner,
      row.lease_epoch, assignment, released_repositories, released_repositories_complete, evidence])), released_repositories, released_repositories_complete,
    warning: released_repositories_complete ? UNFENCED : UNFENCED + " The list of repositories is incomplete because the saved roster cannot be read, so closing may free others it does not name." };
}
/** One owner decision for a goal nothing else can finish. It marks nothing done, runs nothing again and claims nothing about effects.
 *  The item ends for good with its token gone, so the old lease can neither report nor finish. Without review_sha256 it only previews. */
export function closeWithoutReplay(sqlite: Database, id: string, b: { lease_epoch?: unknown; assignment_sha256?: unknown; review_sha256?: unknown; reason?: unknown }, o: { now?: Date } = {}): QueueResult {
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const now = (o.now ?? new Date()).toISOString();
    const row = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
    if (!row || !visibleToCaller(row)) { out = { status: 404, body: { error: "queue item not found", code: "item_not_found" } }; return; }
    if (!mayClose(sqlite, row)) { out = { status: 403, body: { error: "Closing this needs the current right to start work in every repository it holds.", code: "no_right" } }; return; }
    const prior = (parseJson(row.result) as { closed_without_replay?: ClosedRecord } | null)?.closed_without_replay;
    if (row.state === "cancelled" && prior && prior.review_sha256 === b.review_sha256 && prior.lease_epoch === b.lease_epoch &&
        prior.assignment_sha256 === b.assignment_sha256) { out = { status: 200, body: { closed: prior } }; return; }
    if (row.state === "leased" && !!row.lease_expires_at && row.lease_expires_at > now) {
      out = { status: 409, body: { error: "The worker still holds this lease. Stop the work first, or wait for the lease to end.", code: "lease_live" } };
      return;
    }
    const review = closeReview(sqlite, row, now);
    if (!review) { out = { status: 409, body: { error: "This item cannot be closed without replay.", code: "not_closable", state: row.state } }; return; }
    if (b.review_sha256 === undefined) { out = { status: 200, body: { close_without_replay: review } }; return; }
    if (typeof b.reason !== "string" || !b.reason.trim() || b.reason.length > 500) { out = bad("reason must be a plain sentence of at most 500 characters"); return; }
    if (b.review_sha256 !== review.review_sha256 || b.lease_epoch !== review.lease_epoch || b.assignment_sha256 !== review.assignment_sha256) {
      out = { status: 409, body: { error: "This changed since it was reviewed. Review it again.", code: "review_changed" } };
      return;
    }
    const { warning: _warning, ...pins } = review;
    const closed: ClosedRecord = { ...pins, by: actorLabel(), at: now, reason: redactSecrets(b.reason.trim()), effect: "unknown" };
    const changed = sqlite.query(`update queue_items set state = 'cancelled', result = ?, finished_at = ?, updated_at = ?, lease_token_sha256 = null,
      lease_expires_at = null, held_at = null, held_reason = null, held_cause = null where id = ? and state = ? and updated_at = ?`)
      .run(JSON.stringify({ closed_without_replay: closed }), now, now, id, row.state, row.updated_at).changes;
    if (changed !== 1) return;
    record(sqlite, now, "goal_closed_unknown", id, "cancelled", { by: closed.by, reason: closed.reason, effect: closed.effect,
      lease_epoch: closed.lease_epoch, assignment_sha256: closed.assignment_sha256, review_sha256: closed.review_sha256, worker: closed.worker });
    out = { status: 200, body: { closed } };
  }).immediate();
  return out;
}

export interface ListQuery { /** a token's organisation */ org?: string; /** the repositories its person is held to */ repos?: readonly string[] | null; state?: string; kind?: string; repo?: string; ref?: string; dedupe_key?: string; limit?: number; cursor?: string }
type QueueScope = Pick<ListQuery, "org" | "repos">;
function restrictQueue(q: QueueScope, where: string[], args: (string | number)[]): void {
  if (q.org !== undefined) { where.push("org_id = ?"); args.push(q.org); }
  if (q.repos) { where.push("repo in (select value from json_each(?))"); args.push(JSON.stringify(q.repos)); }
}
/** A page of items, newest first (at most 200), with the total and an opaque offset cursor, as GET /v1/runs. Each filter is one indexed column. */
export function listItems(sqlite: Database, q: ListQuery): QueueResult {
  const states = q.state ? q.state.split(",").map((s) => s.trim()).filter(Boolean) : [];
  if (states.some((s) => !(STATES as readonly string[]).includes(s))) return bad(`state must be among ${STATES.join(", ")}`);
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.floor(q.limit!) : 50, 1), 200);
  const offset = Math.min(Math.max(Number.parseInt(q.cursor ?? "0", 10) || 0, 0), 1_000_000_000);
  const where: string[] = [], args: (string | number)[] = [];
  if (states.length) { where.push(`state in (${states.map(() => "?").join(", ")})`); args.push(...states); }
  restrictQueue(q, where, args);
  if (q.kind) { where.push("kind = ?"); args.push(q.kind); }
  if (q.repo) { where.push("repo = ?"); args.push(normRepo(q.repo)); }
  if (q.ref) { where.push("ref = ?"); args.push(q.ref); }
  if (q.dedupe_key) { where.push("dedupe_key = ?"); args.push(q.dedupe_key); }
  const w = where.length ? `where ${where.join(" and ")}` : "";
  const total = (sqlite.query(`select count(*) n from queue_items ${w}`).get(...args) as { n: number }).n;
  const rows = sqlite.query(`select * from queue_items ${w} order by created_at desc, rowid desc limit ? offset ?`).all(...args, limit, offset) as Row[];
  return { status: 200, body: { items: rows.map(itemOut), total, next_cursor: offset + rows.length < total ? String(offset + rows.length) : null } };
}

/** A scaler may count only its own enrollment. The deployment's public worker
 * ID corroborates placement, never supplies the caller's authority. Keep the
 * metric distinct so a legacy Hub cannot substitute ordinary queue totals. */
function regionalDemand(sqlite: Database, params: URLSearchParams): QueueResult {
  const org = params.get("org"), region = params.get("region"), worker = params.get("worker");
  if (params.size !== 3 || !org || !region || !worker || !identitySlug.test(org) ||
      !identitySlug.test(region) || !/^[a-f0-9]{12}$/.test(worker)) return bad("Specify exactly org, region and a worker token ID.");
  const actor = currentActor();
  if (actor?.kind !== "service" || actor.role !== "worker" || actor.orgId !== org || actor.tokenId === worker ||
      actor.scopes.length !== 1 || actor.scopes[0] !== "queue:stats" || actor.repos !== null) {
    return { status: 403, body: { code: "scaler_denied", error: "A separate regional statistics credential is required." } };
  }
  return sqlite.transaction((): QueueResult => {
    const db = dbOf(sqlite), now = new Date();
    const enrolled = queueSettings(sqlite, org).regions?.find(p => p.region === region);
    const scopes = tokenScopesNow(db, actor.tokenId, now);
    if (!enrolled?.workers.includes(actor.tokenId) || !enrolled.workers.includes(worker) ||
        !liveWorker(sqlite, org, actor.tokenId, now) || scopes?.length !== 1 || scopes[0] !== "queue:stats" ||
        !liveWorker(sqlite, org, worker, now) || !tokenScopesNow(db, worker, now)?.includes("queue:work")) return workerIdentityHold();
    // Validate the entire region in one lookup. A PostgreSQL transaction
    // holds the Hub writer lock, so avoid a round trip per repository.
    const owners = sqlite.query(`select min(org_id) first_org, max(org_id) last_org from project_repos
      where lower(repo) in (select value from json_each(?)) group by lower(repo)`)
      .all(JSON.stringify(enrolled.repos)) as { first_org: string; last_org: string }[];
    if (owners.some(r => r.first_org !== org || r.last_org !== org) ||
        (owners.length !== enrolled.repos.length && ownerOrg(db) !== org)) return workerIdentityHold();
    const placement = regionalScope(sqlite, org, now);
    const settings = queueSettings(sqlite);
    if (settings.reason === SETTINGS_LOST) return workerIdentityHold();
    // Count the ordinary work-pinned kinds, excluding dedicated connectors.
    // Keep existing leases during a halt. This is demand, not a promise that
    // concurrency limits, reservations or file conflicts permit a lease now.
    const waiting = settings.halted ? "0 = 1" : `state = 'queued' and held_reason is null
      and not ${RETAINED_GOAL} and ${DEFERRED_UNTIL}${hasTable(sqlite, "stops") ? " and " + NOT_STOPPED : ""}`;
    const { n } = sqlite.query(`select count(*) n from queue_items where org_id = ? and ${placement.sql}
      and json_extract(case when json_valid(request) then request end, '$.region') = ?
      and kind in ('start','answer','part','scan','look','proof')
      and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:')
      and (state = 'leased' or (${waiting}))`)
      .get(org, ...placement.args, region, ...(settings.halted ? [] : [now.toISOString()])) as { n: number };
    if (!Number.isSafeInteger(n) || n < 0) return workerIdentityHold();
    return { status: 200, body: { regional_workers_wanted: n } };
  })();
}

export function queueStats(sqlite: Database, lim: QueueLimits = queueLimits(), scope: QueueScope = {}): QueueResult {
  const where: string[] = [], args: (string | number)[] = [];
  restrictQueue(scope, where, args);
  if (scope.org) {
    const placement = regionalScope(sqlite, scope.org, new Date());
    where.push(placement.sql);
    args.push(...placement.args);
  }
  const filter = where.length ? " where " + where.join(" and ") : "";
  const by = Object.fromEntries(STATES.map((s) => [s, 0])) as Record<string, number>;
  for (const r of sqlite.query(`select state, count(*) n from queue_items${filter} group by state`).all(...args) as { state: string; n: number }[]) by[r.state] = r.n;
  return { status: 200, body: { states: by, limits: { max_active: lim.maxActive, max_active_per_repo: lim.maxActivePerRepo, max_open: lim.maxOpen, retention_days: lim.retentionDays } } };
}

const MAX_BODY = 64_000;
type GuardC = { req: { text: () => Promise<string>; header: (n: string) => string | undefined; method: string } };
/** The guard /v1/queue is mounted behind, for the queue and for B2's /v1/campaigns (routes/campaigns.ts): null when the routes must not be mounted
 *  (the switch is off, no store, or a non-loopback bind without the owner token, which prints one stderr line naming `what`). */
export function queueGuard(ctx: RouteCtx, what: string) {
  if (!ctx.queue || !ctx.sqlite) return null;
  // Mounted as /v1/start is (review M1): on a loopback bind only loopback requests (the socket peer and the Host) from a loopback page or a
  // non-browser client, and a JSON body on every POST, so no web page open on this machine can queue work. On any other bind only with the owner
  // token or a scoped one (the bearer guard enforces it), from no page but this Hub's own; with no token the queue is not mounted at all.
  const loopback = ctx.act === ctx.app;
  if (!loopback && !ctx.token) { process.stderr.write(`loki-control: the ${what} ${what === "work queue" ? "is" : "routes are"} not mounted: a non-loopback bind needs LOKI_CONTROL_TOKEN\n`); return null; }
  const app = loopback ? ctx.act : ctx.app;
  const refusal = (c: GuardC): string | null => {
    if (loopback && (!ctx.peerIsLoopback(c as never) || !isLoopbackHost(c.req.header("host")))) return "loopback requests only";
    const origin = c.req.header("origin");
    if (loopback ? !originOk(origin) : !sameOrigin(c)) return "origin not allowed";
    if (c.req.method === "POST" && !(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return "content-type must be application/json";
    return null;
  };
  let warned = false;
  const guard = async (c: GuardC, f: (body: Record<string, unknown>) => QueueResult | Promise<QueueResult>, strict = false): Promise<QueueResult> => {
    const no = refusal(c);
    if (no) return { status: 403, body: { error: no, code: "refused" } };
    let body: Record<string, unknown> = {};
    if (c.req.method === "POST") {
      const text = await c.req.text();
      if (text.length > MAX_BODY) return { status: 400, body: { error: `body over ${MAX_BODY} characters`, code: "body_too_large" } };
      if (text.trim() !== "") {
        try { const v = strict ? parseOnce(text, "pinned queue request") : JSON.parse(text); if (v === null || typeof v !== "object" || Array.isArray(v)) return bad("body must be a JSON object"); body = v as Record<string, unknown>; } catch { return bad("invalid JSON"); }
      }
    }
    try { return await f(body); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!warned) { warned = true; process.stderr.write(`loki-control: ${what} unavailable: ${msg}\n`); }
      return { status: 503, body: { error: `${what} unavailable: ${clip(msg, 200)}`, code: `${what === "work queue" ? "queue" : what}_unavailable` } };
    }
  };
  const send = (c: { json: (b: unknown, s: number) => Response }, r: QueueResult) => c.json(r.body, r.status);
  return { app, guard, send };
}

/** A Hub with no queue, on the app other machines reach (a person's phone): POST /v1/start runs the work on the computer of the Hub. A signed-in person
 *  only, never a service or an agent; startBrief asks the organisation, the stops, the caps and the folder again. */
function mountStartsHere(ctx: RouteCtx, sqlite: Database): void {
  const no = (error: string, code: string, status: 400 | 403 | 409) => ({ body: { ok: false, error, code }, status });
  const refused = (c: Context): ReturnType<typeof no> | null => {
    if (!sameOrigin(c)) return no("origin not allowed", "refused", 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return no("content-type must be application/json", "refused", 403);
    const a = currentActor();
    if (!a || (a.kind !== "owner" && (a.kind !== "user" || !a.scopes.includes("work:start")))) return no("only a person can start work here", "person_only", 403);
    return null;
  };
  const start = async (c: Context) => {
    const stop = refused(c);
    if (stop) return c.json(stop.body, stop.status);
    const text = await c.req.text();
    let b: (RunOpts & { target?: unknown; repo?: unknown; new_app?: unknown; resume_goal?: unknown; leased_goal?: unknown }) | null = null;
    try { b = text.length > MAX_BODY ? null : JSON.parse(text); } catch { /* refused below */ }
    const send = (r: ReturnType<typeof no>) => c.json(r.body, r.status);
    if (!b || typeof b !== "object" || Array.isArray(b)) return send(no("body must be a JSON object", "bad_body", 400));
    if ("local_goal" in b || b.program === true || b.resume_goal !== undefined || b.leased_goal !== undefined ||
        (b.new_app !== undefined && b.new_app !== false && b.new_app !== null))
      return send(no("A long goal or a new app starts at the computer that runs this Hub.", "not_here", 409));
    if (!canStart(sqlite, false)) return send(no("This Hub starts no work on its own computer, so nothing was started.", "not_here", 409));
    const target = typeof b.target === "string" ? b.target.trim() : "", m = HUB_ISSUE.exec(target);
    if (!briefTextOk(target)) return send(no("Say what to do in 1 to 8000 characters that do not start with a dash, or give an issue as owner/name#N.", "bad_brief", 400));
    const named = m ? m[1]! : typeof b.repo === "string" ? b.repo.trim() : "";
    const repo = resolveRepo(ctx.db, named)?.ownerName ?? (REPO_RE.test(named) && !named.startsWith("/") && !named.startsWith(".") ? named : null);
    if (!repo) return send(no("Choose the repository this work is for, then start it again.", "no_repo", 400));
    const claim = reserveStartReceipt(sqlite, (b as { request_id?: unknown }).request_id);
    if ("refused" in claim) return c.json(claim.refused.body, claim.refused.status as 400 | 409);
    const r = startBrief(sqlite, false, { brief: target, repo, via: "start", opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles, tries: b.tries, split: b.split } }, undefined, claim.id);
    if (r.status !== 200 && r.status !== 201) {
      if (r.status >= 400 && r.status < 500) keepStartReceipt(sqlite, claim.id, { mode: "remote", state: "refused", repo });
      return c.json({ ok: false, ...r.body }, r.status as 400 | 409);
    }
    const item = r.body.item as { id: string; change_id?: string | null };
    if (claim.id && !r.begun) {
      keepStartReceipt(sqlite, claim.id, { mode: "remote", state: "recorded", repo, item_id: item.id, ...(item.change_id ? { work_id: item.change_id } : {}) });
      return c.json({ error: "This Hub recorded the request but could not confirm execution. Check its receipt.", code: "start_unknown" }, 503);
    }
    let why: string | null;
    try { why = r.begun ? await r.begun : null; }
    catch { return c.json({ error: "This Hub could not confirm the start. Check its receipt.", code: "start_unknown" }, 503); }
    if (why !== null) return send(no(why, "not_started", 409));
    const work = item.change_id ?? null;
    return c.json({ ok: true, queued: false, here: true, work, say: r.body.deduped === true ? "This work is already running on the computer that runs this Hub." : "Started. The work runs on the computer that runs this Hub." }, 200);
  };
  ctx.app.post("/v1/start", start);
  ctx.app.post("/v1/runs", start);
  ctx.app.post("/v1/repos/start-issues", (c) => {
    const stop = refused(c) ?? no("Several issues at once start at the computer that runs this Hub. Start one issue from here.", "not_here", 409);
    return c.json(stop.body, stop.status);
  });
}

/** Mounted only when the server was started with LOKI_QUEUE=control (ctx.queue). A store whose queue table cannot be read answers 503 with one
 *  stderr line; the rest of the server is untouched (rule 2). */
export function mount(ctx: RouteCtx): void {
  ctx.app.get("/v1/start-receipts/:id", (c) => readStartReceipt(ctx, c));
  if (!ctx.queue && ctx.far && ctx.sqlite) mountStartsHere(ctx, ctx.sqlite);
  const g = queueGuard(ctx, "work queue");
  if (!g) return;
  const { app, guard, send } = g, sqlite = ctx.sqlite!;
  if (hasTable(sqlite, "queue_items")) standStill(sqlite, new Date());
  // what was issued for a lease that is over is revoked after whichever queue call ended it (a sweep, a completion, a cancel)
  app.use("/v1/queue/*", async (_c, next) => { await next(); void revokeEndedLeases(sqlite).catch(() => {}); });
  app.post("/v1/queue/items/:id/credential", async (c) => send(c, await guard(c, async (b) => {
    const id = c.req.param("id");
    // with no lease epochs, or no key for a lease's Hub token and no code host App, there is nothing to give, and the route answers as if it were not there
    if (!hasLeaseEpoch(sqlite) || (!ctx.token && !process.env.LOKI_LEASE_GITHUB_APP_ID?.trim() && !process.env.LOKI_LEASE_GITHUB_APP_KEY_FILE?.trim()))
      return { status: 404, body: { error: "This Hub issues no lease credentials.", code: "no_lease_credential" } };
    const r = held(sqlite, id, b.lease_token, new Date());
    if (isResult(r)) return r;
    // the exact lease is named: an epoch left out is not taken as this one
    if (b.lease_epoch !== r.lease_epoch) return { status: 409, body: { error: "this lease was taken again since; the epoch is stale", code: "stale_epoch" } };
    if (r.kind === "goal" || isOperation(r)) return { status: 409, body: { error: "Nothing is issued for this kind of work.", code: "no_lease_credential" } };
    const home = tenantOf(dbOf(sqlite), r.repo);
    const out = await leaseCredentials({ sqlite, kind: r.kind, ownerToken: ctx.token, foreignRepo: !!r.org_id && !!home && home !== r.org_id,
      id: { org: r.org_id ?? null, item: r.id, epoch: r.lease_epoch ?? 0, worker: r.lease_owner ?? "", repo: r.repo, expires_at: r.lease_expires_at ?? "", start: null } });
    if (out.record) record(sqlite, new Date().toISOString(), "credential", id, "ok", out.record);
    return { status: out.status, body: out.body };
  })));
  const scoped = askingOrg;
  app.get("/v1/queue/worker-identity", async (c) => {
    c.header("Cache-Control", "no-store");
    return send(c, await guard(c, () => {
      if (Object.keys(c.req.query()).length || c.req.header("origin") !== undefined) return bad("Use a worker client without query parameters.");
      const actor = currentActor();
      if (actor?.kind !== "service" || actor.role !== "worker" || !actor.scopes.includes("queue:work"))
        return { status: 403, body: { error: "A scoped worker credential is required.", code: "worker_identity_denied" } };
      const identity = sqlite.transaction(() => workerIdentity(sqlite, new Date()))();
      return identity ? { status: 200, body: identity } : workerIdentityHold();
    }));
  });
  // #828, #860: a token enqueues only for its own organisation's repositories (enqueue checks it), the owner for any. The open-item caps apply to all
  // alike; the halt stops leasing, not enqueueing. A token reads and cancels its organisation's items only.
  const itemHere = (id: string): Row | null => { const r = sqlite.query("select * from queue_items where id = ?").get(id) as (Row & { org_id: string | null }) | null, org = scoped(); return r && (org === null || (r.org_id === org && (heldRepos()?.includes(r.repo ?? "") ?? true))) ? r : null; };
  app.post("/v1/queue/items", async (c) => send(c, await guard(c, (b) => {
    if (b.priority !== undefined && b.priority !== 0 && !mayRank()) return { status: 403, body: { error: "Only an organisation admin or the Hub owner sets a priority.", code: "priority_admin_only" } };
    return enqueue(sqlite, b, { org: askingOrg() });
  })));
  app.get("/v1/queue/items", async (c) => { const q = c.req.query(); return send(c, await guard(c, () => q.handed_to === "me" ? handedTo(sqlite, { org: scoped() ?? undefined, repos: heldRepos() }, askingUser()) : listItems(sqlite, { org: scoped() ?? undefined, repos: heldRepos(), state: q.state, kind: q.kind, repo: q.repo, ref: q.ref, dedupe_key: q.dedupe_key, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor }))); });
  app.get("/v1/queue/items/:id", async (c) => send(c, await guard(c, async () => {
    const selection = new URL(c.req.url).searchParams;
    if (selection.has("goal_evidence")) {
      c.header("Cache-Control", "no-store");
      const unavailable = { status: 404 as const, body: { error: "The original held evidence could not be confirmed.", code: "goal_evidence_unavailable" } };
      const assignment = selection.get("goal_evidence") ?? "";
      if ([...selection].length !== 1 || !/^(?!0+$)[a-f0-9]{64}$/.test(assignment) || currentActor()?.kind !== "owner" ||
          !ctx.loopback || ctx.far || ctx.act !== ctx.app || !ctx.tenancy || !ctx.token ||
          !ctx.peerIsLoopback(c as never) || !isLoopbackHost(c.req.header("host")) || !sameOrigin(c)) return unavailable;
      const evidence = await missingGoalEvidence(sqlite, ctx.repoDir, c.req.param("id"), assignment);
      if (!evidence || browserEnded(ctx.db, currentActor())) return unavailable;
      return { status: 200, body: { goal_output_evidence: evidence } };
    }
    const r = itemHere(c.req.param("id"));
    if (!r) return { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
    const issue = r.kind === "start" ? HUB_ISSUE.exec(r.ref) : null;
    const issue_run = issue && r.repo && normRepo(issue[1]!) === r.repo ? (() => {
      const matches = sqlite.query(`select source_id, run_id from runs
        where started_by = ? and org_id is ? and lower(issue_ref) = ?
          and lower(origin_repo) = ? and coalesce(tampered, 0) = 0 and coalesce(conflict, 0) = 0 limit 2`)
        .all(`queue:${r.id}`, r.org_id ?? null, r.ref.toLowerCase(), r.repo.toLowerCase()) as { source_id: string; run_id: string }[];
      const number = Number(issue[2]);
      if (matches.length === 1) return { number, state: "exact", ...matches[0] };
      return { number, state: matches.length > 1 ? "ambiguous" : r.state === "queued" || r.state === "leased" ? "pending" : "missing" };
    })() : undefined;
    const progress = goalAssignmentProgress(sqlite, r.id);
    const offline_pair = ctx.peerIsLoopback(c as never) && isLoopbackHost(c.req.header("host"))
      ? pairedRead.getStore() ? await offlinePairedRead(sqlite, r.id)
        : ctx.loopback && !ctx.far && ctx.act === ctx.app && ctx.tenancy && !!ctx.token && sameOrigin(c) && pairedOwnerItem(sqlite, r.id, "observe")
          ? await retainedPairedRead(sqlite, ctx.repoDir, r.id) : undefined
      : undefined;
    const handovers = goalHandovers(sqlite, r);
    const start = r.kind === "start" ? startRevisionOf(sqlite, r.id) : null;
    return { status: 200, body: { item: itemOut(r), view: itemView(sqlite, r), ...(issue_run ? { issue_run } : {}), ...(handovers.length ? { handovers } : {}),
      ...(r.kind === "start" ? { start_revision: start, start_revision_text: startRevisionText(start) } : {}),
      ...(progress ? { goal_assignment_progress: progress } : {}), ...(offline_pair ? { offline_pair } : {}) } };
  })));
  // #828: a scoped token (queue:stats, an autoscaler) gets depth only: queued, leased and the halt; the owner gets the full body
  app.get("/v1/queue/stats", async (c) => send(c, await guard(c, () => {
    const params = new URL(c.req.url).searchParams;
    if (params.has("org") || params.has("region") || params.has("worker")) {
      c.header("Cache-Control", "no-store");
      return regionalDemand(sqlite, params);
    }
    const org = scoped();
    const s = queueStats(sqlite, queueLimits(), org === null ? {} : { org, repos: heldRepos() }), halted = queueSettings(sqlite).halted;
    const st = s.body.states as Record<string, number>;
    const queued = st.queued ?? 0;
    const leased = st.leased ?? 0;
    // #793: how many workers have something to do. An autoscaler reads this one figure, with either token: an item being built still needs its
    // worker, so counting queued items alone would take the pod away from under it. Halted: nothing more is handed out.
    const eligible = org === null ? regionalScope(sqlite, undefined, new Date()) : null;
    const ordinary = eligible ? sqlite.query(`select state, count(*) n from queue_items where ${eligible.sql}
      and state in ${OPEN} group by state`).all(...eligible.args) as { state: string; n: number }[] : null;
    const workers_wanted = ordinary ? ordinary.reduce((total, row) => total + (halted && row.state === "queued" ? 0 : row.n), 0)
      : halted ? leased : queued + leased;
    if (org !== null) return { status: 200, body: { queued, leased, workers_wanted, halted } };
    return { status: s.status, body: { ...s.body, workers_wanted, halted, runners: runnersHeard(sqlite) } };
  })));
  // F4 (#828): the halt switch and the open-item caps (owner only, auth.ts ROUTE_SCOPES)
  app.get("/v1/queue/settings", async (c) => send(c, await guard(c, () => { const org = c.req.query("org"); return { status: 200, body: { settings: queueSettings(sqlite), ...(org ? { org: queueSettings(sqlite, org) } : {}) } }; })));
  app.post("/v1/queue/settings", async (c) => send(c, await guard(c, (b) => setQueueSettings(sqlite, b))));
  const localWorkerHere = (c: GuardC) => {
    const actor = currentActor();
    return !!ctx.queue && !!ctx.tenancy && !!ctx.token && !!ctx.loopback && !ctx.far && ctx.act === ctx.app &&
      process.env.LOKI_HUB_GOALS === "1" && actor?.kind === "service" && actor.role === "worker" &&
      actor.scopes.includes("queue:work") && ctx.peerIsLoopback(c as never) && isLoopbackHost(c.req.header("host")) &&
      c.req.header("origin") === undefined;
  };
  const unavailable = (): QueueResult => ({ status: 403, body: { error: "Local goal worker unavailable.", code: "goal_unavailable" } });
  const goalMutation = (c: GuardC, id: string, epoch: unknown, apply: () => QueueResult): QueueResult => {
    if (!sqlite.query("select 1 from queue_items where id=? and kind='goal'").get(id)) return apply();
    return sqlite.transaction((): QueueResult => {
      const goal = sqlite.query("select * from queue_items where id=? and kind='goal'").get(id) as Row | null;
      if (!goal || !visibleToCaller(goal))
        return { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
      if (!localWorkerHere(c) || !goal.repo) return unavailable();
      try {
        const pin = goalCheckoutPin(realpathSync(ctx.repoDir), goal.repo);
        const grant = localItemPin(sqlite, goal);
        if (!pin || !goalLeaseReceipt(sqlite, goal, pin.checkout_sha256, pin.checkout_identity_sha256) ||
            !grant || (grant.writers && !sameWriterCheckouts(ctx.repoDir, grant.writers)) ||
            (grant.receiver && !sameWriterCheckouts(ctx.repoDir, grant.receiver))) return unavailable();
      } catch { return unavailable(); }
      if (epoch !== goal.lease_epoch)
        return { status: 409, body: { error: "The original goal lease epoch is required.", code: "lease_lost" } };
      return apply();
    }).immediate();
  };
  // Older Hubs may ignore optional lease fields. Pinned workers use a distinct route.
  app.post("/v1/queue/lease-pinned", async (c) => send(c, await guard(c, (b) => {
    const { worker_identity: raw, ...ask } = b;
    const p = raw as Partial<WorkerIdentity> | undefined;
    if (!p || typeof p !== "object" || Object.keys(p).sort().join(",") !== "org,region,token_id" ||
        typeof p.token_id !== "string" || !/^[a-f0-9]{12}$/.test(p.token_id) ||
        typeof p.org !== "string" || !identitySlug.test(p.org) || typeof p.region !== "string" || !identitySlug.test(p.region) ||
        ask.goal !== undefined || ask.payment !== undefined || c.req.header("origin") !== undefined)
      return bad("Provide one exact scoped worker identity for a worker lease.");
    const org = scoped();
    return org === p.org ? lease(sqlite, ask, { org, workerPin: { token_id: p.token_id, org: p.org, region: p.region } }) : workerIdentityHold();
  }, true)));
  // A dedicated goal requires the scoped worker on the serving checkout.
  app.post("/v1/queue/lease", async (c) => send(c, await guard(c, (b) => {
    const org = scoped();
    let localCheckout: string | undefined;
    if (b.goal !== undefined) {
      if (!localWorkerHere(c) || typeof b.repo !== "string" || !REPO_RE.test(b.repo)) return unavailable();
      try { localCheckout = realpathSync(ctx.repoDir); } catch { return unavailable(); }
    }
    return lease(sqlite, b, org === null ? {} : { org, localCheckout });
  })));
  app.post("/v1/queue/items/:id/heartbeat", async (c) => send(c, await guard(c, (b) => {
    const id = c.req.param("id");
    return goalMutation(c, id, b.lease_epoch, () => beatWithNotes(ctx, sqlite, id, b));
  })));
  if (ctx.loopback && !ctx.far && ctx.act === ctx.app && ctx.tenancy && ctx.token &&
      process.env.LOKI_ENTERPRISE_SIMULATION === "1" && !(sqlite instanceof PgDatabase)) {
    app.post("/v1/queue/items/:id/goal/retire", async c => send(c, await guard(c, body => {
      if (!pairedMachineOwner(sqlite) || !ctx.local(c) || !sameOrigin(c) || c.req.header("origin") !== undefined ||
          Object.keys(c.req.queries()).length) return unavailable();
      return retirePairedWorker(sqlite, ctx.repoDir, c.req.param("id"), body);
    }, true)));
  }
  for (const how of ["complete", "fail"] as const)
    app.post(`/v1/queue/items/:id/${how}`, async (c) => send(c, await guard(c, async (b) => {
      const id = c.req.param("id");
      const goalOutputCurrent = how === "complete" && localWorkerHere(c)
        ? await inspectGoalFinish(sqlite, id, ctx.repoDir, b) : undefined;
      return goalMutation(c, id, b.lease_epoch, () => finish(sqlite, id, how, b, goalOutputCurrent ? { goalOutputCurrent } : {}));
    })));
  for (const [path, apply] of [["release", release], ["hold", hold]] as const)
    app.post(`/v1/queue/items/:id/${path}`, async (c) => send(c, await guard(c, (b) => {
      const id = c.req.param("id");
      return goalMutation(c, id, b.lease_epoch, () => apply(sqlite, id, b));
    })));
  const noAct = (act: "retry" | "stop", id: string): QueueResult | null => { const no = actRefusal(ctx.db, act, id); return no ? { status: no.status, body: no.body } : null; };
  app.post("/v1/queue/items/:id/unhold", async (c) => send(c, await guard(c, (body) => {
    const actor = currentActor(), id = c.req.param("id");
    if (actor?.kind === "service") return { status: 403, body: { error: "only a person can put a held item back", code: "person_only" } };
    const refused = noAct("retry", id);
    if (refused) return refused;
    const item = itemHere(id);
    if (!item) return { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
    if (body.reconcile === true) {
      if (actor?.kind !== "owner" || !ctx.loopback || !ctx.token || Object.keys(body).length !== 1)
        return { status: 403, body: { error: "Local owner reconciliation required", code: "owner_only" } };
      return reconcileOperation(sqlite, id, localReceipt);
    }
    return unhold(sqlite, id, { by: actorLabel() });
  })));
  app.post("/v1/queue/items/:id/priority", async (c) => send(c, await guard(c, (b) => itemHere(c.req.param("id")) ? setPriority(sqlite, c.req.param("id"), b) : { status: 404, body: { error: "queue item not found", code: "item_not_found" } })));
  app.post("/v1/queue/items/:id/handover", async (c) => send(c, await guard(c, (b) => itemHere(c.req.param("id")) ? handOver(sqlite, c.req.param("id"), b) : { status: 404, body: { error: "queue item not found", code: "item_not_found" } })));
  app.post("/v1/queue/items/:id/cancel", async (c) => send(c, await guard(c, (b) => noAct("stop", c.req.param("id")) ?? (itemHere(c.req.param("id")) ? b.close_without_replay === true ? closeWithoutReplay(sqlite, c.req.param("id"), b) : cancel(sqlite, c.req.param("id"), { stop: stopOf(b) }) : { status: 404, body: { error: "queue item not found", code: "item_not_found" } }))));
  // HUB-QUEUE: on a non-loopback Hub the start actions exist only as enqueues (the loopback router that spawns is never registered there), behind the
  // same guard as the queue: the owner token (tokenGuard; auth.ts declares each `machine`, so a scoped token gets 403), no browser Origin, JSON only.
  if (app === ctx.app && ctx.act !== ctx.app) {
    app.post("/v1/start", async (c) => send(c, await guard(c, (b) => hubStart(ctx, b, false) ?? { status: 503, body: { error: "the work queue is off", code: "queue_off" } })));
    app.post("/v1/runs", async (c) => send(c, await guard(c, (b) => b.local_goal !== undefined ? bad("Use /v1/start for a local goal.") :
      hubStart(ctx, b, false) ?? { status: 503, body: { error: "the work queue is off", code: "queue_off" } })));
    app.post("/v1/repos/start-issues", async (c) => send(c, await guard(c, (b) => hubStartIssues(ctx, b) ?? { status: 503, body: { error: "the work queue is off", code: "queue_off" } })));
  }
}

// ---- HUB-QUEUE: Hub actions for runs that execute elsewhere (pods, pipelines, other machines), through the queue above (no new protocol).
// A start click becomes a start item when the queue is on and the Hub is not on loopback, or the operator set LOKI_HUB_WORK=queue, or the
// repository's folder is not on the Hub's machine. With the queue off nothing here runs and every route behaves as before.

/** LOKI_HUB_WORK=queue: the operator sends every Hub start to the queue even on a loopback Hub with the folder at hand. */
export const hubWorkQueue = (env: Record<string, string | undefined> = process.env): boolean => (env.LOKI_HUB_WORK ?? "").trim().toLowerCase() === "queue";

/** True when a start for a repository should be enqueued instead of spawned here (see above). False whenever the queue is off. */
export function hubQueues(ctx: Pick<RouteCtx, "queue" | "sqlite" | "act" | "app">, localFolder: boolean, env: Record<string, string | undefined> = process.env): boolean {
  if (!ctx.queue || !ctx.sqlite) return false;
  return ctx.act !== ctx.app || hubWorkQueue(env) || !localFolder;
}

const HUB_ISSUE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;

/** F5 (#828): the newest stage a heartbeat reported for an item, or null. */
export const stageOf = (sqlite: Database, id: string): string | null => (sqlite.query("select result from actions where kind = 'queue.stage' and target = ? order by id desc limit 1").get(id) as { result: string } | null)?.result ?? null;
/** The highest count of checkpoints an item ever reported (0: none), and whether this checkpoint id is in one of its queue.checkpoint rows. */
function checkpointSeen(sqlite: Database, id: string, checkpoint: string): { best: number; known: boolean } {
  const r = sqlite.query("select max(cast(json_extract(case when json_valid(detail) then detail end, '$.n') as integer)) best, max(case when result = ? then 1 else 0 end) known from actions where kind = 'queue.checkpoint' and target = ?").get(checkpoint, id) as { best: number | null; known: number | null };
  return { best: r.best ?? 0, known: !!r.known };
}
/** What the UI shows for one item: state, place in line (queued only, 1 = next), age in seconds, the worker holding it, the run it made and the stage its worker reported. */
export function itemView(sqlite: Database, r: Row, now: Date = new Date()): { state: string; position: number | null; age_s: number; runner: string | null; run_id: string | null; source_id: string | null; stage: string | null; worker_wait?: string } {
  let position: number | null = null;
  if (r.state === "queued" && (r.held_reason ?? null) === null) { // a held item has no place in line and takes nobody's
    const ahead = sqlite.query(`select count(*) n from queue_items where state = 'queued'${hasEndings(sqlite) ? " and held_reason is null" : ""} and kind = ? and (priority > ? or (priority = ? and (created_at < ? or (created_at = ? and rowid < (select rowid from queue_items where id = ?)))))`)
      .get(r.kind, r.priority, r.priority, r.created_at, r.created_at, r.id) as { n: number };
    position = ahead.n + 1;
  }
  const res = parseJson(r.result) as { run_id?: unknown } | null, given = (parseJson(r.request) as { resume?: { run_id?: unknown } } | null)?.resume?.run_id;
  // while it works: the run that says this item started it, or the run that was handed over in it
  const at = sqlite.query("select source_id, run_id from runs where (started_by = ? or run_id = ?) and coalesce(org_id, '') = coalesce((select org_id from queue_items where id = ?), org_id, '') order by started_at desc limit 1").get(`queue:${r.id}`, typeof given === "string" ? given : null, r.id) as { source_id: string; run_id: string } | null;
  const wait = workerWait(sqlite, r, now);
  return { state: r.state, position, age_s: Math.max(0, Math.round((now.getTime() - Date.parse(r.created_at)) / 1000)), runner: r.lease_owner, run_id: typeof res?.run_id === "string" ? res.run_id : at?.run_id ?? null, source_id: at?.source_id ?? null, stage: r.state === "leased" ? stageOf(sqlite, r.id) : null, ...(wait ? { worker_wait: wait } : {}) };
}

/** The runners table's newest queue worker report: when it was, and a plain sentence once none came in LOKI_HUB_RUNNER_QUIET_MIN minutes (10). */
export function runnersHeard(sqlite: Database, now: Date = new Date(), env: Record<string, string | undefined> = process.env): { last_heard_at: string | null; quiet_min: number; quiet: boolean; sentence: string | null } {
  const quietMin = int(env.LOKI_HUB_RUNNER_QUIET_MIN, 10, 1, 10_080);
  let last: string | null = null;
  try { last = (sqlite.query("select max(last_heard_at) at from runners where kind = 'queue'").get() as { at: string | null } | null)?.at ?? null; } catch { last = null; }
  const quiet = last === null || now.getTime() - Date.parse(last) > quietMin * 60_000;
  return { last_heard_at: last, quiet_min: quietMin, quiet, sentence: !quiet ? null : last === null ? "No runner has reported to this Hub yet, so queued work waits until one starts (loki queue work)." : `No runner has reported in ${quietMin} minutes, so queued work may be waiting for one.` };
}

/** The organisation of the token this request carries, or null for the owner (and outside a request). */
/** The repositories the person asking is held to (#1028), or null: every one of their organisation, and always for the owner. */
const heldRepos = (): string[] | null => { const a = currentActor(); return a && a.kind !== "owner" ? a.repos : null; };
const askingUser = (): string => { const a = currentActor(); return a?.kind === "user" ? a.userId ?? "" : ""; };
const askingOrg = (): string | null => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : null; };

/** Said of an item that asks for several tries: only a runner that names "tries" in its lease takes it, so an older one never runs it once without a word. */
const TRIES_WAITS = "Waits for a runner that can make several tries.";
/** The same for work asked for in parts: only a runner that names "split" takes it. */
const PARTS_WAITS = "Waits for a runner that can build in parts.";
/** One start item from a Hub click. Only the options the user set are carried, each checked as the start route checks it (runFlags); a cost cap
 *  the user did not set is never added. A retry passes the change id of the run it retries, so the new run joins the same change. */
export function enqueueHubStart(sqlite: Database, s: { ref: string; opts?: RunOpts; via: string; from_run?: string; changeId?: string | null; /** what the person wants the new run to do differently; it becomes a direction once the run exists */ note?: string | null; /** the person the Hub itself starts this for */ by?: string | null; retry?: HubRetryIdentity }): QueueResult {
  const m = HUB_ISSUE.exec(s.ref.trim());
  if (!m) return { status: 400, body: { error: "A run on another machine starts from a GitHub issue (owner/repo#N); start this task on the machine that has the folder, or open an issue for it.", code: "not_queueable" } };
  const o = s.opts ?? {};
  const fl = runFlags({ provider: o.provider, model: o.model, budget: o.budget, roles: o.roles, tries: o.tries, split: o.split });
  if (!fl.ok) return bad(fl.error, "bad_options");
  const request: Record<string, unknown> = { via: s.via };
  if (fl.provider) request.provider = fl.provider;
  if (fl.model) request.model = fl.model;
  if (fl.budget) request.budget = fl.budget;
  if (fl.roleArgs.length) request.roles = Object.fromEntries(Object.entries(o.roles as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  if (fl.env.LOKI_E10_ATTEMPTS !== undefined) request.tries = Number(fl.env.LOKI_E10_ATTEMPTS);
  if (o.split === true) request.split = true;
  if (s.from_run) request.from_run = s.from_run;
  if (s.by) request.by = s.by;
  const repo = normRepo(m[1]!);
  return enqueue(sqlite, { kind: "start", ref: `${repo}#${m[2]}`, repo, request }, { org: askingOrg(), retryIdentity: s.retry, ...(s.note ? { note: { text: s.note, by: actorLabel() } } : {}), ...(s.changeId ? { internal: { changeId: s.changeId } } : {}) });
}

/** GAP-PODS: a brief (text) start from the Hub as a queue item of the GitHub repository it names (owner/name). The options are checked as for an issue. */
export function enqueueHubBrief(sqlite: Database, s: { brief: string; repo: string; opts?: RunOpts; via: string; /** who asked, when no signed-in person does: the person who set a standing take */ by?: string; /** a retry joins the change of the run it retries */ changeId?: string; retry?: HubRetryIdentity; localGoal?: LocalGoalIntake }): QueueResult {
  const brief = s.brief.trim();
  if (!briefTextOk(brief)) return bad("a brief for a run on another machine is 1 to 8000 characters, does not start with a dash and has no control characters", "bad_brief");
  if (!REPO_RE.test(s.repo) || s.repo.startsWith("checkout.local/")) return bad("a brief for a run on another machine needs the GitHub repository it runs in (owner/name)", "not_queueable");
  const o = s.opts ?? {};
  const fl = runFlags({ provider: o.provider, model: o.model, budget: o.budget, roles: o.roles, tries: o.tries, split: o.split });
  if (!fl.ok) return bad(fl.error, "bad_options");
  const request: Record<string, unknown> = { via: s.via, brief };
  if (s.by) request.by = s.by;
  if (fl.provider) request.provider = fl.provider;
  if (fl.model) request.model = fl.model;
  if (fl.budget) request.budget = fl.budget;
  if (fl.roleArgs.length) request.roles = Object.fromEntries(Object.entries(o.roles as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  if (fl.env.LOKI_E10_ATTEMPTS !== undefined) request.tries = Number(fl.env.LOKI_E10_ATTEMPTS);
  if (o.split === true) request.split = true;
  const repo = normRepo(s.repo);
  const r = enqueue(sqlite, { kind: "start", ref: briefRef(repo, brief), repo, request }, { org: askingOrg(), retryIdentity: s.retry, localGoal: s.localGoal, ...(s.changeId ? { internal: { changeId: s.changeId } } : {}) });
  if (r.status === 200 || r.status === 201) keepFootprint(sqlite, (r.body.item as QueueItemOut).id, repo, brief);
  return r;
}

/** The click's answer for an enqueue: 200 {ok, state: "queued", queued: true, item_id, poll, item: itemView, deduped, ...extra}, else the refusal. */
export function hubQueuedAnswer(sqlite: Database, r: QueueResult, extra: Record<string, unknown> = {}): QueueResult {
  if (r.status !== 200 && r.status !== 201) return { status: r.status, body: { ok: false, ...r.body, ...extra } };
  const item = r.body.item as QueueItemOut, row = sqlite.query("select * from queue_items where id = ?").get(item.id) as Row;
  return { status: 200, body: { ok: true, state: "queued", queued: true, item_id: item.id, run_id: null, source_id: null, runs: [], poll: `/v1/queue/items/${item.id}`, item: itemView(sqlite, row), deduped: r.body.deduped === true, ...(item.state === "queued" && (item.request as { tries?: unknown } | null)?.tries !== undefined ? { waits: TRIES_WAITS } : {}), ...(item.state === "queued" && (item.request as { split?: unknown } | null)?.split === true ? { waits: PARTS_WAITS } : {}), ...extra } };
}

export function queuedWithReceipt(sqlite: Database, id: string | null, repo: string, enqueue: () => QueueResult, pair?: OfflinePairedAdmission): QueueResult {
  if (pair && !id) return pairedUnavailable();
  if (!id) return hubQueuedAnswer(sqlite, enqueue());
  return sqlite.transaction(() => {
    if (pair) {
      const permit = pairedAdmission.getStore();
      if (!permit?.active || permit.sqlite !== sqlite || permit.scope !== pair || repo !== pair.repo || !pairedIntakeCurrent(sqlite, pair)) {
        keepStartReceipt(sqlite, id, { mode: "queued", state: "refused", repo });
        return pairedUnavailable();
      }
    }
    const result = enqueue();
    if (result.status === 200 || result.status === 201) {
      const item = result.body.item as QueueItemOut;
      if (pair) {
        if (result.status !== 201 || result.body.deduped !== false) {
          keepStartReceipt(sqlite, id, { mode: "queued", state: "refused", repo });
          return hubQueuedAnswer(sqlite, { status: 409, body: { error: "Review the already queued work before reserving this pair.", code: "already_queued" } });
        }
        recordAction(sqlite, { org: pair.org, kind: "goal.paired_reserved", target: item.id, result: "reserved", detail: pairedReservation(pair) });
      }
      keepStartReceipt(sqlite, id, { mode: "queued", state: "accepted", repo, item_id: item.id, ...(item.change_id ? { work_id: item.change_id } : {}) });
    } else if (result.status >= 400 && result.status < 500) keepStartReceipt(sqlite, id, { mode: "queued", state: "refused", repo });
    return hubQueuedAnswer(sqlite, result);
  }).immediate();
}

/** POST /v1/start (and /v1/runs) as an enqueue, or null when this start is not for the queue (the caller spawns it as before). remote: the
 *  request came to the non-loopback router (always enqueue). On a loopback Hub a task that is not an issue is never refused here: it runs locally. */
export function hubStart(ctx: RouteCtx, body: unknown, loopback = true): QueueResult | null {
  if (!ctx.queue || !ctx.sqlite || !body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as RunOpts & { target?: unknown; repo?: unknown; request_id?: unknown; resume_goal?: unknown; leased_goal?: unknown; local_goal?: unknown };
  const target = typeof b.target === "string" ? b.target.trim() : "", m = HUB_ISSUE.exec(target);
  const paired = pairedAdmission.getStore();
  if (paired) {
    const { scope } = paired, sqlite = ctx.sqlite;
    if (loopback || !paired.active || paired.sqlite !== sqlite || process.env.LOKI_ENTERPRISE_SIMULATION !== "1" ||
        scope.host !== "github.enterprise.test" || !hasStartReceipts(sqlite) || !hasLeaseEpoch(sqlite) ||
        !m || target !== scope.change || normRepo(m[1]!) !== scope.repo || b.request_id !== scope.invocation ||
        Object.keys(b).length !== 2 || !/^(?!0+$)[0-9a-f]{64}$/.test(scope.receiver_sha256) || !pairedIntakeCurrent(sqlite, scope))
      return pairedUnavailable();
    const claim = reserveStartReceipt(sqlite, b.request_id);
    if ("refused" in claim) return claim.refused;
    return queuedWithReceipt(sqlite, claim.id, scope.repo, () => enqueueHubStart(sqlite, { ref: target, via: "start" }), scope);
  }
  if (b.local_goal !== undefined) {
    const actor = currentActor(), sqlite = ctx.sqlite;
    if (loopback || ctx.act === ctx.app || process.env.LOKI_HUB_GOALS !== "1" || actor?.kind !== "user" ||
        !actor.userId || actor.userId === "owner" || !actor.scopes.includes("work:start") ||
        !hasStartReceipts(sqlite) || !hasLeaseEpoch(sqlite) || !hasColumn(sqlite, "queue_items", "lease_actor"))
      return { status: 403, body: { code: "goal_unavailable", error: "Local goals require a scoped operator on an enabled queue Hub." } };
    // program:true makes old Hubs refuse instead of treating this as an ordinary start.
    const local = b.local_goal as { project?: unknown; agreement?: unknown; workspace_sha256?: unknown; receiver_sha256?: unknown;
      intake_sha256?: unknown; observer_sha256?: unknown; dependency_sha256?: unknown } | null;
    const invocation = b.request_id, provider = b.provider;
    const roster = local?.workspace_sha256 !== undefined || local?.receiver_sha256 !== undefined;
    if (!local || Object.keys(local).length !== (roster ? 4 : local.dependency_sha256 !== undefined ? 4 : local.observer_sha256 !== undefined ? 3 : 2) ||
        (local.dependency_sha256 !== undefined && (roster || typeof local.dependency_sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(local.dependency_sha256) || local.observer_sha256 === undefined)) ||
        (local.workspace_sha256 !== undefined && local.receiver_sha256 !== undefined) ||
        (roster && local.observer_sha256 !== undefined) || typeof local.project !== "string" || !local.project ||
        b.program !== true || !briefTextOk(target) || m || typeof b.repo !== "string" || !REPO_RE.test(b.repo) ||
        b.repo.startsWith(".") || typeof provider !== "string" || !provider ||
        typeof invocation !== "string" || !START_REQUEST_UUID.test(invocation) || invocation !== invocation.toLowerCase() ||
        Object.keys(b).some(k => !["program","local_goal","request_id","repo","provider","model","target"].includes(k)))
      return bad("A local goal requires a plain brief, project, repository, provider and request ID.", "bad_local_goal");
    const agreement = outcomeInput(local.agreement, programKey(target));
    const flags = runFlags({ provider, model: b.model });
    if (!agreement || agreement.observer || agreement.owner !== actor.userId || agreement.request_ref !== "req-" + invocation ||
        !flags.ok || flags.provider !== provider || (flags.model ?? null) !== (b.model ?? null))
      return bad("Use the exact operator, goal, request, provider and outcome agreement.", "bad_local_goal");
    const repo = normRepo(b.repo);
    // Check scope before disclosing whether a policy is present. The
    // synchronous enqueue below reopens the policy before pinning the job.
    const scope = heldTo(dbOf(sqlite), actor.orgId, actor.userId);
    if (!scope?.repos.includes(repo) || !actor.repos?.includes(repo) || tenantOf(dbOf(sqlite), repo) !== actor.orgId ||
        !sqlite.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(actor.orgId, local.project, repo))
      return { status: 403, body: { code: "goal_scope", error: "Review your assigned project and repository." } };
    const dependency = localDependencyOption(sqlite, actor.orgId, local.project, repo, actor.userId);
    if (dependency === null || dependency?.intake_sha256 !== local.dependency_sha256 || (dependency && roster))
      return { status: 409, body: { code: "dependency_changed", error: "Review the current repository and independent read-only check before starting." } };
    const writers = local.workspace_sha256 === undefined ? undefined :
      workspaceGrant(sqlite, ctx.repoDir, actor.orgId, local.project, repo, actor.userId, "writers");
    if (local.workspace_sha256 !== undefined && (!writers || writers.workspace_sha256 !== local.workspace_sha256 ||
        writerIntake(writers) !== local.intake_sha256))
      return { status: 409, body: { code: "workspace_changed", error: "Repository scope or revisions changed. Review the workspace again." } };
    const receiver = local.receiver_sha256 === undefined ? undefined :
      receiverGrant(sqlite, ctx.repoDir, actor.orgId, local.project, repo, actor.userId);
    if (local.receiver_sha256 !== undefined && (!receiver || receiver.receiver_sha256 !== local.receiver_sha256 ||
        receiverIntake(receiver) !== local.intake_sha256))
      return { status: 409, body: { code: "receiver_changed", error: "Review the current local goal options before starting." } };
    if (!writers && !receiver) {
      if (receiverPolicy(actor.orgId, local.project, repo) !== undefined)
        return { status: 409, body: { code: "receiver_changed", error: "Review the current local goal options before starting." } };
      const observer = configuredObserver(actor.orgId, local.project, [repo]);
      const expected = observer ? observerSummary(observer).observer_sha256 : undefined;
      if (observer === undefined || expected !== local.observer_sha256)
        return { status: 409, body: { code: "observer_changed", error: "Review the current measurement source and approved repository scope before starting." } };
    }
    // Bind the serving checkout before reserving a receipt. Only an opaque,
    // request-specific digest enters the queue. Lease admission recomputes
    // it even when a replacement has the same origin and absolute path.
    const primary = servingCheckout(ctx.repoDir, repo);
    if (!primary) return { status: 409, body: { code: "goal_checkout_unavailable",
      error: "The Hub owner must open this repository on the serving Hub before you can assign a goal." } };
    const localGoal = { project: local.project, agreement, invocation,
      checkout_binding_sha256: intakeCheckoutPin(actor.orgId, repo, invocation, primary),
      ...(dependency ? { dependency_sha256: dependency.intake_sha256 } : {}),
      ...(writers ? { writers } : receiver ? { receiver } : {}) };
    const claim = reserveStartReceipt(sqlite, invocation);
    if ("refused" in claim) return claim.refused;
    return queuedWithReceipt(sqlite, claim.id, repo, () => enqueueHubBrief(sqlite, {
      brief: target, repo, opts: { provider, model: b.model }, via: "start", localGoal,
    }));
  }
  const localFolder = (typeof b.repo === "string" && b.repo !== "") || (!!m && !!resolveRepo(ctx.db, m[1]!)?.dir);
  if (!hubQueues(ctx, localFolder)) return null;
  if (b.program === true || b.resume_goal !== undefined || b.leased_goal !== undefined) return { status: 400, body: { error: "A long goal runs only in a folder on the machine that serves the Hub. This Hub sends its work to other machines, so start the goal there with loki start --program.", code: "program_not_queued" } };
  // GAP-PODS: a brief (text) start is queued for the GitHub repository it names (body.repo as owner/name, or a known folder's GitHub name); with
  // none, a loopback Hub spawns it here as before and any other Hub refuses it as before.
  if (!m && target !== "") {
    const named = typeof b.repo === "string" ? b.repo.trim() : "";
    const gh = REPO_RE.test(named) && !named.startsWith("/") && !named.startsWith(".") ? named : named !== "" ? resolveRepo(ctx.db, named)?.ownerName ?? null : null;
    if (gh) {
      const claim = reserveStartReceipt(ctx.sqlite, b.request_id);
      if ("refused" in claim) return claim.refused;
      const sqlite = ctx.sqlite;
      return queuedWithReceipt(sqlite, claim.id, normRepo(gh), () => enqueueHubBrief(sqlite, { brief: target, repo: gh, opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles, tries: b.tries, split: b.split }, via: "start" }));
    }
  }
  if (!m && loopback) return null;
  const claim = reserveStartReceipt(ctx.sqlite, b.request_id);
  if ("refused" in claim) return claim.refused;
  const sqlite = ctx.sqlite;
  return queuedWithReceipt(sqlite, claim.id, m ? normRepo(m[1]!) : "", () => enqueueHubStart(sqlite, { ref: target, opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles, tries: b.tries, split: b.split }, via: "start" }));
}

/** POST /v1/repos/start-issues as enqueues, one item per issue, or null when it is not for the queue. Each issue answers queued with its item id,
 *  or refused with the reason; 200 when any was queued, else 409. The per-run cap is carried only when the user gave one. */
export function hubStartIssues(ctx: RouteCtx, body: unknown): QueueResult | null {
  if (!ctx.queue || !ctx.sqlite) return null;
  const m = checkMany(body);
  const repo = typeof (body as { repo?: unknown } | null)?.repo === "string" ? (body as { repo: string }).repo : "";
  const known = repo ? resolveRepo(ctx.db, repo) : null;
  if (!hubQueues(ctx, !!known?.dir)) return null;
  const goal = body as { program?: unknown; resume_goal?: unknown; leased_goal?: unknown } | null;
  if (goal?.program === true || goal?.resume_goal !== undefined || goal?.leased_goal !== undefined)
    return bad("A long goal starts at the computer that runs this Hub.", "program_not_queued");
  if (!m.ok) return bad(m.error);
  const ownerName = known?.ownerName ?? (/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/.test(repo) ? repo : null);
  if (!ownerName) return bad("repo must be owner/name of a GitHub repository");
  const sqlite = ctx.sqlite, client = (body as { request_id?: unknown }).request_id;
  const actor = currentActor(), scope = normRepo(ownerName);
  if (actor?.kind === "user" && (tenantOf(ctx.db, scope) !== actor.orgId || (actor.repos !== null && !actor.repos.includes(scope))))
    return { status: 403, body: { error: "You may not start work in this repository.", code: "repo_not_in_org" } };
  const submit = (): QueueResult => {
    const claim = reserveStartReceipt(sqlite, client, issueBatchScope);
    if ("refused" in claim) return claim.refused;
    const issues = m.b.numbers.map((n) => {
      const r = enqueueHubStart(sqlite, { ref: `${ownerName}#${n}`, opts: { ...(m.b.per_run_usd === null ? {} : { budget: m.b.per_run_usd }), tries: (body as { tries?: unknown }).tries }, via: "start-issues" });
      if (client !== undefined && r.status >= 500) throw new Error("The issue batch could not be confirmed.");
      return r.status === 200 || r.status === 201
        ? { number: n, status: "queued" as const, reason: r.body.deduped ? "already in the queue" : null, code: r.body.deduped ? "deduped" : null, item_id: (r.body.item as QueueItemOut).id }
        : { number: n, status: "refused" as const, reason: String(r.body.error ?? "not queued"), code: String(r.body.code ?? "refused") };
    });
    const any = issues.some((i) => i.status === "queued");
    if (typeof client === "string") keepStartReceipt(sqlite, claim.id, { mode: "queued", state: any ? "accepted" : "refused", repo: scope,
      issue_batch: { issues: issues.map(({ number, status, item_id }) => ({ number, status, reason: null, code: null, ...(item_id ? { item_id } : {}) })) } });
    return { status: any ? 200 : 409, body: { ok: any, state: any ? "queued" : "refused", queued: any, ...(any ? {} : { error: "nothing was queued" }),
      ...(typeof client === "string" ? { client_request_id: client.toLowerCase() } : {}), issues } };
  };
  if (client === undefined) return submit();
  try { return sqlite.transaction(submit).immediate(); }
  catch { return { status: 503, body: { error: "The Hub did not confirm this issue batch. Read its original receipt before starting it again.", code: "issue_start_unconfirmed" } }; }
}

/** #955, #958: the newest item that ran, runs or will run this run on a runner: the one that says so (a run handed over names its run, a finished item
 *  has it in its result, an answer names it), else the start item of its change. Those names come from whoever queued or ran the item, so an item of another
 *  organisation than the run's is never it: the run's answer would go to that organisation's runner, and its stop would end nothing. */
export function itemOfRun(sqlite: Database, source: string, run: string, change: string | null, open = false): { id: string; kind: string; state: string } | null {
  return sqlite.query(`select id, kind, state from queue_items where (ref = ? or json_extract(case when json_valid(request) then request end, '$.resume.run_id') = ? or json_extract(case when json_valid(result) then result end, '$.run_id') = ? or (change_id = ? and kind = 'start'))
    and coalesce(org_id, '') = coalesce((select org_id from runs where source_id = ? and run_id = ?), org_id, '')
    and kind in ('start', 'answer')${open ? ` and state in ${OPEN}` : ""} order by created_at desc, rowid desc limit 1`).get(`answer:${run}`, run, run, change, source, run) as { id: string; kind: string; state: string } | null;
}
const changeOf = (ctx: Pick<RouteCtx, "db">, source: string, run: string): string | null => {
  const started = loadEvents(ctx.db, source, run).find((e) => e.type === "run.started")?.data as { change_id?: unknown } | undefined;
  return typeof started?.change_id === "string" ? started.change_id : null;
};

/** Stop for a run on a runner: cancel its open item, so its worker's next heartbeat is refused with who stopped it and the worker ends the run, keeping
 *  its branch. null when no open item matches (the caller answers as before). */
export function hubCancelRun(ctx: RouteCtx, source: string, run: string, stop: StopOrder = stopOf(null)): QueueResult | null {
  if (!ctx.queue || !ctx.sqlite) return null;
  const open = itemOfRun(ctx.sqlite, source, run, changeOf(ctx, source, run), true);
  if (!open) return null;
  const r = cancel(ctx.sqlite, open.id, { stop });
  if (r.status !== 200) return r;
  const row = ctx.sqlite.query("select * from queue_items where id = ?").get(open.id) as Row;
  return { status: 200, body: { ok: true, cancelled: true, item_id: open.id, item: itemView(ctx.sqlite, row), stop, within_s: STOP_BOUND_S, sentence: `The run's queue item was cancelled; its runner stops the run within ${STOP_BOUND_S} seconds and keeps the branch.` } };
}

/** The answers for this run that a runner has, or will take; an item of another organisation than the run's is never one. */
const openAnswers = (sqlite: Database, source: string, run: string): { id: string; state: string; request: string }[] => sqlite.query(`select id, state, request from queue_items where kind = 'answer' and ref = ?
  and coalesce(org_id, '') = coalesce((select org_id from runs where source_id = ? and run_id = ?), org_id, '') and state in ${OPEN}`).all(`answer:${run}`, source, run) as { id: string; state: string; request: string }[];
/** True while an answer to this run is with a runner or waits for one. */
export const answerOnItsWay = (sqlite: Database, source: string, run: string): boolean => openAnswers(sqlite, source, run).length > 0;
/** #1030: a runner is working on the run with an answer already. */
export const runnerHasAnswer = (sqlite: Database, source: string, run: string): boolean => openAnswers(sqlite, source, run).some((x) => x.state === "leased");
/** #1030: takes back the answers no runner has taken yet. */
export function withdrawAnswerItems(sqlite: Database, source: string, run: string): void {
  for (const x of openAnswers(sqlite, source, run)) if (x.state === "queued") cancel(sqlite, x.id);
}

// ---- directions for a run a runner has (#1030, routes/steer.ts) ----
/** The runner's item of this run, when it is being worked on now. */
export function heldBy(ctx: Pick<RouteCtx, "db" | "queue" | "sqlite">, source: string, run: string): string | null {
  if (!ctx.queue || !ctx.sqlite) return null;
  const item = itemOfRun(ctx.sqlite, source, run, changeOf(ctx, source, run), true);
  return item?.state === "leased" ? item.id : null;
}
const MAX_NOTES = 20;
/** What the runner said about the directions it was given: they are where the run reads them, or why they cannot be. */
function notesDone(sqlite: Database, said: unknown, now: string): void {
  for (const x of Array.isArray(said) ? said.slice(0, MAX_NOTES) : []) {
    const n = (x ?? {}) as { id?: unknown; why?: unknown };
    if (typeof n.id === "string") sqlite.query("update run_notes set taken_at = ?, refused = ? where id = ? and taken_at is null").run(now, typeof n.why === "string" ? clip(n.why, 300) : null, n.id);
  }
}
/** The note a start item carries becomes one direction of the run that item became, once that run is known here. The id is derived from the item and the
 *  run, so asking on every heartbeat writes it once. */
function noteToRun(sqlite: Database, id: string): void {
  const item = sqlite.query("select request from queue_items where id = ? and kind = 'start'").get(id) as { request: string } | null;
  const rq = (item ? readCell(item.request, true) : null) as { note?: unknown; note_by?: unknown } | null;
  if (typeof rq?.note !== "string") return;
  const clean = cleanSteerText(rq.note);
  if (!clean.ok) return;
  const run = sqlite.query("select source_id, run_id, org_id from runs where started_by = ? and ended_at is null and coalesce(org_id, '') = coalesce((select org_id from queue_items where id = ?), org_id, '') order by started_at desc limit 1")
    .get(`queue:${id}`, id) as { source_id: string; run_id: string; org_id: string | null } | null;
  if (!run) return;
  const noteId = sha(`${id}\n${run.source_id}\n${run.run_id}`).slice(0, 16), by = typeof rq.note_by === "string" ? clip(rq.note_by, 200) : "hub", ts = new Date().toISOString();
  sqlite.transaction(() => {
    const put = sqlite.query("insert or ignore into run_notes (id, org_id, source_id, run_id, actor, body, sha256, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(noteId, run.org_id, run.source_id, run.run_id, by, clean.body, clean.sha256, ts);
    if (!put.changes) return;
    // the row the run's list of directions is read from (routes/steer.ts steerFeed), under the name of the person who wrote the note
    recordAction(sqlite, { ts, actor: by, kind: "run.steer", target: `${run.source_id}/${run.run_id}`, result: "ok", detail: JSON.stringify({ id: noteId, sha256: clean.sha256, chars: clean.chars, rev: 0, preview: redactSecrets(clean.text).slice(0, 200) }), org: run.org_id });
  }).immediate();
}
/** A heartbeat of a held item: it carries the directions people gave for its run since the last one. Every one is sent until the runner says it has it. */
function beatWithNotes(ctx: RouteCtx, sqlite: Database, id: string, b: Record<string, unknown>): QueueResult {
  const r = heartbeat(sqlite, id, b);
  if (r.status !== 200) return r;
  noteToRun(sqlite, id);
  // only runs that go on: a direction nobody took before its run ended stays untaken for ever, and must not stand in the way of a later one
  const waiting = sqlite.query(`select n.id, n.source_id, n.run_id, n.actor, n.body from run_notes n join runs r on r.source_id = n.source_id and r.run_id = n.run_id
    where n.taken_at is null and r.ended_at is null order by n.created_at, n.id`).all() as { id: string; source_id: string; run_id: string; actor: string; body: string }[];
  const holders = new Map<string, string | null>();
  for (const n of waiting) {
    const run = `${n.source_id}\n${n.run_id}`;
    if (!holders.has(run)) holders.set(run, heldBy(ctx, n.source_id, n.run_id));
  }
  const mine = waiting.filter((n) => holders.get(`${n.source_id}\n${n.run_id}`) === id);
  const done = Array.isArray(b.notes_done) ? b.notes_done.filter((x) => mine.some((n) => n.id === (x as { id?: unknown } | null)?.id)) : [];
  notesDone(sqlite, done, new Date().toISOString());
  const left = mine.filter((n) => !done.some((x) => (x as { id: string }).id === n.id)).slice(0, MAX_NOTES);
  return left.length ? { status: 200, body: { ...r.body, notes: left.map((n) => ({ id: n.id, run: n.run_id, actor: n.actor, body: n.body })) } } : r;
}

/** An answer saved on the Hub for a run whose repository is not on this machine, as an answer item for that repository's worker. null when the
 *  queue is off or the run is local (its answer file is read here, as before); else the item or the reason it could not be queued. */
export function hubAnswerItem(sqlite: Database | undefined, queueOn: boolean, a: { source: string; run: string; originRepo: string | null; answer?: string; decide: boolean; by?: StopOrder; /** new words for the key: this answer went to the queue before and was taken back */ again?: string }): { item_id: string; deduped: boolean } | { error: string; code: string } | null {
  if (!queueOn || !sqlite) return null;
  const held = itemOfRun(sqlite, a.source, a.run, null); // #955: a run handed to a runner is answered there, also when its first folder is on this machine
  if (!held && sqlite.query("select 1 from local_repos where source_id = ?").get(a.source)) return null;
  const itemRepo = held ? (sqlite.query("select repo from queue_items where id = ?").get(held.id) as { repo: string | null }).repo : null;
  const repo = itemRepo ?? (a.originRepo ? normRepo(a.originRepo.replace(/^https?:\/\/github\.com\//i, "")) : "");
  if (!REPO_RE.test(repo)) return { error: "the run recorded no GitHub repository, so no worker can be chosen for this answer; run loki answer in its folder", code: "no_repo" };
  const text = a.decide ? null : (a.answer ?? "").trim();
  const waiting = openAnswers(sqlite, a.source, a.run).find((x) => { const rq = (readCell(x.request, true) ?? {}) as { answer?: string; decide?: boolean }; return a.decide ? rq.decide === true : rq.answer === text; });
  if (waiting) return { item_id: waiting.id, deduped: true };
  const key = `answer:${sha(`${a.source}\n${a.run}\n${text ?? "decide"}${a.again ? `\n${a.again}` : ""}`).slice(0, 32)}`;
  const said = a.decide ? { decide: true } : { answer: text };
  const r = enqueue(sqlite, { kind: "answer", ref: `answer:${a.run}`, repo, request: { run: a.run, source: a.source, ...said, ...(a.by ? { by: a.by.by, from: a.by.from } : {}) }, dedupe_key: key });
  if (r.status === 200 || r.status === 201) return { item_id: (r.body.item as QueueItemOut).id, deduped: r.body.deduped === true };
  return { error: String(r.body.error ?? "not queued"), code: String(r.body.code ?? "not_queued") };
}
