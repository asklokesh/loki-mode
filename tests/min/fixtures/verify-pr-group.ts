import "./home-guard.ts";
// Group verification and private linked merge fixture extracted from verify-pr.sh for isolated post-suite use.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { settleProtectedLocalGroup, standInForge } from "../../../loki-ts/src/integrations/git_plain.ts";
import { submitQueueRequest } from "../../../loki-ts/src/ship/deliver_local.ts";
import { loadSigningKey, parseOnce, signedRecordProblem } from "../../../loki-ts/src/util/receipt_signer.ts";
import { queueJournal, type QueueRequest } from "../../../loki-ts/src/ship/ledger.ts";
import { receiverDigest } from "../../../loki-ts/src/plan/record.ts";
import type { VerifiedGroupReceipt } from "../../../loki-ts/src/commands/verify_pr.ts";
import type { Admission } from "./enterprise-program.ts";

const gitEnv = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file" };
const gitIn = (dir: string, args: string[], input?: Uint8Array) =>
  execFileSync("git", args, { cwd: dir, env: gitEnv, input, stdio: ["pipe", "pipe", "pipe"] });
const gitRead = (dir: string, ...args: string[]) => gitIn(dir, args).toString("utf8").trim();
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const refs = "refs/loki/rehearsal";
const mainRef = "refs/heads/rehearsal/main";
function programCheckout(work: string): string {
  const names = readdirSync(work).filter(name => /^enterprise-group-[A-Za-z0-9]{6}$/.test(name));
  assert.equal(names.length, 1);
  const path = join(work, names[0]!);
  assert.ok(realpathSync(path) === path && lstatSync(path).isDirectory() && lstatSync(join(path, ".git")).isDirectory());
  return path;
}
const hex = (value: unknown, size: number) => typeof value === "string" && value.length === size && /^[0-9a-f]+$/.test(value) && /[^0]/.test(value);
type GroupMember = { number: number; head: string };
type GroupReport = { number: number; member_head: string; sha256: string; status: number; record: string };
type MissingReport = "base" | "rebuilt";
type GroupStage = { head: string; members: GroupMember[]; exit: number; decisions: string[]; evidence: VerifiedGroupReceipt | null;
  reports: GroupReport[]; receipt_count: number; report_omissions: { side: MissingReport; revision: string; exit_code: number }[] };

async function checkGroupReports(host: string, repo: string, base: string, held: GroupStage, rebuilt: GroupStage,
    missing: Record<MissingReport, GroupStage>) {
  const { pinnedSummary, PR_EXIT } = await import("../../../loki-ts/src/commands/verify_pr.ts");
  for (const [kind, stage] of [["held", held], ["verified", rebuilt], ["base", missing.base], ["rebuilt", missing.rebuilt]] as const) {
    const success = kind === "verified", omitted = kind === "base" || kind === "rebuilt";
    assert.deepEqual([stage.exit, stage.receipt_count, stage.reports.length], success ? [0, 1, 2] : [1, 0, 1]);
    if (omitted) assert.deepEqual([stage.head, stage.members], [rebuilt.head, rebuilt.members]);
    assert.deepEqual(stage.report_omissions, omitted ? [{ side: kind, revision: kind === "base" ? base : stage.head,
      exit_code: kind === "base" ? 1 : 0 }] : []);
    const reported = [];
    for (const [i, row] of stage.reports.entries()) {
      const member = stage.members[i]!;
      const verdict = success ? "VERIFIED" : "NOT PROVEN";
      assert.equal(typeof row.record, "string");
      assert.ok(Buffer.byteLength(row.record) <= 12 * 1024 && row.record.endsWith("\n"));
      assert.deepEqual([row.number, row.member_head, row.status, row.sha256],
        [member.number, member.head, success ? PR_EXIT.VERIFIED : PR_EXIT.not_proven, digest(row.record)]);
      const pins = { pr: `${repo}#${member.number}`, host, head: stage.head, base };
      const summary = pinnedSummary(row.record, row.status, pins);
      assert.equal(summary?.verdict, verdict, "the retained result must verify on this combined revision");
      const raw = parseOnce(row.record, "retained verifier result") as { source?: string; reasons: string[] };
      assert.equal(raw.source, "issue");
      if (omitted) {
        assert.ok(raw.reasons.some(reason => reason.includes(`on ${kind === "base" ? "the base commit (exit 1)" : "head (exit 0)"}`) &&
          reason.includes("without a readable runner report")), "missing native runner evidence must remain explicit");
      } else if (!success) assert.ok(raw.reasons.some(reason => reason.includes("check still fails on head")));
      reported.push({ ...member, evidence_sha256: row.sha256 });
    }
    assert.deepEqual(stage.decisions, stage.reports.map(row => `#${row.number} on ${stage.head}: ${success ? "VERIFIED" : "NOT PROVEN"}`));
    assert.deepEqual(stage.evidence, success ? { host, repo, branch: "main", head: stage.head, base, members: reported } : null);
  }
}
const receiverRepo = "enterprise-01/repo-002", receiverEntry = "receiver-contract.json", receiverDir = "receiver-checkout";
const receiverAssertion = "receiver accepts the correct amount and cancellation rules";
const receiverContract = {
  schema: "loki.enterprise-receiver-contract/1", repository: receiverRepo,
  expected_amount: 100, quoted_amount: 97, cancelled_may_ship: false, ready_may_ship: true,
};
type Receiver = {
  host: string; org: string; project: string; repo: string; installation_id: number; repository_id: number;
  base_ref: string; head: string; tree: string; receiver_sha256: string;
};
function receiverOf(admission: Record<string, any>): Receiver {
  const r = admission.receiver as Receiver;
  assert.ok(r && Object.keys(r).length === 10 && r.repo === receiverRepo && r.repo !== admission.repo);
  assert.deepEqual([r.host, r.org, r.project, r.installation_id, r.base_ref],
    [admission.host, admission.org, admission.project, admission.installation_id, "refs/heads/main"]);
  assert.ok(Number.isSafeInteger(r.repository_id) && r.repository_id > 0 && r.repository_id !== admission.repository_id);
  assert.ok(hex(r.head, 40) && hex(r.tree, 40));
  assert.equal(r.receiver_sha256, receiverDigest(r.host, r.repo, r.base_ref, r.head));
  return r;
}
function receiverBytes(dir: string, r: Receiver) {
  assert.ok(realpathSync(dir) === dir && lstatSync(dir).isDirectory() && lstatSync(join(dir, ".git")).isDirectory());
  assert.deepEqual([gitRead(dir, "symbolic-ref", "HEAD"), gitRead(dir, "rev-parse", r.base_ref),
    gitRead(dir, "rev-parse", r.head + "^{tree}"), gitRead(dir, "config", "--get-all", "remote.origin.url"),
    gitRead(dir, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")],
    [r.base_ref, r.head, r.tree, `https://${r.host}/${r.repo}.git`, ""]);
  assert.match(gitRead(dir, "ls-tree", r.head, "--", receiverEntry), /^100644 blob [a-f0-9]{40}\treceiver-contract\.json$/);
  const contract = gitIn(dir, ["show", `${r.head}:${receiverEntry}`]);
  assert.deepEqual(parseOnce(contract.toString("utf8"), "receiver contract"), receiverContract);
  return { contract, archive: gitIn(dir, ["archive", "--format=tar", r.head]) };
}
function receiverBundle(work: string, admission: Record<string, any>) {
  const r = receiverOf(admission), footprint = receiverBytes(join(work, receiverDir), r);
  assert.deepEqual(footprint, receiverBytes(join(dirname(work), "tenancy-install", "linked-installation", receiverDir), r));
  const archive = join(work, "receiver-contract.tar");
  return { ...r, archive, archive_sha256: digest(footprint.archive), contract_entry: receiverEntry,
    contract_sha256: digest(footprint.contract) };
}
async function receiverAccepts(policyBytes: Uint8Array, contractBytes: Uint8Array) {
  const contract = parseOnce(Buffer.from(contractBytes).toString("utf8"), "paired receiver contract") as typeof receiverContract;
  assert.deepEqual(contract, receiverContract);
  const policy = await import("data:text/javascript;base64," + Buffer.from(policyBytes).toString("base64"));
  return policy.selectAmount({ expected: contract.expected_amount, quoted: contract.quoted_amount }) === contract.expected_amount &&
    policy.mayShip("cancelled") === contract.cancelled_may_ship && policy.mayShip("ready") === contract.ready_may_ship;
}
const orderedHeads = (repo: string, head: string, receiver: Receiver) => [{ repo, head }, { repo: receiver.repo, head: receiver.head }];
function pairedProof(work: string, admission: Record<string, any>, head: string, programSha: string) {
  const receiver = receiverBundle(work, admission), ordered_heads = orderedHeads(admission.repo, head, receiver);
  const paired_sha256 = digest(JSON.stringify(["loki.enterprise-pair/1", admission.request_sha256,
    admission.expectation_sha256, programSha, ordered_heads, receiver.receiver_sha256, receiver.archive_sha256]));
  return { receiver, ordered_heads, paired_sha256 };
}
async function assertReceiverGrant(work: string, admission: Record<string, any>) {
  const receiver = receiverOf(admission);
  assert.equal(admission.receiver_sha256, receiver.receiver_sha256);
  assert.ok(Number.isSafeInteger(admission.receiver_scope_id) && admission.receiver_scope_id > 0);
  const { openReadOnly } = await import("../../../packages/control-plane/src/db/migrate.ts");
  const file = join(dirname(work), "tenancy-install", "linked-installation", "control.db");
  assert.ok(realpathSync(file) === file && lstatSync(file).isFile());
  const sql = openReadOnly(file);
  try {
    const scoped = sql.query(`select id, actor, org_id, result, detail from actions
      where kind='goal.receiver_scope' and target=? limit 2`).all(admission.queue_item_id) as
      { id: number; actor: string; org_id: string; result: string; detail: string }[];
    assert.equal(scoped.length, 1);
    const row = scoped[0]!;
    assert.deepEqual([row.id, row.actor, row.org_id, row.result], [admission.receiver_scope_id, "owner", receiver.org, "bound"]);
    assert.deepEqual(parseOnce(row.detail, "receiver scope audit"), receiver);
    assert.equal(sql.query("select 1 from actions where kind='repo.scope_changed' and result='recorded' and target in (?,?) and id>? limit 1")
      .get(admission.repo, receiver.repo, row.id), null, "the approved pair cannot inherit an identical regrant");
    for (const repo of [admission.repo, receiver.repo])
      assert.deepEqual(sql.query("select org_id, project_id from project_repos where lower(repo)=?").all(repo),
        [{ org_id: receiver.org, project_id: receiver.project }]);
  } finally { sql.close(); }
}

// Before constructing the group and again from the retained forge, reopen
// the real program result. The standalone two-member control cannot supply it.
async function readProgramExecution(run: Record<string, any>, intake: Admission & Record<string, any>, claim: string, dir: string,
    base: string, checkout: string, policyAt: (commit: string) => string) {
  const evidence = (file: string, limit: number) => {
    const path = join(dir, file), meta = lstatSync(path);
    assert.ok(meta.isFile() && meta.nlink === 1 && meta.size > 0 && meta.size <= limit && realpathSync(path) === path);
    return readFileSync(path);
  };
  assert.deepEqual([run.schema, run.scope, run.provider, run.item_id, run.worker_claim_sha256, run.base,
    run.goal_sha256, run.isolated, run.dispatches, run.verdict, run.path],
    ["loki.enterprise-program/1", "offline_managed_worktree", "local_cli_stand_in", intake.queue_item_id, claim, base,
      intake.expectation.goal_sha256, true, 1, "VERIFIED", "customer/order-policy.mjs"]);
  for (const field of ["repo", "org", "change", "invocation_id", "trace_id", "request_sha256", "expectation_sha256"])
    assert.equal(run[field], intake[field], field);
  for (const field of ["plan_sha256", "plan_revision", "frozen_sha256", "worker_claim_sha256"]) assert.ok(hex(run[field], 64), field);
  assert.ok(hex(run.head, 40) && run.head !== base && hex(run.tree, 40) && typeof run.run_id === "string" && run.run_id);
  assert.deepEqual(run.approval, { actor: "owner", action: "go", revision: run.plan_revision, status: 200 });
  const rawPlan = evidence("program-plan.json", 128 * 1024);
  const plan = parseOnce(rawPlan.toString("utf8"), "approved work order") as Record<string, any>;
  assert.equal(digest(rawPlan), run.plan_record_sha256);
  const { assertLocalStart, enterpriseAssertions, enterpriseAssignment, enterpriseGoalBinding } = await import("./enterprise-program.ts");
  assertLocalStart(run.local_start, run.timing, intake, claim, checkout);
  const { readProgram, hubPlanConsent } = await import("../../../loki-ts/src/plan/record.ts");
  const recordOfGoal = readProgram(checkout, intake.goal);
  assert.ok(recordOfGoal && recordOfGoal.rec.complete);
  assert.deepEqual(recordOfGoal.rec.hub_request, enterpriseGoalBinding(intake, claim, checkout));
  assert.equal(hubPlanConsent(recordOfGoal.rec, run.local_start.outcome_id), "approved");
  const decision = recordOfGoal.rec.answers.findLast(row => row.hub_plan_sha256 === run.local_start.hub_plan_sha256);
  assert.deepEqual([decision?.applied, decision?.at, decision?.plan_revision, decision?.outcome_id],
    [true, run.timing.approved_at, run.plan_revision, run.local_start.outcome_id]);
  assert.deepEqual(plan.local_start, run.local_start);
  assert.deepEqual(plan.timing, run.timing);
  assert.deepEqual(run.refusals, { expired_plan: 409, wrong_authority: 403, missing_assignment: 409, wrong_lease: 409, wrong_receiver: 409,
    wrong_request: 409, wrong_assignment_operator: 409, wrong_operator: 409, missing_receipt: 409 });
  assert.deepEqual(plan.refusals, run.refusals);
  assert.equal(plan.outcome_id, intake.expectation_sha256);
  assert.equal(digest(JSON.stringify([plan.product, plan.technical])), run.plan_sha256);
  assert.deepEqual([plan.program_id, plan.run_id, plan.revision, plan.approval_revision, plan.approved_by, plan.stale_status,
    plan.approval_status, plan.frozen?.sha256],
    [run.goal_sha256.slice(0, 16), run.run_id, run.plan_revision, run.plan_revision, "the owner in the Loki Hub", 409, 200, run.frozen_sha256]);
  const policy = digest(JSON.stringify({ claude: { build: ["sonnet"] } }));
  assert.deepEqual(run.route, { adapter: "claude", model: "sonnet", denied_model: "opus", denied_dispatches: 0,
    denied: true, policy_sha256: policy });
  const pem = evidence("program.pub", 4096), raw = evidence("program-receipt.json", 4 * 1024 * 1024);
  assert.equal(run.signer_sha256, process.env.LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256);
  assert.equal(digest(pem), run.signer_sha256);
  assert.equal(digest(raw), run.receipt_sha256);
  const programProof = evidence("program-proof.sh", 1024 * 1024), events = evidence("events.jsonl", 64 * 1024 * 1024);
  assert.equal(digest(programProof), run.proof_sha256);
  assert.equal(digest(events), run.events_sha256);
  const record = parseOnce(raw.toString("utf8"), "program receipt") as Record<string, any>;
  assert.deepEqual([record.schema, record.run_id, record.base_sha, record.head_sha, record.tree, record.verdict,
    record.proof?.stands, record.provider, record.model_policy?.source, record.model_policy?.adapter,
    record.model_policy?.build, record.model_policy?.sha256],
    ["loki.v10.receipt/1", run.run_id, base, run.head, run.tree, "VERIFIED", true, "claude", "file", "claude", ["sonnet"], policy]);
  const { verifyReceipt } = await import("../../../loki-ts/src/engine10/verify_cmd.ts");
  const signed = await verifyReceipt(join(dir, "program-receipt.json"), { pubkey: createPublicKey(pem), readQueue: true });
  assert.equal(signed.verdict, "VERIFIED");
  assert.ok(!signed.inFlight && hex(record.receipt_sha256, 64) && record.receipt_sha256 === signed.receiptSha256);
  assert.deepEqual([signed.queue?.repo, signed.queue?.item, signed.queue?.trace, signed.queue?.work, signed.queueLog],
    [intake.host + "/" + intake.repo, intake.queue_item_id, intake.trace_id, "program-" + plan.program_id, run.events_sha256]);
  const agreement = evidence("program-outcome.json", 4096);
  assert.equal(digest(agreement), run.outcome_sha256);
  assert.deepEqual(parseOnce(agreement.toString("utf8"), "program agreement"),
    { id: intake.expectation_sha256, expectation: intake.expectation });
  const composite = evidence("program-composite/composite.json", 512 * 1024);
  assert.equal(digest(composite), run.composite_sha256);
  assert.deepEqual(evidence("program-composite/receipts/policy.json", 4 * 1024 * 1024), raw);
  const body = parseOnce(composite.toString("utf8"), "program composite") as Record<string, any>;
  const receiver = receiverOf(intake);
  const review = body.goal_context?.workspace_approval;
  assert.deepEqual([run.receiver_sha256, run.receiver, run.ordered_heads],
    [receiver.receiver_sha256, receiver, orderedHeads(intake.repo, run.integrated_head, receiver)]);
  assert.equal(body.goal_context?.receiver_sha256, receiver.receiver_sha256);
  assert.deepEqual(review, recordOfGoal.rec.workspace_approval);
  assert.deepEqual(plan.displayed?.workspace_approval, review);
  assert.ok(hex(review?.revision, 64));
  assert.deepEqual(review?.members, [
    { alias: ".", host: intake.host, repo: intake.repo, base_ref: "refs/heads/main", base_sha: base, start_sha: base },
    { alias: "repo-002", host: receiver.host, repo: receiver.repo, base_ref: receiver.base_ref, base_sha: receiver.head, start_sha: receiver.head },
  ]);
  assert.deepEqual(review?.transitions ?? [], []);
  assert.equal(body.workspace?.proof?.assertion, receiverAssertion);
  assert.deepEqual(body.workspace?.proof?.essential, [intake.repo]);
  const observedMembers = body.workspace?.members;
  assert.deepEqual(observedMembers?.map(({ id, base, head, expanded }: { id: string; base: string; head: string; expanded?: string }) =>
    [id, base, head, expanded ?? null]), [[intake.repo, base, run.integrated_head, null],
    [receiver.repo, receiver.head, receiver.head, null]]);
  const observations = body.workspace?.observations as Array<{
    phase: string; without?: string; commits: Record<string, string>; exit: number; result: string;
  }>;
  assert.ok(observations?.every(row => row.commits[receiver.repo] === receiver.head));
  assert.deepEqual(observations.map(row => [row.phase, row.without ?? null, row.commits[intake.repo], row.exit, row.result]),
    [["base", null, base, 1, "assertion"], ["final", null, run.integrated_head, 0, "pass"],
      ["without", intake.repo, base, 1, "assertion"]]);
  const step = body.steps?.[0], proof = step?.proofs?.[0];
  assert.ok(hex(run.integrated_head, 40));
  assert.deepEqual([body.schema, body.run_id, body.goal_sha256, body.expectation_sha256,
    body.goal_context?.opened_at, body.goal_context?.plan_sha256, body.goal_context?.frozen_sha256, body.goal_context?.approved_revision,
    body.goal_context?.hub_plan_sha256, body.steps?.length, step?.name, step?.head, step?.proofs?.length, proof?.receipt, proof?.receipt_sha256],
    ["loki.v10.program-composite/1", "prog-" + plan.program_id, run.goal_sha256, intake.expectation_sha256,
      run.timing.opened_at, run.plan_sha256, run.frozen_sha256, run.plan_revision, run.local_start.hub_plan_sha256, 1, ".", run.integrated_head, 1, "receipts/policy.json", run.receipt_sha256]);
  const verified = await verifyReceipt(join(dir, "program-composite/composite.json"), { pubkey: createPublicKey(pem) });
  assert.deepEqual([verified.verdict, verified.programOutcome, verified.receiptSha256], ["VERIFIED", "VERIFIED", body.composite_sha256]);
  assert.ok(signed.queue?.source);
  const assertions = enterpriseAssertions(record, events, programProof, signed.queue.source, policyAt,
    { base, head: run.head, integrated_head: run.integrated_head });
  assert.deepEqual(assertions, run.assertions);
  // Physical pins belong to the accepted worker checkouts, not the separate
  // intake clone. This readback also runs after the queue lease is complete.
  const { openReadOnly } = await import("../../../packages/control-plane/src/db/migrate.ts");
  const { retainedGoalCheckoutPins } = await import("../../../packages/control-plane/src/server/routes/start.ts");
  const file = join(dirname(dir), "tenancy-install", "linked-installation", "control.db");
  assert.ok(realpathSync(file) === file && lstatSync(file).isFile());
  const db = openReadOnly(file);
  try {
    const program_checkouts = retainedGoalCheckoutPins(db, enterpriseAssignment(intake, claim), checkout, { GH_HOST: intake.host });
    assert.ok(program_checkouts, "the original physical checkout pair must still be present");
    return { program_assertions: assertions, program_checkouts };
  } finally { db.close(); }
}

if (process.argv[2] === "--serve-linked") {
  assert.equal(process.env.LOKI_ENTERPRISE_SIMULATION, "1");
  assert.equal(process.argv.length, 4);
  const scratch = process.argv[3]!;
  assert.ok(isAbsolute(scratch) && realpathSync(scratch) === scratch);
  const dir = lstatSync(scratch);
  assert.ok(dir.isDirectory() && dir.uid === process.getuid!() && (dir.mode & 0o077) === 0);
  const read = (relative: string, limit = 64 * 1024) => {
    const path = join(scratch, relative), stat = lstatSync(path);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit && realpathSync(path) === path);
    return readFileSync(path);
  };
  const mergeBytes = read("merge.json"), workerBytes = read("worker.json"), admissionBytes = read("installation-link.json");
  const object = (value: unknown): Record<string, unknown> => {
    assert.ok(value && typeof value === "object" && !Array.isArray(value));
    return value as Record<string, unknown>;
  };
  const merge = object(parseOnce(mergeBytes.toString("utf8"), "serving merge"));
  const worker = object(parseOnce(workerBytes.toString("utf8"), "serving worker"));
  const admission = object(parseOnce(admissionBytes.toString("utf8"), "serving admission"));
  const pin = process.env.LOKI_ENTERPRISE_WORKER_TRUST_SHA256, pem = read("worker.json.pub.pem", 1024);
  assert.ok(hex(pin, 64));
  assert.equal(digest(pem), pin);
  const key = createPublicKey(pem);
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert.equal(signedRecordProblem(worker, "serving worker", key), null);
  assert.deepEqual([worker.schema, worker.scope, worker.state, worker.dispatches, worker.lease_epoch, worker.finish_status, worker.signer_sha256],
    ["loki.enterprise-worker/1", "offline_local_worker", "done", 1, 1, 200, pin]);
  assert.deepEqual([admission.schema, admission.scope, admission.host, admission.change],
    ["loki.enterprise-installation-link/1", "linked_local_onboarding_intake", "github.enterprise.test", "enterprise-01/repo-001#8"]);
  for (const name of ["org", "repo", "change", "invocation_id", "trace_id", "request_sha256"] as const)
    assert.equal(worker[name], admission[name], name);
  assert.equal(worker.item_id, admission.queue_item_id);
  assert.equal(worker.admission_sha256, digest(admissionBytes));
  assert.equal(worker.merge_sha256, digest(mergeBytes));
  assert.equal(worker.claim_sha256, merge.worker_claim_sha256);
  assert.equal(worker.program_sha256, merge.program_sha256);

  const work = join(scratch, "merge-work");
  const readback = execFileSync(process.execPath, ["--no-install", "--no-env-file", fileURLToPath(import.meta.url), "--readback", work], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 1024, timeout: 30_000,
    env: { ...gitEnv, LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256: process.env.LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256 },
  }).trim();
  const prefix = "ENTERPRISE_MERGE_READBACK ";
  assert.ok(readback.startsWith(prefix));
  const verified = object(parseOnce(readback.slice(prefix.length), "serving git readback"));
  assert.equal(verified.merge_report_sha256, digest(mergeBytes));
  assert.equal(verified.admission_sha256, digest(admissionBytes));
  const active = object(verified.artifact), baseline = object(verified.baseline_artifact);
  const receiver = object(verified.receiver);
  assert.deepEqual([verified.receiver, verified.ordered_heads, verified.paired_sha256],
    [merge.receiver, merge.ordered_heads, merge.paired_sha256]);
  assert.equal(receiver.receiver_sha256, admission.receiver_sha256);
  assert.equal(receiver.receiver_sha256, worker.receiver_sha256);
  assert.equal(active.commit, worker.merge_commit);
  assert.equal(active.archive_sha256, worker.artifact_sha256);
  const completion = object(worker.completion_proof);
  assert.equal(signedRecordProblem(completion, "serving completion", key), null);
  assert.deepEqual([completion.schema, completion.scope, completion.lease_epoch], ["loki.linked-worker/1", "offline_simulation", 1]);
  for (const name of ["item_id", "org", "repo", "trace_id", "invocation_id"] as const) assert.equal(completion[name], worker[name]);
  assert.match(String(worker.output_sha256), /^(?!0+$)[a-f0-9]{64}$/);
  assert.equal(completion.result_sha256, digest(JSON.stringify({
    merge_sha256: worker.merge_sha256, artifact_sha256: worker.artifact_sha256, merge_commit: worker.merge_commit, claim_sha256: worker.claim_sha256,
    receiver_sha256: worker.receiver_sha256, output_sha256: worker.output_sha256,
  })));
  // Reopen the exact owner decision and both worker dispatches before exposing either archive.
  const { dbOf, openReadOnly } = await import("../../../packages/control-plane/src/db/migrate.ts");
  const { offlineProgramConsent } = await import("../../../packages/control-plane/src/server/routes/improve.ts");
  const store = join(scratch, "tenancy-install/linked-installation/control.db");
  assert.ok(realpathSync(store) === store && lstatSync(store).isFile());
  assert.ok(typeof worker.item_id === "string" && typeof worker.invocation_id === "string" &&
    typeof worker.program_sha256 === "string" && hex(worker.program_sha256, 64));
  assert.equal(verified.program_sha256, worker.program_sha256);
  const sql = openReadOnly(store);
  try {
    const consent = offlineProgramConsent(dbOf(sql), worker.item_id, worker.invocation_id, worker.program_sha256);
    const terminal = sql.query("select result from queue_items where id=? and state='done'").get(worker.item_id) as { result: string } | null;
    assert.ok(terminal?.result && digest(terminal.result) === completion.result_sha256);
    const matches = (proof: Record<string, unknown>) => proof.program_sha256 === worker.program_sha256 &&
      hex(proof.consent_sha256, 64) && proof.consent_sha256 === consent.consent_sha256;
    assert.ok(matches(completion), "the staged program must match the worker's retained owner consent");
    assert.ok(!matches({ ...completion, program_sha256: digest("different program") }));
    assert.ok(!matches({ ...completion, consent_sha256: digest("different owner decision") }));
  } finally { sql.close(); }

  const staged = join(scratch, "serving");
  mkdirSync(staged, { mode: 0o700 });
  const entry = "customer/order-policy.mjs";
  for (const [slot, stem, expected] of [
    ["active", "merged-order-policy", active], ["baseline", "baseline-order-policy", baseline],
  ] as const) {
    assert.equal(expected.policy_entry, entry);
    const archive = read("merge-work/" + stem + ".tar", 512 * 1024);
    assert.equal(digest(archive), expected.archive_sha256);
    // Stream exactly one path from the byte-checked Git archive. Never extract filesystem entries.
    const policy = execFileSync("tar", ["-xOf", "-", entry], {
      cwd: scratch, input: archive, env: gitEnv, maxBuffer: 16 * 1024, timeout: 5_000,
    });
    assert.equal(digest(policy), expected.policy_sha256);
    writeFileSync(join(staged, slot + ".mjs"), policy, { flag: "wx", mode: 0o400 });
  }
  const receiverTar = read("merge-work/receiver-contract.tar", 512 * 1024);
  assert.equal(digest(receiverTar), receiver.archive_sha256);
  assert.equal(receiver.contract_entry, receiverEntry);
  const contract = execFileSync("tar", ["-xOf", "-", receiverEntry], { cwd: scratch, input: receiverTar,
    env: gitEnv, maxBuffer: 4096, timeout: 5_000 });
  assert.equal(digest(contract), receiver.contract_sha256);
  assert.deepEqual(parseOnce(contract.toString("utf8"), "receiver contract"), receiverContract);
  writeFileSync(join(staged, receiverEntry), contract, { flag: "wx", mode: 0o400 });
  const pinned = {
    schema: "loki.enterprise-serving/1", scope: "offline_simulation", host: admission.host, org: admission.org,
    repo: admission.repo, change: admission.change, installation_id: admission.installation_id, repository_id: admission.repository_id,
    item_id: admission.queue_item_id, invocation_id: admission.invocation_id, trace_id: admission.trace_id,
    request_sha256: admission.request_sha256, expectation_sha256: admission.expectation_sha256,
    merge_sha256: digest(mergeBytes), worker_sha256: digest(workerBytes), active, baseline, receiver,
    ordered_heads: verified.ordered_heads, paired_sha256: verified.paired_sha256,
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request, listener) {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.host !== `127.0.0.1:${listener.port}` || url.search) return new Response(null, { status: 404 });
    const origin = `http://127.0.0.1:${listener.port}`;
    if (url.pathname === "/health") {
      try {
        if (digest(read("serving/" + receiverEntry, 4096)) !== receiver.contract_sha256 ||
            (["active", "baseline"] as const).some(slot => digest(read("serving/" + slot + ".mjs", 16 * 1024)) !== pinned[slot].policy_sha256))
          return new Response(null, { status: 503 });
      } catch { return new Response(null, { status: 503 }); }
      return Response.json({ ...pinned, origin }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/policy/receiver") {
      const bytes = read("serving/" + receiverEntry, 4096);
      if (digest(bytes) !== receiver.contract_sha256) return new Response(null, { status: 503 });
      return new Response(new Uint8Array(bytes), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    const slot = url.pathname === "/policy/active" ? "active" : url.pathname === "/policy/baseline" ? "baseline" : null;
    if (slot === null) return new Response(null, { status: 404 });
    const bytes = read("serving/" + slot + ".mjs", 16 * 1024);
    if (digest(bytes) !== pinned[slot].policy_sha256) return new Response(null, { status: 503 });
    return new Response(new Uint8Array(bytes), { headers: { "content-type": "text/javascript", "cache-control": "no-store" } });
  } });
  const origin = `http://127.0.0.1:${server.port}`, ready = { ...pinned, origin };
  const get = (endpoint: string) => fetch(origin + endpoint, { redirect: "error", signal: AbortSignal.timeout(3_000) });
  const health = await get("/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), ready);
  const observedReceiver = await get("/policy/receiver");
  assert.equal(observedReceiver.status, 200);
  assert.deepEqual(Buffer.from(await observedReceiver.arrayBuffer()), contract);
  for (const slot of ["active", "baseline"] as const) {
    const response = await get("/policy/" + slot);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(digest(bytes), ready[slot].policy_sha256);
    const policy = await import("data:text/javascript;base64," + bytes.toString("base64"));
    assert.deepEqual([policy.selectAmount({ expected: receiverContract.expected_amount, quoted: receiverContract.quoted_amount }),
      policy.mayShip("cancelled"), policy.mayShip("ready")],
      slot === "active" ? [receiverContract.expected_amount, receiverContract.cancelled_may_ship, receiverContract.ready_may_ship]
        : [receiverContract.quoted_amount, true, true]);
  }
  writeFileSync(join(staged, "ready.pending"), JSON.stringify(ready) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(join(staged, "ready.pending"), join(staged, "ready.json"));
  console.log("ENTERPRISE_SERVING " + JSON.stringify(ready));
  // Keep the foreground listener present through both independent observer windows.
  await new Promise<void>(resolve => {
    const stop = () => { server.stop(true); resolve(); };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
  process.exit(0);
}

if (process.argv[2] === "--resume") {
  const [statePath, forgeDir, mode] = process.argv.slice(3);
  const { journal, dispatches, request, pins, admission_sha256, program_sha256, plan_record_sha256 } = JSON.parse(readFileSync(statePath, "utf8"));
  const previous = queueJournal(journal, request);
  assert.equal(previous?.request, request.request);
  const record = { queue_request: null } as Parameters<typeof submitQueueRequest>[1];
  assert.equal(await submitQueueRequest(journal, record, request, () => true, () => {}, async () => {
    appendFileSync(dispatches, "unexpected replay\n");
    throw new Error("A journaled request must never be sent twice");
  }), null);
  const bare = join(forgeDir, "remote.git");
  const entry = gitRead(forgeDir, "--git-dir", bare, "rev-parse", `${refs}/entry`);
  if (entry !== pins.entry) { console.log("held"); process.exit(0); }
  if (!previous?.entry) queueJournal(journal, { ...request, entry, group: pins.head }, true);
  else assert.deepEqual([previous.entry, previous.group], [entry, pins.head]);
  if (mode !== "observe") {
    try {
      const work = dirname(statePath), raw = readFileSync(join(work, "admission.json"));
      assert.equal(digest(raw), admission_sha256);
      const intake = JSON.parse(raw.toString("utf8"));
      const planBytes = readFileSync(join(work, "program-plan.json"));
      assert.equal(digest(planBytes), plan_record_sha256);
      const plan = JSON.parse(planBytes.toString("utf8"));
      const approved = JSON.parse(gitRead(forgeDir, "--git-dir", bare, "cat-file", "blob", pins.approval));
      assert.deepEqual([approved.action, approved.actor, approved.host, approved.repo, approved.request_sha256,
        approved.admission_sha256, approved.program_sha256, approved.entry],
        ["advance_verified_local_group", "fixture-merge-owner", intake.host, intake.repo, intake.request_sha256,
          admission_sha256, program_sha256, pins.entry]);
      assert.ok(![intake.actor, intake.approval.actor].includes(approved.actor));
      const { assertEnterpriseStart, assertLocalStart } = await import("./enterprise-program.ts");
      const checkout = programCheckout(work);
      assertLocalStart(plan.local_start, plan.timing, intake, approved.worker_claim_sha256, checkout, approved.approved_at);
      assertEnterpriseStart(work, intake, approved.worker_claim_sha256, checkout);
      await assertReceiverGrant(work, intake);
      const pair = pairedProof(work, intake, pins.head, program_sha256);
      assert.deepEqual([approved.receiver, approved.ordered_heads, approved.paired_sha256],
        [pair.receiver, pair.ordered_heads, pair.paired_sha256]);
      const entryBody = JSON.parse(gitRead(forgeDir, "--git-dir", bare, "cat-file", "blob", pins.entry));
      assert.equal(entryBody.paired_sha256, pair.paired_sha256);
      assert.equal(digest(readFileSync(pair.receiver.archive)), pair.receiver.archive_sha256);
      assert.ok(await receiverAccepts(gitIn(forgeDir, ["--git-dir", bare, "show", `${pins.head}:customer/order-policy.mjs`]),
        receiverBytes(join(work, receiverDir), pair.receiver).contract));
    } catch {
      console.log("held");
      process.exit(0);
    }
  }
  const outcome = mode === "observe" ? "pending_final" : settleProtectedLocalGroup(forgeDir, pins);
  // If the merge reply is lost, recover from the durable Git receipt.
  if (mode === "recover" && outcome === "observed" && !previous?.final)
    queueJournal(journal, { ...request, entry, group: pins.head, final: pins.head }, true);
  console.log(outcome);
  process.exit(0);
}

if (process.argv[2] === "--readback") {
  const work = process.argv[3] ?? "";
  assert.equal(process.argv.length, 4);
  assert.ok(isAbsolute(work) && realpathSync(work) === work && lstatSync(work).isDirectory());
  const directory = (relative: string) => {
    const path = join(work, relative);
    assert.ok(lstatSync(path).isDirectory() && realpathSync(path) === path);
    return path;
  };
  const local = (relative: string, limit = 64 * 1024) => {
    const path = join(work, relative), stat = lstatSync(path);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit && realpathSync(path) === path);
    return readFileSync(path);
  };

  // Only fixed paths and ref names select a repository, file or Git command.
  // Receipt values are compared after the authoritative objects are read.
  directory("forge");
  const bare = directory("forge/remote.git");
  const journal = directory("journal");
  const queueBytes = local("journal/ship.jsonl");
  const git = (...args: string[]) => gitIn(work, ["--git-dir", bare, ...args]);
  const name = (...args: string[]) => git(...args).toString("utf8").trim();
  const ref = (fixed: string) => {
    const value = name("show-ref", "--hash", "--verify", fixed);
    assert.ok(hex(value, 40));
    return value;
  };
  assert.equal(name("rev-parse", "--is-bare-repository"), "true");
  assert.equal(name("remote"), "");
  const reportBytes = local("merge-report.json");
  const receipt = JSON.parse(reportBytes.toString("utf8"));
  // The worker's private signing key is destroyed with its isolated HOME.
  // Reopen only the public half pinned by the completed worker's merge digest.
  const publicBytes = local("journal/queue.pub", 4096);
  assert.equal(receipt.queue_signer_sha256, digest(publicBytes));
  assert.equal(receipt.queue_journal_sha256, digest(queueBytes));
  const queueKey = createPublicKey(publicBytes);
  assert.equal(queueKey.asymmetricKeyType, "ed25519");
  process.env.LOKI_RECEIPT_RETIRED_PUBKEYS = join(journal, "queue.pub");
  const admissionBytes = local("admission.json");
  const admission = JSON.parse(admissionBytes.toString("utf8"));
  const checkout = programCheckout(work);
  assert.equal(receipt.schema, "loki.enterprise-merge/1");
  assert.equal(receipt.scope, "private_local_git_rehearsal");
  for (const field of ["host", "repo", "change", "trace_id", "request_sha256", "inventory_sha256", "metric_sha256", "expectation_sha256"])
    assert.equal(receipt[field], admission[field], field);
  assert.equal(receipt.intake_queue_item, admission.queue_item_id);
  assert.equal(receipt.admission_sha256, digest(admissionBytes));
  await assertReceiverGrant(work, admission);

  const observedRefs = name("for-each-ref", "--format=%(refname) %(objectname)", mainRef, refs);
  const head = ref(mainRef), proofObject = ref(`${refs}/proof`);
  const entryObject = ref(`${refs}/entry`), approvalObject = ref(`${refs}/approval`);
  const members = [ref(`${refs}/member-1`), ref(`${refs}/member-2`)];
  const held = ref(`${refs}/held`);
  assert.deepEqual([ref(`${refs}/merged`), ref(`${refs}/combined`), receipt.merge_commit, receipt.combined_head],
    [head, head, head, head]);
  assert.equal(receipt.merged_ref, mainRef);
  assert.deepEqual([receipt.proof_object, receipt.queue_entry, receipt.approval.object, receipt.members],
    [proofObject, entryObject, approvalObject, members]);
  const proofBytes = git("cat-file", "blob", proofObject);
  assert.deepEqual(proofBytes, local("group-proof.json", 128 * 1024));
  const groupReceipt = digest(proofBytes), proof = JSON.parse(proofBytes.toString("utf8"));
  assert.equal(receipt.group_receipt_sha256, groupReceipt);
  assert.deepEqual([proof.schema, proof.host, proof.repo, proof.held.head, proof.held.exit, proof.rebuilt.head, proof.rebuilt.exit],
    ["loki.enterprise-group/1", receipt.host, receipt.repo, held, 1, head, 0]);
  assert.equal(proof.held.evidence, null);
  const verified = proof.rebuilt.evidence;
  assert.deepEqual([verified.host, verified.repo, verified.head, verified.base], [proof.host, proof.repo, head, proof.base]);
  assert.deepEqual(verified.members.map((m: { number: number; head: string }) => [m.number, m.head]),
    [[1, members[0]], [2, members[1]]]);
  assert.ok(verified.members.every((m: { evidence_sha256: string }) => hex(m.evidence_sha256, 64)));
  await checkGroupReports(proof.host, proof.repo, proof.base, proof.held, proof.rebuilt, proof.missing_reports);

  // Derive the base from the actual parent chain, rather than selecting a
  // commit from the submitted receipt. Require both approved member commits.
  let base = head;
  for (const member of [...members].reverse()) {
    const parents = name("show", "-s", "--format=%P", base).split(" ");
    assert.equal(parents.length, 2);
    assert.equal(parents[1], member);
    assert.ok(hex(parents[0], 40));
    base = parents[0]!;
  }
  assert.deepEqual([receipt.base, proof.base], [base, base]);
  const { program_assertions, program_checkouts } = await readProgramExecution(receipt.program, admission, receipt.worker_claim_sha256, work, base, checkout,
    revision => name("show", `${revision}:customer/order-policy.mjs`));
  const program_sha256 = digest(JSON.stringify(receipt.program));
  assert.equal(receipt.program_sha256, program_sha256);
  assert.equal(receipt.approval.program_sha256, program_sha256);
  assert.equal(receipt.program.head, members[0]);
  assert.equal(receipt.program.tree, name("rev-parse", `${members[0]}^{tree}`));
  const tip = ref(`${refs}/program`);
  assert.equal(receipt.program.integrated_head, tip);
  assert.equal(name("merge-base", members[0]!, tip), members[0]);
  assert.equal(name("rev-parse", `${tip}^{tree}`), receipt.program.tree);
  assert.equal(name("merge-base", base, members[0]!), base);
  assert.equal(name("diff", "--name-only", base, members[0]!), "customer/order-policy.mjs");
  const entry = JSON.parse(git("cat-file", "blob", entryObject).toString("utf8"));
  const approval = JSON.parse(git("cat-file", "blob", approvalObject).toString("utf8"));
  const pair = pairedProof(work, admission, head, program_sha256);
  assert.deepEqual([receipt.receiver, receipt.ordered_heads, receipt.paired_sha256], [pair.receiver, pair.ordered_heads, pair.paired_sha256]);
  assert.deepEqual([proof.receiver, proof.ordered_heads, proof.paired_sha256], [pair.receiver, pair.ordered_heads, pair.paired_sha256]);
  assert.deepEqual([approval.receiver, approval.ordered_heads, approval.paired_sha256], [pair.receiver, pair.ordered_heads, pair.paired_sha256]);
  assert.deepEqual(entry, { request: { repo: receipt.repo, change: receipt.change, base: "rehearsal/main",
    head, request: receipt.queue_request }, base, group: head, members, group_receipt_sha256: groupReceipt, paired_sha256: pair.paired_sha256 });
  assert.deepEqual(local("receiver-contract.tar", 512 * 1024), receiverBytes(join(work, receiverDir), pair.receiver).archive);
  const contract = receiverBytes(join(work, receiverDir), pair.receiver).contract;
  assert.equal(await receiverAccepts(git("show", `${held}:customer/order-policy.mjs`), contract), false);
  assert.equal(await receiverAccepts(git("show", `${head}:customer/order-policy.mjs`), contract), true);
  assert.deepEqual({ ...approval, object: approvalObject }, receipt.approval);
  assert.deepEqual([approval.action, approval.host, approval.repo, approval.head, approval.base, approval.entry,
    approval.request_sha256, approval.admission_sha256, approval.group_receipt_sha256, approval.members],
    ["advance_verified_local_group", receipt.host, receipt.repo, head, base, entryObject,
      receipt.request_sha256, digest(admissionBytes), groupReceipt, members]);
  assert.notEqual(approval.actor, admission.approval.actor);
  assert.notEqual(approval.actor, admission.actor);
  assert.equal(approval.actor, "fixture-merge-owner");
  assert.ok(typeof approval.id === "string" && approval.id);
  const { assertLocalStart } = await import("./enterprise-program.ts");
  assert.equal(approval.worker_claim_sha256, receipt.worker_claim_sha256);
  assertLocalStart(receipt.program.local_start, receipt.program.timing, admission, receipt.worker_claim_sha256, checkout, approval.approved_at);
  const enqueued = { ...entry.request, entry: entryObject, group: head };
  const settled = { ...enqueued, final: head };
  const text = queueBytes.toString("utf8");
  assert.ok(text.endsWith("\n"));
  const requests = text.slice(0, -1).split("\n").map(line => {
    const row = parseOnce(line, "local queue record") as Record<string, unknown>;
    assert.equal(signedRecordProblem(row, "local queue record", queueKey), null);
    assert.equal(row.kind, "deliver");
    assert.equal(row.commit, head);
    const data = row.data as Record<string, unknown>;
    assert.equal(data.act, "queue_request");
    return data.queue;
  });
  assert.deepEqual(requests, [entry.request, enqueued, settled]);
  assert.deepEqual(queueJournal(journal, entry.request), settled);
  assert.equal(digest(local("journal/ship.jsonl")), receipt.queue_journal_sha256);
  assert.equal(local("enqueue.log").toString("utf8"), "accepted\n");

  const policyEntry = "customer/order-policy.mjs";
  const artifact = (stem: "baseline-order-policy" | "merged-order-policy", commit: string) => {
    const tree = name("rev-parse", `${commit}^{tree}`);
    assert.ok(hex(tree, 40));
    assert.match(name("ls-tree", commit, "--", policyEntry), /^100644 blob [a-f0-9]{40}\tcustomer\/order-policy\.mjs$/);
    const fromGit = git("archive", "--format=tar", commit);
    const tar = local(stem + ".tar", 512 * 1024);
    assert.deepEqual(tar, fromGit);
    const blob = git("show", `${commit}:${policyEntry}`);
    const policy = local(stem + ".mjs");
    assert.deepEqual(policy, blob);
    return { commit, tree, archive_sha256: digest(tar), policy_sha256: digest(policy), policy_entry: policyEntry };
  };
  const baseline = artifact("baseline-order-policy", base), merged = artifact("merged-order-policy", head);
  for (const [expected, observed, stem] of [
    [receipt.baseline_artifact, baseline, "baseline-order-policy"], [receipt.artifact, merged, "merged-order-policy"],
  ] as const) {
    assert.deepEqual(expected, { ...observed, archive: join(work, stem + ".tar"), policy_path: join(work, stem + ".mjs") });
  }
  assert.equal(receipt.merge_tree, merged.tree);
  assert.notEqual(baseline.policy_sha256, merged.policy_sha256);
  assert.equal(name("for-each-ref", "--format=%(refname) %(objectname)", mainRef, refs), observedRefs);
  console.log("ENTERPRISE_MERGE_READBACK " + JSON.stringify({
    schema: "loki.enterprise-merge-readback/1", scope: "private_local_git_readback",
    merge_report_sha256: digest(reportBytes), admission_sha256: digest(admissionBytes), group_receipt_sha256: groupReceipt,
    repo: receipt.repo, trace_id: receipt.trace_id, request_sha256: receipt.request_sha256,
    queue_entry: entryObject, approval: approvalObject, proof_object: proofObject, members, program_sha256, program_assertions,
    program_timing: receipt.program.timing, program_refusals: receipt.program.refusals,
    program_local_start: receipt.program.local_start, program_checkouts,
    queue_signer_sha256: digest(publicBytes), queue_journal_sha256: digest(queueBytes),
    baseline_artifact: baseline, artifact: merged, ...pair,
  }));
  process.exit(0);
}

// verify-pr.sh --rehearsal: real commits, real merges and verify-pr merge-group running each issue check in real containers.
// Only GitHub's answers (pull requests, issues, the queue ref) are stood in, from a bare repository in this directory.
if (process.argv[3] === "--rehearsal") {
  const vp = await import(`${process.env.ROOT}/loki-ts/src/commands/verify_pr.ts`);
  const T = dirname(process.argv[2]!), bare = join(T, "shop.git"), work = join(T, "shop"), runs = join(T, "docker-runs"), bump = join(T, "replace-head");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const put = (files: Record<string, string>, message: string) => {
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(work, f)), { recursive: true }); writeFileSync(join(work, f), text); }
    git(work, "add", "--", ...Object.keys(files));
    git(work, "commit", "-qm", message);
    return git(work, "rev-parse", "HEAD");
  };
  mkdirSync(work, { recursive: true });
  git(T, "init", "-q", "--bare", "-b", "main", bare);
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", bare);
  const base = put({ "src/rate.js": "export const rate = () => 10; // percent\n",
    "src/price.js": 'import { rate } from "./rate.js";\nexport const price = (p) => p; // no discount yet\n' ,
    // Written before either change, failing until each lands, and entering both functions a group of the two changes.
    // The issues name them and carry no test of their own.
    "tests/rate.test.js": 'import { expect, test } from "bun:test";\nimport { rate } from "../src/rate.js";\nimport { price } from "../src/price.js";\ntest("the rate is a fraction", () => { expect(rate()).toBe(0.1); expect(price(1)).toBeGreaterThan(0); });\n',
    "tests/price.test.js": 'import { expect, test } from "bun:test";\nimport { price } from "../src/price.js";\ntest("ten percent comes off", () => expect(price(200)).toBe(180));\n'}, "base");
  const branch = (name: string, files: Record<string, string>) => {
    git(work, "checkout", "-qB", name, base);
    const sha = put(files, name);
    git(work, "push", "-qf", "origin", `${sha}:refs/heads/${name}`);
    return sha;
  };
  const discount = (expr: string) => ({ "src/price.js": `import { rate } from "./rate.js";\nexport const price = (p) => ${expr};\n` });
  const heads = new Map<number, string>([[1, branch("a", { "src/rate.js": "export const rate = () => 0.1; // fraction\n" })],
    [2, branch("b", discount("p - p * rate() / 100"))]]);
  git(work, "push", "-q", "origin", `${base}:refs/heads/main`);
  const issues: Record<number, string> = { 1: "Check: `bun test tests/rate.test.js`\n", 2: "Check: `bun test tests/price.test.js`\n" };
  const queueRef = "refs/heads/gh-readonly-queue/main/pr-group";
  /** The merge commits a queue would build: base, then each member on the one ahead. */
  const group = (numbers: number[]) => {
    let at = base;
    git(work, "checkout", "-q", "--detach", at);
    for (const n of numbers) { git(work, "merge", "-q", "--no-ff", "-m", `queue #${n}`, heads.get(n)!); at = git(work, "rev-parse", "HEAD"); }
    git(work, "push", "-qf", "origin", `${at}:${queueRef}`);
    return at;
  };
  const wrapper = join(T, "docker-count");
  writeFileSync(wrapper, `#!/bin/bash\nif [ "$1" = run ]; then printf 'run\\n' >> '${runs}'; if [ -f '${bump}' ]; then mv '${bump}' '${bump}.done'; fi; fi\nexec docker "$@"\n`);
  chmodSync(wrapper, 0o755);
  const count = () => existsSync(runs) ? readFileSync(runs, "utf8").split("\n").filter(Boolean).length : 0;
  const event = process.argv[2]!;
  const receipts: VerifiedGroupReceipt[] = [];
  let said = "";
  const judgeGroup = async (head: string) => {
    writeFileSync(event, JSON.stringify({ action: "checks_requested", repository: { full_name: "o/r", default_branch: "main" },
      merge_group: { head_sha: head, head_ref: queueRef, base_sha: base, base_ref: "refs/heads/main" } }));
    const env = { ...process.env, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: "merge_group", GITHUB_REPOSITORY: "o/r",
      GITHUB_REF: queueRef, GITHUB_SHA: head, LOKI_VPR_DOCKER: wrapper };
    const number = (ref: { number: number }) => ref.number, live = (n: number) => existsSync(bump + ".done") && n === 1 ? heads.get(2)! : heads.get(n)!;
    const before = count(), kept = receipts.length;
    said = "";
    const exit = await vp.verifyGroup("github.com", { env, out: (s: string) => { said += s; }, err: (s: string) => { said += s; },
      prMeta: (ref: { number: number }) => ({ headSha: heads.get(number(ref))!, baseSha: base, targetSha: base, cloneUrl: bare, issueRefs: [`o/r#1${ref.number}`],
        files: [], author: "dev", change: { logins: ["dev"], firstCommitAt: "2026-02-01T00:00:00.000Z" } }),
      pinnedCurrent: (ref: { number: number }) => ({ repo: "o/r", number: ref.number, state: "open", merged: false, head: live(ref.number), target: base, branch: "main", defaultBranch: "main" }),
      issue: (ref: string) => { const body = issues[Number(ref.split("#")[1]) - 10]!; return { body, repo: "o/r", author: "o", authorAssociation: "OWNER",
        versions: [{ at: "2026-01-01T00:00:00Z", author: "o", bot: false, text: body }] }; },
      findings: () => null, workflows: async () => null },
      (path: string) => {
        if (path.includes("/git/ref/")) return { sha: git(bare, "rev-parse", "refs/" + path.split("/git/ref/")[1]) };
        if (path.includes("/git/commits/")) return git(bare, "rev-list", "--parents", "-n1", path.split("/git/commits/")[1]!).split(" ").slice(1);
        const sha = path.split("/commits/")[1]!.split("/")[0]!;
        return [...heads].filter(([, h]) => h === sha).map(([n, h]) => ({ number: n, state: "open", head: h, base: "main" }));
      }, undefined, (receipt: VerifiedGroupReceipt) => { receipts.push(receipt); });
    return { exit, runs: count() - before, receipts: receipts.length - kept };
  };
  const row = (what: string, value: string, sample: string) => console.log(`REHEARSAL\t${what}\t${value}\t${sample}`);
  const passed = (r: Awaited<ReturnType<typeof judgeGroup>>) => { assert.deepEqual([r.exit, r.receipts], [0, 1], said); assert.ok(r.runs > 0, said); };

  const alone = [await judgeGroup(group([1])), await judgeGroup(group([2]))];
  alone.forEach(passed);
  row("each change alone in the queue", "passed", `2 of 2 group checks, ${alone[0]!.runs + alone[1]!.runs} containers`);

  const both = group([1, 2]), failed = await judgeGroup(both);
  assert.deepEqual([failed.exit, failed.receipts], [1, 0], said);
  assert.match(said, /#1 on [0-9a-f]{40}: VERIFIED/);
  assert.match(said, /#2 lacks independent proof on the combined revision: check still fails on head \(exit 1\): bun test tests\/price\.test\.js/);
  row("both changes together", "group check failed, no receipt", `1 of 1 group, ${failed.runs} containers`);

  heads.set(2, branch("b", discount("p - p * rate()")));
  const rebuilt = group([1, 2]);
  assert.notEqual(rebuilt, both);
  const stale = await judgeGroup(both); // the queue ref now holds the rebuilt group
  assert.deepEqual([stale.exit, stale.runs, stale.receipts], [1, 0, 0], said);
  assert.match(said, /queue or base moved/);
  row("an event for the group since rebuilt", "refused before any check ran", "1 of 1, 0 containers");
  const fresh = await judgeGroup(rebuilt);
  passed(fresh);
  assert.equal(receipts.at(-1)!.head, rebuilt);
  assert.ok(receipts.every(r => r.head !== both), "no receipt names the group that failed");
  row("the rebuilt group", "passed on new evidence naming the new revision", `1 of 1, ${fresh.runs} new containers`);

  writeFileSync(bump, "");
  const replaced = await judgeGroup(rebuilt);
  assert.deepEqual([replaced.exit, replaced.receipts], [1, 0], said);
  assert.ok(replaced.runs > 0 && existsSync(bump + ".done"), "the head was replaced while a check ran");
  assert.match(said, /member or queue moved/);
  row("a member's head replaced while its check ran", "group check failed, no receipt", `1 of 1, ${replaced.runs} containers`);
  process.exit(0);
}

const vp = await import(`${process.env.ROOT}/loki-ts/src/commands/verify_pr.ts`);
const v = readFileSync(`${process.env.ROOT}/VERSION`, "utf8").trim();
for (const options of [{}, { attest: true }, { host: "ghe.example.com" }]) {
  const { on, jobs, env: workflowEnv } = Bun.YAML.parse(vp.initWorkflow(v, options));
  assert.ok("merge_group" in on);
  const q = jobs.queue;
  assert.equal(q["runs-on"], options.host ? "self-hosted" : "ubuntu-latest");
  assert.deepEqual(vp.keptSettings(vp.initWorkflow(v, options)), {
    requireVerified: false, attest: !!options.attest, ...(options.host ? { runsOn: "self-hosted" } : {})
  });
  assert.equal(q.if, "github.event_name == 'merge_group'");
  assert.match(q.name, /'merge_group' && 'Loki verify'/);
  assert.deepEqual(q.permissions, { contents: "read", "pull-requests": "read", issues: "read" });
  assert.match(q.steps.at(-1).run, /loki verify-pr merge-group\s*$/);
  assert.equal(q.steps.at(-1).env[options.host ? "GH_ENTERPRISE_TOKEN" : "GH_TOKEN"], "${{ github.token }}");
  if (options.host) assert.equal(workflowEnv.LOKI_VPR_QUEUE_HOST, options.host);
  assert.doesNotMatch(JSON.stringify(q.steps.map(s => s.run)), /checkout|neutral|\$\{\{/);
  for (const j of options.host ? [jobs.verify, jobs.report] : [jobs.loki])
    assert.ok(j.if.includes(`github.event_name == '${options.attest ? "pull_request_target" : "pull_request"}'`));
}
const doc = readFileSync(`${process.env.ROOT}/docs/verify-pr.md`, "utf8");
const sec = doc.slice(doc.indexOf('## The "Loki verify" check on GitHub')), m = /```yaml\n([\s\S]*?)```/.exec(sec);
assert.equal(m[1], vp.initWorkflow(v));

const [base, a, b, first, combined, rebuilt] = [..."abcdef"].map(c => c.repeat(40));
const repo = "o/r", head_ref = "refs/heads/gh-readonly-queue/main/pr-2";
const env = { GITHUB_EVENT_PATH: process.argv[2], GITHUB_EVENT_NAME: "merge_group", GITHUB_REPOSITORY: repo, GITHUB_REF: head_ref, GITHUB_SHA: combined };
const deps = { env, out() {}, err: console.error,
  prMeta: ({number}) => ({ headSha: number === 1 ? a : b, baseSha: base, targetSha: base, files: ["one"], change: { logins: [String(number)], firstCommitAt: `2026-01-0${number}T00:00:00.000Z` } }),
  pinnedCurrent: ({number}) => ({ repo, number, state: "open", merged: false, head: number === 1 ? a : b, target: base, branch: "main", defaultBranch: "main" }) };
const api = path => path.includes("/git/ref/") ? { sha: path.endsWith("/heads/main") ? base : env.GITHUB_SHA }
  : path.includes("/git/commits/") ? path.endsWith(first) ? [base, a] : [first, b]
  : path.includes(a) ? [{number: 1, state: "open", head: a, base: "main"}] : [{number: 2, state: "open", head: b, base: "main"}];
const seen = [];
let cause = "the check fails on the combined tree", whenJudging = (_number: number): void => {};
async function run(head_sha, conflict = false, replay = false, host = "github.com", queued = base, forge = api) {
  env.GITHUB_SHA = head_sha;
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ action: "checks_requested", repository: { full_name: repo, default_branch: "main" },
    merge_group: { head_sha, head_ref, base_sha: queued, base_ref: "refs/heads/main" } }));
  return vp.verifyGroup(host, deps, forge, async (pr, d) => {
    const meta = d.prMeta(pr), head = replay ? combined : meta.headSha;
    const alone = meta.baseSha === first; // the entry ahead has merged, so only #2 is left
    assert.equal(meta.change.firstCommitAt, `2026-01-0${alone ? 2 : 1}T00:00:00.000Z`);
    assert.deepEqual(meta.change.logins, alone ? ["2"] : ["1", "2"]);
    seen.push([pr.number, meta.headSha, meta.baseSha, meta.files]);
    const failed = conflict && head === combined && pr.number === 2, at = meta.baseSha;
    whenJudging(pr.number);
    const proof = { candidates: [{ id: "t", reading: "old-test", author: "old", before: "assertion", standin: "not needed",
      after: failed ? "fail" : "pass", statement: null, rests_on: null, kept_lines_ran: null }] };
    return { pr, head, base: at, merge: { head, target: at, state: "same" }, blocked: false, source: "issue", proof,
      reasons: failed ? [cause] : [], verdict: failed ? "NOT PROVEN" : "VERIFIED" };
  });
}
assert.equal(await run(combined, true), 1);
assert.deepEqual(seen, [[1, combined, base, undefined], [2, combined, base, undefined]]);
assert.equal(await run(combined), 0);
assert.equal(await run(rebuilt, false, true), 1);
assert.equal(await run(rebuilt), 0);
// An entry built on the group head ahead of it: both are members, judged from the branch tip.
seen.length = 0;
assert.equal(await run(combined, false, false, "github.com", first), 0);
assert.deepEqual(seen, [[1, combined, base, undefined], [2, combined, base, undefined]]);
const said: string[] = [], report = deps.err;
deps.err = text => { said.push(String(text)); };
assert.equal(await run(combined, true, false, "github.com", first), 1);
assert.match(said.join(""), /#2 lacks independent proof on the combined revision: the check fails on the combined tree\n/);
assert.doesNotMatch(said.join(""), /one at a time/);
said.length = 0;
cause = "no independent check: no check from outside the session that wrote the change enters one";
assert.equal(await run(combined, true, false, "github.com", first), 1);
deps.err = report;
assert.match(said.join(""), /enters one\. This group holds 2 pull requests.*one at a time/);
// The entry ahead merges while the group is checked: judged again from the new tip, without it.
{
  let tip = base;
  const { prMeta, pinnedCurrent } = deps;
  deps.prMeta = ref => ({ ...prMeta(ref), baseSha: tip, targetSha: tip });
  deps.pinnedCurrent = ref => ({ ...pinnedCurrent(ref), target: tip, ...(ref.number === 1 && tip === first ? { state: "closed", merged: true } : {}) });
  const moving = path => path.endsWith("/heads/main") ? { sha: tip } : api(path);
  whenJudging = number => { if (number === 1) tip = first; };
  seen.length = 0;
  assert.equal(await run(combined, false, false, "github.com", first, moving), 0);
  assert.deepEqual(seen, [[1, combined, base, undefined], [2, combined, first, undefined]]);
  whenJudging = () => {};
  deps.prMeta = prMeta;
  deps.pinnedCurrent = pinnedCurrent;
}
// A base that is not between the group and the branch tip is refused.
assert.equal(await run(combined, false, false, "github.com", a), 1);
assert.equal(await run(rebuilt), 0);
const validEvent = readFileSync(env.GITHUB_EVENT_PATH, "utf8");
writeFileSync(env.GITHUB_EVENT_PATH, validEvent.replace('"action":', '"action":"other","action":'));
assert.equal(await vp.verifyGroup("github.com", deps, () => assert.fail("ambiguous event must not reach the forge")), 1);
writeFileSync(env.GITHUB_EVENT_PATH, validEvent);
// Exercise the real judge with a synthetic checkout and sandbox. Both
// changes fix the same bug alone. Applying both fixes doubles the result.
const work = mkdtempSync(join(tmpdir(), "group-proof-"));
const trees = new Map();
for (const [sha, left, right] of [[base, 0, 0], [a, 1, 0], [b, 0, 1], [combined, 1, 1], [rebuilt, 1, 0]]) {
  const dir = join(work, sha);
  mkdirSync(join(dir, "tests"), { recursive: true });
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "calc", scripts: { test: "vitest run" }, devDependencies: { vitest: "^2" } }));
  writeFileSync(join(dir, "package-lock.json"), "{}");
  writeFileSync(join(dir, "tests/calc.test.ts"), "old test\n");
  writeFileSync(join(dir, "src/calc.ts"), `export const count = ${left} + ${right}\n`);
  trees.set(sha, dir);
}
const issue = "Check: `npx vitest run tests/calc.test.ts`";
const checked = [];
const simulation = { ...deps,
  prMeta: ref => ({ ...deps.prMeta(ref), cloneUrl: "fixture", issueRefs: [repo + "#3"] }),
  issue: () => ({ repo, author: "owner", authorAssociation: "OWNER", body: issue,
    versions: [{ author: "owner", at: "2025-12-01T00:00:00Z", bot: false, text: issue }] }),
  findings: () => null,
  checkout: (_, meta) => ({ baseDir: trees.get(base), headDir: trees.get(meta.headSha), changed: ["src/calc.ts"], merge: { state: "same" } }),
  image: () => ({ image: "fixture", kind: "node" }),
  install: () => ({ deps: "/fixture", note: "synthetic" }),
  sandbox: (dir, cmd) => {
    const suite = cmd.startsWith("npm test");
    const result = readFileSync(join(dir, "src/calc.ts"), "utf8").match(/(\d) \+ (\d)/);
    const count = Number(result[1]) + Number(result[2]);
    const pass = suite || count === 1;
    if (!suite) checked.push(count);
    const failure = pass ? "" : `<failure message="expected ${count} to be 1">expected ${count} to be 1</failure>`;
    return { status: "COMPLETED", exit_code: pass ? 0 : 1, detail: "fixture", output: "",
      report: `<testsuites tests="1" failures="${Number(!pass)}"><testsuite name="calc"><testcase classname="tests/calc.test.ts" name="count">${failure}</testcase></testsuite></testsuites>` };
  },
};
for (const number of [1, 2]) {
  const ref = { repo, number };
  const result = await vp.judgePr(ref, { ...simulation, packageSuites: vp.defaultPackageSuites,
    current: () => ({ head: simulation.prMeta(ref).headSha, target: base }) }, join(work, "member-" + number));
  assert.equal(result.verdict, "VERIFIED", JSON.stringify(result.reasons));
}
await run(combined);
checked.length = 0;
assert.equal(await vp.verifyGroup("github.com", simulation, api), 1);
assert.ok(checked.includes(2), "the combined checkout must fail the independent check");
await run(rebuilt);
checked.length = 0;
assert.equal(await vp.verifyGroup("github.com", simulation, api), 0);
assert.ok(checked.filter(count => count === 1).length >= 2, "both members need fresh proof on the rebuilt revision");
env.LOKI_VPR_QUEUE_HOST = "ghe.example.com";
env.GITHUB_SERVER_URL = "https://ghe.example.com";
assert.equal(await run(rebuilt, false, false, "ghe.example.com"), 0);
assert.equal(await run(rebuilt), 1);
env.GITHUB_SERVER_URL = "https://other.example.com";
assert.equal(await run(rebuilt, false, false, "ghe.example.com"), 1);
delete env.LOKI_VPR_QUEUE_HOST;
delete env.GITHUB_SERVER_URL;
const meta = deps.prMeta;
deps.prMeta = ref => ({ ...meta(ref), change: { logins: ["1"] } });
assert.equal(await run(rebuilt), 1);
deps.prMeta = meta;
const live = deps.pinnedCurrent;
deps.pinnedCurrent = ref => ({ ...live(ref), target: first });
assert.equal(await run(rebuilt), 1);
deps.pinnedCurrent = ref => ({ ...live(ref), head: first });
assert.equal(await run(rebuilt), 1);
deps.pinnedCurrent = () => null;
assert.equal(await run(rebuilt), 1);
deps.pinnedCurrent = live;
const neverJudge = () => assert.fail("an unconfirmed group must never reach the judge");
assert.equal(await vp.verifyGroup("github.com", deps, path => path.includes("/git/commits/") ? [rebuilt, b] : api(path), neverJudge), 1);
assert.equal(await vp.verifyGroup("github.com", deps, path => path.includes("/git/commits/") ? [first, first] : api(path), neverJudge), 1);
let refReads = 0;
assert.equal(await vp.verifyGroup("github.com", deps, path => {
  if (path.includes("/git/ref/") && !path.endsWith("/heads/main") && ++refReads > 1) return { sha: combined };
  return api(path);
}, neverJudge), 1);
let reportedMoved = false, movedWhileRunning = false;
const movedDuringProof = { ...simulation, sandbox: (...args) => {
  movedWhileRunning = true;
  env.GITHUB_SHA = combined;
  return simulation.sandbox(...args);
} };
try {
  assert.equal(await vp.verifyGroup("github.com", movedDuringProof, api, undefined, () => { reportedMoved = true; }), 1);
  assert.ok(movedWhileRunning && !reportedMoved, "a queue that moved during the proof cannot receive a receipt");
} finally {
  env.GITHUB_SHA = rebuilt;
}

const groupReport = process.env.LOKI_ENTERPRISE_GROUP_REPORT;
const linked = process.argv[3] === "--enterprise-merge";
if (groupReport) assert.ok(!linked && process.env.LOKI_ENTERPRISE_SIMULATION === "1" && isAbsolute(groupReport));
if (groupReport || linked) {
  const host = "github.enterprise.test", namespace = "enterprise-01/repo-001";
  const workRoot = linked ? process.env.LOKI_ENTERPRISE_MERGE_WORK! : dirname(process.argv[2]);
  assert.ok(isAbsolute(workRoot));
  if (linked) mkdirSync(workRoot, { mode: 0o700 });
  const root = mkdtempSync(join(workRoot, "enterprise-group-"));
  const git = (...args: string[]) => gitRead(root, ...args);
  git("init", "-q", "-b", "main"); git("config", "user.name", "Queue Fixture"); git("config", "user.email", "queue-fixture@example.test");
  git("config", "commit.gpgsign", "false");
  const scope = linked ? (() => {
    const admissionBytes = readFileSync(process.env.LOKI_ENTERPRISE_MERGE_ADMISSION!);
    const admission = parseOnce(admissionBytes.toString("utf8"), "merge admission") as Record<string, any>;
    assert.equal(admission.schema, "loki.enterprise-installation-link/1");
    assert.equal(admission.scope, "linked_local_onboarding_intake");
    assert.deepEqual([admission.host, admission.repo], [host, namespace]);
    assert.equal(admission.change, namespace + "#8");
    assert.ok(hex(admission.trace_id, 32));
    for (const field of ["inventory_sha256", "request_sha256", "metric_sha256", "expectation_sha256"])
      assert.ok(hex(admission[field], 64), field);
    assert.ok(typeof admission.goal === "string" && admission.goal && admission.expectation && admission.approval?.id && admission.approval?.actor);
    assert.notEqual(admission.approval.actor, admission.actor);
    assert.deepEqual(admission.checks, { grant: 200, owner_read: 200, foreign_read: 404,
      before_revocation: 200, revoke: 200, after_revocation_read: 401, after_revocation_start: 401,
      authorized_start: 200, owner_receipt: 200, other_actor_receipt: 404, revoked_receipt: 401 });
    const { invocation_id, request_ref, org, project, installation_id, repository_id, trace_id, expectation_sha256 } = admission;
    assert.equal(admission.request_sha256, digest(JSON.stringify({ invocation_id, request_ref, owner: admission.actor,
      org, project, host, installation_id, repository_id, repo: namespace, change: admission.change, trace_id, expectation_sha256 })));
    assert.equal(expectation_sha256, digest(JSON.stringify(admission.expectation)));
    const { metric, baseline: from, direction, target, window_seconds } = admission.expectation;
    assert.equal(admission.metric_sha256, digest(JSON.stringify({ metric, baseline: from, direction, target, window_seconds })));
    assert.equal(admission.expectation.goal_sha256, digest(admission.goal.trim()));
    assert.equal(admission.expectation.owner, admission.actor);
    assert.equal(admission.expectation.request_ref, request_ref);
    assert.equal(admission.approval.action, "member.scope");
    assert.ok(Number.isFinite(Date.parse(admission.approval.approved_at)));

    const claimPath = process.env.LOKI_ENTERPRISE_WORKER_CLAIM;
    const workerKey = process.env.LOKI_ENTERPRISE_WORKER_PUBLIC_KEY, workerPin = process.env.LOKI_ENTERPRISE_WORKER_TRUST_SHA256;
    assert.equal(process.env.LOKI_ENTERPRISE_SIMULATION, "1");
    assert(claimPath && workerKey && workerPin, "the leased worker must present its exact claim and pinned public key");
    const claimBytes = readFileSync(claimPath), pem = readFileSync(workerKey);
    assert(claimBytes.length <= 4096 && pem.length <= 4096);
    assert.equal(digest(pem), workerPin);
    const worker = parseOnce(claimBytes.toString("utf8"), "local worker claim") as Record<string, unknown>;
    assert.equal(signedRecordProblem(worker, "local worker claim", createPublicKey(pem)), null);
    assert.deepEqual([worker.schema, worker.scope, worker.org, worker.repo, worker.change, worker.invocation_id,
      worker.item_id, worker.trace_id, worker.request_sha256, worker.admission_sha256, worker.lease_epoch, worker.worker, worker.receiver_sha256],
      ["loki.enterprise-worker-claim/1", "offline_local_worker", admission.org, admission.repo, admission.change,
        admission.invocation_id, admission.queue_item_id, admission.trace_id, admission.request_sha256, digest(admissionBytes),
        1, "offline-merge-worker", admission.receiver_sha256]);
    const workerClaimHash = digest(claimBytes);
    return { admission: admission as Admission & Record<string, any>, admissionBytes, workerClaimHash, receiver: receiverOf(admission) };
  })() : null;
  const source = "customer/order-policy.mjs", integrationScript = "check-receiver.sh";
  const files = [source, "tests/calc.test.ts", ...(linked ? ["loki.yaml", "bunfig.toml", integrationScript] : ["package.json", "package-lock.json"])];
  const program = (l, r) => `const left = ${l};\n${"\n".repeat(9)}const right = ${r};
const consistent = left + right === 1;
export const selectAmount = ({ expected, quoted }) => consistent ? expected : quoted;
export const mayShip = (status) => consistent ? status === "ready" : true;
`;
  mkdirSync(join(root, "customer")); mkdirSync(join(root, "tests"));
  // Synthetic package metadata is only for the group sandbox. Keep the
  // leased execution on its actual dependency-free Bun project.
  const packageInputs = (path: string) => {
    writeFileSync(join(path, "package.json"), JSON.stringify({ name: "customer-order", scripts: { test: "vitest run" }, devDependencies: { vitest: "^2" } }));
    writeFileSync(join(path, "package-lock.json"), "{}");
  };
  if (scope) {
    await assertReceiverGrant(workRoot, scope.admission);
    for (const changed of [
      { org: "enterprise-02" }, { project: "foreign" }, { host: "github.example.test" },
      { repo: namespace, repository_id: scope.admission.repository_id }, { head: "1".repeat(40) },
    ]) assert.throws(() => receiverOf({ ...scope.admission, receiver: { ...scope.receiver, ...changed } }));
    git("remote", "add", "origin", `https://${host}/${namespace}.git`);
    const sourceCheckout = join(dirname(workRoot), "tenancy-install", "linked-installation", receiverDir);
    const checkout = join(workRoot, receiverDir);
    receiverBytes(sourceCheckout, scope.receiver);
    gitRead(workRoot, "clone", "--no-hardlinks", "--single-branch", "--branch", "main", "--", sourceCheckout, checkout);
    gitRead(checkout, "remote", "set-url", "origin", `https://${host}/${receiverRepo}.git`);
    assert.deepEqual(receiverBytes(checkout, scope.receiver), receiverBytes(sourceCheckout, scope.receiver));
    writeFileSync(join(root, "loki.yaml"), `model_policy:
  claude:
    build: [sonnet]
workspaces:
  orders:
    repos:
      - repo: ${namespace}
      - repo: ${receiverRepo}
        path: ${JSON.stringify(checkout)}
    integration:
      proof:
        script: ${integrationScript}
        assertion: ${receiverAssertion}
        essential: [${namespace}]
`);
    writeFileSync(join(root, "bunfig.toml"), "[test]\n");
    writeFileSync(join(root, integrationScript), `#!/bin/sh
set -eu
bun --no-env-file - <<'LOKI_RECEIVER'
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selectAmount, mayShip } from "./${source}";
const member = JSON.parse(process.env.LOKI_WORKSPACE_DIRS)[${JSON.stringify(receiverRepo)}];
const contract = JSON.parse(readFileSync(join(member, ${JSON.stringify(receiverEntry)}), "utf8"));
if (JSON.stringify(contract) !== ${JSON.stringify(JSON.stringify(receiverContract))}) process.exit(2);
const accepted = selectAmount({ expected: contract.expected_amount, quoted: contract.quoted_amount }) === contract.expected_amount
  && mayShip("cancelled") === contract.cancelled_may_ship && mayShip("ready") === contract.ready_may_ship;
console.log((accepted ? "PASS " : "FAIL ") + ${JSON.stringify(receiverAssertion)});
process.exit(accepted ? 0 : 1);
LOKI_RECEIVER
`);
  } else packageInputs(root);
  writeFileSync(join(root, "tests/calc.test.ts"), `${linked ? "import { test, expect } from 'bun:test';\n" : ""}import { selectAmount, mayShip } from '../customer/order-policy.mjs';
test('order policy', () => expect([selectAmount({ expected: 100, quoted: 97 }), mayShip('cancelled'), mayShip('ready')]).toEqual([100, false, true]));\n`);
  const commit = (l, r, msg) => {
    writeFileSync(join(root, source), program(l, r));
    git("add", "--", ...files); git("commit", "-qm", msg); return git("rev-parse", "HEAD");
  };
  const baseline = commit(0, 0, "base");
  const execution = scope ? await (await import("./enterprise-program.ts")).runEnterpriseProgram({
    checkout: root, baseline, admission: scope.admission, workerClaimSha256: scope.workerClaimHash, workRoot,
  }) : null;
  if (linked) {
    assert.ok(scope && execution, "linked merge requires the admitted managed run");
    assert.equal(execution.signer_sha256, process.env.LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256);
    await readProgramExecution(execution, scope.admission, scope.workerClaimHash, workRoot, baseline, root,
      revision => git("show", `${revision}:${source}`));
    assert.equal(git("rev-parse", `${execution.head}^{tree}`), execution.tree);
    assert.equal(git("merge-base", baseline, execution.head), baseline);
    assert.equal(git("diff", "--name-only", baseline, execution.head), source);
    assert.equal(git("show", `${execution.head}:${source}`), program(1, 0).trim());
  }
  const one = execution ? execution.head : commit(1, 0, "member one");
  git("checkout", "--detach", baseline);
  const two = commit(0, 1, "member two");
  const replacement = commit(0, "1 - left", "member two compatible");
  git("checkout", "--detach", baseline);
  git("merge", "--no-ff", "--no-edit", one);
  const firstMerge = git("rev-parse", "HEAD");
  git("merge", "--no-ff", "--no-edit", two);
  const holdHead = git("rev-parse", "HEAD");
  git("checkout", "--detach", firstMerge);
  git("merge", "--no-ff", "--no-edit", replacement);
  const acceptHead = git("rev-parse", "HEAD");
  assert.notEqual(holdHead, acceptHead);
  const trees = new Map();
  for (const sha of [baseline, one, two, replacement, holdHead, acceptHead]) {
    const dir = join(root, "snapshots", sha);
    for (const file of files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), gitIn(root, ["show", `${sha}:${file}`]));
    }
    if (linked) packageInputs(dir);
    trees.set(sha, dir);
  }
  let groupHead = holdHead, second = two;
  let missingReport: MissingReport | undefined;
  const reportOmissions: GroupStage["report_omissions"] = [];
  const examined = [];
  const isolated = { ...env, GITHUB_REPOSITORY: namespace, GITHUB_SERVER_URL: `https://${host}`, LOKI_VPR_QUEUE_HOST: host };
  const pins = (number) => number === 1 ? one : second;
  const prMeta = ({ number }) => ({ headSha: pins(number), baseSha: baseline, targetSha: baseline, cloneUrl: "fixture",
    issueRefs: [namespace + "#8"], change: { logins: [`member-${number}`], firstCommitAt: "2026-01-02T00:00:00Z" } });
  const fixture = { ...simulation, env: isolated, prMeta,
    out(s) { examined.push(s.trim()); },
    issue: () => ({ ...simulation.issue(), repo: namespace }),
    pinnedCurrent: ({ number }) => ({ repo: namespace, number, state: "open", merged: false, head: pins(number), target: baseline, branch: "main", defaultBranch: "main" }),
    checkout: (_, meta) => ({ baseDir: trees.get(baseline), headDir: trees.get(meta.headSha), changed: [source], merge: { state: "same" } }),
    sandbox: (dir, cmd) => {
      const answer = execFileSync(process.execPath, ["--no-install", "--no-env-file", "-e",
        `const p = await import(${JSON.stringify(join(dir, source))}); console.log(JSON.stringify([
          p.selectAmount({ expected: 100, quoted: 97 }), p.mayShip("cancelled"), p.mayShip("ready")
        ]));`], { encoding: "utf8" }).trim();
      const packageStandIn = cmd.startsWith("npm test"); // Only the scoped issue check establishes the synthetic policy assertions.
      const pass = packageStandIn || answer === "[100,false,true]";
      const omitted = missingReport && !packageStandIn && dir === trees.get(missingReport === "base" ? baseline : acceptHead);
      if (omitted && missingReport) {
        reportOmissions.push({ side: missingReport, revision: missingReport === "base" ? baseline : acceptHead, exit_code: pass ? 0 : 1 });
        return { status: "COMPLETED", exit_code: pass ? 0 : 1, detail: "fixture", output: "" };
      }
      const failure = pass ? "" : `<failure message="order policy returned ${answer}">expected [100,false,true]</failure>`;
      return { status: "COMPLETED", exit_code: pass ? 0 : 1, detail: "fixture", output: "",
        report: `<testsuites tests="1" failures="${Number(!pass)}"><testsuite name="calc"><testcase classname="tests/calc.test.ts" name="count">${failure}</testcase></testsuite></testsuites>` };
    },
  };
  const api = path => {
    if (path.includes("/git/ref/")) return { sha: path.endsWith("/heads/main") ? baseline : groupHead };
    if (path.includes("/git/commits/")) return git("show", "-s", "--format=%P", path.split("/").at(-1)).split(" ");
    const sha = /\/commits\/([a-f0-9]+)\/pulls/.exec(path)?.[1];
    return sha === one || sha === second ? [{ number: sha === one ? 1 : 2, state: "open", head: sha, base: "main" }] : [];
  };
  const standalone = async (number, name) => {
    const result = await vp.judgePr({ host, repo: namespace, number }, { ...fixture, packageSuites: vp.defaultPackageSuites,
      current: () => ({ head: pins(number), target: baseline }) }, join(root, name));
    assert.equal(result.verdict, "VERIFIED", JSON.stringify(result.reasons));
    assert.equal(result.head, pins(number));
    assert.equal(result.base, baseline);
    const decision = vp.prDecision(result);
    assert.equal(decision.basis, "independent_check");
    assert.equal(decision.merge_authorized, false);
    return { number, head: result.head, verdict: result.verdict, decision };
  };
  const originals = [await standalone(1, "member-one"), await standalone(2, "member-two")];
  const group = async (revision: string, secondHead: string, omit?: MissingReport): Promise<GroupStage> => {
    groupHead = revision; second = secondHead;
    isolated.GITHUB_SHA = revision;
    writeFileSync(isolated.GITHUB_EVENT_PATH, JSON.stringify({ action: "checks_requested", repository: { full_name: namespace, default_branch: "main" },
      merge_group: { head_sha: revision, head_ref, base_sha: baseline, base_ref: "refs/heads/main" } }));
    examined.length = 0;
    reportOmissions.length = 0;
    const receipts: VerifiedGroupReceipt[] = [], reports: GroupReport[] = [];
    missingReport = omit;
    let exit: number;
    try {
      exit = await vp.verifyGroup(host, fixture, api, undefined, receipt => receipts.push(receipt), (number, record, status) => {
        assert.ok(Buffer.byteLength(record) <= 12 * 1024);
        reports.push({ number, member_head: pins(number), sha256: digest(record), status, record });
      });
    } finally { missingReport = undefined; }
    assert.deepEqual(JSON.parse(examined[0]), { repo: namespace, head: revision, base: baseline, members: [[1, one], [2, secondHead]] });
    return { head: revision, members: [{ number: 1, head: one }, { number: 2, head: secondHead }], exit, decisions: examined.slice(1),
      evidence: receipts[0] ?? null, reports, receipt_count: receipts.length, report_omissions: [...reportOmissions] };
  };
  const held = await group(holdHead, two);
  assert.equal(held.exit, 1);
  assert.equal(held.evidence, null);
  assert.deepEqual(held.decisions, [`#1 on ${holdHead}: NOT PROVEN`]);
  second = replacement;
  const revised = await standalone(2, "member-two-revised");
  const rebuiltGroup = await group(acceptHead, replacement);
  assert.equal(rebuiltGroup.exit, 0);
  const evidence = rebuiltGroup.evidence as import("../../../loki-ts/src/commands/verify_pr.ts").VerifiedGroupReceipt | null;
  assert.ok(evidence);
  assert.deepEqual([evidence.host, evidence.repo, evidence.base, evidence.head], [host, namespace, baseline, acceptHead]);
  assert.deepEqual(evidence.members.map(({ number, head }) => [number, head]), [[1, one], [2, replacement]]);
  assert.ok(evidence.members.every(({ evidence_sha256 }) => hex(evidence_sha256, 64)));
  assert.deepEqual(rebuiltGroup.decisions, [`#1 on ${acceptHead}: VERIFIED`, `#2 on ${acceptHead}: VERIFIED`]);
  const missing_reports = { base: await group(acceptHead, replacement, "base"), rebuilt: await group(acceptHead, replacement, "rebuilt") };
  await checkGroupReports(host, namespace, baseline, held, rebuiltGroup, missing_reports);
  const pair = scope && execution ? pairedProof(workRoot, scope.admission, acceptHead, digest(JSON.stringify(execution))) : null;
  if (pair) {
    const contract = receiverBytes(join(workRoot, receiverDir), pair.receiver).contract;
    assert.equal(await receiverAccepts(gitIn(root, ["show", `${holdHead}:${source}`]), contract), false);
    assert.equal(await receiverAccepts(gitIn(root, ["show", `${acceptHead}:${source}`]), contract), true);
    const swapped = [...pair.ordered_heads].reverse();
    assert.notEqual(digest(JSON.stringify(["loki.enterprise-pair/1", scope!.admission.request_sha256,
      scope!.admission.expectation_sha256, digest(JSON.stringify(execution)), swapped,
      pair.receiver.receiver_sha256, pair.receiver.archive_sha256])), pair.paired_sha256);
  }
  const proof = { schema: "loki.enterprise-group/1", host, repo: namespace, base: baseline,
    source: "local_git_and_synthetic_sandbox", standalone: [...originals, revised], held, rebuilt: rebuiltGroup, missing_reports, ...pair };
  const proofBytes = JSON.stringify(proof) + "\n";
  assert.ok(Buffer.byteLength(proofBytes) <= 128 * 1024);
  if (groupReport) {
    writeFileSync(groupReport, proofBytes, { flag: "wx", mode: 0o600 });
    console.log("ENTERPRISE_GROUP_REPORT " + JSON.stringify({ scope: proof.source, sha256: digest(proofBytes) }));
  }
  if (linked) {
    assert.ok(execution && scope && pair);
    const { admission, admissionBytes, workerClaimHash } = scope;
    const program_sha256 = digest(JSON.stringify(execution));
    const { assertEnterpriseStart, assertLocalStart } = await import("./enterprise-program.ts");
    assertEnterpriseStart(workRoot, admission, workerClaimHash, root);
    writeFileSync(pair.receiver.archive, receiverBytes(join(workRoot, receiverDir), pair.receiver).archive, { flag: "wx", mode: 0o600 });
    writeFileSync(join(workRoot, "admission.json"), admissionBytes, { flag: "wx", mode: 0o600 });
    const forgeDir = join(workRoot, "forge"), forge = standInForge(forgeDir);
    forge.write(forge.read());
    const bareGit = (...args: string[]) => gitRead(forgeDir, "--git-dir", forge.bare, ...args);
    const journal = join(workRoot, "journal"); mkdirSync(journal, { mode: 0o700 });
    const request: QueueRequest = { repo: namespace, change: admission.change, base: "rehearsal/main", head: acceptHead, request: randomUUID() };
    const dispatches = join(workRoot, "enqueue.log");
    const statePath = join(workRoot, "queue-state.json");
    const members = [one, replacement], group_receipt_sha256 = digest(proofBytes);
    writeFileSync(join(workRoot, "group-proof.json"), proofBytes, { flag: "wx" });
    git("push", "--quiet", forge.bare, `${baseline}:${mainRef}`, `${acceptHead}:${refs}/combined`,
      `${one}:${refs}/member-1`, `${replacement}:${refs}/member-2`, `${holdHead}:${refs}/held`,
      `${execution.integrated_head}:${refs}/program`);
    const blob = (value: unknown) => gitIn(forgeDir, ["--git-dir", forge.bare, "hash-object", "-t", "blob", "-w", "--stdin"],
      Buffer.from(JSON.stringify(value) + "\n")).toString("utf8").trim();
    const proofObject = gitIn(forgeDir, ["--git-dir", forge.bare, "hash-object", "-t", "blob", "-w", "--stdin"],
      Buffer.from(proofBytes)).toString("utf8").trim();
    bareGit("update-ref", `${refs}/proof`, proofObject);
    const entry = blob({ request, base: baseline, group: acceptHead, members, group_receipt_sha256, paired_sha256: pair.paired_sha256 });
    // Separate local approval after the affirmative combined proof. The
    // installation receipt authorizes scope only.
    const approvalBody = { id: randomUUID(), actor: "fixture-merge-owner", action: "advance_verified_local_group",
      approved_at: new Date().toISOString(), host, repo: namespace, base: baseline, head: acceptHead,
      members, entry, group_receipt_sha256, program_sha256, request_sha256: admission.request_sha256, admission_sha256: digest(admissionBytes),
      worker_claim_sha256: workerClaimHash, ...pair };
    assert.notEqual(approvalBody.actor, admission.approval.actor);
    assert.notEqual(approvalBody.actor, admission.actor);
    assertLocalStart(execution.local_start, execution.timing, admission, workerClaimHash, root, approvalBody.approved_at);
    const approval = blob(approvalBody);
    bareGit("update-ref", `${refs}/approval`, approval);
    const pins = { base: baseline, head: acceptHead, members, entry, approval, proof: proofObject };
    const record = { queue_request: null } as Parameters<typeof submitQueueRequest>[1];
    const submitted = await submitQueueRequest(journal, record, request,
      () => bareGit("rev-parse", mainRef) === baseline && bareGit("rev-parse", `${refs}/approval`) === approval,
      () => {}, async () => {
        bareGit("update-ref", `${refs}/entry`, entry, "0".repeat(40));
        appendFileSync(dispatches, "accepted\n");
        throw new Error("The host accepted the entry but the reply was lost");
      });
    assert.equal(submitted, null);
    assert.equal(queueJournal(journal, request)?.entry, undefined);
    writeFileSync(statePath, JSON.stringify({ journal, dispatches, request, pins,
      admission_sha256: digest(admissionBytes), program_sha256, plan_record_sha256: execution.plan_record_sha256 }), { flag: "wx" });

    const resume = (at: string, mode: "observe" | "merge" | "recover") => execFileSync(process.execPath,
      ["--no-install", "--no-env-file", fileURLToPath(import.meta.url), "--resume", statePath, at, mode],
      { encoding: "utf8" }).trim();
    const restart_observations = [resume(forgeDir, "observe"), resume(forgeDir, "observe")];
    assert.deepEqual(restart_observations, ["pending_final", "pending_final"]);
    assert.equal(bareGit("rev-parse", mainRef), baseline);
    const denied: Record<string, string> = {};
    for (const [name, command] of [
      ["stale_combined_head", ["update-ref", `${refs}/combined`, holdHead]],
      ["replaced_queue_entry", ["update-ref", `${refs}/entry`, blob({ request: "replacement" })]],
      ["withdrawn_local_approval", ["update-ref", "-d", `${refs}/approval`]],
      ["replaced_group_member", ["update-ref", `${refs}/member-2`, two]],
    ] as const) {
      const fork = join(workRoot, name); cpSync(forgeDir, fork, { recursive: true });
      gitRead(fork, "--git-dir", join(fork, "remote.git"), ...command);
      denied[name] = resume(fork, "merge");
      assert.equal(denied[name], "held");
      assert.equal(gitRead(fork, "--git-dir", join(fork, "remote.git"), "rev-parse", mainRef), baseline);
    }
    const mergeResult = resume(forgeDir, "merge");
    assert.equal(queueJournal(journal, request)?.final, undefined);
    const merge_observations = [mergeResult, resume(forgeDir, "recover")];
    assert.deepEqual(merge_observations, ["merged", "observed"]);
    const final = bareGit("rev-parse", mainRef);
    assert.equal(final, acceptHead);
    assert.equal(bareGit("rev-parse", `${refs}/merged`), final);
    const enqueues = readFileSync(dispatches, "utf8").trim().split("\n");
    assert.deepEqual(enqueues, ["accepted"]);
    assert.equal(queueJournal(journal, request)?.final, final);
    const artifact = (name: string, revision: string) => {
      const archive = join(workRoot, name + ".tar"), policy_path = join(workRoot, name + ".mjs");
      gitIn(forgeDir, ["--git-dir", forge.bare, "archive", "--format=tar", `--output=${archive}`, revision]);
      const policy = gitIn(forgeDir, ["--git-dir", forge.bare, "show", `${revision}:${source}`]);
      writeFileSync(policy_path, policy, { flag: "wx" });
      return { commit: revision, tree: bareGit("rev-parse", `${revision}^{tree}`), archive,
        archive_sha256: digest(readFileSync(archive)), policy_entry: source, policy_path, policy_sha256: digest(policy) };
    };
    const mergedArtifact = artifact("merged-order-policy", final);
    const queueSigner = loadSigningKey(false);
    assert.ok(queueSigner);
    const queuePublic = createPublicKey(queueSigner).export({ type: "spki", format: "pem" });
    writeFileSync(join(journal, "queue.pub"), queuePublic, { flag: "wx", mode: 0o600 });
    const report = { schema: "loki.enterprise-merge/1", scope: "private_local_git_rehearsal", host, repo: namespace,
      queue_signer_sha256: digest(queuePublic), queue_journal_sha256: digest(readFileSync(join(journal, "ship.jsonl"))),
      change: admission.change, trace_id: admission.trace_id, inventory_sha256: admission.inventory_sha256,
      request_sha256: admission.request_sha256, metric_sha256: admission.metric_sha256,
      goal_sha256: admission.expectation.goal_sha256, expectation_sha256: admission.expectation_sha256,
      admission_sha256: digest(admissionBytes), group_receipt_sha256, group_receipt: join(workRoot, "group-proof.json"),
      base: baseline, combined_head: acceptHead, merged_ref: mainRef, merge_commit: final, merge_tree: mergedArtifact.tree,
      members, queue_request: request.request, queue_entry: entry, intake_queue_item: admission.queue_item_id, proof_object: proofObject, approval: { ...approvalBody, object: approval },
      restart_observations, merge_observations, denied, enqueue_count: enqueues.length, merge_count: merge_observations.filter((state) => state === "merged").length,
      worker_claim_sha256: workerClaimHash, program: execution, program_sha256, artifact: mergedArtifact, baseline_artifact: artifact("baseline-order-policy", baseline), ...pair };
    const reportBytes = JSON.stringify(report) + "\n";
    writeFileSync(join(workRoot, "merge-report.json"), reportBytes, { flag: "wx", mode: 0o600 });
    const readback = execFileSync(process.execPath,
      ["--no-install", "--no-env-file", fileURLToPath(import.meta.url), "--readback", workRoot],
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 1024 }).trim();
    assert.match(readback, /^ENTERPRISE_MERGE_READBACK \{[^\n]+\}$/);
    console.log(readback);
    writeFileSync(process.env.LOKI_ENTERPRISE_MERGE_REPORT!, reportBytes, { flag: "wx", mode: 0o600 });
    console.log("ENTERPRISE_MERGE " + JSON.stringify(report));
  }
}
