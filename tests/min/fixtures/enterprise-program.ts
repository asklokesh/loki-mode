import "./home-guard.ts";
// The existing engine and plan drivers are executable suites. This adapter joins
// their normal product APIs to an already leased checkout without starting another suite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { checkoutBase, EXIT_WAIT } from "../../../loki-ts/src/commands/issues_run.ts";
import { makeDefaultRunner } from "../../../loki-ts/src/commands/queue.ts";
import { verifyReceipt } from "../../../loki-ts/src/engine10/verify_cmd.ts";
import { planText, type ProgramDeps } from "../../../loki-ts/src/plan/driver.ts";
import { planRound } from "../../../loki-ts/src/plan/planner.ts";
import { hubPlanConsent, outcomeId, outcomeInput, outcomePath, programKey, programOutcome, programOutcomePresent, readProgram, receiverDigest, writeProgram, type HubGoalRequest, type OutcomeExpectation, type WorkspaceApproval } from "../../../loki-ts/src/plan/record.ts";
import { resolveModelPolicy, sameModel } from "../../../loki-ts/src/runner/router/policy.ts";
import { RECEIPT_SIGNER_BASENAME } from "../../../loki-ts/src/util/receipt_signer.ts";
import { withheldFile } from "../../../loki-ts/src/util/withheld.ts";
import { createApp } from "../../../packages/control-plane/src/server/app.ts";
import { dbOf, openReadOnly } from "../../../packages/control-plane/src/db/migrate.ts";
import { openSession } from "../../../packages/control-plane/src/db/people.ts";
import { revokeToken, standingNow, startRight, tokenScopesNow } from "../../../packages/control-plane/src/db/tenancy.ts";
import { acceptedLeasedGoal, acceptedStartFor } from "../../../packages/control-plane/src/server/routes/queue.ts";
import { retainedGoalCheckouts, type AcceptedProgram } from "../../../packages/control-plane/src/server/routes/start.ts";
import { approveLocalRecovery, retainedLocalRecovery, type RecoveryApproval, type RecoveryDecision } from "../../../packages/control-plane/src/server/routes/ship.ts";
import { sourceId } from "../../../packages/control-plane/src/shipper/ship.ts";

export type Admission = {
  host: string; org: string; repo: string; change: string; actor: string; goal: string; queue_item_id: string;
  project: string; approval: { id: string; actor: string; approved_at: string };
  trace_id: string; invocation_id: string; request_sha256: string; expectation_sha256: string;
  installation_id: number; repository_id: number; receiver_sha256: string; receiver_scope_id: number;
  receiver: { host: string; org: string; project: string; repo: string; installation_id: number; repository_id: number;
    base_ref: string; head: string; tree: string; receiver_sha256: string };
  expectation: OutcomeExpectation;
};
export function enterpriseUtc(value: unknown): number {
  assert.equal(typeof value, "string");
  const at = Date.parse(value as string);
  assert.ok(Number.isFinite(at));
  assert.equal(new Date(at).toISOString(), value);
  return at;
}

export type ProgramTiming = {
  intake_approved_at: string; opened_at: string; shown_at: string; approved_at: string; plan_until: string | null;
};
export type LocalProgramStart = {
  request_ref: string; owner: "owner"; operator: string; checkout_sha256: string; goal_sha256: string;
  watch_id: string; resume_watch_id: string; accepted_at: string; resumed_at: string;
  start_status: number; resume_status: number; receipt_state: "accepted"; receipt_mode: "local";
  outcome_id: string; assignment_sha256: string; hub_plan_sha256: string;
};
export function enterpriseAssignment(a: Admission, workerClaimSha256: string) {
  return { org: a.org, repo: a.repo, project: a.project, item: a.queue_item_id, requester: a.actor,
    invocation: a.invocation_id, change: a.change, trace_id: a.trace_id, request_sha256: a.request_sha256,
    goal_sha256: a.expectation.goal_sha256, expectation_sha256: a.expectation_sha256, lease_epoch: 1 as const,
    worker_claim_sha256: workerClaimSha256, receiver_sha256: a.receiver_sha256 };
}
export function enterpriseGoalBinding(a: Admission, workerClaimSha256: string, checkout: string): HubGoalRequest {
  return { request_ref: a.invocation_id, owner: "owner", goal_sha256: a.expectation.goal_sha256,
    checkout_sha256: sha(realpathSync(checkout)), assignment: { owner: a.actor, request_ref: "req-" + a.invocation_id,
      expectation_sha256: a.expectation_sha256, assignment_sha256: sha(JSON.stringify(enterpriseAssignment(a, workerClaimSha256))),
      receiver_sha256: a.receiver_sha256 } };
}

export function assertLocalStart(start: LocalProgramStart, timing: ProgramTiming, a: Admission, workerClaimSha256: string,
    checkout: string, mergeAt?: unknown): void {
  assertProgramTiming(timing, a.approval, mergeAt);
  assert.deepEqual([start.request_ref, start.owner, start.operator, start.checkout_sha256, start.goal_sha256, start.outcome_id,
    start.assignment_sha256, start.start_status, start.resume_status, start.receipt_state, start.receipt_mode],
    [a.invocation_id, "owner", a.actor, sha(realpathSync(checkout)), a.expectation.goal_sha256, a.expectation_sha256,
      sha(JSON.stringify(enterpriseAssignment(a, workerClaimSha256))), 200, 200, "accepted", "local"]);
  assert.match(start.hub_plan_sha256, /^[a-f0-9]{64}$/);
  for (const id of [start.watch_id, start.resume_watch_id]) assert.match(id, /^rq-\d{14}-[a-f0-9]{8}$/);
  assert.equal(new Set([start.request_ref, start.watch_id, start.resume_watch_id]).size, 3);
  const at = [timing.intake_approved_at, start.accepted_at, timing.opened_at, timing.approved_at, start.resumed_at].map(enterpriseUtc);
  if (mergeAt !== undefined) at.push(enterpriseUtc(mergeAt));
  assert.ok(at.every((value, i) => value <= Date.now() && (i === 0 || value >= at[i - 1]!)));
}
export function assertProgramTiming(t: ProgramTiming, intake: Admission["approval"], mergeAt?: unknown): void {
  assert.deepEqual(Object.keys(t).sort(), ["approved_at","intake_approved_at","opened_at","plan_until","shown_at"]);
  assert.equal(t.intake_approved_at, intake.approved_at);
  const sequence = [t.intake_approved_at, t.opened_at, t.shown_at, t.approved_at].map(enterpriseUtc);
  if (mergeAt !== undefined) sequence.push(enterpriseUtc(mergeAt));
  assert.ok(sequence.every((at, i) => at <= Date.now() && (i === 0 || at >= sequence[i - 1]!)), "the plan and approval must follow the authorized intake");
  assert.ok(t.plan_until === null || (enterpriseUtc(t.plan_until) > enterpriseUtc(t.approved_at)), "an expired plan cannot authorize this dispatch");
}
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const path = "customer/order-policy.mjs";
const acceptance = ["Use the expected payment amount even if the quote differs.", "Do not ship a cancelled order.", "Allow shipment of a ready order."] as const;
const expressions = ["p.selectAmount({expected:100,quoted:97}) === 100", 'p.mayShip("cancelled") === false',
  'p.mayShip("ready") === true && p.mayShip("pending") === false'];
const enterprisePolicySource = (left: number, right: number) =>
  `const left = ${left};\n${"\n".repeat(9)}const right = ${right};
const consistent = left + right === 1;
export const selectAmount = ({ expected, quoted }) => consistent ? expected : quoted;
export const mayShip = (status) => consistent ? status === "ready" : true;
`;
const proofText = () => [
  "#!/bin/bash", '. "$LOKI_SCRATCH/loki-check.sh"',
  ...expressions.map((expression, i) => {
    const check = `import * as p from "./${path}"; const ok = ${expression}; console.log("policy check", ok); process.exit(ok ? 0 : 1)`;
    return `loki_cmd ${i + 1} "${acceptance[i]}" bun -e '${check}'`;
  }), "",
].join("\n");

export function enterpriseAssertions(receipt: Record<string, any>, events: Buffer, proof: Buffer, source: string,
  policyAt: (commit: string) => string, revisions: { base: string; head: string; integrated_head: string }) {
  assert.match(source, /^[a-f0-9]{16}$/);
  assert.equal(proof.toString("utf8"), proofText(), "retained proof is the fixed scoped command script");
  const lines = acceptance.map((text, index) => ({ line: `[L${index + 1}] ${text}`, status: "met" }));
  assert.deepEqual(Array.isArray(receipt.issue_acceptance) && receipt.issue_acceptance.map(({ line, status }: any) => ({ line, status })), lines);
  assert.deepEqual([receipt.issue_acceptance_source, receipt.issue_acceptance_judge], ["issue", "count of Loki-run checks"]);
  assert.deepEqual([receipt.proof_rerun?.exit, receipt.proof_rerun?.failed], [0, 0]);
  assert.ok(receipt.proof_rerun.proved >= lines.length);
  // verifyReceipt binds this event log to the signed receipt before this readback.
  const reruns = events.toString("utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(event => event.type === "proof.rerun" && event.stage === "implement");
  const rerun = reruns.at(-1);
  assert.ok(rerun && Number.isSafeInteger(rerun.seq) && rerun.data?.source === "issue" && rerun.data?.exit === 0 && rerun.data?.failed === 0 &&
    Array.isArray(rerun.data.statuses) && rerun.data.statuses.length === lines.length &&
    rerun.data.statuses.every(({ line, status, checks }: any, i: number) =>
      line === lines[i]!.line && status === lines[i]!.status && Number.isSafeInteger(checks) && checks > 0),
  "signed event log has a final passing rerun for every scoped assertion");
  const observe = (rev: string, left: number): boolean[] => {
    const policy = policyAt(rev).trim();
    assert.equal(policy, enterprisePolicySource(left, 0).trim(), "only the exact approved policy at the Git revision can execute");
    const code = policy.replace(/^export /gm, "") + "\nconst p = { selectAmount, mayShip };";
    const output = execFileSync(process.execPath, ["--no-install", "--no-env-file", "--config=/dev/null", "-e",
      `${code}\nconsole.log(JSON.stringify([${expressions.join(",")}]))`],
    { encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    const result = JSON.parse(output);
    assert.deepEqual(result, left ? [true, true, true] : [false, false, false]);
    return result;
  };
  return { source, rerun_sequence: rerun.seq, lines: rerun.data.statuses.map(({ line, status, checks }: any) => ({ line, status, checks })),
    base: observe(revisions.base, 0), head: observe(revisions.head, 1), integrated_head: observe(revisions.integrated_head, 1) };
}
const root = resolve(import.meta.dir, "../../..");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8",
  env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

type Inputs = {
  checkout: string; baseline: string; admission: Admission; workerClaimSha256: string; workRoot: string;
};
function hubStore(workRoot: string) {
  assert.equal(process.env.LOKI_ENTERPRISE_SIMULATION, "1");
  const file = join(dirname(workRoot), "tenancy-install/linked-installation/control.db");
  assert.ok(realpathSync(file) === file && lstatSync(file).isFile());
  return file;
}

type RepairRequest = Pick<RecoveryDecision, "hold" | "miss" | "action_sha256">;
function assertHistoricalGrant(sql: Database, a: Admission): void {
  assert.ok(enterpriseUtc(a.approval.approved_at) <= Date.now());
  assert.ok(sql.query(`select 1 from actions where id = ? and org_id = ? and kind = 'member.scope'
    and result = 'ok' and actor = ? and target = ? and ts = ?`)
    .get(a.approval.id, a.org, "user:" + a.approval.actor + "@" + a.org, a.actor, a.approval.approved_at));
}

function repairDecision(a: Admission, req: RepairRequest): RecoveryDecision {
  assert.equal(process.env.LOKI_ENTERPRISE_SIMULATION, "1");
  assert.deepEqual([a.host, a.org, a.repo, a.change],
    ["github.enterprise.test", "enterprise-01", "enterprise-01/repo-001", "enterprise-01/repo-001#8"]);
  assert.notEqual(a.approval.actor, a.actor);
  return { org: a.org, repo: a.repo, project: a.project, item: a.queue_item_id, requester: a.actor,
    invocation: a.invocation_id, change: a.change, trace_id: a.trace_id, request_sha256: a.request_sha256,
    hold: req.hold, miss: req.miss, action_sha256: req.action_sha256 };
}

export function reopenEnterpriseRecovery(workRoot: string, a: Admission, req: RepairRequest, receipt: RecoveryApproval): boolean {
  const decision = repairDecision(a, req), sql = openReadOnly(hubStore(workRoot));
  try {
    assertHistoricalGrant(sql, a);
    return receipt.actor === a.approval.actor && retainedLocalRecovery(dbOf(sql), decision, receipt);
  } finally { sql.close(); }
}

export function authorizeEnterpriseRecovery(workRoot: string, a: Admission, req: RepairRequest):
  RecoveryApproval & { current: () => boolean; close: () => void } {
  const decision = repairDecision(a, req), file = hubStore(workRoot);
  const withDb = <T>(fn: (db: ReturnType<typeof dbOf>) => T): T => {
    const sql = new Database(file, { create: false });
    try { sql.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL"); return fn(dbOf(sql)); }
    finally { sql.close(); }
  };
  const { session, receipt } = withDb(db => {
    assertHistoricalGrant(db.$client, a);
    const session = openSession(db, a.org, a.approval.actor, "sso");
    const requester = openSession(db, a.org, a.actor, "sso");
    const revoked = openSession(db, a.org, a.approval.actor, "sso");
    const stranger = "enterprise-user-073";
    assert.ok(db.$client.query("select 1 from memberships where org_id=? and user_id=? and role='viewer'").get(a.org, stranger));
    const unrelated = openSession(db, a.org, stranger, "sso");
    const count = () => (db.$client.query("select count(*) as n from actions where org_id = ? and target = ? and kind = 'ship.recovery.approve'")
      .get(a.org, decision.item) as { n: number }).n;
    try {
      const before = count();
      assert.throws(() => approveLocalRecovery(db, requester.token, decision));
      assert.throws(() => approveLocalRecovery(db, session.token, { ...decision, requester: a.approval.actor }));
      assert.throws(() => approveLocalRecovery(db, unrelated.token, decision));
      assert.throws(() => approveLocalRecovery(db, session.token, { ...decision, item: "q-nonexistent-recovery-item" }));
      revokeToken(db, { orgId: a.org, ref: revoked.id });
      assert.throws(() => approveLocalRecovery(db, revoked.token, decision));
      assert.equal(count(), before);
      const receipt = approveLocalRecovery(db, session.token, decision);
      assert.deepEqual(approveLocalRecovery(db, session.token, decision), receipt);
      assert.throws(() => approveLocalRecovery(db, session.token,
        { ...decision, action_sha256: sha("different action:" + decision.action_sha256) }));
      assert.throws(() => approveLocalRecovery(db, revoked.token, decision));
      assert.equal(count(), before === 0 ? 1 : before);
      return { session, receipt };
    } catch (error) {
      revokeToken(db, { orgId: a.org, ref: session.id });
      throw error;
    } finally {
      revokeToken(db, { orgId: a.org, ref: requester.id });
      revokeToken(db, { orgId: a.org, ref: revoked.id });
      revokeToken(db, { orgId: a.org, ref: unrelated.id });
    }
  });
  return { ...receipt, current: () => {
    try { return withDb(db => {
      assertHistoricalGrant(db.$client, a);
      return isSameRecovery(approveLocalRecovery(db, session.token, decision, true), receipt);
    }); }
    catch { return false; }
  }, close: () => withDb(db => void revokeToken(db, { orgId: a.org, ref: session.id })) };
}

function isSameRecovery(a: RecoveryApproval, b: RecoveryApproval): boolean {
  return a.id === b.id && a.at === b.at && a.actor === b.actor && a.action_sha256 === b.action_sha256;
}

// A single read snapshot at each dispatch boundary. The parent remains the only
// holder of the lease token and must still heartbeat and complete through Hub.
export function assertEnterpriseLease(workRoot: string, a: Admission): void {
  const sql = openReadOnly(hubStore(workRoot));
  try {
    sql.transaction(() => {
      const db = dbOf(sql), worker = "offline-merge-worker";
      const service = sql.query("select id from api_tokens where org_id = ? and name = ? and role = 'worker' and user_id is null")
        .get(a.org, worker) as { id: string } | null;
      assert.ok(service && tokenScopesNow(db, service.id)?.includes("queue:work"));
      const seat = sql.query("select id from api_tokens where org_id = ? and name = 'request-owner' and user_id = ?")
        .get(a.org, a.actor) as { id: string } | null;
      assert.ok(seat && tokenScopesNow(db, seat.id)?.includes("work:start"));
      assert.equal(startRight(db, a.org, a.actor, [a.repo]), "ok");
      assert.deepEqual(standingNow(db, a.org, a.actor).repos, [a.repo]);
      assert.ok(sql.query("select 1 from project_repos where org_id = ? and project_id = ? and repo = ?").get(a.org, a.project, a.repo));
      assertHistoricalGrant(sql, a);
      assert.ok(acceptedStartFor(sql, a.org, a.actor, a.invocation_id, a.queue_item_id));
      const item = sql.query(`select lease_expires_at from queue_items where id = ? and org_id = ? and repo = ?
        and ref = ? and trace_id = ? and kind = 'start' and state = 'leased' and attempts = 0
        and lease_epoch = 1 and lease_owner = ? and lease_actor = ? and lease_token_sha256 is not null`)
        .get(a.queue_item_id, a.org, a.repo, a.change, a.trace_id, worker, "worker:" + sha(a.org + ":" + service.id)) as { lease_expires_at: string } | null;
      assert.ok(item && enterpriseUtc(item.lease_expires_at) > Date.now(), "a live first lease of this request is required");
    })();
  } finally { sql.close(); }
}

/** Requires the original owner acceptance as well as the current scoped queue lease. */
export function assertEnterpriseStart(workRoot: string, a: Admission, workerClaimSha256: string, checkout: string): void {
  assertEnterpriseLease(workRoot, a);
  const sql = openReadOnly(hubStore(workRoot));
  try {
    sql.transaction(() => {
      const assignment = enterpriseAssignment(a, workerClaimSha256);
      assert.ok(acceptedLeasedGoal(sql, enterpriseGoalBinding(a, workerClaimSha256, checkout), assignment),
        "the exact accepted local assignment is required");
      assert.ok(retainedGoalCheckouts(sql, assignment, checkout, { GH_HOST: a.host }),
        "both physical checkouts must match the original owner start");
    })();
  } finally { sql.close(); }
}

export async function runEnterpriseProgram(input: Inputs) {
  assert.equal(process.env.LOKI_ENTERPRISE_SIMULATION, "1");
  const prior = process.env.HOME;
  assert.ok(prior && realpathSync(prior) === prior && prior.startsWith(dirname(input.workRoot) + "/"));
  const previous = ["LOKI_RECORD_LOOKUP", "GIT_ALLOW_PROTOCOL", "LOKI_JUDGE", "GH_HOST"].map(name => [name, process.env[name]] as const);
  // Keep the program signer and withheld proof separate from the queue signer.
  // The wrapper owns this private home and removes it on every exit.
  process.env.HOME = mkdtempSync(join(prior, "program-"));
  try { return await execute(input); }
  finally {
    process.env.HOME = prior;
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function execute({ checkout, baseline, admission: a, workerClaimSha256, workRoot }: Inputs) {
  const key = process.env.LOKI_ENTERPRISE_PROGRAM_KEY_FILE;
  delete process.env.LOKI_ENTERPRISE_PROGRAM_KEY_FILE;
  process.env.LOKI_RECORD_LOOKUP = "0";
  process.env.GIT_ALLOW_PROTOCOL = "file";
  process.env.LOKI_JUDGE = "off";
  process.env.GH_HOST = a.host;
  const scratch = dirname(workRoot), home = process.env.HOME!, tmp = process.env.TMPDIR!;
  assert.ok(key && key === join(scratch, "keys/program.pem") && realpathSync(key) === key);
  assert.ok(home && tmp && home.startsWith(scratch + "/") && tmp.startsWith(scratch + "/"));
  assert.equal(dirname(realpathSync(checkout)), workRoot);
  assert.equal(git(checkout, "rev-parse", "HEAD"), baseline);
  assert.equal(git(checkout, "remote"), "origin");
  assert.equal(git(checkout, "remote", "get-url", "origin"), `https://${a.host}/${a.repo}.git`);
  const peer = a.receiver, peerDir = join(workRoot, "receiver-checkout");
  assert.deepEqual([peer.host, peer.org, peer.project, peer.repo, peer.installation_id, peer.base_ref],
    [a.host, a.org, a.project, "enterprise-01/repo-002", a.installation_id, "refs/heads/main"]);
  assert.ok(Number.isSafeInteger(peer.repository_id) && peer.repository_id > 0 && peer.repository_id !== a.repository_id);
  assert.equal(peer.receiver_sha256, a.receiver_sha256);
  assert.equal(receiverDigest(peer.host, peer.repo, peer.base_ref, peer.head), a.receiver_sha256);
  const checkReceiver = () => {
    assert.equal(realpathSync(peerDir), peerDir);
    assert.equal(git(peerDir, "symbolic-ref", "HEAD"), peer.base_ref);
    assert.equal(git(peerDir, "rev-parse", "HEAD"), peer.head);
    assert.equal(git(peerDir, "rev-parse", "HEAD^{tree}"), peer.tree);
    assert.equal(git(peerDir, "remote", "get-url", "origin"), `https://${peer.host}/${peer.repo}.git`);
    assert.equal(git(peerDir, "status", "--porcelain", "--untracked-files=all"), "");
    assert.equal(git(peerDir, "for-each-ref", "--format=%(refname)", "refs/heads"), peer.base_ref);
  };
  checkReceiver();
  assert.match(workerClaimSha256, /^[a-f0-9]{64}$/);
  assert.equal(programKey(a.goal), a.expectation.goal_sha256);
  assert.deepEqual(outcomeInput(a.expectation, programKey(a.goal)), a.expectation);
  assert.equal(outcomeId(a.expectation), a.expectation_sha256);
  const stat = lstatSync(key);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size < 4096 && !(stat.mode & 0o077));
  const signing = readFileSync(key, "utf8"), pubkey = createPublicKey(signing);
  const pem = pubkey.export({ type: "spki", format: "pem" }).toString();
  assert.equal(pubkey.asymmetricKeyType, "ed25519");
  assert.equal(sha(pem), process.env.LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256);
  const save = (name: string, bytes: string | Uint8Array) => {
    const file = join(workRoot, name);
    writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
    return file;
  };
  save("program.pub", pem);

  // Replay one bounded author edit with the same stand-in used by engine10-e2e-stub.
  // All three assertions execute against the policy, including the normal-order control.
  const ready = acceptance[2], lines = [...acceptance], proof = proofText();
  const script = save("program-proof.sh", proof);
  const patch = save("program.patch", [`--- a/${path}`, `+++ b/${path}`, "@@ -1,4 +1,4 @@",
    "-const left = 0;", "+const left = 1;", " ", " ", " ", ""].join("\n"));
  const log = join(workRoot, "program-routes.log"), applied = join(workRoot, "program.applied");
  const stub = join(root, "tests/min/fixtures/e2e/bin/claude");
  const env: NodeJS.ProcessEnv = {
    HOME: home, TMPDIR: tmp, PATH: dirname(stub) + ":" + process.env.PATH, CLAUDE_CONFIG_DIR: join(home, ".claude"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0", CI: "true",
    GH_HOST: a.host,
    BUN_INSTALL_AUTO: "disable", npm_config_offline: "true", PIP_NO_INDEX: "1", UV_OFFLINE: "1",
    DO_NOT_TRACK: "1", LOKI_NO_CAPTURE: "1", LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true",
    LOKI_CONTROL: "0", LOKI_NO_BROWSER: "1", LOKI_DASHBOARD: "false", LOKI_DELEGATE_PR: "0", LOKI_RECORD_LOOKUP: "0",
    LOKI_E10_INVOKER: "cli", LOKI_CLAUDE_CLI: stub, LOKI_ALLOW_UNPINNED_AGENT: "1", LOKI_ISOLATION: "none",
    LOKI_TS_ENTRY: join(root, "loki-ts/dist/loki.js"), LOKI_JUDGE: "off", LOKI_PLAN_WAIT: "go",
    LOKI_E10_NO_PROGRESS_ROUNDS: "2", LOKI_NO_COMPLETIONS: "1",
    LOKI_TRACE_ID: a.trace_id, LOKI_STARTED_BY: "queue:" + a.queue_item_id, LOKI_MODEL_OVERRIDE: "sonnet",
    E2E_STUB_MODE: "apply", E2E_STUB_LINKED_PROGRAM: "1", E2E_STUB_APPLY_PATCH: patch, E2E_STUB_APPLY_MARK: applied,
    E2E_STUB_PROOF: "on", E2E_STUB_PROOF_FILE: script, E2E_STUB_PROVER_FILE: script, E2E_STUB_ROUTE_LOG: log,
  };
  const policy = (dir: string, model: string) => resolveModelPolicy({ adapter: "claude", repoDir: dir, runModel: model,
    env: { ...env, LOKI_MODEL_OVERRIDE: model } });
  let dispatches = 0;
  const denied = policy(checkout, "opus");
  assert.ok("error" in denied && denied.error.includes("not allowed for build on claude by loki.yaml"));
  const deniedDispatches = dispatches;
  assert.ok(!deniedDispatches && !existsSync(log) && !existsSync(applied));
  const allowed = policy(checkout, "sonnet");
  assert.ok(!("error" in allowed) && allowed.source === "file" && allowed.sha256);
  assert.deepEqual(allowed.build, ["sonnet"]);

  const goal = a.goal, id = programKey(goal).slice(0, 16);
  const proposed = {
    product: { for_whom: a.actor, parts: [{ name: "Order policy", must_do: lines, lines: ["L1", "L2", "L3"] }],
      not_included: ["Settlement, refunds and delivery counts require the later customer observation."] },
    technical: { structure: `Change only ${path} for ${a.change} under request ${a.request_sha256}.`,
      interfaces: [{ name: "order policy", between: ["payments", "shipping"], contract: "selectAmount and mayShip use the agreed amount and status." }],
      data: `Observe ${a.expectation.metric} for ${a.expectation.window_seconds}s after activation.`,
      risks: [{ risk: "Cancellation races delivery.", answer: "Recheck the order state before dispatch." }] },
    orders: [{ id: "policy", title: `Restore order policy for ${a.change} in ${path}`, lines: ["L1", "L2", "L3"],
      acceptance: [ready], files: [path], depends_on: [], hands_over: [path] }],
  };
  const record = () => { const p = readProgram(checkout, goal); assert.ok(p); return p; };
  const current = () => record().rec;
  const agreed = async () => {
    const p = record();
    assert.deepEqual([p.rec.answers[0]?.outcome_action, p.rec.answers[0]?.outcome_id], ["attach", a.expectation_sha256]);
    assert.deepEqual(await programOutcome(p), { ...a.expectation, id: a.expectation_sha256, observation: "pending" });
  };
  const run = makeDefaultRunner(join(checkout, ".loki"), join(root, "bin/loki"));
  let revision = "", plan = "", frozen = "", runId = "", worktreeSource = "";
  let timing: ProgramTiming | null = null;
  let localStart: LocalProgramStart | null = null;
  const assignment = enterpriseAssignment(a, workerClaimSha256), assignmentSha = sha(JSON.stringify(assignment));
  const expected = enterpriseGoalBinding(a, workerClaimSha256, checkout);
  const dbPath = hubStore(workRoot), token = "owner-test-token-a4", bin = join(root, "bin/loki");
  const launches: AcceptedProgram[] = [];
  const hub = createApp({ dbPath, token, repoDir: checkout, loopbackOnly: true, tenancy: true, queue: true, startBin: bin, startWatchMs: 0 });
  const liveStart = (): void => assertEnterpriseStart(workRoot, a, workerClaimSha256, checkout);
  const inject: Partial<ProgramDeps> = {
    askPerson: null,
    assignmentCurrent(request: HubGoalRequest) {
      try { assert.deepEqual(request, expected); liveStart(); return true; }
      catch { return false; }
    },
    read: async () => ({ lines, reading: { source: "model", job: null,
      assumptions: ["Offline planner replay covers order policy. Settlement requires a separate observation."] }, questions: [] }),
    plan: opts => planRound({ ...opts, sessions: { run: async q => {
      assert.equal(opts.goal.body, goal);
      assert.ok(q.outputs?.[0] && opts.program.wave <= 2);
      const answer = opts.program.first ? proposed : { complete: true, orders: [], account: "Order policy change only." };
      writeFileSync(q.outputs[0], JSON.stringify(answer));
      return { exit: 0, killed: false, durationS: 0, markers: { done: true, alreadyDone: null, specConflict: null } };
    } } }),
    // This checkout contains only native Bun tests and no package dependencies.
    landDeps: async dir => { assert.ok(!existsSync(join(dir, "package.json"))); return []; },
    runner: async (task, opts) => {
      const rec = current(), part = rec.waves[0]?.parts.policy, wt = opts.cwd;
      assert.ok(wt && opts.env && !opts.pr && dispatches === 0 && revision && part?.run_id);
      assert.ok(timing && localStart);
      assertProgramTiming(timing, a.approval);
      assert.deepEqual(rec.hub_request, expected);
      assert.equal(hubPlanConsent(rec, a.expectation_sha256), "approved");
      assert.deepEqual([rec.first_opened, rec.plan?.shown?.at, rec.plan?.shown?.until ?? null, rec.answers[0]?.at],
        [timing.opened_at, timing.shown_at, timing.plan_until, timing.approved_at]);
      assert.deepEqual(rec.answers.map(answer => [answer.text, answer.plan_revision, answer.applied]), [["go", revision, true]]);
      assert.deepEqual([rec.plan?.sha256, rec.frozen?.sha256, part.base_sha, part.write_scope], [plan, frozen, baseline, [path]]);
      runId = part.run_id;
      assert.equal(realpathSync(wt), join(checkoutBase(checkout, env).record, "worktrees", runId));
      assert.ok(lstatSync(join(wt, ".git")).isFile() && wt !== checkout);
      worktreeSource = sourceId(wt);
      assert.equal(git(wt, "rev-parse", "HEAD"), baseline);
      assert.deepEqual([opts.env.LOKI_E10_PRESET_RUN_ID, opts.env.LOKI_PROVIDER, opts.env.LOKI_MODEL_OVERRIDE,
        opts.env.LOKI_GOAL_ID, opts.env.LOKI_TRACE_ID, opts.env.LOKI_HUB_GOAL_REQUEST], [runId, "claude", "sonnet", id, a.trace_id, undefined]);
      const active = policy(wt, "sonnet");
      assert.ok(!("error" in active) && active.sha256 === allowed.sha256);
      await agreed();
      liveStart();
      dispatches++;
      return await run(task, opts);
    },
    verifyReceipt: file => verifyReceipt(file, { pubkey }),
  };
  const call = async (url: string, body?: object, credential = token) => {
    const response = await hub.app.fetch(new Request("http://127.0.0.1" + url, {
      method: body ? "POST" : "GET", headers: { host: "127.0.0.1", authorization: "Bearer " + credential, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }), { requestIP: () => ({ address: "127.0.0.1" }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const planUrl = `/v1/programs/${id}/plan`, receiptUrl = `/v1/start-receipts/${a.invocation_id}`;
  const startBody = { target: goal, repo: checkout, provider: "claude", program: true,
    leased_goal: { assignment_sha256: assignmentSha } };
  const register = (scope = assignment) => hub.offerGoalWorker(scope, a.expectation, {
    checkout, goal, bin, provider: "claude", env, inject, signal: AbortSignal.timeout(180_000),
  });
  const enqueue = async (body: object, scope = assignment) => {
    const offer = register(scope);
    if (scope !== assignment) assert.equal(offer, null);
    try {
      const response = await call("/v1/start", body);
      if (response.status === 200) {
        assert.ok(offer);
        assert.equal(offer.take("other-watch"), undefined);
        const work = offer.take(response.body.request_id);
        assert.ok(work);
        assert.equal(offer.take(response.body.request_id), undefined);
        launches.push(work);
        assert.deepEqual([response.body.request_id, response.body.execution, response.body.pid],
          [work.watch, "in_process", 0]);
      }
      return response;
    } finally { offer?.close(); }
  };
  let stale_status: number, approval_status: number;
  let refusals: Record<string, number>;
  let reviewedPlan: NonNullable<ReturnType<typeof current>["plan"]>;
  let displayed: { text: string; lines: unknown[]; workspace_approval: WorkspaceApproval };
  let signer: string | null = null;
  try {
    assertEnterpriseLease(workRoot, a);
    const original = { ...startBody, request_id: a.invocation_id };
    const missingAssignment = await call("/v1/start", original);
    const wrongLease = await enqueue(original, { ...assignment, lease_epoch: 0 as 1 });
    const wrongReceiver = await enqueue(original, { ...assignment, receiver_sha256: sha("another receiver") });
    const wrongRequest = await enqueue({ ...startBody, request_id: randomUUID() });
    assert.equal((await enqueue({ ...original, provider: "codex" })).status, 409);
    const wrongOperator = await enqueue(original, { ...assignment, requester: a.approval.actor });
    for (const result of [missingAssignment, wrongLease, wrongReceiver, wrongRequest, wrongOperator])
      assert.deepEqual([result.status, result.body.code], [409, "goal_assignment_unavailable"]);
    assert.deepEqual([(await call(receiptUrl)).status, launches.length, dispatches], [404, 0, 0]);
    assert.equal((await enqueue({ ...original, model: "opus" })).status, 409);
    const loseReply = async (body: object) => {
      const first = register();
      assert.ok(first);
      try {
        assert.equal(register(), null, "another worker cannot displace this claim");
        const accepted = await call("/v1/start", body);
        assert.equal(accepted.status, 200);
        // Discard the handle without dispatch, then let a replacement reopen the durable acceptance.
        return accepted.body.request_id as string;
      } finally { first.close(); }
    };
    const lostWatch = await loseReply(original);
    // A lost reply cannot transfer the accepted work to an identical clone.
    // Put each disposable copy under the wrapper-owned home after restoring the original.
    const rejectCopy = (dir: string) => {
      const temp = mkdtempSync(join(home, "replacement-")), saved = join(temp, "original");
      const origin = git(dir, "remote", "get-url", "origin"), head = git(dir, "rev-parse", "HEAD");
      renameSync(dir, saved);
      try {
        git(temp, "clone", "-q", "--no-hardlinks", "--single-branch", "--branch", "main", "--", saved, dir);
        git(dir, "remote", "set-url", "origin", origin);
        assert.equal(git(dir, "rev-parse", "HEAD"), head);
        assert.equal(git(dir, "status", "--porcelain"), "");
        assert.equal(retainedGoalCheckouts(hub.db.$client, assignment, checkout, env), false);
        assert.equal(register(), null, "an equal head at a reused path cannot resume this lease");
      } finally {
        if (existsSync(dir)) renameSync(dir, join(temp, "copy"));
        renameSync(saved, dir);
      }
      liveStart();
    };
    rejectCopy(checkout);
    const initial = await enqueue(original);
    assert.equal(initial.body.request_id, lostWatch);
    const readback = await call(receiptUrl);
    assert.deepEqual([initial.status, initial.body.client_request_id, initial.body.state, initial.body.run_id, readback.status,
      readback.body.state, readback.body.mode, readback.body.goal_request, launches.length],
    [200, a.invocation_id, "starting", null, 200, "accepted", "local", undefined, 1]);
    assert.ok(enterpriseUtc(initial.body.goal_accepted_at) <= Date.now());
    assert.ok(!acceptedLeasedGoal(hub.db.$client, expected, { ...assignment, worker_claim_sha256: sha("other worker") }));
    assert.equal(await launches[0]!.drive(), EXIT_WAIT);
    assert.equal(await launches[0]!.drive(), 2); // one owner acceptance grants one dispatch

    const beforeRecord = record(), before = beforeRecord.rec;
    assert.equal((await enqueue(original)).status, 409);
    assert.equal((await enqueue(startBody)).status, 409);
    assert.deepEqual([launches.length, dispatches], [1, 0]);
    assert.ok(before.wanted === "held" && before.plan?.shown?.waits && before.frozen && !dispatches);
    assert.deepEqual(before.hub_request, expected);
    assert.deepEqual(before.waves[0]?.parts.policy?.write_scope, [path]);
    const roster = before.workspace_approval;
    assert.ok(roster && roster.revision === before.workspace?.revision && roster.members.length === 2 && !roster.transitions);
    const homeMember = roster.members.find(m => m.alias === "."), receiverMember = roster.members.find(m => m.repo === peer.repo);
    assert.deepEqual(homeMember, { alias: ".", host: a.host, repo: a.repo, base_ref: "refs/heads/main", base_sha: baseline, start_sha: baseline });
    assert.ok(receiverMember && receiverMember.alias !== ".");
    assert.deepEqual(receiverMember, { alias: receiverMember.alias, host: peer.host, repo: peer.repo,
      base_ref: peer.base_ref, base_sha: peer.head, start_sha: peer.head });
    reviewedPlan = before.plan;
    plan = reviewedPlan.sha256;
    frozen = before.frozen.sha256;
    assert.equal(plan, sha(JSON.stringify([reviewedPlan.product, reviewedPlan.technical])));
    const shown = await call(planUrl);
    assert.equal(shown.status, 200);
    assert.equal(shown.body.text, planText(before) + "\n");
    assert.ok(typeof shown.body.text === "string" && shown.body.text.trim() && Array.isArray(shown.body.lines) && shown.body.lines.length === 3);
    assert.deepEqual(shown.body.workspace_approval, roster);
    displayed = { text: shown.body.text, lines: shown.body.lines, workspace_approval: roster };
    assert.deepEqual([shown.body.goal_sha256, shown.body.outcome_state, shown.body.hub_request],
      [a.expectation.goal_sha256, "absent", { owner: "owner", request_ref: a.invocation_id, assignment: expected.assignment }]);
    assert.deepEqual([shown.body.assigned_outcome?.id, shown.body.assigned_outcome?.owner, shown.body.assigned_outcome?.request_ref,
      shown.body.assigned_outcome?.observer?.public_key], [a.expectation_sha256, a.actor, a.expectation.request_ref, undefined]);
    assert.ok(shown.body.waiting && typeof shown.body.revision === "string" && /^[a-f0-9]{64}$/.test(shown.body.revision));
    revision = shown.body.revision;
    const stale = await call(planUrl, { go: true, revision: sha("superseded:" + revision), outcome: a.expectation });
    assert.deepEqual([stale.status, stale.body.code, current().answers.length, dispatches], [409, "plan_changed", 0, 0]);
    assert.ok(!programOutcomePresent(record()));
    const decision = { go: true, revision, outcome_id: a.expectation_sha256 };
    const requester = openSession(hub.db, a.org, a.actor, "sso");
    let wrong_authority: number;
    try {
      const wrong = await call(planUrl, decision, requester.token);
      wrong_authority = wrong.status;
      assert.deepEqual([wrong_authority, wrong.body.code, current().answers.length, dispatches], [403, "scope_missing", 0, 0]);
    } finally { revokeToken(hub.db, { orgId: a.org, ref: requester.id }); }
    // The held driver has exited. Exercise the real time-bound plan gate
    // with the current revision, then restore the original Go-only plan.
    const expired = structuredClone(before);
    assert.ok(expired.plan?.shown);
    expired.plan.shown.until = new Date(Date.now() - 1).toISOString();
    let expired_plan: number;
    writeProgram(beforeRecord.path, expired);
    try {
      const unavailable = await call(planUrl);
      assert.deepEqual([unavailable.status, unavailable.body.waiting, unavailable.body.revision], [200, false, null]);
      const refusal = await call(planUrl, decision);
      expired_plan = refusal.status;
      assert.deepEqual([expired_plan, current().answers.length, dispatches], [409, 0, 0]);
      assert.ok(["plan_changed", "plan_outcome_changed"].includes(refusal.body.code));
      assert.ok(!programOutcomePresent(record()));
    } finally { writeProgram(beforeRecord.path, before); }
    const incorrectOperator = await call(planUrl, { go: true, revision, outcome: { ...a.expectation, owner: a.approval.actor } });
    assert.deepEqual([incorrectOperator.status, incorrectOperator.body.code, current().answers.length, dispatches],
      [409, "goal_request_mismatch", 0, 0]);
    const receiptDigest = sha("hub-retry:" + sha(JSON.stringify([null, "rq-ui-" + sha(JSON.stringify([["owner"], a.invocation_id]))])));
    const receipt = hub.db.$client.query("select start_receipt from queue_operation_keys where digest = ?").get(receiptDigest) as { start_receipt: string } | null;
    assert.ok(receipt?.start_receipt);
    const replace = hub.db.$client.query("update queue_operation_keys set start_receipt = ? where digest = ? and start_receipt is ?");
    assert.equal(replace.run(null, receiptDigest, receipt.start_receipt).changes, 1);
    let missing_receipt: number;
    try {
      const unconfirmed = await call(planUrl);
      assert.deepEqual([unconfirmed.body.waiting, unconfirmed.body.revision, unconfirmed.body.request_unavailable], [false, null, true]);
      assert.equal(register(), null, "a missing acceptance prevents even reopening the working checkouts");
      const refused = await enqueue(startBody);
      missing_receipt = refused.status;
      assert.deepEqual([missing_receipt, refused.body.code, launches.length, dispatches], [409, "goal_assignment_unavailable", 1, 0]);
    } finally { assert.equal(replace.run(receipt.start_receipt, receiptDigest, null).changes, 1); }
    refusals = { expired_plan, wrong_authority, missing_assignment: missingAssignment.status, wrong_lease: wrongLease.status, wrong_receiver: wrongReceiver.status,
      wrong_request: wrongRequest.status, wrong_assignment_operator: wrongOperator.status, wrong_operator: incorrectOperator.status, missing_receipt };
    assert.equal((await call(planUrl)).body.revision, revision);
    const approval = await call(planUrl, decision);
    assert.deepEqual([approval.status, approval.body.ok, approval.body.outcome_id, dispatches], [200, true, a.expectation_sha256, 0]);
    await agreed();
    stale_status = stale.status;
    approval_status = approval.status;
    const approved = current(), answer = approved.answers[0];
    assert.ok(approved.first_opened && approved.plan?.shown && answer);
    assert.equal(answer.source, "the owner in the Loki Hub");
    timing = { intake_approved_at: a.approval.approved_at, opened_at: approved.first_opened, shown_at: approved.plan.shown.at,
      approved_at: answer.at, plan_until: approved.plan.shown.until ?? null };
    assertProgramTiming(timing, a.approval);
    assert.equal(hubPlanConsent(approved, a.expectation_sha256), "recorded");
    assert.equal((await enqueue(startBody)).status, 409, "resume requires the displayed revision");
    assert.equal((await enqueue({ ...startBody, leased_goal: { ...startBody.leased_goal, approved_revision: sha("old plan") } })).status, 409);
    const resumeBody = { ...startBody, leased_goal: { ...startBody.leased_goal, approved_revision: revision } };
    const lostResume = await loseReply(resumeBody);
    rejectCopy(peerDir);
    const resumed = await enqueue(resumeBody);
    assert.equal(resumed.body.request_id, lostResume);
    assert.deepEqual([resumed.status, resumed.body.client_request_id, resumed.body.state, launches.length, dispatches], [200, undefined, "starting", 2, 0]);
    assert.ok(typeof answer.hub_plan_sha256 === "string");
    localStart = { request_ref: a.invocation_id, owner: "owner", operator: a.actor, checkout_sha256: expected.checkout_sha256,
      goal_sha256: expected.goal_sha256, watch_id: initial.body.request_id, resume_watch_id: resumed.body.request_id,
      accepted_at: initial.body.goal_accepted_at, resumed_at: resumed.body.goal_accepted_at, start_status: initial.status,
      resume_status: resumed.status, receipt_state: "accepted", receipt_mode: "local", outcome_id: a.expectation_sha256,
      assignment_sha256: assignmentSha, hub_plan_sha256: answer.hub_plan_sha256 };
    assertLocalStart(localStart, timing, a, workerClaimSha256, checkout);
    // The engine and composite signer use the isolated fixture home.
    const store = join(home, ".loki/keys"), keyFile = join(store, RECEIPT_SIGNER_BASENAME);
    mkdirSync(store, { recursive: true, mode: 0o700 });
    assert.equal(realpathSync(store), store);
    writeFileSync(keyFile, signing, { flag: "wx", mode: 0o600 });
    signer = keyFile;
    assert.equal(await launches[1]!.drive(), 0);
    checkReceiver();
    assert.equal(await launches[1]!.drive(), 2);
    assert.equal((await enqueue(resumeBody)).status, 409, "an executed approval cannot be used again");
    assert.deepEqual([launches.length, dispatches], [2, 1]);
  } finally { for (const launch of launches) launch.cancel(); if (signer) unlinkSync(signer); hub.close(); }
  await agreed();
  const done = current(), part = done.waves[0]?.parts.policy;
  assert.ok(done.complete && part?.state === "done" && part.result?.receipt && part.result.head_sha);
  assert.deepEqual([dispatches, part.run_id, part.merge?.state, part.touched, done.plan?.sha256, done.frozen?.sha256],
    [1, runId, "merged", [path], plan, frozen]);
  const head = part.result.head_sha, tree = git(checkout, "rev-parse", head + "^{tree}");
  assert.equal(git(checkout, "rev-parse", "HEAD"), baseline);
  assert.equal(git(checkout, "diff", "--name-only", baseline, head), path);
  assert.equal(git(checkout, "rev-parse", head + "^"), baseline);
  const builders = readFileSync(log, "utf8").split("\n").filter(s => s.startsWith("implement "));
  assert.ok(existsSync(applied) && builders.length && builders.every(s => sameModel(/ model=(\S+)/.exec(s)?.[1] ?? "", "sonnet")));
  const file = resolve(checkout, part.result.receipt);
  const receipt = readFileSync(file), events = readFileSync(join(dirname(file), "events.jsonl"));
  const keptProof = readFileSync(withheldFile(dirname(file), "loki-proof.sh"));
  assert.equal(sha(keptProof), sha(proof));
  save("events.jsonl", events);
  const copied = save("program-receipt.json", receipt);
  const verified = await verifyReceipt(copied, { pubkey, readQueue: true });
  assert.equal(verified.verdict, "VERIFIED", verified.reasons.join(", "));
  const r = JSON.parse(receipt.toString("utf8"));
  assert.deepEqual([r.schema, r.verdict, r.run_id, r.base_sha, r.head_sha, r.tree, r.receipt_sha256, r.proof.stands, r.log_seal],
    ["loki.v10.receipt/1", "VERIFIED", runId, baseline, head, tree, verified.receiptSha256, true, true]);
  assert.deepEqual([r.provider, r.model_policy.adapter, r.model_policy.source, r.model_policy.build, r.model_policy.sha256],
    ["claude", "claude", "file", ["sonnet"], allowed.sha256]);
  assert.ok(verified.queue && verified.queue.source === worktreeSource && verified.queueLog === sha(events));
  assert.deepEqual([verified.queue.repo, verified.queue.item, verified.queue.trace, verified.queue.work],
    [a.host + "/" + a.repo, a.queue_item_id, a.trace_id, "program-" + id]);
  const p = record(), nativeDir = p.path.replace(/\.json$/, ".composite");
  const outcome = readFileSync(outcomePath(p)), composite = readFileSync(join(nativeDir, "composite.json"));
  const inner = readFileSync(join(nativeDir, "receipts/policy.json"));
  assert.equal(sha(inner), sha(receipt));
  save("program-outcome.json", outcome);
  mkdirSync(join(workRoot, "program-composite"), { mode: 0o700 });
  mkdirSync(join(workRoot, "program-composite/receipts"), { mode: 0o700 });
  save("program-composite/receipts/policy.json", inner);
  const signed = await verifyReceipt(save("program-composite/composite.json", composite), { pubkey });
  assert.deepEqual([signed.verdict, signed.programOutcome], ["VERIFIED", "VERIFIED"]);
  const body = JSON.parse(composite.toString("utf8")), step = body.steps[0], tip = done.label_on?.tree;
  const peerMember = body.workspace?.members.find((member: { id: string }) => member.id === peer.repo);
  assert.ok(peerMember && peerMember.key !== "." && peerMember.base === peer.head && peerMember.head === peer.head &&
    peerMember.expanded === undefined && !done.repos?.[peerMember.key], "the signed joint run observed the receiver without assigning it a write step");
  assert.ok(tip && git(checkout, "merge-base", head, tip) === head && git(checkout, "rev-parse", tip + "^{tree}") === tree);
  assert.ok(timing && localStart);
  assertProgramTiming(timing, a.approval);
  assert.deepEqual([done.first_opened, done.answers[0]?.at], [timing.opened_at, timing.approved_at]);
  assert.deepEqual(body.goal_context, { opened_at: timing.opened_at, plan_sha256: plan, frozen_sha256: frozen,
    approved_revision: revision, hub_plan_sha256: localStart.hub_plan_sha256,
    workspace_approval: done.workspace_approval, receiver_sha256: a.receiver_sha256 });
  assert.deepEqual([body.run_id, body.goal_sha256, body.expectation_sha256, body.steps.length, step.name, step.head,
    done.label_on?.base, step.proofs.length, step.proofs[0].receipt, step.proofs[0].receipt_sha256],
    ["prog-" + id, a.expectation.goal_sha256, a.expectation_sha256, 1, ".", tip, baseline, 1, "receipts/policy.json", sha(receipt)]);
  const assertions = enterpriseAssertions(r, events, keptProof, worktreeSource,
    rev => git(checkout, "show", `${rev}:${path}`), { base: baseline, head, integrated_head: tip });
  assert.equal(hubPlanConsent(done, a.expectation_sha256), "approved");
  const planRecord = JSON.stringify({ product: reviewedPlan.product, technical: reviewedPlan.technical,
    frozen: done.frozen, revision, approved_by: done.answers[0]?.source, approval_revision: done.answers[0]?.plan_revision,
    program_id: id, run_id: runId, stale_status, approval_status, outcome_id: done.answers[0]?.outcome_id, timing, refusals,
    local_start: localStart, displayed }) + "\n";
  save("program-plan.json", planRecord);
  return { schema: "loki.enterprise-program/1", scope: "offline_managed_worktree", provider: "local_cli_stand_in",
    org: a.org, repo: a.repo, change: a.change, item_id: a.queue_item_id, trace_id: a.trace_id, invocation_id: a.invocation_id,
    request_sha256: a.request_sha256, expectation_sha256: a.expectation_sha256, worker_claim_sha256: workerClaimSha256,
    goal_sha256: programKey(goal), plan_sha256: plan, plan_revision: revision, frozen_sha256: frozen,
    approval: { actor: "owner", revision, action: "go", status: approval_status }, plan_record_sha256: sha(planRecord), timing, refusals,
    local_start: localStart,
    outcome_sha256: sha(outcome), composite_sha256: sha(composite), integrated_head: tip,
    route: { adapter: allowed.adapter, model: allowed.build[0], denied_model: "opus", denied_dispatches: deniedDispatches,
      policy_sha256: allowed.sha256, denied: "error" in denied },
    isolated: true, assertions, dispatches, run_id: runId, base: baseline, head, tree, path,
    receiver_sha256: a.receiver_sha256, receiver: peer, ordered_heads: [{ repo: a.repo, head: tip }, { repo: peer.repo, head: peer.head }],
    signer_sha256: sha(pem), receipt_sha256: sha(receipt), events_sha256: sha(events), proof_sha256: sha(keptProof), verdict: verified.verdict };
}
