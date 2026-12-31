import "./home-guard.ts";
// No fixture owns a runnable cancellation race across three service histories and two wire formats.
// From a source checkout with Bun, Git and the local dependencies, run: bash tests/min/workspace.sh --cancellation
// The script freezes local and joint checks on the base commits, then runs real code in disposable repositories.
// Default SQLite queue, or --broker for isolated Redis Streams. Both use separate SQLite order and billing files. No external services.
// --containers instead rehearses checkout, billing and shipping on Postgres and Redis containers of its own.
// The real program seal binds measured local test records, not receipts for model runs. All files and the signing key are temporary.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { checkEnv, runWorkspaceCheck, verifyWorkspace, workspacePolicyHold, type RunCheck } from "../../../loki-ts/src/plan/integrate.ts";
import { workspaceOf } from "../../../loki-ts/src/plan/orders.ts";
import { loadSigningKey, signDeployRecord, signedRecordProblem, signReceipt } from "../../../loki-ts/src/util/receipt_signer.ts";
import { compositeHash, sealProgramComposite, workspaceHold, type ProgramStep, type WorkspaceEvidence } from "../../../loki-ts/src/util/composite_seal.ts";
import { proofBlock, label, type Candidate } from "../../../loki-ts/src/util/label_gate.ts";
import { verifyReceipt } from "../../../loki-ts/src/engine10/verify_cmd.ts";

const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const required = (name: string): string => {
  const value = process.env[`LOKI_ENTERPRISE_${name}`];
  assert(value, `LOKI_ENTERPRISE_${name} required`);
  return value;
};
const exactText = (path: string): string => {
  assert.equal(realpathSync(path), path, "evidence path must name a real file");
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.nlink === 1 && stat.size <= 2_000_000, "unexpected evidence file");
  return readFileSync(path, "utf8");
};

type ServedArtifact = { commit: string; tree: string; archive_sha256: string; policy_sha256: string; policy_entry: string };
type ServedReceiver = { host: string; org: string; project: string; repo: string; installation_id: number; repository_id: number;
  base_ref: string; head: string; tree: string; receiver_sha256: string; archive: string; archive_sha256: string;
  contract_entry: string; contract_sha256: string };
type ReceiverPin = { receiver_sha256: string; receiver_contract_sha256: string; paired_sha256: string };
type ServingReady = { schema: string; scope: string; origin: string; host: string; org: string; repo: string; change: string;
  installation_id: number; repository_id: number; item_id: string; invocation_id: string; trace_id: string;
  request_sha256: string; expectation_sha256: string; merge_sha256: string; worker_sha256: string;
  active: ServedArtifact; baseline: ServedArtifact; receiver: ServedReceiver;
  ordered_heads: { repo: string; head: string }[]; paired_sha256: string };
const receiverPin = (ready: ServingReady): ReceiverPin => ({ receiver_sha256: ready.receiver.receiver_sha256,
  receiver_contract_sha256: ready.receiver.contract_sha256, paired_sha256: ready.paired_sha256 });
function receiverContract(bytes: Buffer) {
  const contract = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(contract, { schema: "loki.enterprise-receiver-contract/1", repository: "enterprise-01/repo-002",
    expected_amount: 100, quoted_amount: 97, cancelled_may_ship: false, ready_may_ship: true });
  return contract;
}
// Retain only the ability to re-read the offline installation. An old
// signature cannot stand in for the approval history at the time of repair.
async function servingAuthority(servingPath: string, serving: ServingReady, mergeText: string,
    admission: Record<string, unknown>) {
  const merge = JSON.parse(mergeText);
  const workerPath = join(dirname(dirname(servingPath)), "worker.json");
  const workerText = exactText(workerPath), worker = JSON.parse(workerText);
  const workerPem = exactText(workerPath + ".pub.pem");
  assert.equal(digest(workerPem), required("WORKER_TRUST_SHA256"));
  assert.equal(signedRecordProblem(worker, "serving worker", createPublicKey(workerPem)), null);
  assert.deepEqual([worker.schema, worker.scope, worker.state, worker.dispatches, worker.item_id, worker.trace_id, worker.invocation_id,
    worker.merge_sha256, worker.artifact_sha256, worker.merge_commit],
    ["loki.enterprise-worker/1", "offline_local_worker", "done", 1, admission.queue_item_id, admission.trace_id, admission.invocation_id,
      digest(mergeText), merge.artifact.archive_sha256, merge.merge_commit]);
  assert.deepEqual([serving.schema, serving.scope, serving.item_id, serving.merge_sha256, serving.worker_sha256],
    ["loki.enterprise-serving/1", "offline_simulation", admission.queue_item_id, digest(mergeText), digest(workerText)]);
  for (const field of ["host", "org", "repo", "change", "installation_id", "repository_id", "invocation_id", "trace_id", "request_sha256", "expectation_sha256"] as const)
    assert.equal(serving[field], admission[field], field);
  for (const [served, artifact] of [[serving.baseline, merge.baseline_artifact], [serving.active, merge.artifact]] as const)
    for (const field of ["commit", "tree", "archive_sha256", "policy_sha256", "policy_entry"] as const)
      assert.equal(served[field], artifact[field], field);
  const { archive, archive_sha256, contract_entry, contract_sha256, ...receiver } = serving.receiver;
  assert.deepEqual(receiver, admission.receiver);
  assert.equal(receiver.receiver_sha256, admission.receiver_sha256);
  assert.equal(receiver.receiver_sha256, worker.receiver_sha256);
  assert.notEqual(receiver.repo, admission.repo);
  assert.notEqual(receiver.repository_id, admission.repository_id);
  assert.deepEqual([receiver.host, receiver.org, receiver.project, receiver.installation_id, receiver.base_ref],
    [admission.host, admission.org, admission.project, admission.installation_id, "refs/heads/main"]);
  assert.equal(receiver.receiver_sha256, digest(JSON.stringify(["loki.goal.receiver/1", receiver.host, receiver.repo,
    receiver.base_ref, receiver.head])));
  assert.deepEqual(serving.ordered_heads, [{ repo: admission.repo, head: merge.merge_commit }, { repo: receiver.repo, head: receiver.head }]);
  assert.deepEqual([serving.receiver, serving.ordered_heads, serving.paired_sha256], [merge.receiver, merge.ordered_heads, merge.paired_sha256]);
  assert.equal(serving.paired_sha256, digest(JSON.stringify(["loki.enterprise-pair/1", admission.request_sha256,
    admission.expectation_sha256, merge.program_sha256, serving.ordered_heads, receiver.receiver_sha256, archive_sha256])));
  assert.equal(archive, join(dirname(workerPath), "merge-work", "receiver-contract.tar"));
  assert.equal(contract_entry, "receiver-contract.json");
  const archiveMeta = lstatSync(archive);
  assert(archiveMeta.isFile() && archiveMeta.nlink === 1 && archiveMeta.size > 0 && archiveMeta.size <= 512 * 1024 && realpathSync(archive) === archive);
  const archiveBytes = readFileSync(archive);
  assert.equal(createHash("sha256").update(archiveBytes).digest("hex"), archive_sha256);
  const extracted = Bun.spawnSync(["tar", "-xOf", "-", contract_entry], { stdin: archiveBytes, timeout: 5000 });
  assert.equal(extracted.exitCode, 0, extracted.stderr.toString());
  receiverContract(extracted.stdout);
  assert.equal(digest(extracted.stdout.toString()), contract_sha256);
  const stagedReceiver = join(dirname(servingPath), contract_entry);
  assert.equal(digest(exactText(stagedReceiver)), contract_sha256);
  const completion = worker.completion_proof;
  assert.equal(signedRecordProblem(completion, "order completion", createPublicKey(workerPem)), null);
  assert.deepEqual([completion.schema, completion.scope, completion.lease_epoch, completion.program_sha256, worker.program_sha256],
    ["loki.linked-worker/1", "offline_simulation", 1, merge.program_sha256, digest(JSON.stringify(merge.program))]);
  for (const name of ["item_id", "org", "repo", "trace_id", "invocation_id"]) assert.equal(completion[name], worker[name]);
  assert.match(String(worker.output_sha256), /^(?!0+$)[a-f0-9]{64}$/);
  const expectedResult = digest(JSON.stringify({ merge_sha256: worker.merge_sha256, artifact_sha256: worker.artifact_sha256,
    merge_commit: worker.merge_commit, claim_sha256: worker.claim_sha256, receiver_sha256: receiver.receiver_sha256,
    output_sha256: worker.output_sha256 }));
  assert.equal(completion.result_sha256, expectedResult);
  const { dbOf, openReadOnly } = await import("../../../packages/control-plane/src/db/migrate.ts");
  const { offlineProgramConsent } = await import("../../../packages/control-plane/src/server/routes/improve.ts");
  const store = join(dirname(workerPath), "tenancy-install/linked-installation/control.db");
  return () => {
    try {
      const currentArchive = lstatSync(archive);
      if (realpathSync(store) !== store || !lstatSync(store).isFile() || digest(exactText(workerPath)) !== serving.worker_sha256 ||
          digest(exactText(stagedReceiver)) !== contract_sha256 || realpathSync(archive) !== archive ||
          !currentArchive.isFile() || currentArchive.nlink !== 1 || !archiveBytes.equals(readFileSync(archive))) return false;
      const sql = openReadOnly(store);
      try {
        return sql.transaction(() => {
          const row = sql.query("select result from queue_items where id=? and state='done'").get(worker.item_id) as { result: string } | null;
          return !!row?.result && digest(row.result) === expectedResult &&
            offlineProgramConsent(dbOf(sql), worker.item_id, worker.invocation_id, worker.program_sha256).consent_sha256 === completion.consent_sha256;
        })();
      } finally { sql.close(); }
    } catch { return false; }
  };
}

async function servingRead(ready: ServingReady) {
  assert.match(ready.origin, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/);
  const get = async (path: string) => {
    const response = await fetch(ready.origin + path, { redirect: "error", signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200, "staged policy service read failed");
    return response;
  };
  assert.deepEqual(await (await get("/health")).json(), ready, "running service must retain the pinned release identity");
  const policy = async (slot: "baseline" | "active") => {
    const bytes = Buffer.from(await (await get("/policy/" + slot)).arrayBuffer());
    assert(bytes.length > 0 && bytes.length <= 16 * 1024);
    assert.equal(digest(bytes), ready[slot].policy_sha256, "live policy bytes differ from the pinned artifact");
    return bytes.toString("base64");
  };
  const [baseline, active, bytes] = await Promise.all([policy("baseline"), policy("active"),
    (await get("/policy/receiver")).arrayBuffer()]);
  const receiverBytes = Buffer.from(bytes);
  assert(receiverBytes.length > 0 && receiverBytes.length <= 4096);
  assert.equal(digest(receiverBytes.toString()), ready.receiver.contract_sha256);
  return { baseline, active, receiver: receiverContract(receiverBytes) };
}

type ObserverBoundary = import("../../../loki-ts/src/ship/business_outcome.ts").OutcomeBoundary;
type SignedWindow = import("../../../loki-ts/src/ship/business_outcome.ts").OutcomeReport;
type ReaderInstallation = ReceiverPin & { move: string; repository: string; workspace: Record<string, string>;
  request_sha256: string; deployment_policy_sha256: string; release_sha256: string; prior_charge_sha256: string;
  admission_sha256: string; merge_sha256: string; serving_sha256: string; observer: string; authorization: string };
type ReaderConfig = { orderRef: string; approvedAt: string; installation: ReaderInstallation;
  serving: ServingReady;
  expectation: ObserverBoundary["expectation"];
  site: Omit<ObserverBoundary, "boundary_sha256" | "expectation" | "deployed_at" | "installation_sha256"> };
type OutcomeSample = import("../../../loki-ts/src/ship/business_outcome.ts").OutcomeSample;
type ServiceObservation = {
  payment: { expected: number; paid: number; commits: number; repairs: number };
  orders: { id: string; status: string; actor: string | null; shipments: number; refunds: number }[];
};
type PendingRefusal = { stream_id: string; order_id: "A"; order_ref: string; policy_sha256: string; attempt: 1;
  status: "cancelled"; decision: "refused"; reason: "cancelled"; shipments: 0; refunds: 1 };
type PendingCancellation = { stream_id: string; consumer: "worker-0"; attempts: 1 };
const streamId = (value: unknown): value is string => typeof value === "string" && /^\d+-\d+$/.test(value);
type ServiceWindow = { observation: ReceiverPin & {
  schema: "loki.offline-order-window/1"; boundary_sha256: string; order_ref: string;
  generation: number; window_sha256: string; samples: number;
  sampled_at: string[]; closing_sample_at: string;
  pending_refusal: PendingRefusal; pending_cancellation: PendingCancellation | null;
  payment_store_sha256?: string;
  healthy_reads: { payment: number; orders: number; billing: number; broker: number; serving: number };
  counts: ServiceObservation; closing_counts: ServiceObservation;
}; signature: string };
type ReaderResult = { installation: ReaderInstallation & { installed_at: string; observer_source_sha256: string };
  boundary: ObserverBoundary; windows: SignedWindow[]; service_windows: ServiceWindow[] };
type RecoveryCredit = {
  hold: string; miss: string; repair: string; effect: string; action_sha256: string;
  authority_id: string; actor: string; authority_at: string; project: string; move: string;
  release_sha256: string; order_ref: string; boundary_sha256: string; installation_sha256: string; evidence_sha256: string;
};
type NegativeGate = { admitted: OutcomeSample; promotion: string; recovery: string; service_sha256: string;
  apply(trace: string): RecoveryCredit; close(): void; result?: RecoveryCredit };
const adjustmentDigest = (order: string, prior: ServiceObservation["payment"]) =>
  digest(JSON.stringify(["loki.amount-correction/1", order, prior.paid, prior.expected, prior.commits, prior.repairs]));
type ReaderWindow = Pick<ReaderResult, "installation" | "boundary"> & { signed: SignedWindow; services: ServiceWindow };

function verifyServiceWindow(evidence: ServiceWindow, window: SignedWindow, windowSha: string, pin: string, orderRef: string, paired: ReceiverPin) {
  const { observation: o, signature } = evidence;
  assert.equal(o.schema, "loki.offline-order-window/1");
  assert.deepEqual([o.boundary_sha256, o.order_ref, o.generation, o.window_sha256, o.samples],
    [window.boundary_sha256, orderRef, window.generation, windowSha, window.samples]);
  const canonical = (value: string) => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  assert(Array.isArray(o.sampled_at) && o.sampled_at.length === o.samples && o.samples >= 2 &&
    o.sampled_at.every((at, index) => canonical(at) && window.started_at <= at && at < window.ended_at &&
      (index === 0 || o.sampled_at[index - 1]! < at)) && canonical(o.closing_sample_at) &&
    window.ended_at <= o.closing_sample_at && o.closing_sample_at <= window.observed_at,
    "signed service reads must belong to the original measurement window");
  assert(window.generation === 2 ? /^[a-f0-9]{64}$/.test(o.payment_store_sha256 ?? "") : o.payment_store_sha256 === undefined);
  assert.deepEqual(o.healthy_reads, { payment: o.samples, orders: o.samples, billing: o.samples, broker: o.samples, serving: o.samples });
  assert.deepEqual(o.closing_counts, o.counts, "the closing read must confirm the same order and payment state");
  const refusal = o.pending_refusal;
  assert(refusal && streamId(refusal.stream_id) && /^[a-f0-9]{64}$/.test(refusal.policy_sha256));
  assert.deepEqual(refusal, { stream_id: refusal.stream_id, order_id: "A", order_ref: orderRef, policy_sha256: refusal.policy_sha256,
    attempt: 1, status: "cancelled", decision: "refused", reason: "cancelled", shipments: 0, refunds: 1 });
  if (window.generation === 1) {
    const cancellation = o.pending_cancellation;
    assert(cancellation && streamId(cancellation.stream_id) && cancellation.stream_id !== refusal.stream_id);
    assert.deepEqual(cancellation, { stream_id: cancellation.stream_id, consumer: "worker-0", attempts: 1 });
  } else assert.equal(o.pending_cancellation, null);
  assert.deepEqual([o.receiver_sha256, o.receiver_contract_sha256, o.paired_sha256],
    [paired.receiver_sha256, paired.receiver_contract_sha256, paired.paired_sha256]);
  assert(/^[a-f0-9]{128}$/.test(signature));
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pin, "hex").toString("base64url") }, format: "jwk" });
  assert(verify(null, Buffer.from(JSON.stringify(o)), key, Buffer.from(signature, "hex")), "service evidence must be signed by the pinned observer");
  const { payment, orders } = o.counts;
  assert([payment.expected, payment.paid, payment.commits, payment.repairs].every(Number.isSafeInteger));
  assert.equal(payment.commits, 1);
  assert.equal(payment.paid === payment.expected, window.generation === 2);
  assert.equal(Number(payment.paid !== payment.expected || payment.commits !== 1), window.value);
  assert.deepEqual(orders.map(row => [row.id, row.status, row.actor, row.shipments, row.refunds]), [
    ["A", "cancelled", "Lee", 0, 1],
    window.generation === 1 ? ["B", "ready", null, 0, 0] : ["B", "shipped", null, 1, 0],
  ]);
  assert.equal(payment.repairs, window.generation - 1);
  return o;
}

const windowFacts = ({ started_at, ended_at, observed_at, samples, value }: SignedWindow) =>
  ({ started_at, ended_at, observed_at, samples, value });

function readPaymentStore(path: string): Buffer {
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 &&
    stat.size > 0 && stat.size <= 1024 * 1024 && realpathSync(path) === path);
  assert(!["-wal", "-journal", "-shm"].some(suffix => existsSync(path + suffix)));
  const bytes = readFileSync(path), after = lstatSync(path);
  assert.deepEqual([after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs],
    [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  assert.equal(bytes.length, stat.size);
  return bytes;
}

async function observeLinkedPayments(trace: string, config: ReaderConfig): Promise<ReaderResult> {
  const { Database } = await import("bun:sqlite");
  const { outcomeBoundary, outcomeMessage } = await import("../../../loki-ts/src/ship/business_outcome.ts");
  const keyPath = required("OBSERVER_KEY_FILE");
  const stat = lstatSync(keyPath);
  assert(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && realpathSync(keyPath) === keyPath);
  const pem = readFileSync(keyPath);
  let key: ReturnType<typeof createPrivateKey>;
  try { key = createPrivateKey(pem); } finally { pem.fill(0); }
  const point = createPublicKey(key).export({ format: "jwk" }).x;
  assert(key.asymmetricKeyType === "ed25519" && point);
  const observer = Buffer.from(point, "base64url").toString("hex");
  assert.equal(observer, required("OBSERVER_PIN"));
  assert.equal(config.site.observer, observer);
  assert.equal(config.installation.observer, observer);
  // Consume the ephemeral private file before customer code is started. The
  // reader's memory is the only remaining owner of this signing material.
  unlinkSync(keyPath);
  writeFileSync(trace + ".observer-started", "ready", { flag: "wx", mode: 0o600 });
  const ledger = trace + ".payment";
  const deadline = Date.now() + 30_000;
  const wait = async <T,>(read: () => T | null): Promise<T> => {
    while (Date.now() < deadline) {
      const value = read();
      if (value !== null) return value;
      await Bun.sleep(20);
    }
    throw Error("observer did not see the expected payment phase");
  };
  await wait(() => existsSync(trace + ".payment-ready") ? true : null);
  const open = (suffix: string) => {
    const path = trace + suffix, stat = lstatSync(path);
    assert(stat.isFile() && stat.nlink === 1 && realpathSync(path) === path);
    return new Database(path, { readonly: true });
  };
  const db = open(".payment"), ordersDb = open(".orders"), billingDb = open(".billing");
  const socket = join(trace + ".broker", "queue.sock");
  try {
    const installed = () => db.query("select order_ref, deployed_at, activation, release_sha256, serving_sha256 from installation").values();
    const [binding, ...otherBindings] = installed();
    assert(binding && otherBindings.length === 0 && typeof binding[1] === "string");
    const deployedAt = binding[1];
    const expectedBinding = [config.orderRef, deployedAt, config.installation.authorization,
      config.installation.release_sha256, config.installation.serving_sha256];
    assert.deepEqual(binding, expectedBinding);
    assert(new Date(deployedAt).toISOString() === deployedAt &&
      Date.parse(deployedAt) >= Date.parse(config.approvedAt) && Date.parse(deployedAt) <= Date.now());
    const checkInstallation = () => {
      assert.deepEqual(installed(), [expectedBinding]);
      const prior = db.query("select body from prior_charge").values();
      assert.equal(prior.length, 1);
      assert.equal(digest(String(prior[0]![0])), config.installation.prior_charge_sha256);
    };
    checkInstallation();
    const installation = { ...config.installation, installed_at: deployedAt,
      observer_source_sha256: digest(exactText(import.meta.path)) };
    const boundary = outcomeBoundary({ ...config.site, deployed_at: deployedAt,
      installation_sha256: digest(JSON.stringify(installation)) }, config.expectation);
    const read = () => {
      const [row, ...extra] = db.query("select id, expected, paid, commits, repairs from ledger").all() as
        { id: string; expected: number; paid: number; commits: number; repairs: number }[];
      assert(row && extra.length === 0 && row.id === "A");
      assert([row.expected, row.paid, row.commits, row.repairs].every(Number.isSafeInteger));
      return row;
    };
    const health = (store: typeof db) => {
      assert.equal(store.query("pragma quick_check(1)").values().flat().join(" "), "ok");
    };
    const brokerRead = (...args: string[]): unknown => {
      const result = Bun.spawnSync(["redis-cli", "-2", "-s", basename(socket), "--json", ...args], {
        cwd: dirname(socket), env: { PATH: process.env.PATH ?? "" }, timeout: 1000,
      });
      assert.equal(result.exitCode, 0);
      return JSON.parse(result.stdout.toString());
    };
    const brokerEvent = (id: string, event: object) => {
      const rows = brokerRead("XRANGE", "jobs", id, id);
      assert(Array.isArray(rows) && rows.length === 1 && rows[0]?.[0] === id);
      const fields = rows[0][1];
      assert(Array.isArray(fields) && fields.length === 2 && fields[0] === "event" && typeof fields[1] === "string");
      assert.deepEqual(JSON.parse(fields[1]), event);
    };
    const windows: SignedWindow[] = [], service_windows: ServiceWindow[] = [];
    let expected: number | undefined;
    let originalRefusal: PendingRefusal | undefined;
    for (const generation of [1, 2]) {
      if (generation === 2) await wait(() => existsSync(trace + ".repair-ready") ? true : null);
      expected ??= read().expected;
      const sample = async () => {
        await servingRead(config.serving);
        checkInstallation();
        health(db);
        health(ordersDb);
        health(billingDb);
        assert(lstatSync(socket).isSocket());
        const ping = Bun.spawnSync(["redis-cli", "-s", basename(socket), "--raw", "PING"], {
          cwd: dirname(socket), env: { PATH: process.env.PATH ?? "" }, timeout: 1000,
        });
        assert.equal(ping.exitCode, 0);
        assert.equal(ping.stdout.toString().trim(), "PONG");
        const { expected: due, paid, commits, repairs } = read();
        assert.equal(due, expected);
        assert.equal(repairs, generation - 1);
        const orderRows = ordersDb.query("select id,status,actor,ships as shipments from orders order by id").all() as
          Omit<ServiceObservation["orders"][number], "refunds">[];
        const bills = billingDb.query("select id,status,actor,refunds from orders order by id").all() as
          { id: string; status: string; actor: string | null; refunds: number }[];
        assert.deepEqual(orderRows.map(({ id }) => id), ["A", "B"]);
        assert.deepEqual(bills.map(({ id }) => id), ["A", "B"]);
        assert.deepEqual(bills.map(({ id, status, actor }) => [id, status, actor]),
          [["A", "cancelled", "Lee"], ["B", "ready", null]]);
        const orders = orderRows.map((row, i) => {
          const bill = bills[i]!;
          assert.equal(row.id, bill.id);
          return { ...row, refunds: bill.refunds };
        });
        const [pending_refusal, extra] = ordersDb.query(`select seq as stream_id, order_id, order_ref, policy_sha256, attempt,
          status, decision, reason, shipments, refunds from dispatch_refusals limit 2`).all() as PendingRefusal[];
        assert(pending_refusal && !extra && streamId(pending_refusal.stream_id));
        assert.deepEqual(pending_refusal, { stream_id: pending_refusal.stream_id, order_id: "A", order_ref: config.orderRef,
          policy_sha256: config.installation.deployment_policy_sha256, attempt: 1, status: "cancelled", decision: "refused",
          reason: "cancelled", shipments: 0, refunds: 1 });
        assert.deepEqual(ordersDb.query("select seq,id,kind,attempt from deliveries where seq=? order by rowid limit 2").values(pending_refusal.stream_id),
          [[pending_refusal.stream_id, "A", "ready", 1]], "refusal must point to one delivery attempt");
        brokerEvent(pending_refusal.stream_id, { kind: "ready", id: "A", attempt: 1 });
        const pending = brokerRead("XPENDING", "jobs", "delivery", "-", "+", "10");
        let pending_cancellation: PendingCancellation | null = null;
        if (generation === 1) {
          assert(Array.isArray(pending) && pending.length === 1);
          const entry = pending[0];
          assert(Array.isArray(entry) && entry.length === 4 && streamId(entry[0]) && entry[0] !== pending_refusal.stream_id &&
            entry[1] === "worker-0" && entry[3] === 1);
          pending_cancellation = { stream_id: entry[0], consumer: entry[1], attempts: entry[3] };
          assert.deepEqual(ordersDb.query("select seq,id,kind,attempt from deliveries where seq=? order by rowid limit 2").values(entry[0]),
            [[entry[0], "A", "cancelled", 1]]);
          brokerEvent(entry[0], { kind: "cancelled", id: "A", by: orders[0]!.actor });
        } else assert.deepEqual(pending, [], "the restored window requires acknowledged broker work");
        originalRefusal ??= pending_refusal;
        assert.deepEqual(pending_refusal, originalRefusal, "read-only service evidence changed the original refusal");
        return { counts: { payment: { expected: due, paid, commits, repairs }, orders }, pending_refusal, pending_cancellation };
      };
      const start = Date.now(), end = start + boundary.expectation.window_seconds * 1000;
      const stamp = (ms: number) => new Date(ms).toISOString();
      const sampled_at: string[] = [];
      let observationReads: Awaited<ReturnType<typeof sample>> | undefined;
      while (Date.now() < end) {
        const reading = await sample(), completed = Date.now();
        observationReads ??= reading;
        assert.deepEqual(reading, observationReads, "the independent service view changed during observation");
        if (completed >= end) break;
        assert(completed >= start && (sampled_at.length === 0 || sampled_at.at(-1)! < stamp(completed)), "sample clock moved backwards");
        sampled_at.push(stamp(completed));
        await Bun.sleep(Math.min(100, Math.max(0, end - completed)));
      }
      const samples = sampled_at.length;
      assert(observationReads && samples >= Math.max(2, boundary.expectation.observer?.min_samples ?? 0), "insufficient in-window service observations");
      await Bun.sleep(Math.max(0, end - Date.now()));
      assert(Date.now() >= end, "the closing read must start after the window");
      const closing = await sample();
      assert.deepEqual(closing, observationReads, "the independent service view changed before the closing read");
      const { counts, pending_refusal, pending_cancellation } = observationReads;
      const closing_counts = closing.counts;
      const closing_sample_at = stamp(Date.now());
      const paymentStore = generation === 2 ? { payment_store_sha256: digest(readPaymentStore(ledger)) } : {};
      const healthy_reads = { payment: samples, orders: samples, billing: samples, broker: samples, serving: samples };
      const fields = { schema: "loki.outcome-window/1" as const, boundary_sha256: boundary.boundary_sha256,
        generation, started_at: stamp(start), ended_at: stamp(end), observed_at: stamp(Date.now()),
        samples, value: Number(counts.payment.paid !== counts.payment.expected || counts.payment.commits !== 1), complete: true as const };
      const message = outcomeMessage(fields);
      const signed = { ...fields, signature: sign(null, Buffer.from(message), key).toString("hex") };
      const observation = { schema: "loki.offline-order-window/1" as const, boundary_sha256: boundary.boundary_sha256,
        order_ref: config.orderRef, generation, window_sha256: digest(message), samples, sampled_at, closing_sample_at, healthy_reads, counts, closing_counts,
        pending_refusal, pending_cancellation, ...receiverPin(config.serving), ...paymentStore };
      const services = { observation, signature: sign(null, Buffer.from(JSON.stringify(observation)), key).toString("hex") };
      windows.push(signed); service_windows.push(services);
      writeFileSync(trace + ".window-" + generation + ".next", JSON.stringify({ installation, boundary, signed, services }), { flag: "wx", mode: 0o600 });
      renameSync(trace + ".window-" + generation + ".next", trace + ".window-" + generation);
    }
    return { installation, boundary, windows, service_windows };
  } finally { db.close(); ordersDb.close(); billingDb.close(); }
}

if (process.argv[3] === "--observe-linked") {
  const trace = join(realpathSync(dirname(process.argv[2]!)), basename(process.argv[2]!));
  assert.equal(trace, process.argv[2]);
  assert(/^trace-[1-9][0-9]*\.json$/.test(basename(trace)));
  const config = JSON.parse(process.env.OUTCOME_READER_CONFIG ?? "") as ReaderConfig;
  const report = await observeLinkedPayments(trace, config);
  console.log(JSON.stringify(report));
  process.exit(0);
}

function linkedCredit(admission: Record<string, unknown>, merge: Record<string, unknown>, order: { order_ref: string; observed: Record<string, unknown> },
    boundary: { boundary_sha256: string }, rows: readonly { record: string; sha256: string; report: { value: number; started_at: string; ended_at: string } }[],
    orderSha: string, recovery: RecoveryCredit, serviceWindows: readonly ServiceWindow[]) {
  const first = rows[0]!, final = rows[1]!;
  const pending = order.observed.pending_cancellation_dispatch as Record<string, unknown> | undefined;
  const cancellation = order.observed.recovery as { stream_id?: string } | undefined;
  const ordinary = order.observed.ordinary_delivery as { stream_id?: string } | undefined;
  assert(pending && typeof pending.stream_id === "string" && /^\d+-\d+$/.test(pending.stream_id) &&
    pending.stream_id !== cancellation?.stream_id && pending.stream_id !== ordinary?.stream_id &&
    pending.cancellation_stream_id === cancellation?.stream_id && pending.order_ref === order.order_ref &&
    pending.policy_sha256 === (merge.artifact as { policy_sha256?: string })?.policy_sha256,
    "the pending shipment refusal must belong to this order, policy and distinct Redis delivery");
  assert.deepEqual([pending.order_id, pending.status, pending.decision, pending.reason, pending.attempts,
    pending.pending_after_attempt, pending.shipments, pending.refunds, pending.worker_exit],
    ["A", "cancelled", "refused", "cancelled", [1], 1, 0, 1, 0]);
  const { cancellation_stream_id, attempts: _attempts, pending_after_attempt: _pending, worker_exit: _exit, ...refusal } = pending;
  assert.equal(serviceWindows.length, 2);
  for (const [index, window] of serviceWindows.entries()) {
    assert.deepEqual(window.observation.pending_refusal, { ...refusal, attempt: 1 });
    assert.deepEqual(window.observation.pending_cancellation, index === 0 ?
      { stream_id: cancellation_stream_id, consumer: "worker-0", attempts: 1 } : null);
  }
  const broker = { order_sha256: orderSha, recovery: order.observed.recovery, ordinary_delivery: order.observed.ordinary_delivery,
    pending_cancellation_dispatch: pending };
  for (const field of ["queue_item_id", "org", "actor", "host", "installation_id", "repository_id"])
    assert(admission[field] !== undefined && admission[field] !== null, `authorization missing ${field}`);
  const body = {
    schema: "loki.linked-learning/1", scope: "offline_simulation",
    invocation_id: admission.invocation_id, trace_id: admission.trace_id, request_sha256: admission.request_sha256,
    expectation_sha256: admission.expectation_sha256, item_id: admission.queue_item_id,
    org: admission.org, host: admission.host, actor: admission.actor, installation_id: admission.installation_id, repository_id: admission.repository_id, repo: merge.repo,
    measurement_sha256: final.sha256, retained_failure_sha256: first.sha256, broker_sha256: digest(JSON.stringify(broker)),
    metric: "order_errors", before_errors: first.report.value, after_errors: final.report.value,
    window_seconds: (Date.parse(final.report.ended_at) - Date.parse(final.report.started_at)) / 1000,
    recovery,
  };
  const details = {
    change: merge.change, order_ref: order.order_ref, boundary_sha256: boundary.boundary_sha256,
    retained_failure: { record: first.record, sha256: first.sha256 },
    measurement: { record: final.record, sha256: final.sha256 }, broker,
    credit: { issued: true, window: "met", earlier_failure_retained: true },
  };
  return { body: { ...body, evidence_sha256: digest(JSON.stringify({ body, details })) }, details };
}

if (process.argv[3] === "--reopen-linked") {
  const outcomePath = required("OUTCOME_REPORT"), orderPath = required("LINKED_ORDER_REPORT");
  const mergeText = exactText(required("MERGE_INPUT")), admissionText = exactText(required("INSTALLATION_INPUT"));
  const merge = JSON.parse(mergeText), admission = JSON.parse(admissionText);
  const outcomeText = exactText(outcomePath), orderText = exactText(orderPath);
  const outcome = JSON.parse(outcomeText), order = JSON.parse(orderText);
  assert.equal(outcome.schema, "loki.enterprise-outcome/1");
  assert.equal(order.schema, "loki.linked-order-operation/1");
  assert.equal(outcome.scope, "offline_simulation");
  assert.equal(order.scope, "isolated_offline_customer_operation");
  assert.equal(merge.schema, "loki.enterprise-merge/1");
  for (const record of [outcome, order]) {
    assert.equal(record.merge_sha256, digest(mergeText));
    assert.equal(record.admission_sha256, digest(admissionText));
    for (const field of ["trace_id", "invocation_id", "request_sha256"] as const) assert.equal(record[field], admission[field]);
  }
  assert.equal(outcome.order_ref, order.order_ref);
  assert.equal(order.order_ref, digest(JSON.stringify([admission.invocation_id, admission.request_sha256, "A"])));
  assert.equal(admission.schema, "loki.enterprise-installation-link/1");
  assert.equal(admission.scope, "linked_local_onboarding_intake");
  assert.equal(merge.admission_sha256, digest(admissionText));
  assert.equal(digest(exactText(merge.group_receipt)), merge.group_receipt_sha256);
  assert.equal(admission.repo, merge.repo);
  assert.equal(admission.queue_item_id, merge.intake_queue_item);
  assert.equal(digest(JSON.stringify(admission.request)), admission.request_sha256);
  assert.equal(digest(JSON.stringify(admission.expectation)), admission.expectation_sha256);
  assert.equal(admission.expectation_sha256, merge.expectation_sha256);
  assert.deepEqual([order.baseline.head, order.baseline.policy_sha256], [merge.base, merge.baseline_artifact.policy_sha256]);
  assert.deepEqual([order.merged.head, order.merged.policy_sha256], [merge.merge_commit, merge.artifact.policy_sha256]);
  for (const artifact of [merge.baseline_artifact, merge.artifact]) {
    assert.equal(artifact.policy_entry, "customer/order-policy.mjs");
    assert.equal(digest(readFileSync(artifact.archive)), artifact.archive_sha256, "verified archive changed");
    const source = Bun.spawnSync(["tar", "-xOf", artifact.archive, artifact.policy_entry]);
    assert.equal(source.exitCode, 0, source.stderr.toString());
    assert.equal(digest(source.stdout.toString()), artifact.policy_sha256, "archive policy changed");
    assert.equal(digest(exactText(artifact.policy_path)), artifact.policy_sha256, "extracted policy changed");
  }
  const pinnedPath = outcomePath + ".pub.pem", publicPem = exactText(pinnedPath);
  assert.equal(digest(publicPem), required("TRUST_SHA256"));
  assert.equal(publicPem, outcome.machine_public_key);
  const pub = createPublicKey(publicPem);
  const { outcomeBoundary, outcomeMessage, outcomeHistory } = await import("../../../loki-ts/src/ship/business_outcome.ts");
  const { shipFile } = await import("../../../loki-ts/src/ship/ledger.ts");
  assert.equal(outcome.journal, outcomePath + ".journal");
  const journal = exactText(shipFile(outcome.journal));
  assert.equal(digest(journal), outcome.journal_sha256);
  const journalLines = journal.trimEnd().split("\n").map(line => JSON.parse(line));
  for (const line of journalLines) assert.equal(signedRecordProblem(line, "outcome journal", pub), null);
  const journalRaw = Buffer.from(pub.export({ format: "jwk" }).x!, "base64url").toString("hex");
  assert.equal(outcome.boundary.observer, required("OBSERVER_PIN"));
  assert.notEqual(outcome.boundary.observer, journalRaw, "observer trust is separate from the journal signer");
  assert.equal(outcome.installation.observer_source_sha256, digest(exactText(import.meta.path)));
  const approvals = journalLines.filter(line => line.kind === "yes" && line.data.act === "offline_order_activation");
  assert.equal(approvals.length, 1);
  const activation = approvals[0];
  assert.equal(activation.id, outcome.installation.authorization);
  assert.deepEqual([activation.commit, activation.environment, activation.target, activation.data.request_sha256, activation.data.release_sha256,
    activation.data.policy_sha256, activation.data.order_ref, activation.data.admission_sha256, activation.data.merge_sha256, activation.data.serving_sha256],
    [merge.merge_commit, "staging", "order-monitor", admission.request_sha256, merge.artifact.archive_sha256,
      merge.artifact.policy_sha256, order.order_ref, digest(admissionText), digest(mergeText), digest(exactText(required("SERVING_INPUT")))]);
  assert.notEqual(activation.by, admission.actor);
  assert.notEqual(activation.by, merge.approval.actor);
  assert(Date.parse(activation.at) <= Date.parse(outcome.installation.installed_at));
  const prior = order.prior_charge;
  assert.deepEqual(prior, { schema: "loki.offline-prior-charge/1", order_ref: order.order_ref,
    request_sha256: admission.request_sha256, head: merge.base, policy_sha256: merge.baseline_artifact.policy_sha256,
    release_sha256: merge.baseline_artifact.archive_sha256, committed_at: prior.committed_at, expected: 302, paid: 604, commits: 1 });
  assert(Date.parse(merge.approval.approved_at) <= Date.parse(prior.committed_at) && Date.parse(prior.committed_at) <= Date.parse(activation.at));
  assert.equal(digest(JSON.stringify(prior)), activation.data.prior_charge_sha256);
  assert.equal(activation.data.prior_charge_sha256, outcome.installation.prior_charge_sha256);
  process.env.LOKI_RECEIPT_RETIRED_PUBKEYS = pinnedPath;
  const boundary = outcomeBoundary(outcome.boundary, admission.expectation);
  const installation = outcome.installation;
  const readyPath = required("SERVING_INPUT"), servingBytes = exactText(readyPath);
  assert.equal(installation.serving_sha256, digest(servingBytes));
  const ready = JSON.parse(servingBytes) as ServingReady, pair = receiverPin(ready);
  for (const field of ["receiver_sha256", "receiver_contract_sha256", "paired_sha256"] as const)
    assert.equal(activation.data[field] === installation[field] ? installation[field] : null, pair[field]);
  const retained = await servingAuthority(readyPath, ready, mergeText, admission);
  assert(retained(), "independent readback must recover the original worker and approval");
  assert.deepEqual([boundary.scope, boundary.repository, boundary.goal_sha256, boundary.expectation_sha256, boundary.composite_sha256, boundary.release_sha256,
    boundary.installation_sha256, boundary.move, boundary.deployed_at, boundary.observer],
    ["offline_simulation", merge.repo, merge.goal_sha256, admission.expectation_sha256, merge.group_receipt_sha256, merge.artifact.archive_sha256,
      digest(JSON.stringify(installation)), installation.move, installation.installed_at, installation.observer]);
  assert.deepEqual(installation.workspace, order.workspace_revisions);
  assert.deepEqual([installation.request_sha256, installation.deployment_policy_sha256, installation.release_sha256,
    installation.admission_sha256, installation.merge_sha256],
    [admission.request_sha256, merge.artifact.policy_sha256, merge.artifact.archive_sha256, digest(admissionText), digest(mergeText)]);
  const rows = outcomeHistory(outcome.journal, boundary);
  assert.equal(rows.length, 2);
  const [negative, positive] = rows;
  assert.deepEqual(rows.map(row => row.state), ["missed", "met"]);
  assert.deepEqual(rows.map(row => row.report.value), [1, 0]);
  assert.deepEqual(outcome.records.map((entry: { admitted: unknown }) => entry.admitted), rows);
  assert.deepEqual(outcome.records.map((entry: { signed: unknown }) => entry.signed), rows.map(row => row.report));
  const { orders, recovery, ordinary_delivery, pending_after_completion, settlement } = order.observed;
  assert.deepEqual(orders.map((row: { id: string; status: string; actor: string | null; shipments: number; refunds: number }) =>
    [row.id, row.status, row.actor, row.shipments, row.refunds]), [["A", "cancelled", "Lee", 0, 1], ["B", "shipped", null, 1, 0]]);
  assert.deepEqual([recovery.attempts, ordinary_delivery.attempts, recovery.worker_exit, ordinary_delivery.worker_exit,
    recovery.pending_after_recovery, pending_after_completion], [[1, 2], [1, 2], 73, 73, 0, 0]);
  assert.notEqual(recovery.redis_before, recovery.redis_after);
  assert.notEqual(recovery.stream_id, ordinary_delivery.stream_id);
  assert.equal(settlement.interrupted, recovery.stream_id);
  assert.equal(settlement.authorization, activation.id);
  assert.deepEqual(journalLines.map(line => line.data.act), ["offline_order_activation", "outcome_window",
    "outcome_promotion", "outcome_repair", "outcome_repair_effect", "outcome_window"]);
  const [, miss, hold, repair, effect, renewed] = journalLines;
  assert.equal(new Set(journalLines.map(line => line.id)).size, 6);
  assert.deepEqual(outcome.promotion, { record: hold.id, status: "held", miss_record: negative!.record });
  assert.deepEqual([miss.id, hold.kind, hold.data.status, hold.data.reason, repair.kind, repair.data.promotion, repair.data.miss,
    repair.data.miss_sha256, effect.data.status, effect.data.repair_record, renewed.data.effect_record, renewed.data.repair_record],
    [negative!.record, "deliver", "held", "missed", "journey", hold.id, miss.id, negative!.sha256, "observed", repair.id, effect.id, repair.id]);
  assert.deepEqual([outcome.recovery_authorization, settlement.recovery_authorization, settlement.recovery_effect,
    settlement.recovery_action_sha256, activation.data.subject_sha256, effect.data.action_sha256, repair.data.action_sha256],
    [repair.id, repair.id, effect.id, hold.data.action_sha256, order.order_ref, hold.data.action_sha256, hold.data.action_sha256]);
  assert.equal(repair.by, admission.approval.actor);
  assert(![activation.by, admission.actor, merge.approval.actor].includes(repair.by));
  assert.equal(effect.by, repair.by);
  const evidence = digest(JSON.stringify(outcome.service_windows[0]));
  assert.deepEqual(hold.data.subject, { activation: activation.id, request_sha256: admission.request_sha256, commit: merge.merge_commit,
    subject_sha256: order.order_ref, serving_sha256: installation.serving_sha256, service_evidence_sha256: evidence,
    adjustment_sha256: adjustmentDigest(order.order_ref, settlement.failed) });
  const action_sha256 = hold.data.action_sha256;
  const linkedRecovery: RecoveryCredit = { hold: hold.id, miss: miss.id, repair: repair.id, effect: effect.id,
    action_sha256, authority_id: repair.data.authority_id, actor: repair.by, authority_at: repair.data.authority_at,
    project: admission.project, move: boundary.move, release_sha256: boundary.release_sha256, order_ref: order.order_ref,
    boundary_sha256: boundary.boundary_sha256, installation_sha256: boundary.installation_sha256, evidence_sha256: evidence };
  assert.deepEqual(outcome.recovery, linkedRecovery);
  const { reopenEnterpriseRecovery } = await import("./enterprise-program.ts");
  const decision = { hold: hold.id, miss: miss.id, action_sha256 };
  const authority = { id: linkedRecovery.authority_id, at: linkedRecovery.authority_at, actor: repair.by, action_sha256 };
  const work = join(dirname(required("MERGE_INPUT")), "merge-work");
  assert(reopenEnterpriseRecovery(work, admission, decision, authority), "the original installation must retain the operator decision");
  assert(!reopenEnterpriseRecovery(work, admission, decision, { ...authority, actor: admission.actor }));
  const chronology = [negative!.admitted_at, hold.at, authority.at, repair.at, effect.at, settlement.repaired_at,
    positive!.report.started_at, positive!.admitted_at].map(s => Date.parse(s));
  assert(chronology.every((value, i) => Number.isFinite(value) && (i === 0 || value >= chronology[i - 1]!)));
  assert.equal(outcome.service_windows.length, 2);
  for (const [i, evidence] of outcome.service_windows.entries()) {
    const window = rows[i]!.report;
    const services = verifyServiceWindow(evidence, window, digest(outcomeMessage(window)), required("OBSERVER_PIN"), order.order_ref, pair);
    const payment = i === 0 ? settlement.failed : settlement.repaired;
    assert.deepEqual(services.counts.payment, { expected: payment.expected, paid: payment.paid,
      commits: payment.commits, repairs: payment.repairs });
  }
  const retainedPayment = orderPath + ".payment.sqlite";
  const retainedSha = digest(readPaymentStore(retainedPayment));
  assert.equal(retainedSha, order.payment_store_sha256);
  assert.equal(retainedSha, outcome.service_windows[1].observation.payment_store_sha256);
  const { Database } = await import("bun:sqlite");
  const store = new Database(retainedPayment, { readonly: true });
  try {
    store.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON");
    store.transaction(() => {
      assert.deepEqual(store.query("PRAGMA quick_check(1)").values(), [["ok"]]);
      assert.deepEqual(store.query("select order_ref, deployed_at, activation, release_sha256, serving_sha256 from installation").values(),
        [[order.order_ref, installation.installed_at, activation.id, boundary.release_sha256, installation.serving_sha256]]);
      assert.deepEqual(store.query("select body from prior_charge").values(), [[JSON.stringify(order.prior_charge)]]);
      assert.equal(digest(JSON.stringify(order.prior_charge)), installation.prior_charge_sha256);
      assert.deepEqual(store.query("select id, expected, paid, commits, repairs, recovery_action from ledger").values(),
        [[settlement.repaired.id, settlement.repaired.expected, settlement.repaired.paid, settlement.repaired.commits,
          settlement.repaired.repairs, action_sha256]]);
    })();
  } finally { store.close(); }
  assert.equal(digest(readPaymentStore(retainedPayment)), retainedSha);
  assert.equal(settlement.installation_started_at, installation.installed_at);
  assert.deepEqual([settlement.failed.id, settlement.repaired.id, settlement.failed.commits, settlement.repaired.commits,
    settlement.failed.repairs, settlement.repaired.repairs, settlement.repaired.expected, settlement.repaired.paid],
    ["A", "A", 1, 1, 0, 1, settlement.failed.expected, settlement.failed.expected]);
  assert.notEqual(settlement.failed.paid, settlement.failed.expected);
  assert(Date.parse(negative!.report.observed_at) <= Date.parse(settlement.repaired_at));
  assert(Date.parse(settlement.repaired_at) <= Date.parse(positive!.report.started_at));
  for (const [i, sample] of rows.entries()) {
    const { started_at, ended_at, observed_at, samples, value } = sample.report;
    assert.deepEqual({ started_at, ended_at, observed_at, samples, value }, settlement.windows[i]);
  }
  const expected = linkedCredit(admission, merge, order, boundary, rows, digest(orderText), linkedRecovery, outcome.service_windows);
  const claimed = outcome.learning_credit;
  assert.equal(signedRecordProblem(claimed, "linked learning credit", pub), null);
  const { signature: _sig, ...credit } = claimed;
  assert.deepEqual(credit, expected.body);
  const readback = { schema: "loki.linked-learning-review/1", scope: "offline_simulation",
    outcome_sha256: digest(outcomeText), outcome_journal_sha256: digest(journal),
    machine_public_key_sha256: digest(publicPem), learning_credit: claimed, evidence_sha256: credit.evidence_sha256, ...expected.details };
  writeFileSync(required("RECHECK_REPORT"), JSON.stringify(readback, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log("ENTERPRISE_RECHECK " + JSON.stringify({ outcome_sha256: readback.outcome_sha256, evidence_sha256: readback.evidence_sha256 }));
  process.exit(0);
}
const tmp = realpathSync(process.argv[2]!);
assert.equal(realpathSync(process.env.HOME!), join(tmp, "home"), "use bash tests/min/workspace.sh --cancellation");
const redis = process.argv[3] === "--broker";
const reportPath = redis ? process.env.LOKI_ENTERPRISE_CANCELLATION_REPORT : undefined;
const root = join(tmp, "cancel order");
mkdirSync(root);
const linkPath = process.env.LOKI_ENTERPRISE_LINKED_ORDER_REPORT;
const outcomePath = process.env.LOKI_ENTERPRISE_OUTCOME_REPORT;
const linked = linkPath ? await (async () => {
  assert(redis && reportPath && outcomePath, "linked broker exercise requires standalone, order, and outcome reports");
  const env = process.env;
  assert(env.LOKI_ENTERPRISE_MERGE_INPUT, "merge handoff is required");
  const mergeText = readFileSync(env.LOKI_ENTERPRISE_MERGE_INPUT, "utf8");
  const merge = JSON.parse(mergeText);
  assert(env.LOKI_ENTERPRISE_INSTALLATION_INPUT, "the scoped admission handoff is required");
  const admissionFile = env.LOKI_ENTERPRISE_INSTALLATION_INPUT;
  const admissionText = readFileSync(admissionFile, "utf8");
  const admission = JSON.parse(admissionText);
  assert(admission.expectation, "the product outcome expectation is required");
  assert.equal(merge.schema, "loki.enterprise-merge/1");
  assert.equal(merge.change, "enterprise-01/repo-001#8");
  const readPolicy = (file: string | undefined, sha: string | undefined, head: string | undefined, expectedName: string) => {
    assert(file && sha && head && /^[a-f0-9]{40}$/.test(head));
    assert.equal(basename(file), expectedName);
    assert.equal(realpathSync(file), file);
    assert(lstatSync(file).isFile());
    const content = readFileSync(file, "utf8");
    assert.equal(digest(content), sha, "policy bytes differ from the authorized archive");
    return { contents: Buffer.from(content).toString("base64"), sha256: sha, head, file };
  };
  const before = readPolicy(env.LOKI_ENTERPRISE_CUSTOMER_BASE_POLICY, env.LOKI_ENTERPRISE_CUSTOMER_BASE_SHA256, env.LOKI_ENTERPRISE_CUSTOMER_BASE_HEAD, "baseline-order-policy.mjs");
  const after = readPolicy(env.LOKI_ENTERPRISE_CUSTOMER_POLICY, env.LOKI_ENTERPRISE_CUSTOMER_SHA256, env.LOKI_ENTERPRISE_CUSTOMER_HEAD, "merged-order-policy.mjs");
  const request = env.LOKI_ENTERPRISE_REQUEST_SHA256, invocation = env.LOKI_ENTERPRISE_INVOCATION_ID, trace = env.LOKI_ENTERPRISE_TRACE_ID;
  assert(request && /^[a-f0-9]{64}$/.test(request) && invocation && trace, "the authorized request handoff is required");
  assert.equal(merge.request_sha256, request);
  assert.equal(merge.admission_sha256, digest(admissionText));
  assert.equal(merge.intake_queue_item, admission.queue_item_id);
  assert.equal(digest(exactText(merge.group_receipt)), merge.group_receipt_sha256);
  assert.equal(merge.trace_id, trace);
  assert.deepEqual([admission.request_sha256, admission.trace_id, admission.invocation_id, admission.repo, admission.change, admission.expectation_sha256],
    [request, trace, invocation, merge.repo, merge.change, merge.expectation_sha256], "the active authorization must belong to the merged request");
  assert.equal(merge.merge_commit, after.head);
  assert.equal(merge.base, before.head);
  const matchArchive = (artifact: { archive: string; archive_sha256: string; policy_sha256: string; policy_path: string; policy_entry: string; commit: string }, selected: typeof after) => {
    assert.equal(artifact.commit, selected.head);
    assert.equal(artifact.policy_path, selected.file);
    assert.equal(artifact.policy_entry, "customer/order-policy.mjs");
    assert.equal(artifact.policy_sha256, selected.sha256);
    assert.equal(createHash("sha256").update(readFileSync(artifact.archive)).digest("hex"), artifact.archive_sha256);
    const got = Bun.spawnSync(["tar", "-xOf", artifact.archive, "customer/order-policy.mjs"]);
    assert.equal(got.exitCode, 0, got.stderr.toString());
    assert.equal(digest(got.stdout.toString()), selected.sha256, "the executable policy must come from the verified archive");
  };
  matchArchive(merge.baseline_artifact, before);
  matchArchive(merge.artifact, after);
  assert.notEqual(before.sha256, after.sha256);
  const servingPath = required("SERVING_INPUT");
  const servingText = exactText(servingPath), serving = JSON.parse(servingText) as ServingReady;
  const retainedExecution = await servingAuthority(servingPath, serving, mergeText, admission);
  assert(retainedExecution(), "the original Hub must retain the exact completed assignment");
  const live = await servingRead(serving);
  assert.deepEqual([live.baseline, live.active], [before.contents, after.contents]);
  before.contents = live.baseline;
  after.contents = live.active;
  return { request_sha256: request, invocation_id: invocation, trace_id: trace, before, after, merge, merge_sha256: digest(mergeText),
    admission, admissionFile, admission_sha256: digest(admissionText), serving, servingPath, retainedExecution,
    receiverContract: live.receiver, serving_sha256: digest(servingText) };
})() : null;
const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], { cwd });
  assert.equal(p.exitCode, 0, p.stderr.toString());
  return p.stdout.toString().trim();
};
const commit = (dir: string, message: string, files: Record<string, string>): string => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git(dir, "add", "--", ...Object.keys(files));
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
};

const goal = "Cancellation wins once, keeps the original actor and prevents shipping while other orders still ship once";
const known = (rule: string, source: string) => `
import assert from "node:assert/strict";
try {
${source}
} catch (err) {
  if (!(err instanceof assert.AssertionError)) throw err;
  if (process.env.CANCELLATION_TRACE) await Bun.write(process.env.CANCELLATION_TRACE, JSON.stringify({ actual: err.actual, expected: err.expected }));
  console.log("FAIL ${rule}");
  process.exit(1);
}
console.log("PASS ${rule}");
`;

// Pin the selected broker adapter inside the tracked assertion. Redis is opt-in
// and uses a private, relative socket even when the temporary path is long.
const broker = redis ? `
const command = (...args) => {
  const raw = args[0] === "INFO";
  const p = Bun.spawnSync(["redis-cli", "-2", "-s", "queue.sock", raw ? "--raw" : "--json", ...args],
    { cwd: file + ".broker", timeout: 1500 });
  if (p.exitCode !== 0) throw Error("redis-cli failed: " + p.stderr);
  return raw ? p.stdout.toString() : JSON.parse(p.stdout.toString());
};
const publish = e => command("XADD", "jobs", "*", "event", JSON.stringify(e));
const take = () => {
  const consumer = "worker-" + process.env.TICK;
  // A single worker is active. Its predecessor has exited, so reclaim immediately.
  const recovered = process.env.CANCELLATION_FRESH ? null : command("XAUTOCLAIM", "jobs", "delivery", consumer, "0", "0-0", "COUNT", "1")[1][0];
  const entry = recovered ?? command("XREADGROUP", "GROUP", "delivery", consumer, "COUNT", "1", "STREAMS", "jobs", ">")?.[0]?.[1]?.[0];
  if (!entry) return null;
  const [seq, fields] = entry;
  const attempts = command("XPENDING", "jobs", "delivery", seq, seq, "1")[0][3];
  return { ...JSON.parse(fields[1]), seq, attempts };
};
const ack = seq => {
  if (command("XACK", "jobs", "delivery", seq) !== 1) throw Error("delivery not acknowledged");
};
` : `
const queue = new Database(file + ".queue");
const publish = e => queue.query("insert into jobs(event) values(?)").run(JSON.stringify(e)).lastInsertRowid;
const take = () => {
  const msg = queue.query("update jobs set attempts=attempts+1 where seq=(select seq from jobs where done=0 order by seq limit 1) returning *").get();
  return msg && { ...JSON.parse(msg.event), seq: msg.seq, attempts: msg.attempts };
};
const ack = seq => {
  if (queue.query("update jobs set done=1 where seq=? and done=0").run(seq).changes !== 1) throw Error("delivery not acknowledged");
};
`;

// A replacement process opens the durable files after the previous worker
// commits the application effect and exits before acknowledging the message.
const deliveryWorker = `
import { Database } from "bun:sqlite";
const { refund } = await import(process.env.LOKI_WS_DIR_EXAMPLE_ORDERS + "/service.mjs");
const { consume } = await import(process.env.LOKI_WS_DIR_EXAMPLE_FULFILLMENT + "/service.mjs");
const file = process.env.CANCELLATION_TRACE;
${broker}
const db = new Database(file + ".orders"), bills = new Database(file + ".billing");
for (;;) {
  const msg = take();
  if (!msg) break;
  const { id, kind, by } = msg;
  const fresh = process.env.CANCELLATION_FRESH;
  if (fresh && (String(msg.seq) !== fresh || id !== "A" || kind !== "ready" || msg.attempts !== 1))
    throw Error("unexpected shipment attempt while the original refund awaits acknowledgement");
  const read = () => db.query("select *, status='ready' as ready from orders where id=?").get(id);
  if (kind === "cancelled") {
    const order = read();
    if (order.status === "cancelled" && order.actor === by) refund(bills, id, by);
  } else {
    const claim = () => db.query("update orders set status='shipped' where id=? and status='ready'").run(id).changes === 1;
    // The shipment is a local effect. Keep the claim and its actual send in one
    // transaction, including an asynchronous pause between the read and claim.
    db.exec("begin immediate");
    try {
      const config = process.env.CANCELLATION_LINK ? JSON.parse(process.env.CANCELLATION_LINK) : null;
      if (fresh) {
        const { createHash } = await import("node:crypto");
        if (!config || createHash("sha256").update(Buffer.from(config.after.contents, "base64")).digest("hex") !== config.after.sha256)
          throw Error("the authorized shipping policy is unavailable");
      }
      const policy = config ? await import("data:text/javascript;base64," + config.after.contents) : null;
      const order = read(), allowed = !policy || policy.mayShip(order.status);
      if (fresh && !allowed && order.status === "cancelled") {
        const refund = bills.query("select status, actor, refunds from orders where id=?").get(id);
        if (!refund || refund.status !== order.status || refund.actor !== order.actor || refund.refunds !== 1 || order.ships !== 0)
          throw Error("the cancellation and refund do not agree at the shipment fence");
        db.query("insert into dispatch_refusals values(?,?,?,?,?,?,?,?,?,?)").run(String(msg.seq), id, config.orderRef,
          config.after.sha256, msg.attempts, order.status, "refused", "cancelled", order.ships, refund.refunds);
      }
      if (allowed) await consume({ read, claim }, { kind, id, attempt: msg.attempts }, key => {
        if (key !== id || read().status !== "shipped") throw Error("shipment without claim");
        db.query("update orders set ships=ships+1 where id=?").run(key);
      });
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }
  db.query("insert into deliveries values(?,?,?,?)").run(String(msg.seq), id, kind, msg.attempts);
  if (process.env.CRASH === id) process.exit(73);
  ack(msg.seq);
  if (fresh) break;
}
db.close(); bills.close();
`;

// The entire assertion is inside the tracked shell file so the workspace pins its bytes, including the event schedule.
const joint = `set -eu
exec bun --no-install --no-env-file - <<'SCENARIO'
${known(goal, `
const { orders } = await import(process.env.LOKI_WS_DIR_EXAMPLE_ORDERS + "/service.mjs");
const { cancel } = await import(process.env.LOKI_WS_DIR_EXAMPLE_STORE + "/service.mjs");
const { consume } = await import(process.env.LOKI_WS_DIR_EXAMPLE_FULFILLMENT + "/service.mjs");
for (const [first, second] of [["Lee", "Dana"], ["Dana", "Lee"]]) {
  const order = orders("A"), sent = [];
  const queued = { ...order.events[0] };
  const retry = { ...queued, attempt: 2 };
  let resume, waiting = false;
  const pause = new Promise(resolve => { resume = resolve; });
  // A delivery timed out. Its retry read the ready order before cancellation but reaches dispatch afterwards.
  const pending = consume(order, retry, id => sent.push(id), () => { waiting = true; return pause; });
  const answers = await Promise.all([cancel(order, first), cancel(order, second), cancel(order, first)]);
  resume();
  await pending;
  for (const event of [queued, retry, ...order.events]) await consume(order, event, id => sent.push(id));
  assert.deepEqual(sent, [], "the pending retry shipped a cancelled order");
  assert.equal(waiting, true, "the race was exercised");
  for (const answer of answers) assert.deepEqual(answer, { status: "cancelled", by: first });
  assert.deepEqual(order.events, [{ kind: "ready", id: "A", attempt: 1 }, { kind: "cancelled", id: "A", by: first }]);
  assert.equal(order.read().status, "cancelled");
  assert.equal(order.read().by, first);

  // A worker that drops every event would otherwise appear correct.
  const live = orders("B"), send = id => sent.push(id);
  await Promise.all([consume(live, live.events[0], send), consume(live, { ...live.events[0], attempt: 2 }, send)]);
  assert.deepEqual(sent, ["B"]);
  assert.deepEqual(await cancel(live, first), { status: "shipped", by: null });
  assert.deepEqual(live.events, [{ kind: "ready", id: "B", attempt: 1 }, { kind: "shipped", id: "B" }]);
}
const { Database } = await import("bun:sqlite");
const file = process.env.CANCELLATION_TRACE;
${broker}
${redis ? 'if (command("XGROUP", "CREATE", "jobs", "delivery", "0", "MKSTREAM") !== "OK") throw Error("no consumer group");' :
  'queue.exec("create table jobs(seq integer primary key, event text, attempts integer default 0, done integer default 0)");'}
const db = new Database(file + ".orders"), bills = new Database(file + ".billing");
const link = process.env.CANCELLATION_LINK ? JSON.parse(process.env.CANCELLATION_LINK) : null;
db.exec("create table orders(id text primary key, status text, actor text, ships integer default 0); create table deliveries(seq text, id text, kind text, attempt integer)");
if (link) db.exec("create table dispatch_refusals(seq text primary key, order_id text, order_ref text, policy_sha256 text, attempt integer, status text, decision text, reason text, shipments integer, refunds integer)");
bills.exec("create table orders(id text primary key, status text, actor text, refunds integer default 0)");
const stopped = orders("A"), normal = orders("B");
const bytes = (p) => "data:text/javascript;base64," + p.contents;
const checkApproval = async () => {
  const { createPublicKey } = await import("node:crypto");
  const { signedRecordProblem } = await import(link.receiptSigner);
  const journal = (await Bun.file(link.journalFile).text()).trimEnd().split("\\n").map(line => JSON.parse(line));
  const rows = journal.filter(row => row.id === link.authorization);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(signedRecordProblem(row, "offline activation approval", createPublicKey(link.publicKey)), null);
  assert.equal(row.data.prior_charge_sha256, link.prior_charge_sha256);
  assert.deepEqual([row.kind, row.commit, row.environment, row.target, row.data.act, row.data.request_sha256,
    row.data.release_sha256, row.data.policy_sha256, row.data.order_ref, row.data.serving_sha256],
    ["yes", link.after.head, "staging", "order-monitor", "offline_order_activation", link.request, link.release, link.after.sha256, link.orderRef, link.serving_sha256]);
  for (const field of ["receiver_sha256", "receiver_contract_sha256", "paired_sha256"]) {
    assert(/^[a-f0-9]{64}$/.test(link[field]));
    assert.equal(row.data[field], link[field]);
  }
};
if (link) await checkApproval();
const requireRecovery = async (failed, restored) => {
  const { createHash, createPublicKey } = await import("node:crypto");
  const { signedRecordProblem } = await import(link.receiptSigner);
  const id = await Bun.file(file + ".recovery-approval").text();
  const source = await Bun.file(link.journalFile).text();
  assert(source.endsWith("\\n"));
  const journal = source.trimEnd().split("\\n").map(line => JSON.parse(line));
  const key = createPublicKey(link.publicKey);
  for (const row of journal) assert.equal(signedRecordProblem(row, "offline repair gate", key), null);
  const record = id => {
    const rows = journal.filter(row => row.id === id);
    assert.equal(rows.length, 1);
    return rows[0];
  };
  const repair = record(id), hold = record(repair.data.promotion), miss = record(repair.data.miss), activation = record(link.authorization);
  assert.deepEqual([repair.kind, repair.commit, repair.target, repair.environment, repair.data.act],
    ["journey", null, "order-monitor", "staging", "outcome_repair"]);
  assert(repair.by && repair.by !== activation.by);
  assert.deepEqual([hold.kind, hold.commit, hold.target, hold.environment, hold.data.act, hold.data.status],
    ["deliver", link.after.head, "order-monitor", "staging", "outcome_promotion", "held"]);
  assert.deepEqual([miss.kind, miss.target, miss.environment, miss.data.act, miss.data.state, miss.data.report.generation],
    ["journey", "order-monitor", "staging", "outcome_window", "missed", 1]);
  const captured = await Bun.file(file + ".window-1").json();
  const digest = createHash("sha256").update(JSON.stringify(captured.services)).digest("hex");
  assert.deepEqual(miss.data.report, captured.signed);
  const subject = hold.data.subject;
  assert.deepEqual([subject.activation, subject.subject_sha256, subject.request_sha256, subject.commit,
    subject.serving_sha256, subject.service_evidence_sha256, hold.data.release_sha256, hold.data.reason,
    hold.data.miss_record, hold.data.miss_sha256, repair.data.action_sha256, repair.data.authority_id],
    [link.authorization, link.orderRef, link.request, link.after.head, link.serving_sha256, digest, link.release, "missed",
      miss.id, miss.data.sha256, hold.data.action_sha256, repair.data.reference]);
  for (const row of [hold, repair]) assert.deepEqual([row.data.boundary_sha256, row.data.installation_sha256],
    [miss.data.boundary_sha256, captured.boundary.installation_sha256]);
  assert.equal(subject.adjustment_sha256, createHash("sha256").update(JSON.stringify(
    ["loki.amount-correction/1", link.orderRef, failed.paid, restored, failed.commits, failed.repairs])).digest("hex"));
  assert.equal(failed.repairs, 0);
  assert.equal(failed.expected, restored);
  assert(journal.indexOf(activation) < journal.indexOf(miss) && journal.indexOf(miss) < journal.indexOf(hold) && journal.indexOf(hold) < journal.indexOf(repair));
  assert.equal(journal.at(-1).id, repair.id, "repair authorization must remain current");
  return { id, action: hold.data.action_sha256 };
};
const candidate = link ? await import(bytes(link.after)) : null;
if (candidate) {
  const receiver = link.receiverContract;
  const original = await import(bytes(link.before));
  const example = { expected: receiver.expected_amount, quoted: receiver.quoted_amount };
  assert.equal(original.selectAmount(example), receiver.quoted_amount);
  assert.deepEqual([candidate.selectAmount(example), candidate.mayShip("cancelled"), candidate.mayShip("ready")],
    [receiver.expected_amount, receiver.cancelled_may_ship, receiver.ready_may_ship]);
}
const amount = { expected: 302, quoted: 604 };
const paymentFile = file + ".payment";
const waitForWindow = async (generation) => {
  const marker = file + ".window-" + generation;
  for (let i = 0; i < 750; i++) {
    if (await Bun.file(marker).exists()) return;
    await Bun.sleep(20);
  }
  throw Error("signed payment window was not observed");
};
let deploymentStartedAt = null;
if (link) {
  const payment = new Database(paymentFile, { readwrite: true, create: false });
  const { createHash } = await import("node:crypto");
  const prior = payment.query("select body from prior_charge").values();
  assert.equal(prior.length, 1);
  assert.equal(createHash("sha256").update(prior[0][0]).digest("hex"), link.prior_charge_sha256);
  assert.deepEqual(payment.query("select id, expected, paid, commits, repairs, recovery_action from ledger").values(),
    [["A",amount.expected,amount.quoted,1,0,null]]);
  deploymentStartedAt = new Date().toISOString();
  payment.exec("create table installation(order_ref text primary key, deployed_at text not null, activation text not null, release_sha256 text not null, serving_sha256 text not null)");
  payment.query("insert into installation values(?,?,?,?,?)").run(link.orderRef, deploymentStartedAt, link.authorization, link.release, link.serving_sha256);
  payment.close();
}
const answer = await cancel(stopped, "Lee");
for (const store of [db, bills]) store.query("insert into orders(id,status,actor) values(?,?,?),('B','ready',null)").run("A", answer.status, answer.by);
const run = (tick, crash = "", fresh = "") => {
  const p = Bun.spawnSync([process.execPath,"--no-install","--no-env-file","-e",${JSON.stringify(deliveryWorker)}],
    { env: { ...process.env, TICK: String(tick), CRASH: crash, CANCELLATION_FRESH: fresh }, timeout: 5000 });
  if (p.exitCode !== (crash ? 73 : 0)) throw Error("worker failed: " + p.stderr);
  return p.exitCode;
};
const effects = () => db.query("select id, status, actor, ships from orders order by id").values().map(
  row => [...row, bills.query("select refunds from orders where id=?").get(row[0]).refunds]);
const refunded = ["A","cancelled","Lee",0,1], shipped = ["B","shipped",null,1,0];
const wrong = { ...stopped.events[1], by: "Dana" };
const invalid = String(publish(wrong));
run(-1);
assert.deepEqual(effects(), [["A","cancelled","Lee",0,0],["B","ready",null,0,0]]);
const first = String(publish(stopped.events[1]));
const cancelledWorkerExit = run(0, "A");
assert.deepEqual(effects(), [refunded,["B","ready",null,0,0]]);
${redis ? `
let pendingDispatch = null;
const pendingAttempt = () => db.query("select seq as stream_id, order_id, order_ref, policy_sha256, attempt, status, decision, reason, shipments, refunds from dispatch_refusals").all();
if (link) {
  const expectedPending = () => {
    const waiting = command("XPENDING", "jobs", "delivery", "-", "+", "10");
    assert.equal(waiting.length, 1);
    assert.deepEqual([waiting[0][0], waiting[0][1], waiting[0][3]], [first, "worker-0", 1]);
    return waiting.length;
  };
  expectedPending();
  const seq = String(publish(stopped.events[0]));
  assert(seq !== invalid && seq !== first);
  const worker_exit = run("pending-shipment", "", seq);
  const pending_after_attempt = expectedPending();
  const rows = pendingAttempt();
  assert.deepEqual(rows, [{ stream_id: seq, order_id: "A", order_ref: link.orderRef, policy_sha256: link.after.sha256,
    attempt: 1, status: "cancelled", decision: "refused", reason: "cancelled", shipments: 0, refunds: 1 }]);
  const { attempt, ...decision } = rows[0];
  assert.deepEqual(db.query("select seq,id,kind,attempt from deliveries where seq=?").values(seq), [[seq,"A","ready",attempt]]);
  assert.deepEqual(effects(), [refunded,["B","ready",null,0,0]]);
  pendingDispatch = { ...decision, cancellation_stream_id: first, attempts: [attempt], pending_after_attempt, worker_exit };
}
` : ""}
if (link) {
  await Bun.write(file + ".payment-ready", "ready");
  await waitForWindow(1);
  for (let i = 0; i < 750 && !(await Bun.file(file + ".recovery-approval").exists()); i++) await Bun.sleep(20);
  if (!(await Bun.file(file + ".recovery-approval").exists())) throw Error("a signed held decision and recovery approval were not recorded");
}
${redis ? `
const pendingMessage = () => {
  const pending = command("XPENDING", "jobs", "delivery", "-", "+", "10");
  if (pending.length !== 1 || pending[0][0] !== first || pending[0][1] !== "worker-0" || pending[0][3] !== 1)
    throw Error("original delivery missing from pending list");
  const stream = command("XRANGE", "jobs", "-", "+");
  if (JSON.stringify(stream) !== JSON.stringify([
    [invalid, ["event", JSON.stringify(wrong)]], [first, ["event", JSON.stringify(stopped.events[1])]],
    ...(pendingDispatch ? [[pendingDispatch.stream_id,["event",JSON.stringify(stopped.events[0])]]] : []),
  ]))
    throw Error("original cancellation missing or changed");
  const persistence = command("INFO", "persistence");
  if (!persistence.includes("aof_enabled:1") || !persistence.includes("aof_last_write_status:ok"))
    throw Error("append-only persistence unavailable");
  const id = command("INFO", "server").match(/run_id:([0-9a-f]{40})/)?.[1];
  if (!id) throw Error("missing Redis instance ID");
  return id;
};
// Only the original refund is still pending. The linked shipment attempt, when present, was separately denied and acknowledged.
const beforeRestart = pendingMessage();
const recoveryStarted = performance.now();
await Bun.write(file + ".interrupt", first);
const { existsSync } = await import("node:fs");
const restarted = file + ".restarted";
for (let i = 0; i < 300 && !existsSync(restarted); i++) await Bun.sleep(20);
if (!existsSync(restarted)) throw Error("timed out waiting for broker restart");
const afterRestart = pendingMessage();
if (afterRestart === beforeRestart) throw Error("Redis instance ID unchanged");
let settlement = null;
if (link) {
  await checkApproval();
  const reopened = new Database(paymentFile, { readonly: true });
  const row = () => reopened.query("select id,expected,paid,commits,repairs from ledger where id='A'").get();
  const failed = row();
  const restored = candidate.selectAmount(amount);
  assert.equal(restored, failed.expected);
  assert.notEqual(restored, failed.paid);
  await assert.rejects(() => requireRecovery(failed, restored + 1));
  const recovery = await requireRecovery(failed, restored);
  const requestFile = file + ".correction-request", resultFile = file + ".correction-result";
  await Bun.write(requestFile + ".next", JSON.stringify({ authorization: recovery.id, order_ref: link.orderRef,
    paid: failed.paid, expected: failed.expected, commits: failed.commits, repairs: failed.repairs, corrected: restored }));
  (await import("node:fs")).renameSync(requestFile + ".next", requestFile);
  for (let i = 0; i < 400 && !existsSync(resultFile); i++) await Bun.sleep(20);
  const effect = await Bun.file(resultFile).json();
  assert.deepEqual([effect.action_sha256, effect.repair, effect.order_ref], [recovery.action, recovery.id, link.orderRef]);
  assert.equal(reopened.query("select recovery_action from ledger where id='A'").get().recovery_action, recovery.action);
  const repaired = row();
  assert.deepEqual([failed.id, repaired.id, repaired.paid, repaired.expected, repaired.commits, repaired.repairs],
    ["A", "A", amount.expected, amount.expected, 1, 1]);
  settlement = { failed, repaired, interrupted: first, authorization: link.authorization, recovery_authorization: recovery.id,
    recovery_action_sha256: recovery.action, recovery_effect: effect.effect,
    repaired_at: new Date().toISOString(), observer: "independent_read_only_sqlite" };
  reopened.close();
}
run(1);
assert.deepEqual(db.query("select * from deliveries order by rowid").values(), [
  [invalid,"A","cancelled",1], [first,"A","cancelled",1],
  ...(pendingDispatch ? [[pendingDispatch.stream_id,"A","ready",1]] : []), [first,"A","cancelled",2],
]);
const pendingAfterRecovery = command("XPENDING", "jobs", "delivery")[0];
assert.equal(pendingAfterRecovery, 0);
assert.deepEqual(effects(), [refunded,["B","ready",null,0,0]]);
const recoveryElapsed = Math.round(performance.now() - recoveryStarted);
const recoveredAt = new Date().toISOString();
` : ""}
const second = String(publish(normal.events[0]));
const ordinaryWorkerExit = run(${redis ? 2 : 1}, "B");
assert.deepEqual(effects(), [refunded,shipped]);
// Publish another older ready event, followed by separate copies of both
// original messages. Their delivery IDs differ from all previous attempts.
const late = String(publish(stopped.events[0]));
const duplicate = String(publish(stopped.events[1]));
const ordinary = String(publish(normal.events[0]));
assert.equal(new Set([invalid, first, second, late, duplicate, ordinary${redis ? ", ...(pendingDispatch ? [pendingDispatch.stream_id] : [])" : ""}]).size,
  6${redis ? " + Number(!!pendingDispatch)" : ""});
run(${redis ? 3 : 2});
run(${redis ? 4 : 3}); // An empty restart must do nothing.
assert.deepEqual(db.query("select * from deliveries order by rowid").values(), [
  [invalid,"A","cancelled",1], [first,"A","cancelled",1],
  ${redis ? '...(pendingDispatch ? [[pendingDispatch.stream_id,"A","ready",1]] : []),' : ""} [first,"A","cancelled",2],
  [second,"B","ready",1], [second,"B","ready",2],
  [late,"A","ready",1], [duplicate,"A","cancelled",1], [ordinary,"B","ready",1],
]);
${redis ? 'const pendingAfterCompletion = command("XPENDING", "jobs", "delivery")[0]; assert.equal(pendingAfterCompletion, 0);' :
  'assert.equal(queue.query("select count(*) n from jobs where done=0").get().n, 0); queue.close();'}
assert.deepEqual(effects(), [refunded,shipped]);
${redis ? `
if (settlement) {
  await Bun.write(file + ".repair-ready", "ready");
  await waitForWindow(2);
  settlement.installation_started_at = deploymentStartedAt;
}
if (process.env.CANCELLATION_CAPTURE === "1") {
  const attempts = (streamId) => db.query("select attempt from deliveries where seq=? order by rowid").values(streamId).flat();
  const observed = {
    orders: effects().map(([id, status, actor, shipments, refunds]) => ({ id, status, actor, shipments, refunds })),
    recovery: { stream_id: first, attempts: attempts(first), pending_after_recovery: pendingAfterRecovery,
      redis_before: beforeRestart, redis_after: afterRestart, worker_exit: cancelledWorkerExit, observed_at: recoveredAt,
      recovery_elapsed_ms: recoveryElapsed },
    ordinary_delivery: { stream_id: second, attempts: attempts(second), worker_exit: ordinaryWorkerExit },
    pending_after_completion: pendingAfterCompletion,
    ...(pendingDispatch ? { pending_cancellation_dispatch: pendingDispatch } : {}),
    ...(settlement ? { settlement } : {}),
  };
  if (pendingDispatch) {
    const { cancellation_stream_id, attempts: [attempt], pending_after_attempt, worker_exit, ...decision } = pendingDispatch;
    assert.deepEqual(pendingAttempt(), [{ ...decision, attempt }], "reopening the original denied shipment does not repeat it");
  }
  await Bun.write(file + ".observed", JSON.stringify(observed));
}
` : ""}
db.close(); bills.close();
`)}
SCENARIO
`;

// Compatibility has to stay green while the new assertion is still red. In particular the
// previous worker consumes "ready", which the replacement worker never reads.
const ordinary = "An ordinary order ships once and a cancelled order stays cancelled";
const compatibility = `set -eu
exec bun --no-install --no-env-file - <<'SCENARIO'
${known(ordinary, `
const { orders } = await import(process.env.LOKI_WS_DIR_EXAMPLE_ORDERS + "/service.mjs");
const { cancel } = await import(process.env.LOKI_WS_DIR_EXAMPLE_STORE + "/service.mjs");
const { consume } = await import(process.env.LOKI_WS_DIR_EXAMPLE_FULFILLMENT + "/service.mjs");
const sent = [], send = id => sent.push(id), live = orders("B"), stopped = orders("A");
assert.equal((await cancel(stopped, "Lee")).status, "cancelled");
for (const row of [stopped, live, live]) await consume(row, row.events[0], send);
assert.deepEqual(sent, ["B"]);
`)}
SCENARIO
`;

// A synchronous claim or cancellation is the serialization point of this in-memory order. The shared event is a snapshot.
const api = (version: "old" | "expand" | "final") => `
export function refund(db, id, actor) {
  ${version === "old" ? "return;" : `db.query("update orders set refunds=refunds+1 where id=? and status='cancelled' and actor=? and refunds=0").run(id, actor);`}
}
export function orders(id) {
  let status = "ready", by = null;
  const events = [{ kind: "ready", id, attempt: 1 }];
  return {
    events,
    read: () => ({ id, ${version === "final" ? "" : 'ready: status === "ready",'} ${version === "old" ? "" : "status, by"} }),
    async cancel(actor) {
      await Promise.resolve();
      if (status === "ready") {
        status = "cancelled";
        ${version === "old" ? "" : "by = actor;"}
        events.push({ kind: "cancelled", id, by });
      }
      return { status, by };
    },
    claim() {
      if (status !== "ready") return false;
      status = "shipped";
      events.push({ kind: "shipped", id });
      return true;
    }
  };
}
`;
const store = (showActor: boolean) => `
export async function cancel(order, actor) {
  const { status, by } = await order.cancel(actor);
  return { status, by: ${showActor ? "by" : "null"} };
}
`;
const worker = (version: "old" | "bug" | "fixed") => `
export async function consume(order, event, send, reserve = async () => {}) {
  const snapshot = order.read();
  if (event.kind !== "ready" || snapshot.id !== event.id || ${version === "old" ? "!snapshot.ready" : 'snapshot.status !== "ready"'}) return;
  await reserve();
  if (${version === "bug" ? 'event.attempt > 1 ? snapshot.status === "ready" : ' : ""}order.claim()) send(event.id);
}
`;
const config = `workspaces:
  checkout:
    repos:
      - {repo: example/orders, path: .}
      - {repo: example/store, path: ../store, after: [example/orders]}
      - {repo: example/fulfillment, path: ../fulfillment, after: [example/orders]}
    integration:
      compatibility:
        script: compat.sh
        assertion: "${ordinary}"
      proof:
        script: cancel.sh
        assertion: "${goal}"
`;
const apiTest = known("first actor", `
const { orders } = await import("./service.mjs");
const db = orders("A");
await db.cancel("Lee"); await db.cancel("Dana");
assert.equal(db.read().by, "Lee");
assert.equal(db.events.length, 2);
assert.equal(db.claim(), false);
const { Database } = await import("bun:sqlite"), bills = new Database(":memory:");
bills.exec("create table orders(id text,status text,actor text,refunds integer); insert into orders values('A','cancelled','Lee',0)");
const { refund } = await import("./service.mjs");
refund(bills, "A", "Lee"); refund(bills, "A", "Lee");
assert.equal(bills.query("select refunds from orders").get().refunds, 1);`);
const retireTest = known("retire ready", `
const { orders } = await import("./service.mjs");
assert.equal("ready" in orders("A").read(), false);`);
const storeTest = known("show actor", `
const { cancel } = await import("./service.mjs");
const view = await cancel({ cancel: async () => ({ status: "cancelled", by: "Lee" }) }, "Dana");
assert.deepEqual(view, { status: "cancelled", by: "Lee" });`);
const workerTest = known("handle current format", `
const { consume } = await import("./service.mjs");
const sent = [];
for (const status of ["ready", "cancelled"]) {
  const db = { read: () => ({ id: "A", status }), claim: () => status === "ready" };
  await consume(db, { kind: "ready", id: "A", attempt: 1 }, id => sent.push(id));
}
assert.deepEqual(sent, ["A"]);`);

const create = (repo: string, source: string, unit: string, extra: Record<string, string> = {}) => {
  const dir = join(root, repo);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  const base = commit(dir, "Freeze assertions and original behavior", { "service.mjs": source, "test.mjs": unit, ...extra });
  return { id: "example/" + repo, dir, base };
};
// --containers: checkout, billing and shipping against a real Postgres and a real Redis Streams broker that workspace.sh
// starts and removes. Messages are duplicated, delayed and reordered and workers are killed. Each required change is left out once.
if (process.argv[3] === "--containers") {
  const pg = process.env.REHEARSAL_PG, queue = process.env.REHEARSAL_REDIS;
  assert(pg && queue, "use bash tests/min/workspace.sh --cancellation --containers");
  const RUNS = Number(process.env.REHEARSAL_RUNS || 10);
  assert(Number.isInteger(RUNS) && RUNS > 0, "REHEARSAL_RUNS must be a positive whole number");
  const q = JSON.stringify;
  // racy: the same rule written as a read followed by a write, which is right one request at a time and wrong under two.
  const checkoutService = (fixed: boolean, racy: "cancel" | "claim" | null = null) => `
export const migrate = sql => sql.unsafe("create table orders(id text primary key, status text not null, cancelled_by text)");
export async function place(sql, id) {
  await sql.unsafe("insert into orders(id,status) values($1,'placed')", [id]);
  return { id, kind: "placed" };
}
const placed = async (sql, id) => (await sql.unsafe("select status from orders where id=$1", [id]))[0].status === "placed";
export async function cancel(sql, id, by) {
  ${racy === "cancel" ? "if (!await placed(sql, id)) return null;" : ""}
  const rows = await sql.unsafe(${q(!fixed
    ? "update orders set cancelled_by=$2 where id=$1 returning id"
    : "update orders set status='cancelled', cancelled_by=$2 where id=$1 and status='placed' returning id")
    .replace(racy === "cancel" ? " and status='placed'" : "\u0000", "")}, [id, by]);
  return rows.length ? { id, kind: "cancelled" } : null;
}
export async function claim(sql, id) {
  ${racy === "claim" ? "if (!await placed(sql, id)) return false;" : ""}
  return (await sql.unsafe(${q("update orders set status='shipped' where id=$1" + (racy === "claim" ? "" : " and status='placed'") + " returning id")}, [id])).length === 1;
}
`;
  const billingService = (fixed: boolean) => `
export const migrate = sql => sql.unsafe(${q("create table refunds(order_id text" + (fixed ? " primary key" : "") + ")")});
export async function consume(sql, message) {
  if (message.kind !== "cancelled") return;
  await sql.unsafe(${q("insert into refunds(order_id) values($1)" + (fixed ? " on conflict do nothing" : ""))}, [message.id]);
}
`;
  const shippingService = (claimed: boolean, atomic: boolean) => `
export const migrate = sql => sql.unsafe("create table shipments(order_id text)");
export async function consume(sql, message, claim, midway) {
  if (message.kind !== "placed") return;
  const ship = async db => {
    ${claimed ? "if (!await claim(db, message.id)) return;" : ""}
    await midway();
    await db.unsafe("insert into shipments(order_id) values($1)", [message.id]);
  };
  await ${atomic ? "sql.begin(ship)" : "ship(sql)"};
}
`;
  // One OS process per worker. CRASH names the order whose first delivery kills it: billing after its write and before the
  // acknowledgement, shipping in the middle of its handler.
  const worker = `
import { SQL, RedisClient } from "bun";
const { ROLE, NAME, CRASH, RECOVER, SCHEMA } = process.env;
const sql = new SQL(process.env.REHEARSAL_PG, { max: 1 }), queue = new RedisClient(process.env.REHEARSAL_REDIS);
await sql.unsafe("set search_path to " + SCHEMA);
const service = await import(process.env["LOKI_WS_DIR_EXAMPLE_" + ROLE.toUpperCase()] + "/service.mjs");
const { claim } = await import(process.env.LOKI_WS_DIR_EXAMPLE_CHECKOUT + "/service.mjs");
for (;;) {
  let entry = RECOVER === "1" ? (await queue.send("XAUTOCLAIM", ["events", ROLE, NAME, "0", "0-0", "COUNT", "1"]))[1][0] : null;
  if (!entry) {
    const read = await queue.send("XREADGROUP", ["GROUP", ROLE, NAME, "COUNT", "1", "STREAMS", "events", ">"]);
    entry = read && (Array.isArray(read) ? read[0][1][0] : Object.values(read)[0][0]);
  }
  if (!entry) break;
  const [seq, fields] = entry, message = JSON.parse(fields[1]);
  const attempt = Number((await queue.send("XPENDING", ["events", ROLE, seq, seq, "1"]))[0][3]);
  await sql.unsafe("insert into deliveries values($1,$2,$3)", [ROLE, seq, attempt]);
  const die = async () => { if (CRASH === message.id && attempt === 1) { process.kill(process.pid, "SIGKILL"); await Bun.sleep(5000); } };
  if (ROLE === "shipping") await service.consume(sql, message, claim, die);
  else { await service.consume(sql, message); await die(); }
  if (Number(await queue.send("XACK", ["events", ROLE, seq])) !== 1) throw Error("delivery not acknowledged");
}
queue.close();
await sql.close();
`;
  const rule = "A cancelled order gets one refund and no shipment and a normal order ships once";
  const scenario = `set -eu
exec bun --no-install --no-env-file - <<'SCENARIO'
${known(rule, `
const { SQL, RedisClient } = await import("bun");
const sql = new SQL(process.env.REHEARSAL_PG, { max: 1 }), queue = new RedisClient(process.env.REHEARSAL_REDIS);
const SCHEMA = "rehearsal";
await sql.unsafe("drop schema if exists " + SCHEMA + " cascade");
await sql.unsafe("create schema " + SCHEMA);
await sql.unsafe("set search_path to " + SCHEMA);
await queue.send("FLUSHDB", []);
const load = name => import(process.env["LOKI_WS_DIR_EXAMPLE_" + name] + "/service.mjs");
const checkout = await load("CHECKOUT"), billing = await load("BILLING"), shipping = await load("SHIPPING");
for (const service of [checkout, billing, shipping]) await service.migrate(sql);
await sql.unsafe("create table deliveries(role text, seq text, attempt integer)");
for (const role of ["billing", "shipping"]) await queue.send("XGROUP", ["CREATE", "events", role, "0", "MKSTREAM"]);
let published = 0, killed = 0, started = 0;
const publish = async message => { if (message) { await queue.send("XADD", ["events", "*", "message", JSON.stringify(message)]); published++; } };
const start = (role, crash = "", recover = "0") => Bun.spawn([process.execPath, "--no-install", "--no-env-file", "-e", ${q(worker)}],
  { env: { ...process.env, ROLE: role, NAME: role + "-" + (++started), CRASH: crash, RECOVER: recover, SCHEMA }, stdout: "pipe", stderr: "pipe", timeout: 20000 });
const finished = async (child, dies = false) => {
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (dies) { if (child.signalCode !== "SIGKILL") throw Error("the worker was not killed: " + code + " " + error); killed++; }
  else if (code !== 0) throw Error("worker failed: " + error);
};
const placed = {};
for (const id of ["A", "B", "C", "D", "E", "F"]) placed[id] = await checkout.place(sql, id);
// A is cancelled and the broker carries the cancellation twice. C's cancellation is ahead of its order message.
const cancelledA = await checkout.cancel(sql, "A", "Lee"), cancelledC = await checkout.cancel(sql, "C", "Dana");
for (const message of [cancelledA, cancelledA, cancelledC]) await publish(message);
await finished(start("billing", "A"), true);
await finished(start("billing", "", "1"));
await finished(start("shipping"));
// A's order message is delayed until after both consumers saw the cancellation. B's arrives twice.
for (const message of [placed.A, placed.C, placed.B, placed.B]) await publish(message);
await finished(start("shipping", "B"), true);
await finished(start("shipping", "", "1"));
await finished(start("billing"));
// Contention is forced, not left to timing: the order's row is held, both contenders are started in a known order and
// seen waiting on it (or finishing without it), then it is released.
const connect = async () => {
  const client = new SQL(process.env.REHEARSAL_PG, { max: 1 });
  await client.unsafe("set search_path to " + SCHEMA);
  return client;
};
const holder = await connect(), canceller = await connect();
const contend = async (id, contenders) => {
  await holder.unsafe("begin");
  await holder.unsafe("select 1 from orders where id=$1 for update", [id]);
  const running = [];
  let over = 0;
  for (const contender of contenders) {
    let done = false;
    running.push(contender().finally(() => { done = true; over++; }));
    for (let i = 0; ; i++) {
      const [{ n }] = await sql.unsafe("select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'");
      // One that never touches the row (no claim) finishes instead of waiting.
      if (done || n + over >= running.length) break;
      if (i === 1000) throw Error("no contender reached the held order " + id);
      await Bun.sleep(10);
    }
  }
  await holder.unsafe("commit");
  await Promise.all(running);
};
const cancels = id => async () => publish(await checkout.cancel(canceller, id, "Lee"));
const ships = () => finished(start("shipping"));
// D: the cancellation is first in line. E: shipping is first. F: two shipping workers take two copies of one order.
await publish(placed.D);
await contend("D", [cancels("D"), ships]);
await publish(placed.E);
await contend("E", [ships, cancels("E")]);
await publish(placed.F);
await publish(placed.F);
await contend("F", [ships, ships]);
await finished(start("billing"));
await finished(start("shipping"));
await holder.close();
await canceller.close();
// Late copies of messages already handled, taken by two shipping workers at once.
for (const message of [cancelledA, placed.A, placed.B, placed.B]) await publish(message);
await Promise.all([finished(start("shipping")), finished(start("shipping"))]);
await finished(start("billing"));
const count = async (table, id) => (await sql.unsafe("select count(*)::int as n from " + table + " where order_id=$1", [id]))[0].n;
const orders = {};
for (const id of ["A", "B", "C", "D", "E", "F"]) orders[id] = [await count("refunds", id), await count("shipments", id)];
const delivered = (await sql.unsafe("select count(*)::int as n, count(*) filter (where attempt > 1)::int as again from deliveries"))[0];
let pending = 0;
for (const role of ["billing", "shipping"]) pending += Number((await queue.send("XPENDING", ["events", role]))[0]);
await Bun.write(process.env.CANCELLATION_TRACE + ".observed", JSON.stringify({ orders, published, deliveries: delivered.n, redelivered: delivered.again, killed, pending }));
queue.close();
await sql.close();
assert.deepEqual({ ...orders, redelivered: delivered.again, pending },
  { A: [1, 0], B: [0, 1], C: [1, 0], D: [1, 0], E: [0, 1], F: [0, 1], redelivered: 2, pending: 0 });
`)}
SCENARIO
`;
  const yaml = `workspaces:
  checkout:
    repos:
      - {repo: example/checkout, path: .}
      - {repo: example/billing, path: ../billing, after: [example/checkout]}
      - {repo: example/shipping, path: ../shipping, after: [example/checkout]}
    integration:
      proof:
        script: rehearse.sh
        assertion: "${rule}"
`;
  const make = (name: string, source: string, extra: Record<string, string> = {}) => {
    const dir = join(root, name);
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    return { id: "example/" + name, dir, base: commit(dir, "Original behavior", { "service.mjs": source, ...extra }) };
  };
  const checkout = make("checkout", checkoutService(false), { "loki.yaml": yaml, "rehearse.sh": scenario });
  const billing = make("billing", billingService(false));
  const shipping = make("shipping", shippingService(false, false));
  const head = {
    checkout: commit(checkout.dir, "Cancel an order in one conditional write", { "service.mjs": checkoutService(true) }),
    billing: commit(billing.dir, "Refund an order once", { "service.mjs": billingService(true) }),
    claim: commit(shipping.dir, "Claim the order before shipping it", { "service.mjs": shippingService(true, false) }),
    shipping: commit(shipping.dir, "Claim and record the shipment in one transaction", { "service.mjs": shippingService(true, true) }),
  };
  // The claim left out: shipping has the transaction and still trusts the message.
  git(shipping.dir, "switch", "-q", "-c", "no-claim", shipping.base);
  const noClaim = commit(shipping.dir, "One transaction without the claim", { "service.mjs": shippingService(false, true) });
  git(shipping.dir, "switch", "-q", "main");
  git(checkout.dir, "switch", "-q", "-c", "read-then-write", checkout.base);
  const racyCancel = commit(checkout.dir, "Cancel after reading the status", { "service.mjs": checkoutService(true, "cancel") });
  const racyClaim = commit(checkout.dir, "Claim after reading the status", { "service.mjs": checkoutService(true, "claim") });
  git(checkout.dir, "switch", "-q", "main");
  const space = workspaceOf(checkout.dir, process.env, "checkout");
  assert(space && !space.missing.length && !space.outside.length);

  let traces = 0, lastTrace = "", lastFailure: unknown;
  const rehearse: RunCheck = async (cwd, cmd) => {
    lastTrace = join(root, "rehearsal-" + ++traces + ".json");
    lastFailure = undefined;
    const child = Bun.spawn(["sh", "-c", cmd], { cwd, stdout: "pipe", stderr: "pipe", timeout: 90_000,
      env: { ...checkEnv(process.env), CANCELLATION_TRACE: lastTrace, REHEARSAL_PG: pg, REHEARSAL_REDIS: queue } });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (stderr) console.error(stderr);
    if (exitCode === 1 && existsSync(lastTrace)) lastFailure = JSON.parse(readFileSync(lastTrace, "utf8"));
    return { exitCode, stdout, stderr };
  };

  type Seen = { orders: Record<string, [number, number]>; published: number; deliveries: number; redelivered: number; killed: number; pending: number };
  const all = { checkout: head.checkout, billing: head.billing, shipping: head.shipping };
  // The last column is the harm each configuration must show in every run, so a red for another reason does not count.
  const configs: [string, typeof all, ((o: Seen["orders"]) => boolean) | null][] = [
    ["all changes", all, null],
    ["no change", { checkout: checkout.base, billing: billing.base, shipping: shipping.base }, o => o.A![0] > 1 && o.A![1] > 0],
    ["without checkout cancel", { ...all, checkout: checkout.base }, o => o.A![1] > 0 && o.C![1] > 0],
    ["without billing refund once", { ...all, billing: billing.base }, o => o.A![0] > 1],
    ["without shipping claim", { ...all, shipping: noClaim }, o => o.A![1] > 0],
    ["without shipping transaction", { ...all, shipping: head.claim }, o => o.B![1] === 0],
    ["cancel reads then writes", { ...all, checkout: racyCancel }, o => o.E![0] === 1 && o.E![1] === 1],
    ["claim reads then writes", { ...all, checkout: racyClaim }, o => o.D![1] === 1 && o.F![1] === 2],
  ];
  const table: string[][] = [["changes present", "runs", "check", "A refund/ship", "C refund/ship", "B refund/ship", "D cancel first", "E ship first", "F two shippers", "killed", "redelivered", "deliveries/published", "s per run"]];
  const unexpected: string[] = [];
  const span = (values: (number | string)[]) => [...new Set(values)].sort().join(",");
  for (const [name, commits, harm] of configs) {
    const passes = !harm;
    const trees: Record<string, string> = {};
    for (const repo of [checkout, billing, shipping]) {
      const tree = trees[repo.id] = join(root, "trees", name, repo.id.split("/")[1]!);
      git(repo.dir, "worktree", "add", "-q", "--detach", tree, commits[repo.id.split("/")[1] as keyof typeof all]);
    }
    const seen: Seen[] = [];
    let good = 0;
    const began = performance.now();
    for (let i = 0; i < RUNS; i++) {
      const result = await runWorkspaceCheck({ repos: space.config.repos, integration: { command: "sh ./rehearse.sh" } }, trees, rehearse);
      // A crash is neither a pass nor the named assertion.
      if (result?.exitCode === (passes ? 0 : 1) && result.marker === (passes ? "PASS " : "FAIL ") + rule) good++;
      else unexpected.push(name + " run " + (i + 1) + ": " + result?.exitCode + " " + (result?.marker ?? result?.tail) + " " + JSON.stringify(lastFailure));
      if (!existsSync(lastTrace + ".observed")) { unexpected.push(name + " run " + (i + 1) + ": nothing was measured"); continue; }
      const row = JSON.parse(readFileSync(lastTrace + ".observed", "utf8")) as Seen;
      seen.push(row);
      if (harm && !harm(row.orders)) unexpected.push(name + " run " + (i + 1) + ": the expected harm is missing " + JSON.stringify(row.orders));
    }
    table.push([name, seen.length + "/" + RUNS, (passes ? "passed " : "failed ") + good + "/" + RUNS,
      ...["A", "C", "B", "D", "E", "F"].map(id => span(seen.map(row => row.orders[id]!.join("/")))),
      span(seen.map(row => row.killed)), span(seen.map(row => row.redelivered)), span(seen.map(row => row.deliveries + "/" + row.published)),
      ((performance.now() - began) / RUNS / 1000).toFixed(1)]);
    for (const repo of [checkout, billing, shipping]) git(repo.dir, "worktree", "remove", "--force", trees[repo.id]!);
  }

  // The product's own joint check: red on the base, green on the final commits, red again without each repository.
  const members = [checkout, billing, shipping].map(repo => ({ ...repo, head: head[repo.id.split("/")[1] as keyof typeof all],
    key: repo === checkout ? "." : space.repos.find(r => r.id === repo.id)!.name }));
  const product = await verifyWorkspace(space, members, join(root, "rehearsal-checks"), rehearse);
  const rows = product.evidence.observations.map(o => (o.without ? "without " + o.without.split("/")[1] : o.phase) + "=" + o.result);

  console.log("\n  Our own rehearsal on synthetic orders, not a customer's. Orders: A cancelled, C cancelled with messages out of order, B normal; D, E and F forced to contend for one row.");
  const widths = table[0]!.map((_, i) => Math.max(...table.map(row => row[i]!.length)));
  for (const row of table) console.log("  " + row.map((cell, i) => cell.padEnd(widths[i]!)).join(" | "));
  console.log("  Product joint check (verifyWorkspace, 1 run): " + rows.join(", ") + "; " + (product.evidence.held ?? "no hold"));
  assert.deepEqual(unexpected, []);
  assert.equal(workspaceHold(product.evidence), null, product.evidence.held);
  assert.deepEqual(rows, ["base=assertion", "final=pass", "without checkout=assertion", "without billing=assertion", "without shipping=assertion"]);
  process.exit(0);
}
const orders = create("orders", api("old"), apiTest, { "loki.yaml": config, "cancel.sh": joint, "compat.sh": compatibility, "twin.sh": compatibility, "retire.mjs": retireTest });
const ui = create("store", store(false), storeTest);
const fulfillment = create("fulfillment", worker("old"), workerTest);
const ws = workspaceOf(orders.dir, process.env, "checkout");
assert(ws && !ws.missing.length && !ws.outside.length);
// Keep diagnostics separate from the one-line marker. A crash or a different assertion must not count as finding the planted bug.
let failure: unknown, checks = 0, linkRun = false;
let localActivation: Record<string, unknown> | null = null;
let readerLaunch: { keyPath: string; pin: string; config: ReaderConfig; admitNegative: (reading: ReaderWindow) => NegativeGate } | null = null;
const measurements: { check: number; head: string; observed: Record<string, unknown>; restartMs: number; reader?: ReaderResult; negative?: NegativeGate }[] = [];
const run: RunCheck = async (cwd, cmd) => {
  failure = undefined;
  const check = ++checks, trace = join(root, "trace-" + check + ".json");
  if (linkRun && linked) {
    assert(!existsSync(trace + ".payment"));
    renameSync(join(root, "prior.payment"), trace + ".payment");
  }
  const env = { ...checkEnv(process.env), CANCELLATION_TRACE: trace, ...(reportPath ? { CANCELLATION_CAPTURE: "1" } : {}),
    ...(linkRun && linked ? { CANCELLATION_LINK: JSON.stringify({ before: linked.before, after: linked.after, ...localActivation }) } : {}) };
  for (const name of ["LOKI_ENTERPRISE_JOURNAL_KEY_FILE", "LOKI_ENTERPRISE_OBSERVER_KEY_FILE", "LOKI_RECEIPT_SIGNING_KEY_FILE", "LOKI_RECEIPT_SIGNING_KEY"])
    delete (env as Record<string, string | undefined>)[name];
  // Own the broker outside the proof process so its timeout cannot orphan a server.
  const dir = trace + ".broker";
  const useBroker = redis && cmd.includes("cancel.sh");
  if (useBroker) mkdirSync(dir, { mode: 0o700 });
  const startBroker = () => Bun.spawn(["redis-server", "--port", "0", "--unixsocket", "queue.sock",
    "--unixsocketperm", "600", "--dir", ".", "--save", "", "--appendonly", "yes", "--appendfsync", "always",
    "--daemonize", "no", "--pidfile", "redis.pid", "--logfile", "redis.log"],
    { cwd: dir, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const socket = join(dir, "queue.sock");
  const ready = async (server: ReturnType<typeof startBroker>) => {
    for (let i = 0; i < 100 && server.exitCode === null && server.signalCode === null; i++) {
      if (existsSync(socket)) {
        const ping = Bun.spawnSync(["redis-cli", "-s", "queue.sock", "--raw", "PING"], { cwd: dir, env, timeout: 1000 });
        if (ping.exitCode === 0 && ping.stdout.toString().trim() === "PONG") return;
      }
      await Bun.sleep(20);
    }
    throw Error("isolated Redis unavailable");
  };
  const runProof = () => Bun.spawn(["sh", "-c", cmd], {
    cwd, env, timeout: useBroker ? 30000 : 10000, stdout: "pipe", stderr: "pipe",
  });
  let server = useBroker ? startBroker() : null;
  let proof: ReturnType<typeof runProof> | undefined;
  let reader: ReturnType<typeof runProof> | undefined;
  let readerOutput: Promise<[number, string, string]> | undefined;
  let restarted = false;
  let negative: NegativeGate | undefined;
  let restartMs: number | undefined;
  let proc: { exitCode: number; stdout: string; stderr: string };
  try {
    if (server) await ready(server);
    const launch = linkRun ? readerLaunch : null;
    if (launch) {
      reader = Bun.spawn([process.execPath, "--no-install", "--no-env-file", import.meta.path, trace, "--observe-linked"], {
        env: { PATH: process.env.PATH ?? "", OUTCOME_READER_CONFIG: JSON.stringify(launch.config),
          LOKI_ENTERPRISE_OBSERVER_KEY_FILE: launch.keyPath, LOKI_ENTERPRISE_OBSERVER_PIN: launch.pin },
        timeout: 34_000, stdout: "pipe", stderr: "pipe",
      });
      readerOutput = Promise.all([reader.exited, new Response(reader.stdout).text(), new Response(reader.stderr).text()]);
      for (let i = 0; i < 250 && reader.exitCode === null && !existsSync(trace + ".observer-started"); i++) await Bun.sleep(20);
      assert(existsSync(trace + ".observer-started") && !existsSync(launch.keyPath), "the observer must consume its key before policy code starts");
    }
    proof = runProof();
    const output = Promise.all([proof.exited, new Response(proof.stdout).text(), new Response(proof.stderr).text()]);
    while (server && proof.exitCode === null && proof.signalCode === null) {
      if (launch && !negative && existsSync(trace + ".window-1")) {
        negative = launch.admitNegative(JSON.parse(exactText(trace + ".window-1")) as ReaderWindow);
        writeFileSync(trace + ".recovery-approval.next", negative.recovery, { flag: "wx", mode: 0o600 });
        renameSync(trace + ".recovery-approval.next", trace + ".recovery-approval");
      }
      if (restarted && negative) {
        if (!existsSync(trace + ".correction-request")) {
          await Bun.sleep(10);
          continue;
        }
        // The broker restarted between authorization and settlement. Reopen
        // the serving identity and both policy bodies before the local write.
        assert(launch);
        await servingRead(launch.config.serving);
        negative.result = negative.apply(trace);
        writeFileSync(trace + ".correction-result.next", JSON.stringify(negative.result), { flag: "wx", mode: 0o600 });
        renameSync(trace + ".correction-result.next", trace + ".correction-result");
        break;
      }
      if (!existsSync(trace + ".interrupt")) {
        await Bun.sleep(10);
        continue;
      }
      if (server.exitCode !== null || server.signalCode !== null) throw Error("broker exited before interruption");
      const restartStarted = performance.now();
      server.kill("SIGKILL");
      await server.exited;
      if (server.signalCode !== "SIGKILL") throw Error("broker was not interrupted");
      if (existsSync(socket)) {
        if (!lstatSync(socket).isSocket()) throw Error("unexpected broker socket");
        unlinkSync(socket);
      }
      // Keep the same private directory and AOF. Only the socket can be stale.
      server = startBroker();
      await ready(server);
      restartMs = Math.round(performance.now() - restartStarted);
      writeFileSync(trace + ".restarted", "ready", { flag: "wx", mode: 0o600 });
      restarted = true;
      if (launch) {
        assert(negative, "broker restart requires an admitted hold and a current operator decision");
        continue;
      }
      break;
    }
    const [exitCode, stdout, stderr] = await output;
    if (useBroker && exitCode === 0 && !restarted) throw Error("proof skipped broker interruption");
    if (useBroker && exitCode !== 0 && !existsSync(trace)) throw Error("broker proof failed: " + stderr);
    if (reportPath && useBroker && exitCode === 0 && restartMs !== undefined) {
      const observed = JSON.parse(readFileSync(trace + ".observed", "utf8")) as Record<string, unknown>;
      let readback: ReaderResult | undefined;
      if (readerOutput) {
        const [readerExit, signedWindows, readerError] = await readerOutput;
        assert.equal(readerExit, 0, readerError);
        readback = JSON.parse(signedWindows) as ReaderResult;
        assert.deepEqual(readback.windows.map(row => row.value), [1, 0]);
        assert(negative, "the negative observation must have been admitted before repair");
        assert.deepEqual(readback.windows[0], negative.admitted.report);
        assert.equal(digest(JSON.stringify(readback.service_windows[0])), negative.service_sha256);
        const settlement = observed.settlement as { installation_started_at: string; repaired_at: string; recovery_authorization: string; windows?: unknown[] };
        assert.equal(settlement.recovery_authorization, negative.recovery);
        assert(Date.parse(negative.admitted.admitted_at) <= Date.parse(settlement.repaired_at));
        assert.equal(settlement.installation_started_at, readback.installation.installed_at);
        assert(Date.parse(readback.windows[0]!.observed_at) <= Date.parse(settlement.repaired_at));
        assert(Date.parse(readback.windows[1]!.started_at) >= Date.parse(settlement.repaired_at));
        settlement.windows = readback.windows.map(windowFacts);
      }
      measurements.push({ check, head: git(cwd, "rev-parse", "HEAD"), observed, restartMs, reader: readback, negative });
    }
    proc = { exitCode, stdout, stderr };
  } catch (error) {
    if (useBroker) console.error(error);
    throw error;
  } finally {
    for (const child of [proof, reader, server]) {
      if (!child) continue;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await child.exited;
    }
    negative?.close();
  }
  if (proc.exitCode === 1) failure = JSON.parse(readFileSync(trace, "utf8"));
  return proc;
};

const original = Object.fromEntries([orders, ui, fulfillment].map(repo => [repo.id, repo.dir]));
const baseline = await runWorkspaceCheck({ repos: ws.config.repos, integration: { command: "sh ./cancel.sh" } }, original, run);
assert.deepEqual([baseline?.exitCode, baseline?.marker], [1, "FAIL " + goal]);
assert.deepEqual(failure, { actual: { status: "cancelled", by: null }, expected: { status: "cancelled", by: "Lee" } });
console.log("  Original orders lost the identity of the first person who cancelled.");

// A local proof comes from exercising the same pre-existing test on both revisions. A test crash never becomes an assertion.
async function test(dir: string, name: string, file = "test.mjs") {
  const r = await run(dir, "bun --no-install --no-env-file " + file);
  assert.equal(r.stderr, "", r.stderr);
  const outcome = r.exitCode === 0 ? "PASS" : "FAIL";
  assert.equal(r.stdout, outcome + " " + name + "\n");
  assert.equal(r.exitCode, outcome === "PASS" ? 0 : 1);
  return { commit: git(dir, "rev-parse", "HEAD"), file, sha256: digest(readFileSync(join(dir, file), "utf8")), outcome };
}
const oldApi = await test(orders.dir, "first actor");
const oldUi = await test(ui.dir, "show actor");
const oldWorker = await test(fulfillment.dir, "handle current format");
function step(repo: typeof orders, before: Awaited<ReturnType<typeof test>>, after: typeof before, phase: string | null = null): ProgramStep {
  assert.deepEqual([before.outcome, after.outcome, before.sha256, before.file], ["FAIL", "PASS", after.sha256, after.file]);
  const key = repo === orders ? "." : ws!.repos.find(r => r.id === repo.id)!.name;
  const name = phase === "contract" ? "home~contract" : key;
  const testCase: Candidate = {
    id: before.file, reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass",
    statement: null, rests_on: null, kept_lines_ran: null,
  };
  const proof = proofBlock([testCase]), verdict = label("VERIFIED", [testCase]);
  assert.equal(verdict, "VERIFIED", proof.why);
  const part = repo.id.split("/")[1]! + (phase ? "-" + phase : "");
  const receipt = part + "-" + after.commit + ".json";
  const bytes = JSON.stringify({ fixture: "local service test", before, after, proof, verdict });
  writeFileSync(join(root, receipt), bytes);
  return { name, title: repo.id, origin: null, branch: "main", base: before.commit, head: after.commit, owners: [], label: verdict,
    proofs: [{ part, phase, verdict, proof, receipt, receipt_sha256: digest(bytes) }] };
}
const expanded = commit(orders.dir, "Add cancellation actor and keep ready for old workers", { "service.mjs": api("expand") });
const expandStep = step(orders, oldApi, await test(orders.dir, "first actor"), "expand");
const storeHead = commit(ui.dir, "Show who cancelled the order on every retry", { "service.mjs": store(true) });
const storeStep = step(ui, oldUi, await test(ui.dir, "show actor"));
const observe = async (apiHead: string, workerHead: string, includeExpanded = false, advance = expanded) => {
  const members = [
    { ...orders, key: ".", head: apiHead, ...(includeExpanded ? { expanded: advance } : {}) },
    { ...ui, key: storeStep.name, head: storeHead },
    { ...fulfillment, key: ws.repos.find(r => r.id === fulfillment.id)!.name, head: workerHead },
  ];
  const order = includeExpanded ? [".", storeStep.name, members[2]!.key, "home~contract"] : [".", storeStep.name];
  const result = await verifyWorkspace(ws, members, join(root, "checks"), run, undefined, order);
  assert.equal(result.evidence.proof?.script_sha256, digest(joint));
  assert.equal(workspacePolicyHold(orders.dir, ws.config, result.evidence), null);
  return result.evidence;
};
const mixed = await observe(expanded, fulfillment.base);
assert.equal(workspaceHold(mixed), null, mixed.held);
assert.deepEqual(mixed.observations.map(o => o.result), ["assertion", "pass", "assertion", "assertion", ...Array(5).fill("pass")]);
console.log("  Older worker still ships ordinary orders once and honors cancellation against the expanded API.");

const bug = commit(fulfillment.dir, "Reuse the saved decision when retrying delivery", { "service.mjs": worker("bug") });
const badWorker = step(fulfillment, oldWorker, await test(fulfillment.dir, "handle current format"));
const beforeRetire = await test(orders.dir, "retire ready", "retire.mjs");
const final = commit(orders.dir, "Remove ready after all consumers use status", { "service.mjs": api("final") });
const retireStep = step(orders, beforeRetire, await test(orders.dir, "retire ready", "retire.mjs"), "contract");
assert.equal((await test(orders.dir, "first actor")).outcome, "PASS");

const workerImport = { from: badWorker.name, to: ".", kind: "package", name: "orders", path: "worker.go", line: 3 };
const seal = async (name: string, workspace: WorkspaceEvidence, consumer: ProgramStep) => {
  const steps = [expandStep, storeStep, consumer, retireStep];
  workspace.goal_verdict = steps.every(s => s.label === "VERIFIED") ? "VERIFIED" : "NOT_PROVEN";
  const signed = sealProgramComposite({ run_id: "prog-" + digest(goal + consumer.head).slice(0, 16), goal_sha256: digest(goal), steps, workspace,
    rollback_order: steps.map(s => s.name).reverse(), calls: [workerImport],
    interface_tests: [{ line: goal, needs: workspace.members.map(m => m.key), passed: workspaceHold(workspace) === null }] });
  const file = join(root, name + ".json");
  writeFileSync(file, JSON.stringify(signed));
  const integrity = await verifyReceipt(file);
  assert.equal(integrity.verdict, "VERIFIED", integrity.reasons.join(", ")); // the signature, even for a held result
  return { file, signed };
};
const broken = await observe(final, bug, true);
assert(workspaceHold(broken));
assert.deepEqual(broken.observations.map(o => [o.phase, o.exit]), [["base", 1], ["expanded", 1]]);
assert.deepEqual(failure, { actual: ["A"], expected: [] });
assert.equal((await seal("bug", broken, badWorker)).signed.verdict, "NOT_PROVEN");
console.log("  All three local suites passed. The delayed retry shipped cancelled order A. The joint assertion held the rollout.");
const fixed = commit(fulfillment.dir, "Require the atomic claim for every attempt", { "service.mjs": worker("fixed") });
const goodWorker = step(fulfillment, oldWorker, await test(fulfillment.dir, "handle current format"), "migrate");
// The new interface works, but an old worker can no longer ship ordinary orders on the expanded API.
git(orders.dir, "switch", "-q", "-c", "bad-expansion", orders.base);
const damaged = commit(orders.dir, "Break only the old ready signal", { "service.mjs": api("expand").replace('ready: status === "ready"', "ready: false") });
const recovered = commit(orders.dir, "Keep the intended final interface", { "service.mjs": api("final") });
const oldTrees = { ...original, [ui.id]: join(root, "old-store"), [fulfillment.id]: join(root, "old-worker"), [orders.id]: join(root, "bad-api") };
for (const [svc, commit] of [[ui, ui.base], [fulfillment, fulfillment.base], [orders, damaged]] as const)
  git(svc.dir, "worktree", "add", "-q", "--detach", oldTrees[svc.id]!, commit);
const independent = await runWorkspaceCheck({ repos: ws.config.repos, integration: { command: "sh ./compat.sh" } }, oldTrees, run);
assert.deepEqual([independent?.exitCode, independent?.marker, failure], [1, "FAIL " + ordinary, { actual: [], expected: ["B"] }]);
for (const svc of [orders, ui, fulfillment]) git(svc.dir, "worktree", "remove", oldTrees[svc.id]!);
git(orders.dir, "switch", "-q", "main");
const badMixed = await observe(recovered, fixed, true, damaged);
assert(workspaceHold(badMixed), "the complete joint proof passed but the old worker stopped shipping at expansion");
assert.deepEqual(failure, { actual: [], expected: ["B"] });
assert.match(badMixed.held!, /compatibility assertion failed after example\/orders/);
assert.deepEqual(badMixed.observations.slice(-2).map(o => [o.phase, o.step, o.result]), [["forward", undefined, "pass"], ["forward", ".", "unknown"]]);
console.log("  Breaking the old ready signal passed the final checks but stopped the first move. An old worker could no longer ship an ordinary order.");
const firstGoodCheck = checks;
const good = await observe(final, fixed, true);
const lastGoodCheck = checks;
assert.equal(workspaceHold(good), null, good.held);
assert.deepEqual(good.observations.map(o => o.result), ["assertion", "pass", "pass", "assertion", "assertion", "assertion", ...Array(9).fill("pass")]);
const order = [expandStep.name, storeStep.name, goodWorker.name, retireStep.name];
assert.deepEqual(good.compatibility, { path_sha256: digest("compat.sh"), script_sha256: digest(compatibility), assertion: ordinary, order });
const vectors = [
  [orders.base, ui.base, fulfillment.base], [expanded, ui.base, fulfillment.base], [expanded, storeHead, fulfillment.base],
  [expanded, storeHead, fixed], [final, storeHead, fixed],
];
const walk = good.observations.slice(6);
assert.deepEqual(walk.map(r => [r.phase, r.step]), [
  ["forward", undefined], ...order.map(n => ["forward", n]), ...[...order].reverse().map(n => ["reverse", n]),
]);
assert.deepEqual(walk.map(r => [r.commits[orders.id], r.commits[ui.id], r.commits[fulfillment.id]]), [...vectors, ...vectors.slice(0, -1).reverse()]);
assert.deepEqual(mixed.compatibility?.order, [".", storeStep.name]);
assert.deepEqual(mixed.observations.slice(4).map(r => [r.commits[orders.id], r.commits[ui.id], r.commits[fulfillment.id]]),
  [vectors[0], vectors[1], vectors[2], vectors[1], vectors[0]]);
const pinned = good.members.map(m => ({ ...m, dir: original[m.id]! }));
const never = async (): Promise<never> => { throw new Error("an invalid compatibility plan started a check"); };
for (const badOrder of [[], order.slice(1), [...order].reverse(), [".", ".", ...order.slice(2)],
  [storeStep.name, ".", goodWorker.name, retireStep.name], [".", storeStep.name, retireStep.name, goodWorker.name]]) {
  const result = await verifyWorkspace(ws, pinned, join(root, "checks"), never, undefined, badOrder);
  assert.match(result.evidence.held!, /complete delivery order/);
  assert.equal(result.evidence.observations.length, 0);
}
for (const wrong of [{ expanded: damaged }, { base: final, head: orders.base }]) {
  const invalidHistory = await verifyWorkspace(ws, pinned.map(m => m.expanded ? { ...m, ...wrong } : m), join(root, "checks"), never, undefined, order);
  assert.match(invalidHistory.evidence.held!, /declared history/);
}
// A copied success line plus a diagnostic on stderr is insufficient, even after a clean forward run.
let checksSeen = 0;
const interrupted = await verifyWorkspace(ws, pinned, join(root, "checks"), async (cwd, cmd) => {
  const row = await run(cwd, cmd);
  return row.stdout === "PASS " + ordinary + "\n" && ++checksSeen === 7 ? { ...row, stderr: "setup incomplete\n" } : row;
}, undefined, order);
assert.match(interrupted.evidence.held!, /after undoing fulfillment/);
assert.equal(checksSeen, 7);
assert.equal(interrupted.evidence.observations.at(-1)!.result, "unknown");
// A setup step alters the owner's check just before the second undo. Do not run that script or the remaining moves.
let completed = 0, changes = 0;
const altered = await verifyWorkspace(ws, pinned, join(root, "checks"), async (cwd, cmd) => {
  const row = await run(cwd, cmd);
  if (row.stdout === "PASS " + ordinary + "\n") completed++;
  return row;
}, async (dir, source) => {
  if (source === orders.dir && completed === 6) {
    changes++;
    writeFileSync(join(dir, "compat.sh"), "echo 'PASS " + ordinary + "'\n");
  }
}, order);
assert.match(altered.evidence.held!, /setup changed/);
assert.deepEqual([changes, completed, altered.evidence.observations.at(-1)!.step], [1, 6, retireStep.name]);
const noCompat = structuredClone(ws);
delete noCompat.config.integration!.compatibility;
const absent = await verifyWorkspace(noCompat, pinned, join(root, "checks"), never, undefined, order);
assert.match(absent.evidence.held!, /integration.compatibility/);
assert.match(workspacePolicyHold(orders.dir, noCompat.config, good)!, /compatibility/);
for (const alteration of [{ script: "twin.sh" }, { assertion: "different assertion" }]) {
  const config = structuredClone(ws.config);
  Object.assign(config.integration!.compatibility!, alteration);
  assert.match(workspacePolicyHold(orders.dir, config, good)!, /compatibility/);
}
// Keep the negative control off the branch used by the linked order operation.
git(orders.dir, "switch", "-q", "--detach", final);
const changedScript = commit(orders.dir, "Attempt to replace the owner's check", { "compat.sh": "echo 'PASS " + ordinary + "'\n" });
const changed = await verifyWorkspace(ws, pinned.map(m => m.key === "." ? { ...m, head: changedScript } : m), join(root, "checks"), never, undefined, order);
assert.match(changed.evidence.held!, /fixed, tracked file/);
git(orders.dir, "switch", "-q", "main");
assert.equal(git(orders.dir, "rev-parse", "HEAD"), final);
const { file, signed } = await seal("fixed", good, goodWorker);
assert.equal(signed.verdict, "VERIFIED");
for (const row of good.observations) {
  const used = Object.entries(row.commits).map(([id, sha]) => id.split("/")[1] + "@" + sha.slice(0, 10)).join(" ");
  console.log("  " + (row.without ? "Without " + row.without : row.phase) + " | " + used + " | " + (row.result === "assertion" ? "expected failure" : row.result));
}
// A valid signature does not excuse contradictory rows. Exercise the same reader used by a consumer.
const accepted: string[] = [];
let challenged = 0;
const checkHeld = async (name: string, change: (candidate: typeof signed) => void) => {
  challenged++;
  const copy = structuredClone(signed);
  change(copy);
  const body = { run_id: copy.run_id, goal_sha256: copy.goal_sha256, steps: copy.steps, workspace: copy.workspace,
    rollback_order: copy.rollback_order, calls: copy.calls, interface_tests: copy.interface_tests };
  const altered = sealProgramComposite(body);
  const testFile = join(root, "substitution.json");
  writeFileSync(testFile, JSON.stringify(altered));
  if (altered.verdict === "VERIFIED" && (await verifyReceipt(testFile)).verdict === "VERIFIED") accepted.push(name);
};
await checkHeld("confirmed caller was omitted", s => { s.calls.push({ ...workerImport, from: "other" }); });
await checkHeld("an unrelated verified change is not migration", s => { s.steps[2]!.proofs[0]!.phase = null; });
await checkHeld("an incomplete import scan on another caller", s => {
  s.calls.push({ ...workerImport, kind: "unresolved", from: "other", to: "", incompleteFor: ["."] });
});
await checkHeld("ambiguous ownership cannot be cleared by a migration", s => {
  s.calls = [{ ...workerImport, kind: "unresolved", name: "Several providers" }];
});
for (const hint of [{ python: "module" as const }, { http: "literal" as const }, { incompleteFor: ["."], to: "" }]) {
  const possible = { ...workerImport, kind: "unresolved", ...hint };
  const candidate = sealProgramComposite({ run_id: signed.run_id, goal_sha256: signed.goal_sha256, steps: signed.steps,
    workspace: signed.workspace, rollback_order: signed.rollback_order, calls: [possible], interface_tests: signed.interface_tests });
  const target = join(root, "reviewed.json");
  writeFileSync(target, JSON.stringify(candidate));
  assert.equal(candidate.verdict, "VERIFIED");
  assert.equal((await verifyReceipt(target)).programOutcome, "VERIFIED");
  await checkHeld("review needs a joint check", s => {
    s.calls = [possible];
    s.interface_tests[0]!.needs = [storeStep.name, "."];
  });
}
await checkHeld("incomplete overall goal", s => { s.workspace!.goal_verdict = "NOT_PROVEN"; });
await checkHeld("duplicate service proof", s => {
  const [a,b] = s.steps;
  b!.proofs = structuredClone(a!.proofs);
});
await checkHeld("same receipt under two names", s => {
  const [a, b] = s.steps.map(r => r.proofs[0]!);
  writeFileSync(join(root, b!.receipt + ".extra"), readFileSync(join(root, a!.receipt)));
  Object.assign(b!, { ...a!, part: b!.part, receipt: b!.receipt + ".extra" });
});
await checkHeld("copied candidates differ", s => {
  s.steps[1]!.proofs[0]!.proof!.candidates[0]!.id += " changed";
});
await checkHeld("lost proof", s => { for (const row of s.steps) delete row.proofs[0]!.proof; });
await checkHeld("wrong assertion hash", s => { s.workspace!.observations[0]!.output_sha256 = digest("some setup error"); });
await checkHeld("contract retired first", s => {
  s.steps.reverse();
  s.rollback_order = s.steps.map(step => step.name).reverse();
});
await checkHeld("rollback in forward order", s => { s.rollback_order.reverse(); });
await checkHeld("retired before the consumer migrated", s => {
  s.steps.splice(1, 0, s.steps.pop()!);
  s.rollback_order = s.steps.map(step => step.name).reverse();
});
await checkHeld("no check before retirement", s => {
  delete s.workspace!.proof;
  s.workspace!.observations = [];
});
await checkHeld("malformed interface result", s => { Object.assign(s.interface_tests[0]!, { passed: "no" }); });
for (const second of [null, "missing"]) await checkHeld(second ? "unknown second service" : "empty evidence", s => {
  s.workspace!.observations = [];
  delete s.workspace!.proof;
  s.interface_tests = second ? [{ line: goal, needs: [storeStep.name, second], passed: true }] : [];
  s.steps = s.steps.filter(step => step.name === storeStep.name);
  s.rollback_order = [storeStep.name];
  for (const m of s.workspace!.members) if (m.key !== storeStep.name) { delete m.expanded; m.head = m.base; }
});
await checkHeld("missing rollback observation", s => { s.workspace!.observations.pop(); });
await checkHeld("compatibility rows absent", s => { s.workspace!.observations.splice(6); });
await checkHeld("wrong marker", s => { s.workspace!.observations[7]!.output_sha256 = digest("unrelated pass"); });
await checkHeld("mixed versions skipped", s => { s.workspace!.observations[8]!.commits[fulfillment.id] = fixed; });
await checkHeld("wrong step", s => { s.workspace!.observations[11]!.step = goodWorker.name; });
await checkHeld("last rollback stale", s => { s.workspace!.observations.at(-1)!.commits[orders.id] = expanded; });
await checkHeld("callers swapped", s => {
  [s.steps[1], s.steps[2]] = [s.steps[2]!, s.steps[1]!];
  s.rollback_order = s.steps.map(step => step.name).reverse();
});
await checkHeld("duplicate step", s => { s.workspace!.compatibility!.order[1] = goodWorker.name; });
await checkHeld("missing compatibility check", s => { delete s.workspace!.compatibility; s.workspace!.observations.splice(6); });
assert.deepEqual(accepted, [], "invalid signed statements accepted: " + accepted.join(", "));
console.log(`  Rejected ${challenged} internally inconsistent signed statements.`);
// Reproduce the old wire format with a real signature. The six original rows are intact,
// but this statement alone cannot clear a move and is not a fresh VERIFIED result.
const legacy = structuredClone(signed);
delete legacy.workspace!.compatibility;
legacy.workspace!.observations.splice(6);
assert.match(workspacePolicyHold(orders.dir, ws.config, legacy.workspace!)!, /compatibility/);
const signedAgain = async () => {
  const hash = compositeHash(legacy), sig = signReceipt(legacy.run_id, hash), path = join(root, "older.json");
  writeFileSync(path, JSON.stringify({ ...legacy, composite_sha256: hash, verification: { jwt: sig.jwt, kid: sig.kid } }));
  return verifyReceipt(path);
};
const read = await signedAgain();
assert.deepEqual([read.verdict, read.programOutcome], ["VERIFIED", "NOT_PROVEN"]);
legacy.workspace!.observations.pop();
assert.equal((await signedAgain()).verdict, "TAMPERED", "an old format must still require the original rows");
legacy.workspace = structuredClone(good);
legacy.calls.push({ ...workerImport, from: "other" });
const omitted = await signedAgain();
assert.deepEqual([omitted.verdict, omitted.programOutcome], ["VERIFIED", "NOT_PROVEN"]);
legacy.steps[0]!.label = "FAILED";
assert.equal((await signedAgain()).verdict, "TAMPERED", "the historical migration rule cannot excuse another contradiction");
const wrongHead = structuredClone(good);
wrongHead.observations.find(o => o.phase === "final")!.commits[fulfillment.id] = bug;
assert(workspaceHold(wrongHead));
const tamperedFile = join(root, "tampered.json");
writeFileSync(tamperedFile, JSON.stringify({ ...signed, workspace: wrongHead }));
assert.equal((await verifyReceipt(tamperedFile)).verdict, "TAMPERED");
for (const repo of Object.values(original)) assert.equal(git(repo, "status", "--porcelain"), "");
let workspaceFiles: { workspace_composite_file_sha256: string; workspace_signer_sha256: string } | undefined;
if (reportPath) {
  const finalObservation = good.observations.find(o => o.phase === "final");
  assert.equal(finalObservation?.result, "pass");
  const proof = measurements.filter(m => m.check > firstGoodCheck && m.check <= lastGoodCheck && m.head === final);
  assert.equal(proof.length, 1, "exactly one successful broker proof for the final checkout");
  const { observed, restartMs } = proof[0]!;
  // Preserve the original local service proofs before switching to the linked
  // machine journal signer. Only the public workspace key leaves the fixture.
  const archive = join(dirname(reportPath), "cancellation-workspace");
  mkdirSync(archive, { mode: 0o700 });
  const retain = (name: string, bytes: string | Buffer) => {
    assert.equal(basename(name), name);
    writeFileSync(join(archive, name), bytes, { flag: "wx", mode: 0o600 });
    return digest(bytes);
  };
  const key = loadSigningKey(false);
  assert(key);
  const signer_sha256 = retain("signer.pub", createPublicKey(key).export({ format: "pem", type: "spki" }));
  const composite_file_sha256 = retain("composite.json", readFileSync(file));
  assert.equal(compositeHash(signed), signed.composite_sha256);
  assert.equal(signed.steps.length, 4);
  for (const step of signed.steps) {
    assert.equal(step.proofs.length, 1);
    const child = step.proofs[0]!;
    assert.equal(child.receipt, child.part + "-" + step.head + ".json");
    assert.equal(basename(child.receipt), child.receipt);
    assert.equal(retain(child.receipt, readFileSync(join(root, child.receipt))), child.receipt_sha256);
  }
  const retained = await verifyReceipt(join(archive, "composite.json"), {
    pubkey: createPublicKey(readFileSync(join(archive, "signer.pub"))),
  });
  assert.deepEqual([retained.verdict, retained.programOutcome, retained.receiptSha256],
    ["VERIFIED", "VERIFIED", signed.composite_sha256]);
  const workspace = signed.workspace!;
  const ids = [orders.id, ui.id, fulfillment.id];
  assert.deepEqual(workspace.members.map(m => m.id), ids);
  assert.deepEqual(workspace.proof, { assertion: goal, essential: ids,
    script_sha256: retain("cancel.sh", readFileSync(join(orders.dir, "cancel.sh"))) });
  const observations = workspace.observations.slice(0, 6);
  assert.deepEqual(observations.map(o => o.without ?? o.phase), ["base", "expanded", "final", ...ids]);
  const omission = { schema: "loki.enterprise-omission/1", composite_file_sha256, signer_sha256,
    integrity: retained.verdict, program_outcome: retained.programOutcome, members: workspace.members,
    proof: workspace.proof, observations };
  workspaceFiles = { workspace_composite_file_sha256: composite_file_sha256, workspace_signer_sha256: signer_sha256 };
  const report = {
    schema: "loki.enterprise-cancellation/1", evidence: "standalone_offline_fixture", broker: "redis_streams",
    commits: finalObservation!.commits, proof_sha256: good.proof!.script_sha256, composite_sha256: signed.composite_sha256, omission,
    orders: observed.orders, recovery: { ...(observed.recovery as Record<string, unknown>), broker_restart_elapsed_ms: restartMs },
    ordinary_delivery: observed.ordinary_delivery, pending_after_completion: observed.pending_after_completion,
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}
console.log("  Signed local result checked. Substituting the earlier worker commit was rejected.");

if (linked && linkPath && outcomePath) {
  assert(workspaceFiles, "linked order requires the retained workspace proof");
  const proved = good.observations.find(row => row.phase === "final");
  const workspace = Object.fromEntries(Object.entries(original).map(([repo, dir]) => [repo, git(dir, "rev-parse", "HEAD")]));
  for (const [repo, head] of Object.entries(workspace)) assert.equal(head, proved?.commits[repo], "linked order operation requires the verified workspace revision");
  const observer = required("OBSERVER_PIN"), signingPath = required("JOURNAL_KEY_FILE");
  assert(/^[a-f0-9]{64}$/.test(observer) && !/^0+$/.test(observer));
  const signingStat = lstatSync(signingPath);
  assert(signingStat.isFile() && signingStat.nlink === 1 && (signingStat.mode & 0o077) === 0 && realpathSync(signingPath) === signingPath);
  process.env.LOKI_RECEIPT_SIGNING_KEY_FILE = signingPath;
  const journalKey = loadSigningKey(false);
  assert(journalKey, "the machine journal signing key is unavailable");
  const machine_public_key = createPublicKey(journalKey).export({ format: "pem", type: "spki" }).toString();
  assert.equal(digest(machine_public_key), required("TRUST_SHA256"));
  writeFileSync(outcomePath + ".pub.pem", machine_public_key, { flag: "wx", mode: 0o600 });
  assert.notEqual(observer, Buffer.from(createPublicKey(journalKey).export({ format: "jwk" }).x!, "base64url").toString("hex"));
  const journal = outcomePath + ".journal";
  mkdirSync(journal, { mode: 0o700 });
  const { appendShip, newShipId, shipFile } = await import("../../../loki-ts/src/ship/ledger.ts");
  const orderRef = digest(JSON.stringify([linked.invocation_id, linked.request_sha256, "A"]));
  // This is an existing charge from the pinned baseline. The active policy
  // must repair it. Never attribute the original error to the new release.
  const { Database } = await import("bun:sqlite");
  const originalCharge = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e",
    'const p = await import("data:text/javascript;base64," + process.env.POLICY); console.log(p.selectAmount({expected:302,quoted:604}));'],
    { env: { POLICY: linked.before.contents }, cwd: root, timeout: 5000 });
  assert.equal(originalCharge.exitCode, 0);
  assert.equal(originalCharge.stdout.toString().trim(), "604");
  const ledgerPath = join(root, "prior.payment");
  writeFileSync(ledgerPath, "", { flag: "wx", mode: 0o600 });
  const ledger = new Database(ledgerPath, { readwrite: true, create: false });
  const prior_charge = { schema: "loki.offline-prior-charge/1", order_ref: orderRef, request_sha256: linked.request_sha256,
    head: linked.before.head, policy_sha256: linked.before.sha256, release_sha256: linked.merge.baseline_artifact.archive_sha256,
    committed_at: new Date().toISOString(), expected: 302, paid: Number(originalCharge.stdout.toString().trim()), commits: 1 };
  try {
    ledger.exec("pragma journal_mode=delete; create table prior_charge(body text not null); create table ledger(id text primary key, expected integer not null, paid integer not null, commits integer not null, repairs integer not null default 0, recovery_action text unique)");
    ledger.transaction(() => {
      ledger.query("insert into ledger(id,expected,paid,commits) values('A',?,?,1)").run(prior_charge.expected, prior_charge.paid);
      ledger.query("insert into prior_charge values(?)").run(JSON.stringify(prior_charge));
    })();
  } finally { ledger.close(); }
  const prior_charge_sha256 = digest(JSON.stringify(prior_charge));
  const approvedAt = new Date();
  const authorization = newShipId(approvedAt);
  const approver = "offline-order-operator";
  assert.notEqual(approver, linked.admission.actor);
  assert.notEqual(approver, linked.merge.approval.actor);
  appendShip(journal, { id: authorization, at: approvedAt.toISOString(), kind: "yes", commit: linked.after.head,
    environment: "staging", target: "order-monitor", by: approver,
    data: { act: "offline_order_activation", scope: "offline_simulation", request_sha256: linked.request_sha256,
      release_sha256: linked.merge.artifact.archive_sha256, policy_sha256: linked.after.sha256, prior_charge_sha256,
      order_ref: orderRef, subject_sha256: orderRef, admission_sha256: linked.admission_sha256, merge_sha256: linked.merge_sha256, serving_sha256: linked.serving_sha256,
      ...receiverPin(linked.serving) } });
  localActivation = { authorization, orderRef, prior_charge_sha256, publicKey: machine_public_key, journalFile: shipFile(journal),
    receiptSigner: new URL("../../../loki-ts/src/util/receipt_signer.ts", import.meta.url).href,
    request: linked.request_sha256, release: linked.merge.artifact.archive_sha256, serving_sha256: linked.serving_sha256,
    receiverContract: linked.receiverContract, ...receiverPin(linked.serving) };
  const move = "offline-order-" + orderRef.slice(0, 24);
  const { outcomeBoundary, outcomeMessage, admitOutcome, outcomeHistory, outcomePromotion, recordOutcomeHold,
    reportOutcomeRepair, applyLocalOutcomeRepair } = await import("../../../loki-ts/src/ship/business_outcome.ts");
  const { authorizeEnterpriseRecovery } = await import("./enterprise-program.ts");
  const config: ReaderConfig = {
    orderRef, approvedAt: approvedAt.toISOString(), expectation: linked.admission.expectation, serving: linked.serving,
    installation: { move, repository: linked.merge.repo, workspace, request_sha256: linked.request_sha256, prior_charge_sha256,
      deployment_policy_sha256: linked.after.sha256, release_sha256: linked.merge.artifact.archive_sha256,
      admission_sha256: linked.admission_sha256, merge_sha256: linked.merge_sha256, serving_sha256: linked.serving_sha256, observer, authorization,
      ...receiverPin(linked.serving) },
    site: { scope: "offline_simulation", repository: linked.merge.repo, goal_sha256: linked.merge.goal_sha256,
      expectation_sha256: linked.merge.expectation_sha256, composite_sha256: linked.merge.group_receipt_sha256,
      release_sha256: linked.merge.artifact.archive_sha256, move, target: "order-monitor", environment: "staging",
      observer, max_age_s: 300 },
  };
  const current = () => process.env.LOKI_ENTERPRISE_MERGE_INPUT !== undefined &&
    digest(readFileSync(process.env.LOKI_ENTERPRISE_MERGE_INPUT, "utf8")) === linked.merge_sha256 &&
    digest(readFileSync(linked.admissionFile, "utf8")) === linked.admission_sha256 &&
    digest(readFileSync(linked.merge.artifact.archive)) === linked.merge.artifact.archive_sha256 &&
    digest(exactText(linked.servingPath)) === linked.serving_sha256 && linked.retainedExecution();
  const confirmBoundary = (installation: ReaderResult["installation"]) => {
    assert.deepEqual(installation, { ...config.installation, installed_at: installation.installed_at,
      observer_source_sha256: digest(exactText(import.meta.path)) });
    return outcomeBoundary({ ...config.site, deployed_at: installation.installed_at,
      installation_sha256: digest(JSON.stringify(installation)) }, config.expectation);
  };
  const readAndHold = (reading: ReaderWindow): NegativeGate => {
    const boundary = confirmBoundary(reading.installation);
    assert.deepEqual(reading.boundary, boundary);
    const signed = reading.signed, services = verifyServiceWindow(reading.services, signed, digest(outcomeMessage(signed)), observer, orderRef, config.installation);
    assert.deepEqual([signed.generation, signed.value], [1, 1]);
    process.env.LOKI_RECEIPT_SIGNING_KEY_FILE = signingPath;
    try {
      const admitted = admitOutcome(journal, boundary, signed, current);
      const retained = outcomeHistory(journal, boundary);
      assert.deepEqual(retained, [admitted]);
      assert.equal(admitted.state, "missed");
      assert.deepEqual(outcomePromotion(journal, boundary), { state: "held", reason: "missed" });
      const payment = services.counts.payment, service_sha256 = digest(JSON.stringify(reading.services));
      const subject = { activation: authorization, request_sha256: linked.request_sha256, commit: linked.after.head,
        subject_sha256: orderRef, serving_sha256: linked.serving_sha256, service_evidence_sha256: service_sha256,
        adjustment_sha256: adjustmentDigest(orderRef, payment) };
      const decision = recordOutcomeHold(journal, boundary, subject, current);
      assert.equal(decision.miss, admitted.record);
      assert.deepEqual(recordOutcomeHold(journal, boundary, subject, current), decision);
      assert.throws(() => recordOutcomeHold(journal, boundary, { ...subject, adjustment_sha256: digest("changed") }, current));
      const work = join(dirname(required("MERGE_INPUT")), "merge-work");
      assert(current(), "cannot authorize a correction after the original program or consent changes");
      const approval = authorizeEnterpriseRecovery(work, linked.admission, decision);
      const authority = { ...approval, hold: decision.hold };
      try {
        assert(![approver, linked.admission.actor, linked.merge.approval.actor].includes(approval.actor));
        const claim = { miss: admitted.record, reference: approval.id, by: approval.actor };
        assert.throws(() => reportOutcomeRepair(journal, boundary, claim, current));
        assert.throws(() => reportOutcomeRepair(journal, boundary, claim, current, { ...authority, current: () => false }));
        const repair = reportOutcomeRepair(journal, boundary, claim, current, authority);
        assert.deepEqual(reportOutcomeRepair(journal, boundary, claim, current, authority), repair);
        // The isolated customer application requests a correction only after
        // broker recovery. Never give that process the operator's session.
        const apply = (trace: string): RecoveryCredit => {
          assert.deepEqual(JSON.parse(exactText(trace + ".correction-request")), {
            authorization: repair.record, order_ref: orderRef, ...payment, corrected: payment.expected });
          const path = trace + ".payment", stat = lstatSync(path);
          assert(realpathSync(path) === path && stat.isFile() && stat.nlink === 1);
          const openPayment = (readOnly = false) => {
            const file = lstatSync(path);
            assert(realpathSync(path) === path && file.isFile() && file.nlink === 1 &&
              file.dev === stat.dev && file.ino === stat.ino, "the payment store changed");
            const connection = new Database(path, readOnly ? { readonly: true } : { readwrite: true, create: false });
            try {
              connection.exec("PRAGMA busy_timeout = 2000; PRAGMA trusted_schema = OFF");
              connection.exec(readOnly ? "PRAGMA query_only = ON" : "PRAGMA synchronous = FULL");
            }
            catch (error) { connection.close(); throw error; }
            return connection;
          };
          let db = openPayment(), dbOpen = true;
          process.env.LOKI_RECEIPT_SIGNING_KEY_FILE = signingPath;
          try {
            const lost = new Error("lost local settlement reply");
            let writes = 0;
            const adapter = {
              adjustment_sha256: subject.adjustment_sha256,
              read(action: string): "pending" | "applied" | "conflict" {
                const installed = db.query("select order_ref, deployed_at, activation, release_sha256, serving_sha256 from installation").values();
                const prior = db.query("select body from prior_charge").values();
                if (prior.length !== 1 || digest(String(prior[0]![0])) !== prior_charge_sha256) return "conflict";
                const rows = db.query("select id, expected, paid, commits, repairs, recovery_action from ledger").values();
                if (installed.length !== 1 || installed[0]?.[0] !== orderRef || installed[0]?.[1] !== boundary.deployed_at ||
                    installed[0]?.[2] !== authorization || installed[0]?.[3] !== boundary.release_sha256 ||
                    installed[0]?.[4] !== linked.serving_sha256 ||
                    rows.length !== 1 || rows[0]?.[0] !== "A" || rows[0]?.[1] !== payment.expected ||
                    rows[0]?.[3] !== payment.commits) return "conflict";
                if (rows[0][2] === payment.paid && rows[0][4] === 0 && rows[0][5] === null) return "pending";
                return rows[0][2] === payment.expected && rows[0][4] === 1 && rows[0][5] === action ? "applied" : "conflict";
              },
              applyOnce(action: string) {
                const changed = db.transaction(() => {
                  if (!current() || !authority.current() || adapter.read(action) !== "pending") throw new Error("stale correction");
                  return db.query("update ledger set paid=?, repairs=repairs+1, recovery_action=? where id='A' and paid=? and expected=? and commits=? and repairs=0 and recovery_action is null")
                    .run(payment.expected, action, payment.paid, payment.expected, payment.commits).changes;
                }).immediate();
                assert.equal(changed, 1);
                writes++;
                throw lost;
              },
            };
            const reconcile = () => applyLocalOutcomeRepair(journal, boundary, authority, current, adapter);
            assert.throws(() => applyLocalOutcomeRepair(journal, boundary, { ...authority, current: () => false }, current, adapter));
            assert.throws(() => applyLocalOutcomeRepair(journal, boundary, authority, current,
              { ...adapter, adjustment_sha256: digest("wrong amount") }));
            assert.equal(writes, 0);
            assert.throws(reconcile, error => error === lost);
            db.close();
            dbOpen = false;
            db = openPayment(true);
            dbOpen = true;
            assert.equal(adapter.read(approval.action_sha256), "applied", "a new connection must see the original correction");
            assert.equal(adapter.read(digest("unrelated correction")), "conflict");
            const effect = reconcile();
            assert.equal(reconcile(), effect);
            assert.equal(writes, 1, "losing the settlement reply must never repeat a customer action");
            return { hold: decision.hold, miss: decision.miss, repair: repair.record, effect,
              action_sha256: approval.action_sha256, authority_id: approval.id, actor: approval.actor, authority_at: approval.at,
              project: linked.admission.project, move, release_sha256: boundary.release_sha256, order_ref: orderRef,
              boundary_sha256: boundary.boundary_sha256, installation_sha256: boundary.installation_sha256,
              evidence_sha256: service_sha256 };
          } finally { delete process.env.LOKI_RECEIPT_SIGNING_KEY_FILE; if (dbOpen) db.close(); }
        };
        return { admitted, promotion: decision.hold, recovery: repair.record, service_sha256, apply, close: approval.close };
      } catch (error) { approval.close(); throw error; }
    } finally { delete process.env.LOKI_RECEIPT_SIGNING_KEY_FILE; }
  };
  readerLaunch = { keyPath: required("OBSERVER_KEY_FILE"), pin: observer, config, admitNegative: readAndHold };
  linkRun = true;
  delete process.env.LOKI_RECEIPT_SIGNING_KEY_FILE;
  delete process.env.LOKI_ENTERPRISE_JOURNAL_KEY_FILE;
  delete process.env.LOKI_ENTERPRISE_OBSERVER_KEY_FILE;
  const count = measurements.length;
  const result = await runWorkspaceCheck({ repos: ws.config.repos, integration: { command: "sh ./cancel.sh" } }, original, run);
  assert.deepEqual([result?.exitCode, result?.marker, measurements.length], [0, "PASS " + goal, count + 1]);
  const measured = measurements.at(-1)!;
  const { observed, reader, negative } = measured;
  assert(reader && negative?.result, "signed windows, the recorded hold and observed effect are required");
  const { before, after, merge, merge_sha256, admission, admissionFile, admission_sha256 } = linked;
  const paymentStore = readPaymentStore(join(root, `trace-${measured.check}.json.payment`));
  const payment_store_sha256 = digest(paymentStore);
  assert.equal(payment_store_sha256, reader.service_windows[1]?.observation.payment_store_sha256);
  writeFileSync(linkPath + ".payment.sqlite", paymentStore, { flag: "wx", mode: 0o600 });
  const identity = { request_sha256: linked.request_sha256, trace_id: linked.trace_id, invocation_id: linked.invocation_id };
  const report = { schema: "loki.linked-order-operation/1", scope: "isolated_offline_customer_operation",
    ...identity, merge_sha256, admission_sha256, prior_charge, payment_store_sha256, order_ref: orderRef,
    baseline: { head: before.head, policy_sha256: before.sha256 },
    merged: { head: after.head, policy_sha256: after.sha256 },
    workspace_revisions: workspace, workspace_composite_sha256: signed.composite_sha256, ...workspaceFiles,
    observed };
  const orderText = JSON.stringify(report, null, 2) + "\n";
  writeFileSync(linkPath, orderText, { flag: "wx", mode: 0o600 });
  const { installation, windows, service_windows } = reader;
  const boundary = confirmBoundary(installation);
  assert.deepEqual(reader.boundary, boundary);
  assert.equal(windows.length, 2);
  assert.equal(service_windows.length, 2);
  for (const [i, signed] of windows.entries())
    verifyServiceWindow(service_windows[i]!, signed, digest(outcomeMessage(signed)), observer, orderRef, config.installation);
  process.env.LOKI_RECEIPT_SIGNING_KEY_FILE = signingPath;
  assert.deepEqual(outcomeHistory(journal, boundary), [negative.admitted]);
  const records = [{ signed: windows[0]!, admitted: negative.admitted },
    { signed: windows[1]!, admitted: admitOutcome(journal, boundary, windows[1]!, current) }];
  const history = outcomeHistory(journal, boundary);
  assert.deepEqual(history.map(row => row.state), ["missed", "met"]);
  assert.deepEqual(outcomePromotion(journal, boundary), { state: "held", reason: "simulation" });
  const journal_sha256 = createHash("sha256").update(readFileSync(shipFile(journal))).digest("hex");
  assert.deepEqual(history.map(row => row.record), records.map(({ admitted }) => admitted.record));
  const learning_credit = signDeployRecord(linkedCredit(admission, merge, report, boundary, history, digest(orderText), negative.result, service_windows).body, journalKey);
  assert(learning_credit, "learning credit could not be signed");
  writeFileSync(outcomePath, JSON.stringify({ schema: "loki.enterprise-outcome/1", scope: "offline_simulation",
    ...identity, merge_sha256, admission_sha256, order_ref: report.order_ref, installation, boundary, records, service_windows,
    promotion: { record: negative.promotion, status: "held", miss_record: negative.admitted.record },
    recovery_authorization: negative.recovery, recovery: negative.result,
    journal, journal_sha256, machine_public_key, learning_credit, deployment_evidence: "isolated_fixture_activation" }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}
