// No fixture owns a runnable cancellation race across three service histories and two wire formats.
// From a source checkout with Bun, Git and the local dependencies, run: bash tests/min/workspace.sh --cancellation
// The script freezes local and joint checks on the base commits, then runs real code in disposable repositories.
// Default SQLite queue, or --broker for isolated Redis Streams. Both use separate SQLite order and billing files. No external services.
// The real program seal binds measured local test records, not receipts for model runs. All files and the signing key are temporary.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkEnv, runWorkspaceCheck, verifyWorkspace, workspacePolicyHold, type RunCheck } from "../../../loki-ts/src/plan/integrate.ts";
import { workspaceOf } from "../../../loki-ts/src/plan/orders.ts";
import { signReceipt } from "../../../loki-ts/src/util/receipt_signer.ts";
import { compositeHash, sealProgramComposite, workspaceHold, type ProgramStep, type WorkspaceEvidence } from "../../../loki-ts/src/util/composite_seal.ts";
import { proofBlock, label, type Candidate } from "../../../loki-ts/src/util/label_gate.ts";
import { verifyReceipt } from "../../../loki-ts/src/engine10/verify_cmd.ts";

const tmp = realpathSync(process.argv[2]!);
assert.equal(realpathSync(process.env.HOME!), join(tmp, "home"), "use bash tests/min/workspace.sh --cancellation");
const redis = process.argv[3] === "--broker";
const root = join(tmp, "cancel order");
mkdirSync(root);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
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
  const recovered = command("XAUTOCLAIM", "jobs", "delivery", consumer, "0", "0-0", "COUNT", "1")[1][0];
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
      await consume({ read, claim }, { kind, id, attempt: msg.attempts }, key => {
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
db.exec("create table orders(id text primary key, status text, actor text, ships integer default 0); create table deliveries(seq text, id text, kind text, attempt integer)");
bills.exec("create table orders(id text primary key, status text, actor text, refunds integer default 0)");
const stopped = orders("A"), normal = orders("B");
const answer = await cancel(stopped, "Lee");
for (const store of [db, bills]) store.query("insert into orders(id,status,actor) values(?,?,?),('B','ready',null)").run("A", answer.status, answer.by);
const run = (tick, crash = "") => {
  const p = Bun.spawnSync([process.execPath,"--no-install","--no-env-file","-e",${JSON.stringify(deliveryWorker)}],
    { env: { ...process.env, TICK: String(tick), CRASH: crash }, timeout: 5000 });
  if (p.exitCode !== (crash ? 73 : 0)) throw Error("worker failed: " + p.stderr);
};
const effects = () => db.query("select id, status, actor, ships from orders order by id").values().map(
  row => [...row, bills.query("select refunds from orders where id=?").get(row[0]).refunds]);
const refunded = ["A","cancelled","Lee",0,1], shipped = ["B","shipped",null,1,0];
const first = String(publish(stopped.events[1]));
run(0, "A");
assert.deepEqual(effects(), [refunded,["B","ready",null,0,0]]);
${redis ? `
const pendingMessage = () => {
  const pending = command("XPENDING", "jobs", "delivery", "-", "+", "10");
  if (pending.length !== 1 || pending[0][0] !== first || pending[0][1] !== "worker-0" || pending[0][3] !== 1)
    throw Error("original delivery missing from pending list");
  const stream = command("XRANGE", "jobs", "-", "+");
  if (JSON.stringify(stream) !== JSON.stringify([[first, ["event", JSON.stringify(stopped.events[1])]]]))
    throw Error("original cancellation missing or changed");
  const persistence = command("INFO", "persistence");
  if (!persistence.includes("aof_enabled:1") || !persistence.includes("aof_last_write_status:ok"))
    throw Error("append-only persistence unavailable");
  const id = command("INFO", "server").match(/run_id:([0-9a-f]{40})/)?.[1];
  if (!id) throw Error("missing Redis instance ID");
  return id;
};
// The refund is durable, the worker has exited and no second message exists.
const beforeRestart = pendingMessage();
await Bun.write(file + ".interrupt", first);
const { existsSync } = await import("node:fs");
const restarted = file + ".restarted";
for (let i = 0; i < 300 && !existsSync(restarted); i++) await Bun.sleep(20);
if (!existsSync(restarted)) throw Error("timed out waiting for broker restart");
if (pendingMessage() === beforeRestart) throw Error("Redis instance ID unchanged");
run(1);
assert.deepEqual(db.query("select * from deliveries order by rowid").values(), [
  [first,"A","cancelled",1], [first,"A","cancelled",2],
]);
assert.equal(command("XPENDING", "jobs", "delivery")[0], 0);
assert.deepEqual(effects(), [refunded,["B","ready",null,0,0]]);
` : ""}
const second = String(publish(normal.events[0]));
run(${redis ? 2 : 1}, "B");
assert.deepEqual(effects(), [refunded,shipped]);
// Publish the older ready event last, followed by separate copies of both
// original messages. Their delivery IDs differ from the crash redeliveries.
const late = String(publish(stopped.events[0]));
const duplicate = String(publish(stopped.events[1]));
const ordinary = String(publish(normal.events[0]));
assert.equal(new Set([first, second, late, duplicate, ordinary]).size, 5);
run(${redis ? 3 : 2});
run(${redis ? 4 : 3}); // An empty restart must do nothing.
assert.deepEqual(db.query("select * from deliveries order by rowid").values(), [
  [first,"A","cancelled",1], [first,"A","cancelled",2],
  [second,"B","ready",1], [second,"B","ready",2],
  [late,"A","ready",1], [duplicate,"A","cancelled",1], [ordinary,"B","ready",1],
]);
${redis ? 'assert.equal(command("XPENDING", "jobs", "delivery")[0], 0);' :
  'assert.equal(queue.query("select count(*) n from jobs where done=0").get().n, 0); queue.close();'}
assert.deepEqual(effects(), [refunded,shipped]);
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
const orders = create("orders", api("old"), apiTest, { "loki.yaml": config, "cancel.sh": joint, "compat.sh": compatibility, "twin.sh": compatibility, "retire.mjs": retireTest });
const ui = create("store", store(false), storeTest);
const fulfillment = create("fulfillment", worker("old"), workerTest);
const ws = workspaceOf(orders.dir, process.env, "checkout");
assert(ws && !ws.missing.length && !ws.outside.length);
// Keep diagnostics separate from the one-line marker. A crash or a different assertion must not count as finding the planted bug.
let failure: unknown, checks = 0;
const run: RunCheck = async (cwd, cmd) => {
  failure = undefined;
  const trace = join(root, "trace-" + ++checks + ".json");
  const env = { ...checkEnv(process.env), CANCELLATION_TRACE: trace };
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
  let restarted = false;
  let proc: { exitCode: number; stdout: string; stderr: string };
  try {
    if (server) await ready(server);
    proof = runProof();
    const output = Promise.all([proof.exited, new Response(proof.stdout).text(), new Response(proof.stderr).text()]);
    while (server && proof.exitCode === null && proof.signalCode === null) {
      if (!existsSync(trace + ".interrupt")) {
        await Bun.sleep(10);
        continue;
      }
      if (server.exitCode !== null || server.signalCode !== null) throw Error("broker exited before interruption");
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
      writeFileSync(trace + ".restarted", "ready", { flag: "wx", mode: 0o600 });
      restarted = true;
      break;
    }
    const [exitCode, stdout, stderr] = await output;
    if (useBroker && exitCode === 0 && !restarted) throw Error("proof skipped broker interruption");
    if (useBroker && exitCode !== 0 && !existsSync(trace)) throw Error("broker proof failed: " + stderr);
    proc = { exitCode, stdout, stderr };
  } catch (error) {
    if (useBroker) console.error(error);
    throw error;
  } finally {
    for (const child of [proof, server]) {
      if (!child) continue;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await child.exited;
    }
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
const good = await observe(final, fixed, true);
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
const changedScript = commit(orders.dir, "Attempt to replace the owner's check", { "compat.sh": "echo 'PASS " + ordinary + "'\n" });
const changed = await verifyWorkspace(ws, pinned.map(m => m.key === "." ? { ...m, head: changedScript } : m), join(root, "checks"), never, undefined, order);
assert.match(changed.evidence.held!, /fixed, tracked file/);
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
writeFileSync(file, JSON.stringify({ ...signed, workspace: wrongHead }));
assert.equal((await verifyReceipt(file)).verdict, "TAMPERED");
for (const repo of Object.values(original)) assert.equal(git(repo, "status", "--porcelain"), "");
console.log("  Signed local result checked. Substituting the earlier worker commit was rejected.");
