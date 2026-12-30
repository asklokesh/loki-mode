// Driver for tests/min/control-ui.sh: the Control Plane work queue (lane B1, LOKI_QUEUE=control). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-tenancy.ts owns auth and organisations and control-ui.ts the dashboard; no fixture owns the queue store, its routes, or
// `loki queue` with a Control Plane. Store legs call routes/queue.ts with a fake clock; route legs use createApp in-process; CLI legs call
// runQueue with the app's fetch and a stub runner (no model run, no `loki start`). Mode `worker` is the separate process the two-process proof in
// control-ui.sh starts: the real `loki queue work` loop against a real server, with a stub runner.
// Usage: bun control-queue.ts <repo root> <temp dir>
//        bun control-queue.ts worker <repo root> <control url> <checkout dir> <out file> <stop file>
//        bun control-queue.ts hammer <repo root> <db file>
//
// Planted defects (run 2026-12-09 on rel-ent-b1, each applied to one file and restored with git checkout, git status clean after; files are
// packages/control-plane/src/server/routes/queue.ts unless named; the legs that went red):
//   P3 lease ignores the per-repository cap: Q5, Q10. P4 lease ignores the overall cap: Q5. P5 the lease token is not checked: Q6, Q7.
//   P6 an expired lease counts no attempt: Q7, C6. P7 enqueue skips the dedupe lookup: Q2, C2. P8 a credential-like request field is stored: Q3.
//   P9 the routes mount with the switch off: R1, C3. P10 auth.ts: a queue route left out of ROUTE_SCOPES: R3. P11 a store error escapes the route: R4.
//   P12 loki-ts commands/queue.ts reads the switch as always on: C1. P13 queue.ts takes a 404 server as a queue: C3. P14 queue.ts moves no file
//   items: C4. P15 queue.ts gives the run no LOKI_CHANGE_ID: C5. P16 queue.ts completes the item on a stop: C6. P17 queue.ts does not stop the
//   run when the lease is lost: C7. P18 queue.ts does not qualify #N: C2, C4, C5, C8. P19 finished items are never removed: Q9.
//   After review (advisor): P20 queue.ts controlQueue rethrows a store failure instead of using the file queue: C9. P21 queue.ts asks the governor
//   before the queued check: C10. P22 schema.ts without queue_items_finished and queue_items_dedupe (0011 regenerated): Q10.
//   Cross-process (control-ui.sh): P2 lease without a transaction and without the state guard on its update: the two-server proof finds an item
//   held twice. P1 lease without a transaction stays GREEN at normal speed (the count-to-update window is a few microseconds of synchronous
//   code); P1b the same with a 2 ms pause between the cap count and the update: the proof sees 4 leased against a cap of 3 (red); P1c the
//   transaction kept with the same pause: green. The store race leg (four hammer processes) goes red under P2 (an item held twice) and stays
//   green under P1b. Trigger server and consumer plants (trigger-server.sh): see its header; each turned its own leg red on 2026-12-09.
//   Sealed replay (rel-hub-final, 2026-12-09): campaigns.ts addItems refusing a replayed batch on a sealed campaign again (the old 409) turns K2 red.
import { existsSync, fstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const mode = process.argv[2] === "worker" || process.argv[2] === "hammer" ? process.argv[2] : "legs";
const ROOT = mode === "legs" ? process.argv[2]! : process.argv[3]!;
const CP = join(ROOT, "packages/control-plane/src");
const queueCmd = await import(join(ROOT, "loki-ts/src/commands/queue.ts"));
const stubGovernor = async () => ({ ok: true, hold: false, reason: "ok" });

if (mode === "worker") {
  // One worker process: runs `loki queue work` (runQueue) until <stop file> exists, each item a stub run of 20 to 60 ms; appends each item id it ran.
  const [, , , , url, checkout, outFile, stopFile] = process.argv as string[];
  const stop = new AbortController();
  const t = setInterval(() => { if (existsSync(stopFile!)) { clearInterval(t); stop.abort(); } }, 50);
  writeFileSync(`${outFile}.ready`, "");
  const rc = await queueCmd.runQueue(["work", "--no-pr"], {
    lokiDir: join(checkout!, ".loki"), governor: stubGovernor, out: () => {}, err: () => {},
    runner: async (ref: string) => { await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 40))); writeFileSync(outFile!, `${ref}\n`, { flag: "a" }); return { rc: 0, output: "" }; },
    control: { env: { ...process.env, LOKI_QUEUE: "control", LOKI_CONTROL_URL: url!, LOKI_QUEUE_POLL_SEC: "0.05", LOKI_QUEUE_LEASE_SEC: process.env.B2_WORKER_LEASE_SEC ?? "300" }, cwd: checkout!, stop: stop.signal, owner: `w-${process.pid}` },
  });
  process.exit(rc);
}

if (mode === "hammer") {
  // One process of the store race test: lease and finish as fast as possible on a shared SQLite file with a cap of 1 at once, until the queue is
  // empty. A lease that is not one immediate transaction lets two processes count 0 leased together and both take an item.
  const [, , , , dbPath] = process.argv as string[];
  const Qh = await import(join(CP, "server/routes/queue.ts"));
  const { Database } = await import("bun:sqlite");
  const db = new Database(dbPath!); db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  const lim = { maxActive: 1, maxActivePerRepo: 1, maxOpen: 100_000, retentionDays: 30 };
  let idle = 0;
  while (idle < 200) {
    let r; try { r = Qh.lease(db, { owner: `h-${process.pid}` }, { limits: lim }); } catch { continue; }
    if (!r.body.item) { if (r.body.reason === "empty" && !db.query("select 1 from queue_items where state in ('queued', 'leased') limit 1").get()) break; idle++; continue; }
    idle = 0;
    const until = performance.now() + Math.random() * 0.5; while (performance.now() < until) { /* hold the lease briefly */ }
    Qh.finish(db, r.body.item.id, "complete", { lease_token: r.body.lease_token });
  }
  process.exit(0);
}

const T = process.argv[3]!;
const Q = await import(join(CP, "server/routes/queue.ts"));
const { createApp } = await import(join(CP, "server/app.ts"));
const auth = await import(join(CP, "server/auth.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const people = await import(join(CP, "db/people.ts"));
const { dbOf, openDb } = await import(join(CP, "db/migrate.ts"));
const { PgDatabase } = await import(join(CP, "db/pg.ts"));

const out: string[] = [];
// A leg that never finishes (a planted defect can leave a worker polling forever) fails by name: after 240 s the legs so far are printed with one
// FAIL for the leg still running, and the driver exits 1.
let current = "";
const END_S = process.env.LOKI_TEST_PG ? 900 : 240; // on Postgres every store is a database made and migrated for its leg: 238 s for the whole file on a busy machine
setTimeout(() => { for (const l of out) console.log(l); console.log(`FAIL ${current}: did not finish within ${END_S} s`); process.exit(1); }, END_S * 1000).unref();
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(() => { current = name; }).then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const captured: string[] = [];
process.stderr.write = ((s: string | Uint8Array) => { captured.push(String(s)); return true; }) as typeof process.stderr.write;

const GUARD_STDERR = (pid: number, dir: string) => `\x1b[0;31mError: another loki run (pid ${pid}) is active in this checkout (${dir}).\x1b[0m\n\x1b[1;33mRunning several issues at once from ONE checkout + shared .loki/ collides on worktrees and branches.\x1b[0m\n\x1b[1;33mGive each issue its own worktree AND state dir, e.g.:\x1b[0m\n\x1b[1;33m  git worktree add ../repo-issue-N -b loki/issue-N && (cd ../repo-issue-N && LOKI_DIR="$PWD/.loki" loki start owner/repo#N --pr --detach)\x1b[0m\n\x1b[1;33mSee 'skills/github-integration.md' (Multiple issues at once). Override with LOKI_ALLOW_SHARED_CHECKOUT=1.\x1b[0m\n`;
let n = 0;
const store = () => { const dir = join(T, `s-${++n}`); mkdirSync(dir, { recursive: true }); return openDb(join(dir, "control.db")).sqlite; };
// Check the indexes actually visited on the populated fixture. Refresh statistics
// for the bulk load without changing planner settings or forcing index scans.
function plans(db: ReturnType<typeof store>, table: "queue_items" | "campaign_items") {
  if (!(db instanceof PgDatabase)) return (sql: string, ...args: string[]) => JSON.stringify(db.query(`explain query plan ${sql}`).all(...args));
  db.exec(`analyze ${table}`);
  type Node = { "Node Type": string; "Index Name"?: string; "Actual Loops": number; Plans?: Node[] };
  return (sql: string, ...args: string[]) => {
    const row = db.query(`explain (analyze, format json) ${sql}`).get(...args) as { "QUERY PLAN": { Plan: Node }[] };
    const plan = row["QUERY PLAN"][0]!.Plan, indexes: string[] = [];
    const visit = (node: Node) => {
      if (!node["Actual Loops"]) return;
      ok(node["Node Type"] !== "Seq Scan", `sequential scan: ${sql}`);
      if (node["Index Name"]) indexes.push(node["Index Name"]);
      node.Plans?.forEach(visit);
    };
    visit(plan);
    return indexes.join(" ");
  };
}
const at = (s: number) => new Date(Date.UTC(2026, 11, 9, 10, 0, 0) + s * 1000);
const LIM = { maxActive: 4, maxActivePerRepo: 2, maxOpen: 10_000, retentionDays: 30 };
const add = (db: unknown, ref: string, o: Record<string, unknown> = {}, s = 0) => Q.enqueue(db, { kind: "start", ref, repo: ref.includes("#") && ref.includes("/") ? ref.split("#")[0] : null, ...o }, { now: at(s), limits: LIM });
const actions = (db: { query: (s: string) => { all: () => unknown[] } }) => db.query("select kind, target, result from actions where kind like 'queue.%' order by id").all() as { kind: string; target: string; result: string }[];

// ---------- store ----------
await leg("Restart preserves long leases and shared deadlines, and fences a replaced worker", async () => {
  const { PgDatabase } = await import(join(CP, "db/pg.ts"));
  const db = store(), shared = db instanceof PgDatabase;
  const take = (owner: string, time: number, seconds: number) =>
    Q.lease(db, { owner, lease_seconds: seconds }, { now: at(time), limits: LIM }).body;
  add(db, "acme/api#81");
  const long = take("long", 0, 3600);
  add(db, "acme/api#82");
  const first = take("first", 0, 5);
  eq(Q.standStill(db, at(1)), shared ? 0 : 1, "only SQLite grants grace");
  eq(Q.standStill(db, at(6)), shared ? 0 : 1, "second startup");
  const deadline = (id: string) => db.query("select lease_expires_at from queue_items where id = ?").get(id).lease_expires_at;
  eq(deadline(long.item.id), at(3600).toISOString(), "long deadline preserved");
  const expires = shared ? 5 : 306;
  eq(deadline(first.item.id), at(expires).toISOString(), "original shared deadline or standalone grace");
  eq(take("early", expires - 1, 60).item, null, "no premature lease");
  const second = take("second", expires + 1, 60);
  eq(second.item.id, first.item.id, "expired work reissued");
  eq(second.lease_epoch, first.lease_epoch + 1, "new lease epoch");
  const stale = { lease_token: first.lease_token, lease_epoch: first.lease_epoch };
  eq(Q.heartbeat(db, first.item.id, stale, { now: at(expires + 2) }).status, 409, "stale renewal refused");
  eq(Q.finish(db, first.item.id, "complete", stale, { now: at(expires + 2) }).status, 409, "stale completion refused");
  eq(deadline(second.item.id), at(expires + 61).toISOString(), "new lease intact");
});

await leg("Q1 enqueue: the server mints the id, the item is queued, change_id comes from the issue (A1 rule), one queue.enqueue actions row", async () => {
  const db = store();
  const r = add(db, "acme/api#7", { request: { pr: true } });
  eq(r.status, 201, "status"); ok(/^q-[0-9a-f-]{36}$/.test(r.body.item.id), `id ${r.body.item.id}`);
  eq([r.body.item.state, r.body.item.repo, r.body.item.attempts], ["queued", "acme/api", 0], "fields");
  ok(/^chg-[0-9a-f]{20}$/.test(r.body.item.change_id), `change_id ${r.body.item.change_id}`);
  const { changeIdFor } = await import(join(ROOT, "loki-ts/src/engine10/events.ts"));
  eq(r.body.item.change_id, changeIdFor({ issueRef: "https://github.com/ACME/api/issues/7", runId: "x" }), "the change id a run of this issue records");
  eq(actions(db).map((a) => [a.kind, a.target]), [["queue.enqueue", r.body.item.id]], "actions");
  ok(!("lease_token_sha256" in r.body.item), "item shows no lease hash");
});
await leg("Q83 a lost provider reply holds the operation for reconciliation without a second charge", async () => {
  for (const ending of ["expiry", "release", "wait", "fail", "complete", "hold", "cancel"]) {
    const db = store();
    const op = { request: { provider_operation_id: "order-42" } };
    const ref = "acme/api#42";
    const { id, max_attempts } = add(db, ref, op).body.item;
    eq(max_attempts, 1, "single-use budget");
    eq(add(db, ref, { ...op, max_attempts: 2 }).status, 400, "reject retries");
    eq(add(db, "acme/api#43", op).status, 409, "same operation, new issue");
    eq(Q.lease(db, { owner: "legacy" }, { now: at(1) }).body.item, null, "legacy worker cannot take it");
    const take = (owner: string, time: number) => Q.lease(db, { owner, can: ["provider_operation"], lease_seconds: 1 }, { now: at(time) }).body;
    const lease = take("first", 1);
    const charges: string[] = [lease.item.request.provider_operation_id];
    const auth = { lease_token: lease.lease_token };
    if (ending === "release" || ending === "wait") Q.release(db, id, { ...auth, provider_wait: ending === "wait" }, { now: at(1) });
    if (ending === "fail" || ending === "complete") Q.finish(db, id, ending, { ...auth, result: { receipt: "untrusted" } }, { now: at(1) });
    if (ending === "hold") Q.hold(db, id, { ...auth, reason: "lost", cause: "unknown_act" }, { now: at(1) });
    if (ending === "cancel") Q.cancel(db, id, { now: at(1) });
    const other = take("second", 3);
    if (other.item) charges.push(other.item.request.provider_operation_id);
    eq(charges, ["order-42"], ending);
    eq([Q.unhold(db, id).body.code, Q.finish(db, id, "complete", auth).status], ["reconciliation_required", 409], "no blind replay");
    eq((await Q.reconcileOperation(db, id, async () => null)).status, 409, "receipt unavailable");
    eq((await Q.reconcileOperation(db, id, async () => { throw new Error("offline"); })).status, 409, "lookup failed");
    eq((await Q.reconcileOperation(db, id, async () => ({ operation: "other", receipt: "r1" }))).status, 409, "wrong operation");
    eq([take("third", 4).item, add(db, ref, op).body.item.held_cause], [null, "unknown_act"], "review persists");
    const result = await Q.reconcileOperation(db, id, async (repo: string, operation: string) =>
      repo === "acme/api" && charges.includes(operation) ? { operation, receipt: "r1" } : null);
    eq([result.body.item.state, result.body.item.result.receipt], ["done", "r1"], "provider confirmed");
    const future = Math.ceil((Date.now() - at(0).getTime()) / 1000) + 90 * 86400;
    eq(add(db, ref, op, future).body.code, "operation_reserved", "operation identity survives retention");
    eq(db.query("select request from queue_items where id = ?").get(id), null, "request expired");
    eq(db.query("select length(digest) n from queue_operation_keys").get(), { n: 64 }, "only a digest remains");
    db.close();
  }
});
await leg("Q2 dedupe: a retried enqueue returns the item (200, deduped), also after it finished (review M3); another ref under the key is 409; one open item per issue", () => {
  const db = store();
  const a = add(db, "acme/api#1", { dedupe_key: "k" }), b = add(db, "acme/api#1", { dedupe_key: "k" });
  eq([a.status, b.status, b.body.deduped, b.body.item.id], [201, 200, true, a.body.item.id], "retry");
  eq(add(db, "acme/api#2", { dedupe_key: "k" }).status, 409, "conflict");
  const l = Q.lease(db, { owner: "w" }, { now: at(1), limits: LIM });
  eq(Q.finish(db, l.body.item.id, "complete", { lease_token: l.body.lease_token }, { now: at(2) }).status, 200, "complete");
  const c = add(db, "acme/api#1", { dedupe_key: "k" }, 3);
  eq([c.status, c.body.deduped, c.body.item.id, c.body.item.state], [200, true, a.body.item.id, "done"], "review M3: a replay after it ran answers with the finished item");
  eq(add(db, "acme/api#1", { dedupe_key: "k2" }, 4).status, 201, "a new key for the same issue after it ran queues it again");
  eq(add(db, "acme/api#1", { dedupe_key: "k3" }, 5).body.deduped, true, "while that one is open, a second add of the issue answers with it");
  eq((db.query("select count(*) n from queue_items").get() as { n: number }).n, 2, "rows");
});
await leg("Q3 a request field that looks like a credential or a reply URL is refused (400) and nothing is stored; bad kind, repo and key are 400", () => {
  const db = store();
  eq(add(db, "acme/api#1", { request: { response_url: "https://hooks.slack.com/x" } }).body.code, "secret_refused", "response_url (the redactor leaves it alone)");
  eq(add(db, "acme/api#1", { request: { reply: { session_cookie: "abc" } } }).body.code, "secret_refused", "nested session_cookie");
  eq(add(db, "acme/api#1", { request: { nested: { api_key: "k" } } }).body.code, "secret_refused", "nested api_key");
  eq(Q.enqueue(db, { kind: "deploy", ref: "x" }).status, 400, "kind");
  eq(Q.enqueue(db, { kind: "start", ref: "x", repo: "not a repo" }).status, 400, "repo");
  eq(Q.enqueue(db, { kind: "start", ref: "x", dedupe_key: "has space" }).status, 400, "key");
  eq((db.query("select count(*) n from queue_items").get() as { n: number }).n, 0, "nothing stored");
});
await leg("Q11 review M2: a start item's ref is an issue (owner/repo#N or #N); flags, paths, free text and #0 are refused (400 bad_ref); a trigger.job needs a spec that is not dash-leading", () => {
  const db = store();
  for (const ref of ["--dangerously-skip-permissions", "-h", "./prd.md", "/etc/passwd", "../../x", "fix the login bug", "#0", "acme/api#", "-x/y#1", "acme/..#3", "acme/api#3 --pr"])
    eq(Q.enqueue(db, { kind: "start", ref }).body.code, "bad_ref", JSON.stringify(ref));
  for (const [ref, repo] of [["acme/api#3", "acme/api"], ["#12", "checkout.local/abc"], ["a.b/.github#1", "a.b/.github"]]) eq(Q.enqueue(db, { kind: "start", ref, repo }).status, 201, ref!);
  eq(Q.enqueue(db, { kind: "trigger.job", ref: "x", request: { spec: "--help" } }).body.code, "bad_spec", "dash spec");
  eq(Q.enqueue(db, { kind: "trigger.job", ref: "x", request: {} }).body.code, "bad_spec", "no spec");
  eq(Q.enqueue(db, { kind: "trigger.job", ref: "fix it", request: { spec: "fix it" } }).body.code, "bad_job_id", "no job_id");
  eq(Q.enqueue(db, { kind: "trigger.job", ref: "fix it", request: { spec: "fix it", job_id: "../../x" }, dedupe_key: "trigger:../../x" }).body.code, "bad_job_id", "job_id shape");
  eq(Q.enqueue(db, { kind: "trigger.job", ref: "fix it", request: { spec: "fix it", job_id: "AbCdEfGhIjKlMn_-" }, dedupe_key: "trigger:other0000000000" }).body.code, "bad_job_id", "key names another job");
  eq(Q.enqueue(db, { kind: "trigger.job", ref: "fix it", request: { spec: "fix it", job_id: "AbCdEfGhIjKlMn_-" }, dedupe_key: "trigger:AbCdEfGhIjKlMn_-" }).status, 201, "trigger brief");
});
await leg("Q12 review S3: a repository spelled in another case or with .git is the same repository: one item, one cap, one lease filter", () => {
  const db = store(), lim = { ...LIM, maxActivePerRepo: 1 };
  const a = Q.enqueue(db, { kind: "start", ref: "ACME/Api.git#3", repo: "Acme/API.git" }, { limits: lim });
  eq([a.body.item.ref, a.body.item.repo], ["acme/api#3", "acme/api"], "normalized");
  eq(Q.enqueue(db, { kind: "start", ref: "acme/api#3", repo: "acme/api" }, { limits: lim }).body.deduped, true, "same issue");
  Q.enqueue(db, { kind: "start", ref: "acme/api#4", repo: "ACME/api" }, { limits: lim });
  eq(Q.lease(db, { owner: "w", repo: "ACME/Api.git" }, { limits: lim }).body.item.ref, "acme/api#3", "filter");
  eq(Q.lease(db, { owner: "w", repo: "acme/api" }, { limits: lim }).body.reason, "limit_repo", "one cap");
  eq(Q.listItems(db, { repo: "Acme/Api.git" }).body.total, 2, "list filter");
});
await leg("Q13 review S6: a brief with a token, a key or a password is refused (400 secret_refused) and nothing is stored; a fail reason with one is stored and audited redacted", () => {
  const db = store(), tok = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789AB";
  for (const spec of [`fix it with ${tok}`, "use AKIA" + "IOSFODNN7EXAMPLE", "password=hunter2xyz"]) eq(Q.enqueue(db, { kind: "trigger.job", ref: "job", request: { spec } }).body.code, "secret_refused", spec.slice(0, 12));
  eq(Q.enqueue(db, { kind: "trigger.job", ref: `brief ${tok}`, request: { spec: "fine" } }).body.code, "secret_refused", "ref");
  eq((db.query("select count(*) n from queue_items").get() as { n: number }).n, 0, "nothing stored");
  add(db, "acme/api#1");
  const l = Q.lease(db, { owner: "w" }, { limits: LIM });
  Q.finish(db, l.body.item.id, "fail", { lease_token: l.body.lease_token, error: `push refused for ${tok}`, result: { note: tok } });
  const all = JSON.stringify(db.query("select * from queue_items").all()) + JSON.stringify(db.query("select * from actions").all());
  ok(!all.includes(tok) && all.includes("[REDACTED:GITHUB_TOKEN]"), "redacted in the item and the actions rows");
});
await leg("Q4 lease takes the highest priority, then the oldest; returns a token once; the item is leased with an expiry; one queue.lease row", () => {
  const db = store();
  const a = add(db, "acme/api#1", {}, 0), b = add(db, "acme/api#2", {}, 1), c = add(db, "acme/web#3", { priority: 5 }, 2);
  const l1 = Q.lease(db, { owner: "w1", lease_seconds: 60 }, { now: at(10), limits: LIM });
  eq(l1.body.item.id, c.body.item.id, "priority first");
  ok(typeof l1.body.lease_token === "string" && l1.body.lease_token.length >= 32, "token");
  eq([l1.body.item.state, l1.body.item.lease_owner, l1.body.item.lease_expires_at], ["leased", "w1", at(70).toISOString()], "leased fields");
  eq(Q.lease(db, { owner: "w2" }, { now: at(11), limits: LIM }).body.item.id, a.body.item.id, "then oldest");
  eq(Q.lease(db, { owner: "w3" }, { now: at(12), limits: LIM }).body.item.id, b.body.item.id, "then next");
  eq(Q.lease(db, { owner: "w4" }, { now: at(13), limits: LIM }).body, { item: null, reason: "empty" }, "empty");
  eq(actions(db).filter((x) => x.kind === "queue.lease").length, 3, "lease rows");
  ok(!JSON.stringify(db.query("select * from actions").all()).includes(l1.body.lease_token), "token never in actions");
  ok(!JSON.stringify(db.query("select * from queue_items").all()).includes(l1.body.lease_token), "token stored only as a hash");
});
await leg("Q5 caps: overall (limit_total) and per repository (limit_repo) are counted in the lease; a capped repository's items are passed over, not lost", () => {
  const db = store(), lim = { ...LIM, maxActive: 3, maxActivePerRepo: 1 };
  for (const r of ["acme/api#1", "acme/api#2", "acme/web#1", "acme/ops#1", "acme/ops#2"]) add(db, r);
  const L = (o: Record<string, unknown> = {}) => Q.lease(db, { owner: "w", ...o }, { now: at(5), limits: lim });
  eq(L().body.item.ref, "acme/api#1", "1"); eq(L().body.item.ref, "acme/web#1", "2 skips api"); eq(L().body.item.ref, "acme/ops#1", "3");
  eq(L().body.reason, "limit_total", "total cap");
  eq(L({ repo: "acme/api" }).body.reason, "limit_total", "total cap with a repo filter");
  const db2 = store(); for (const r of ["acme/api#1", "acme/api#2"]) add(db2, r);
  Q.lease(db2, { owner: "w" }, { now: at(5), limits: lim });
  eq(Q.lease(db2, { owner: "w", repo: "acme/api" }, { now: at(5), limits: lim }).body.reason, "limit_repo", "repo cap");
  eq(Q.lease(db2, { owner: "w" }, { now: at(5), limits: lim }).body.reason, "limit_repo", "only capped items left");
});
await leg("Q6 fence: heartbeat, complete and fail need the lease token and a leased item (409 lease_lost otherwise); cancel stops a held lease", () => {
  const db = store(); add(db, "acme/api#1"); add(db, "acme/api#2");
  const l = Q.lease(db, { owner: "w" }, { now: at(1), limits: LIM }), id = l.body.item.id;
  eq(Q.heartbeat(db, id, { lease_token: "wrong" }, { now: at(2) }).status, 409, "wrong token");
  eq(Q.heartbeat(db, id, { lease_token: l.body.lease_token, lease_seconds: 100 }, { now: at(2) }).body.lease_expires_at, at(102).toISOString(), "beat extends");
  eq(Q.finish(db, id, "complete", { lease_token: "wrong" }).status, 409, "complete wrong token");
  eq(Q.finish(db, id, "complete", { lease_token: l.body.lease_token, result: { rc: 0 } }, { now: at(3) }).body.item.state, "done", "complete");
  eq(Q.finish(db, id, "fail", { lease_token: l.body.lease_token }).status, 409, "fail after done");
  const l2 = Q.lease(db, { owner: "w" }, { now: at(4), limits: LIM });
  eq(Q.cancel(db, l2.body.item.id, { now: at(5) }).body.item.state, "cancelled", "cancel leased");
  eq(Q.heartbeat(db, l2.body.item.id, { lease_token: l2.body.lease_token }).body.code, "lease_lost", "beat after cancel");
  eq(Q.cancel(db, l2.body.item.id).status, 409, "cancel finished");
  eq(Q.heartbeat(db, "q-none", { lease_token: "x" }).status, 404, "unknown item");
});
await leg("Q14 review N2: the lease token hash is compared in constant time", () => {
  const src = readFileSync(join(CP, "server/routes/queue.ts"), "utf8");
  ok(/!sameHash\(sha\(token\), r\.lease_token_sha256\)/.test(src) && /timingSafeEqual\(x, y\)/.test(src) && !/sha\(token\) !== r\.lease_token_sha256/.test(src), "held() compares with timingSafeEqual");
});
await leg("Q7 expiry: an expired lease returns the item to queued with one more loss and no attempt used (old token now 409), and the third loss holds it for a person (13.5.0)", () => {
  const db = store(); add(db, "acme/api#1", { max_attempts: 2 });
  const l1 = Q.lease(db, { owner: "dead", lease_seconds: 10 }, { now: at(0), limits: LIM });
  const l2 = Q.lease(db, { owner: "w2", lease_seconds: 10 }, { now: at(11), limits: LIM });
  eq([l2.body.item.id, l2.body.item.attempts, l2.body.item.losses, l2.body.item.lease_owner], [l1.body.item.id, 0, 1, "w2"], "re-leased");
  eq(Q.finish(db, l1.body.item.id, "complete", { lease_token: l1.body.lease_token }).status, 409, "the dead worker's token");
  eq(Q.lease(db, { owner: "w3", lease_seconds: 10 }, { now: at(22), limits: LIM }).body.item?.losses, 2, "the second loss: it goes back again");
  eq(Q.lease(db, { owner: "w4" }, { now: at(33), limits: LIM }).body.item, null, "the third loss: nobody is given it");
  const r = db.query("select state, attempts, losses, held_cause, held_reason, last_error from queue_items").get() as { state: string; attempts: number; losses: number; held_cause: string; held_reason: string; last_error: string };
  eq([r.state, r.attempts, r.losses, r.held_cause], ["queued", 0, 3, "lost_three_times"], "held, not failed"); ok(r.last_error.includes("expired") && r.held_reason.startsWith("Lost three times with no new checkpoint"), `${r.last_error} / ${r.held_reason}`);
  eq(actions(db).filter((a) => a.kind === "queue.expire").map((a) => a.result), ["requeued", "requeued", "held"], "expire rows");
});
// steady repair 3 (C3, C4). lost(): one lease that reports the given checkpoints and is then left to expire
const lost = (db: unknown, s: number, ...beats: Record<string, unknown>[]) => {
  const l = Q.lease(db, { owner: "w", lease_seconds: 10 }, { now: at(s), limits: LIM });
  for (const b of beats) eq(Q.heartbeat(db, l.body.item.id, { lease_token: l.body.lease_token, lease_seconds: 10, ...b }, { now: at(s + 1) }).status, 200, "beat");
  return l;
};
const endOf = (db: { query: (s: string) => { get: () => unknown } }) => db.query("select state, losses, held_cause, not_now_since from queue_items").get() as { state: string; losses: number; held_cause: string | null; not_now_since: string | null };
const A = "a".repeat(40), B = "b".repeat(40);
await leg("G1 C3 an id seen before is not progress: A and B, then A, then B, each lease lost, is held at the third loss", () => {
  const db = store(); add(db, "acme/api#1");
  lost(db, 0, { checkpoint: A }, { checkpoint: B });
  lost(db, 20, { checkpoint: A });
  lost(db, 40, { checkpoint: B });
  eq(Q.lease(db, { owner: "w" }, { now: at(60), limits: LIM }).body.item, null, "nobody is given it");
  eq([endOf(db).state, endOf(db).losses, endOf(db).held_cause], ["queued", 3, "lost_three_times"], "held");
  eq(actions(db).filter((a) => a.kind === "queue.checkpoint").length, 2, "one row for each new id");
});
await leg("G2 C3 a new id with the same count is not progress", () => {
  const db = store(); add(db, "acme/api#1");
  ["1", "2", "3"].forEach((c, i) => lost(db, i * 20, { checkpoint: c.repeat(40), checkpoint_n: 1 }));
  Q.lease(db, { owner: "w" }, { now: at(60), limits: LIM });
  eq([endOf(db).losses, endOf(db).held_cause], [3, "lost_three_times"], "held");
});
await leg("G3 C3 a higher count is progress: losses and the not-now stretch start again; a count that is no whole number is 400", () => {
  const db = store(); add(db, "acme/api#1");
  const first = Q.lease(db, { owner: "w" }, { now: at(0), limits: LIM });
  Q.release(db, first.body.item.id, { lease_token: first.body.lease_token, provider_wait: true }, { now: at(1), limits: LIM });
  lost(db, 2);
  const l = lost(db, 20);
  eq([endOf(db).losses, endOf(db).not_now_since], [1, at(1).toISOString()], "one loss");
  for (const checkpoint_n of [-1, 1.5, "2"]) eq(Q.heartbeat(db, l.body.item.id, { lease_token: l.body.lease_token, checkpoint_n }, { now: at(21) }).status, 400, `checkpoint_n ${checkpoint_n}`);
  Q.heartbeat(db, l.body.item.id, { lease_token: l.body.lease_token, lease_seconds: 10, checkpoint: A, checkpoint_n: 1 }, { now: at(21) });
  eq([endOf(db).losses, endOf(db).not_now_since], [0, null], "count 1");
  lost(db, 40, { checkpoint: B, checkpoint_n: 2 });
  eq(endOf(db).losses, 0, "count 2");
});
await leg("G4 C4 Loki's own wait starts the not-now stretch again: a reset 26 hours ahead and one more not-now after it is not held", () => {
  const db = store(); add(db, "acme/api#1");
  const notNow = (s: number, nb?: number) => {
    const l = Q.lease(db, { owner: "w" }, { now: at(s - 1), limits: LIM });
    return Q.release(db, l.body.item.id, { lease_token: l.body.lease_token, provider_wait: true, ...(nb === undefined ? {} : { not_before: at(nb).toISOString() }) }, { now: at(s), limits: LIM });
  };
  notNow(2, 26 * 3600);
  const r = notNow(26 * 3600 + 120);
  eq([r.body.held, endOf(db).held_cause, endOf(db).not_now_since], [undefined, null, at(26 * 3600 + 120).toISOString()], "not held, a new stretch");
});
// plant: start the stretch again after any passed not_before
await leg("G4b C4 the short pause between two tries does not start the stretch again: a provider that stays away for 24 hours holds the item", () => {
  const db = store(); add(db, "acme/api#1");
  for (let s = 10; s <= 25 * 3600 && endOf(db).held_cause === null; s += 1860) {
    const l = Q.lease(db, { owner: "w" }, { now: at(s - 1), limits: LIM });
    Q.release(db, l.body.item.id, { lease_token: l.body.lease_token, ending: "not_now", not_before: at(s + 1800).toISOString() }, { now: at(s), limits: LIM });
  }
  eq(endOf(db).held_cause, "not_now_24h", "held");
});
await leg("G5 C3 the comparison with the last checkpoint is gone", () => {
  ok(!readFileSync(join(CP, "server/routes/queue.ts"), "utf8").includes("b.checkpoint !== r.last_checkpoint"), "one rule for progress");
});
await leg("R7 review 2 item 4: an hour after a 10 s lease ran out (no sweep in between), the holder renews it while nobody else took it (13.4.0), release is 409 and the item is queued with one loss; complete by that last holder is still taken; once another took it, the heartbeat is 409", () => {
  for (const how of ["heartbeat", "release", "complete"] as const) {
    const db = store(); add(db, "acme/api#1");
    const l = Q.lease(db, { owner: "w", lease_seconds: 10 }, { now: at(0), limits: LIM }), id = l.body.item.id, late = { now: at(3600) };
    const r = how === "heartbeat" ? Q.heartbeat(db, id, { lease_token: l.body.lease_token }, late) : how === "release" ? Q.release(db, id, { lease_token: l.body.lease_token }, late) : Q.finish(db, id, "complete", { lease_token: l.body.lease_token }, late);
    const row = db.query("select state, attempts, losses, lease_expires_at e from queue_items").get() as { state: string; attempts: number; losses: number; e: string | null };
    if (how === "complete") eq([r.status, row.state], [200, "done"], how);
    else if (how === "heartbeat") { eq([r.status, row.state, row.losses], [200, "leased", 0], how); ok(row.e! > at(3600).toISOString(), `the lease was not renewed: ${row.e}`); }
    else eq([r.status, r.body.code, row.state, row.attempts, row.losses], [409, "lease_lost", "queued", 0, 1], how);
  }
  const taken = store(); add(taken, "acme/api#1"); const first = Q.lease(taken, { owner: "w1", lease_seconds: 10 }, { now: at(0), limits: LIM }); ok(Q.lease(taken, { owner: "w2" }, { now: at(20), limits: LIM }).body.item, "the second holder");
  eq(Q.heartbeat(taken, first.body.item.id, { lease_token: first.body.lease_token }, { now: at(21) }).body.code, "lease_lost", "the first holder after another took it");
  const db = store(); add(db, "acme/api#1"); add(db, "acme/api#2");
  const a = Q.lease(db, { owner: "w1", lease_seconds: 10 }, { now: at(0), limits: LIM }), b = Q.lease(db, { owner: "w2", lease_seconds: 600 }, { now: at(0), limits: LIM });
  Q.finish(db, b.body.item.id, "complete", { lease_token: b.body.lease_token }, { now: at(60) });
  eq((db.query("select state from queue_items where id = ?").get(a.body.item.id) as { state: string }).state, "queued", "a complete sweeps the other expired leases first");
});
await leg("Q15 review 2 item 1: an item handed back LOKI_QUEUE_MAX_RELEASES times fails with the reason instead of going back again", () => {
  const db = store(), lim = { ...LIM, maxReleases: 3 }; add(db, "acme/api#1");
  for (let i = 0; i < 3; i++) { const l = Q.lease(db, { owner: "w" }, { limits: lim }); eq(Q.release(db, l.body.item.id, { lease_token: l.body.lease_token }, { limits: lim }).body.item.state, "queued", `release ${i + 1}`); }
  const l = Q.lease(db, { owner: "w" }, { limits: lim }), r = Q.release(db, l.body.item.id, { lease_token: l.body.lease_token }, { limits: lim });
  eq(r.body.item.state, "failed", "fourth"); ok(String(r.body.item.last_error).includes("handed back 3 times"), String(r.body.item.last_error));
  eq(Q.queueLimits({}).maxReleases, 20, "default 20");
});
await leg("Q8 list: filters by state, kind, repo, ref and dedupe key; pages of at most 200 with an offset cursor and the total", () => {
  const db = store();
  for (let i = 1; i <= 205; i++) add(db, `acme/api#${i}`, {}, i);
  add(db, "acme/web#1", { dedupe_key: "w1" }, 300);
  const p1 = Q.listItems(db, { repo: "acme/api", limit: 500 });
  eq([p1.body.items.length, p1.body.total, p1.body.next_cursor], [200, 205, "200"], "page 1");
  eq(Q.listItems(db, { repo: "acme/api", limit: 500, cursor: "200" }).body.items.length, 5, "page 2");
  eq(Q.listItems(db, { ref: "acme/api#3" }).body.items.map((i: { ref: string }) => i.ref), ["acme/api#3"], "ref");
  eq(Q.listItems(db, { dedupe_key: "w1" }).body.total, 1, "key");
  eq(Q.listItems(db, { state: "done" }).body.total, 0, "state");
  eq(Q.listItems(db, { state: "bogus" }).status, 400, "bad state");
});
await leg("Q9 bounds: enqueue past LOKI_QUEUE_MAX_OPEN is 429 queue_full; finished items past the retention are removed on enqueue", () => {
  const db = store(), lim = { ...LIM, maxOpen: 2, retentionDays: 1 };
  Q.enqueue(db, { kind: "start", ref: "#1", repo: "checkout.local/t" }, { now: at(0), limits: lim }); Q.enqueue(db, { kind: "start", ref: "#2", repo: "checkout.local/t" }, { now: at(0), limits: lim });
  eq(Q.enqueue(db, { kind: "start", ref: "#3", repo: "checkout.local/t" }, { now: at(0), limits: lim }).body.code, "queue_full", "full");
  const l = Q.lease(db, { owner: "w" }, { now: at(1), limits: lim }); Q.finish(db, l.body.item.id, "complete", { lease_token: l.body.lease_token }, { now: at(2) });
  eq(Q.enqueue(db, { kind: "start", ref: "#4", repo: "checkout.local/t" }, { now: at(3), limits: lim }).status, 201, "room again");
  Q.enqueue(db, { kind: "start", ref: "#5", repo: "checkout.local/t" }, { now: at(2 * 86_400), limits: { ...lim, maxOpen: 10 } });
  ok(!db.query("select 1 from queue_items where id = ?").get(l.body.item.id), "the 2-day-old finished item was removed");
  // review N1: a refused enqueue still runs the retention; the queue's audit rows stay (#992: an admin sets how long those are kept)
  const db2 = store(), l2 = { ...lim, maxOpen: 1 };
  Q.enqueue(db2, { kind: "start", ref: "#1", repo: "checkout.local/t" }, { now: at(0), limits: l2 });
  const k = Q.lease(db2, { owner: "w" }, { now: at(1), limits: l2 }); Q.finish(db2, k.body.item.id, "complete", { lease_token: k.body.lease_token }, { now: at(2) });
  Q.enqueue(db2, { kind: "start", ref: "#2", repo: "checkout.local/t" }, { now: at(3), limits: l2 });
  eq(Q.enqueue(db2, { kind: "start", ref: "#3", repo: "checkout.local/t" }, { now: at(3 * 86_400), limits: l2 }).body.code, "queue_full", "refused");
  ok(!db2.query("select 1 from queue_items where id = ?").get(k.body.item.id), "the old finished item went with a refused enqueue");
  eq((db2.query("select count(*) n from actions where kind like 'queue.%' and ts < ?").get(at(86_400).toISOString()) as { n: number }).n, 4, "the audit rows of the queue are all kept");
  eq(Q.queueLimits({ LOKI_QUEUE_MAX_ACTIVE: "0", LOKI_QUEUE_MAX_ACTIVE_PER_REPO: "x" }), { maxActive: 4, maxActivePerRepo: 1, maxOpen: 10000, retentionDays: 30, maxReleases: 20 }, "bad env keeps defaults (one run per repository: review S4)");
});
await leg("Q92 PostgreSQL lost COMMIT reply invalidates the writer without a retry", async () => {
  const { PgDatabase } = await import(join(CP, "db/pg.ts"));
  const calls: string[] = [];
  const pg = Object.assign(Object.create(PgDatabase.prototype), {
    depth: 0,
    raw(sql: string) {
      calls.push(sql.split(" ")[0]!);
      if (sql === "commit") throw new Error("reply lost");
    },
    disconnect() { calls.push("disconnect"); },
  });
  let code = "";
  try { pg.transaction(() => calls.push("write")).immediate(); }
  catch (e) { code = (e as { code: string }).code; }
  eq(code, "commit_unknown", "unknown outcome");
  eq(calls, ["begin", "select", "write", "commit", "disconnect"], "no retry or rollback on another session");
});

await leg("Q92 uncertain transaction boundaries discard the PostgreSQL session", async () => {
  const { PgDatabase } = await import(join(CP, "db/pg.ts"));
  const detached = Object.assign(Object.create(PgDatabase.prototype), { depth: 1, active: null });
  let error = "";
  try { detached.send("select 1", []); }
  catch (e) { error = (e as Error).message; }
  eq(error, "Database session lost inside a transaction.", "no reconnect in outer transaction");
  for (const lost of ["begin", "rollback"]) {
    let discarded = false;
    const pg = Object.assign(Object.create(PgDatabase.prototype), {
      depth: 0, active: {},
      raw(sql: string) { if (sql === lost) throw new Error("reply lost"); },
      disconnect() { discarded = true; },
    });
    try { pg.transaction(() => { throw new Error("write failed"); }).immediate(); }
    catch { /* the caller receives the original failure */ }
    ok(discarded, "discard after lost " + lost);
    eq(pg.depth, 0, "no lingering transaction");
  }
});

await leg("Q92 writer replacement after a committed lease and completion lose their replies", () => {
  const path = join(T, "handoff.db");
  let db = openDb(path).sqlite;
  const id = add(db, "acme/api#92").body.item.id;
  add(db, "acme/other#92");
  const take = { owner: "worker", operation_id: "lease-handoff-001", lease_seconds: 1 };
  const old = Q.lease(db, take, { now: at(1) }).body;
  db.close();
  db = openDb(path).sqlite;
  eq(Q.lease(db, take, { now: at(2) }).body.code, "lease_ack_lost", "no second assignment");
  const current = Q.lease(db, { ...take, operation_id: "lease-handoff-002" }, { now: at(3) }).body;
  eq(current.item.id, id, "successor takes expired lease");
  const finish = { operation_id: "finish-handoff-001", lease_token: current.lease_token, lease_epoch: current.lease_epoch, result: { ok: true } };
  eq(Q.finish(db, id, "complete", { ...finish, lease_token: old.lease_token, lease_epoch: old.lease_epoch }, { now: at(3) }).status, 409, "stale worker");
  eq(Q.finish(db, id, "complete", finish, { now: at(3) }).status, 200, "commit");
  db.close();
  db = openDb(path).sqlite;
  eq(Q.finish(db, id, "complete", finish, { now: at(4) }).body.replayed, true, "confirm after lost reply");
  eq(Q.finish(db, id, "complete", { ...finish, result: {} }).status, 409, "changed payload");
  eq(Q.finish(db, id, "complete", { ...finish, lease_epoch: old.lease_epoch }).status, 409, "changed generation");
  eq(actions(db).filter(a => a.kind === "queue.complete").length, 1, "one terminal record");
  db.close();
});

await leg("Q10 cost at 5000 queued and 5000 finished items: lease in a saturated repository with one eligible item at the end, list, enqueue, key lookup; each uses its index", () => {
  const db = store(), lim = { ...LIM, maxActive: 10, maxActivePerRepo: 1, maxOpen: 10_000 };
  db.transaction(() => { for (let i = 1; i <= 5000; i++) Q.enqueue(db, { kind: "start", ref: `acme/big#${i}`, repo: "acme/big" }, { now: at(i), limits: lim }); })();
  Q.enqueue(db, { kind: "start", ref: "acme/small#1", repo: "acme/small" }, { now: at(6000), limits: lim });
  Q.lease(db, { owner: "w" }, { now: at(7000), limits: lim }); // takes acme/big#1, so acme/big is at its cap
  let t = performance.now();
  const l = Q.lease(db, { owner: "w" }, { now: at(7001), limits: lim });
  const leaseMs = performance.now() - t;
  eq(l.body.item?.ref, "acme/small#1", "the eligible item behind 4999 capped ones");
  t = performance.now(); const p = Q.listItems(db, { state: "queued", repo: "acme/big", limit: 200 }); const listMs = performance.now() - t;
  // 5000 finished rows too (inside the retention, so the delete finds none to remove and must not scan them all)
  db.transaction(() => { for (let i = 1; i <= 5000; i++) db.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, finished_at) values (?, 'trigger.job', null, ?, '{}', ?, 'done', ?, ?, ?)").run(`q-done-${i}`, `job ${i}`, `trigger:j${i}`, at(i).toISOString(), at(i).toISOString(), at(7500).toISOString()); })();
  t = performance.now(); Q.enqueue(db, { kind: "start", ref: "acme/x#1", repo: "acme/x", dedupe_key: "x1" }, { now: at(8000), limits: lim }); const enqMs = performance.now() - t;
  t = performance.now(); const byKey = Q.listItems(db, { kind: "trigger.job", dedupe_key: "trigger:j4321", limit: 1 }); const keyMs = performance.now() - t;
  eq(byKey.body.total, 1, "dedupe key lookup among finished rows");
  eq([p.body.items.length, p.body.total], [200, 4999], "list page");
  const plan = plans(db, "queue_items");
  ok(/queue_items_pick/.test(plan("select * from queue_items where state = 'queued' and kind in ('start') and (repo is null or repo not in ('acme/big')) order by priority desc, created_at, rowid limit 1")), "pick uses queue_items_pick");
  ok(/queue_items_lease/.test(plan("select id from queue_items where state = 'leased' and lease_expires_at <= '2027'")), "sweep uses queue_items_lease");
  ok(/queue_items_finished/.test(plan("select id from queue_items where state in ('done', 'failed', 'cancelled') and finished_at < '2026' limit 100")), "retention delete uses queue_items_finished");
  ok(/queue_items_dedupe/.test(plan("select count(*) n from queue_items where kind = 'trigger.job' and dedupe_key = ?", "trigger:j4321")), "dedupe key lookup uses queue_items_dedupe");
  ok(leaseMs < 500 && listMs < 500 && enqMs < 500 && keyMs < 500, `too slow: lease ${leaseMs.toFixed(1)} ms, list ${listMs.toFixed(1)} ms, enqueue ${enqMs.toFixed(1)} ms, key ${keyMs.toFixed(1)} ms`);
  out.push(`COST 5000 queued + 5000 finished items: lease ${leaseMs.toFixed(1)} ms (worst case: 4999 capped rows passed over), list page ${listMs.toFixed(1)} ms, enqueue ${enqMs.toFixed(1)} ms (with the retention delete), GET /jobs dedupe lookup ${keyMs.toFixed(1)} ms`);
});

// ---------- routes ----------
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
const mk = (o: { queue?: boolean; tenancy?: boolean; token?: string; loopbackOnly?: boolean } = {}) => { const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true }); return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, ...o }); };
const call = async (a: { app: { fetch: (r: Request, e: unknown) => Promise<Response> | Response } }, method: string, path: string, o: { tok?: string; body?: unknown; headers?: Record<string, string>; peer?: string } = {}) => {
  const headers: Record<string, string> = { host: "127.0.0.1", ...(o.tok ? { authorization: `Bearer ${o.tok}` } : {}), ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.headers ?? {}) };
  const r = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }), o.peer ? { requestIP: () => ({ address: o.peer }) } : LOOP);
  let b: Record<string, unknown> = {}; try { b = await r.json() as Record<string, unknown>; } catch { /* empty */ }
  return { status: r.status, body: b };
};
const ROUTES: [string, string][] = [["GET", "/v1/queue/items"], ["POST", "/v1/queue/items"], ["GET", "/v1/queue/items/q-1"], ["GET", "/v1/queue/stats"], ["POST", "/v1/queue/lease"], ["POST", "/v1/queue/items/q-1/heartbeat"], ["POST", "/v1/queue/items/q-1/complete"], ["POST", "/v1/queue/items/q-1/fail"], ["POST", "/v1/queue/items/q-1/cancel"], ["POST", "/v1/queue/items/q-1/release"]];
await leg("R1 switch off: a server without LOKI_QUEUE=control answers 404 on every /v1/queue route and its queue table stays empty", async () => {
  const a = mk();
  for (const [m, p] of ROUTES) eq((await call(a, m, p, { body: m === "POST" ? {} : undefined })).status, 404, `${m} ${p}`);
  eq((a.db as unknown as { $client: { query: (s: string) => { get: () => { n: number } } } }).$client.query("select count(*) n from queue_items").get().n, 0, "empty");
  a.close();
});
await leg("R2 switch on: enqueue, lease, heartbeat, complete and cancel over HTTP; the actions rows are readable through GET /v1/audit", async () => {
  const a = mk({ queue: true, token: "own" });
  eq((await call(a, "GET", "/v1/queue/stats")).status, 401, "token still required");
  const e = await call(a, "POST", "/v1/queue/items", { tok: "own", body: { kind: "start", ref: "acme/api#4", repo: "acme/api" } });
  eq(e.status, 201, "enqueue");
  const l = await call(a, "POST", "/v1/queue/lease", { tok: "own", body: { owner: "w", repo: "acme/api" } });
  const id = (l.body.item as { id: string }).id;
  eq((await call(a, "POST", `/v1/queue/items/${id}/heartbeat`, { tok: "own", body: { lease_token: l.body.lease_token } })).status, 200, "beat");
  eq(((await call(a, "POST", `/v1/queue/items/${id}/complete`, { tok: "own", body: { lease_token: l.body.lease_token, result: { rc: 0 } } })).body.item as { state: string }).state, "done", "done");
  eq((await call(a, "POST", "/v1/queue/items", { tok: "own", body: "[1]" })).status, 400, "non-object body");
  const s = await call(a, "GET", "/v1/queue/stats", { tok: "own" });
  eq((s.body.states as Record<string, number>).done, 1, "stats");
  const au = JSON.stringify((await call(a, "GET", "/v1/audit?limit=20", { tok: "own" })).body);
  ok(au.includes("queue.enqueue") && au.includes("queue.lease") && au.includes("queue.complete"), `audit: ${au.slice(0, 300)}`);
  a.close();
});
await leg("R3 tenancy: queue routes are machine but the lease cycle (queue:work), stats (queue:stats) and enqueue (queue:enqueue) (#828), and a scoped token (admin role, all its scopes) gets 403 on each but its own organisation's items; the owner passes", async () => {
  const WORKER_ROUTE = (m: string, p: string) => m === "POST" && (p === "/v1/queue/lease" || /\/(heartbeat|complete|fail|release)$/.test(p)) ? "queue:work" : m === "GET" && p === "/v1/queue/stats" ? "queue:stats" : m === "POST" && p === "/v1/queue/items" ? "queue:enqueue" : m === "GET" && /^\/v1\/queue\/items(\/|$)/.test(p) ? "runs:read" : /\/cancel$/.test(p) ? "work:start" : "machine"; // #860: read and cancel, of its organisation
  for (const [m, p] of ROUTES) eq(auth.requiredScope(m, p), WORKER_ROUTE(m, p), `${m} ${p}`);
  const a = mk({ queue: true, tenancy: true, token: "own" });
  ten.createOrg(a.db, { id: "acme" }); ten.createUser(a.db, { id: "ada" }); ten.setMembership(a.db, { orgId: "acme", userId: "ada", role: "admin" });
  const tok = ten.createToken(a.db, { orgId: "acme", name: "ada", userId: "ada" }).token as string;
  for (const [m, p] of ROUTES) { const r = await call(a, m, p, { tok, body: m === "POST" ? { kind: "start", ref: "x", owner: "w" } : undefined }); eq(r.status, WORKER_ROUTE(m, p) === "runs:read" && p === "/v1/queue/items" ? 200 : ["runs:read", "work:start"].includes(WORKER_ROUTE(m, p)) ? 404 : 403, `${m} ${p}`); }
  eq((a.db as unknown as { $client: { query: (s: string) => { get: () => { n: number } } } }).$client.query("select count(*) n from queue_items").get().n, 0, "nothing written by a scoped token");
  eq((await call(a, "GET", "/v1/queue/stats", { tok: "own" })).status, 200, "owner");
  a.close();
});
await leg("R4 rule 2: with queue_items dropped the server still starts, runs and ingest answer, and the queue routes answer 503 with one stderr line", async () => {
  const dir = join(T, "dropped"); mkdirSync(join(dir, "repo"), { recursive: true });
  const db0 = openDb(join(dir, "control.db")).sqlite; db0.exec("drop table queue_items"); db0.close();
  captured.length = 0;
  const a = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: true, queue: true });
  eq((await call(a, "GET", "/v1/runs")).status, 200, "runs");
  eq((await call(a, "POST", "/v1/ingest", { body: { source: { id: "s1" }, run: "r1", events: [] } })).status < 500, true, "ingest answers");
  const r1 = await call(a, "POST", "/v1/queue/items", { body: { kind: "start", ref: "#1", repo: "checkout.local/t" } }), r2 = await call(a, "GET", "/v1/queue/stats");
  eq([r1.status, r1.body.code, r2.status], [503, "queue_unavailable", 503], "503");
  eq(captured.filter((l) => l.includes("work queue unavailable")).length, 1, "one stderr line");
  a.close();
});

await leg("R5 review M1: on a loopback bind every queue route refuses a foreign Origin, a text/plain POST, a foreign Host and a remote peer (403), as /v1/start does; nothing is written", async () => {
  const a = mk({ queue: true });
  for (const [m, p] of ROUTES) {
    const body = m === "POST" ? { kind: "start", ref: "acme/api#1", repo: "acme/api", owner: "w" } : undefined;
    eq((await call(a, m, p, { body, headers: { origin: "https://evil.example" } })).status, 403, `${m} ${p} foreign origin`);
    if (m === "POST") eq((await call(a, m, p, { body, headers: { "content-type": "text/plain" } })).status, 403, `${m} ${p} text/plain`);
    eq((await call(a, m, p, { body, headers: { host: "evil.example" } })).status, 403, `${m} ${p} foreign host`);
    eq((await call(a, m, p, { body, peer: "10.0.0.5" })).status, 403, `${m} ${p} remote peer`);
  }
  eq((await call(a, "POST", "/v1/queue/items", { body: { kind: "start", ref: "acme/api#1", repo: "acme/api" }, headers: { origin: "http://127.0.0.1:57374" } })).status, 201, "a loopback page and a non-browser client still pass");
  eq((a.db as unknown as { $client: { query: (s: string) => { get: () => { n: number } } } }).$client.query("select count(*) n from queue_items").get().n, 1, "only the allowed one written");
  a.close();
});
await leg("R6 review M1: on a non-loopback bind the queue is not mounted without the owner token (404, one stderr line); with it a remote worker passes and a browser Origin is refused", async () => {
  captured.length = 0;
  const open = mk({ queue: true, loopbackOnly: false });
  for (const [m, p] of ROUTES) eq((await call(open, m, p, { body: m === "POST" ? {} : undefined, peer: "10.0.0.5" })).status, 404, `${m} ${p} no token`);
  ok(captured.some((l) => l.includes("not mounted")), "stderr line");
  open.close();
  const t = mk({ queue: true, loopbackOnly: false, token: "own" });
  eq((await call(t, "GET", "/v1/queue/stats", { peer: "10.0.0.5" })).status, 401, "no token");
  eq((await call(t, "POST", "/v1/queue/items", { tok: "own", peer: "10.0.0.5", body: { kind: "start", ref: "acme/api#1", repo: "acme/api" } })).status, 201, "remote worker with the owner token");
  eq((await call(t, "POST", "/v1/queue/items", { tok: "own", peer: "10.0.0.5", body: { kind: "start", ref: "acme/api#2", repo: "acme/api" }, headers: { origin: "https://evil.example" } })).status, 403, "browser origin");
  t.close();
});

// ---------- loki queue (CLI) ----------
const git = (cwd: string, ...a: string[]) => { const p = Bun.spawnSync(["git", ...a], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }); if (p.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${p.stderr}`); };
const checkout = (name: string, origin = "https://github.com/acme/api.git") => { const d = join(T, name); mkdirSync(d, { recursive: true }); git(d, "init", "-q"); git(d, "remote", "add", "origin", origin); return d; };
const cli = (a: ReturnType<typeof mk>, dir: string, env: Record<string, string | undefined> = {}) => {
  const outs: string[] = [], errs: string[] = [], calls: string[] = [];
  const fetchImpl = (async (u: string, init: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${new URL(u).pathname}`); return a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP); }) as unknown as typeof fetch;
  const run = (args: string[], o: { runner?: unknown; stop?: AbortSignal } = {}) => queueCmd.runQueue(args, {
    lokiDir: join(dir, ".loki"), governor: stubGovernor, out: (s: string) => outs.push(s), err: (s: string) => errs.push(s), now: () => new Date(),
    runner: (o.runner ?? (async () => ({ rc: 0, output: "" }))) as never,
    control: { env: { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", ...env }, fetchImpl, cwd: dir, stop: o.stop, owner: "cli-w", sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) },
  });
  return { run, outs, errs, calls };
};
await leg("C1 switch off: loki queue add, list, remove, clear, run and work make no request and keep the file queue's output", async () => {
  const a = mk({ queue: true }), d = checkout("c1");
  const c = cli(a, d, { LOKI_QUEUE: undefined });
  eq(await c.run(["add", "#3", "acme/api#4"]), 0, "add"); eq(await c.run(["list"]), 0, "list"); eq(await c.run(["remove", "#3"]), 0, "remove");
  eq(await c.run(["run", "--no-pr"]), 0, "run"); eq(await c.run(["clear"]), 0, "clear"); eq(await c.run(["work"], { stop: AbortSignal.timeout(2000) }), 2, "work is unknown with the switch off");
  eq(c.calls, [], "requests");
  ok(c.outs.join("").includes("queued: #3\n") && c.errs.join("").includes("unknown subcommand 'work'"), `${c.outs.join("")} ${c.errs.join("")}`);
  ok(!c.outs.concat(c.errs).join("").includes("Control Plane"), "no new line");
  a.close();
});
await leg("C2 switch on: add qualifies #N with the checkout's origin and dedupes; list shows it; remove and clear cancel queued items of this repository only", async () => {
  const a = mk({ queue: true }), d = checkout("c2"), c = cli(a, d);
  eq(await c.run(["add", "#3", "acme/api#4", "#3"]), 0, "add");
  const o = c.outs.join("");
  ok(o.includes("queued: acme/api#3\n") && o.includes("queued: acme/api#4\n") && o.includes("already queued: acme/api#3\n") && o.includes("2 added, 2 in queue"), o);
  cli(a, checkout("c2-web", "git@github.com:acme/web.git"), {}).run(["add", "#9"]);
  await new Promise((r) => setTimeout(r, 50));
  c.outs.length = 0; eq(await c.run(["list", "--json"]), 0, "list"); eq(c.outs.join(""), '["acme/api#3","acme/api#4"]\n', "this repository only");
  c.outs.length = 0; await c.run(["remove", "3"]); ok(c.outs.join("").includes("removed: acme/api#3\n1 removed, 1 left"), c.outs.join(""));
  c.outs.length = 0; await c.run(["clear"]); ok(c.outs.join("").includes("1 removed, 0 left"), c.outs.join(""));
  const st = await call(a, "GET", "/v1/queue/stats"); eq((st.body.states as Record<string, number>), { queued: 1, leased: 0, done: 0, failed: 0, cancelled: 2 }, "acme/web#9 untouched");
  a.close();
});
await leg("C3 switch on, no queue on the server (404) or nothing answering: one stderr line names it, the file queue takes the item, nothing is lost", async () => {
  const a = mk(), d = checkout("c3"), c = cli(a, d);
  eq(await c.run(["add", "#5"]), 0, "add");
  ok(c.errs.join("").includes("LOKI_QUEUE=control but the Control Plane at http://127.0.0.1:9 has no work queue (start it with LOKI_QUEUE=control); using the file queue"), c.errs.join(""));
  eq(JSON.parse(readFileSync(join(d, ".loki/issue-queue.json"), "utf8")).items.map((i: { ref: string }) => i.ref), ["#5"], "file holds it");
  const dead = cli(a, d, {}); (dead as unknown as { run: unknown }).run;
  const errs: string[] = [];
  const rc = await queueCmd.runQueue(["list"], { lokiDir: join(d, ".loki"), out: () => {}, err: (s: string) => errs.push(s), control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9" }, fetchImpl: (async () => { throw new Error("connect refused"); }) as unknown as typeof fetch, cwd: d } });
  eq(rc, 0, "list from the file"); ok(errs.join("").includes("nothing answered at http://127.0.0.1:9"), errs.join(""));
  const w = await queueCmd.runQueue(["work"], { lokiDir: join(d, ".loki"), out: () => {}, err: () => {}, control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL: "0" }, cwd: d } });
  eq(w, 1, "work with no Control Plane starts no worker");
  a.close();
});
await leg("C9 the store answers the probe and then fails (a 503 on enqueue, then a dropped connection): add and list fall back to the file queue, no ref lost", async () => {
  const a = mk({ queue: true }), d = checkout("c9"); let n9 = 0;
  const flaky = (async (u: string, init: RequestInit) => {
    if (new URL(u).pathname === "/v1/queue/stats") return a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
    if (++n9 === 1) return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
    throw new Error("socket closed");
  }) as unknown as typeof fetch;
  const errs: string[] = [], outs: string[] = [];
  const run = (args: string[]) => queueCmd.runQueue(args, { lokiDir: join(d, ".loki"), out: (x: string) => outs.push(x), err: (x: string) => errs.push(x), control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9" }, fetchImpl: flaky, cwd: d } });
  eq(await run(["add", "#21", "#22"]), 0, "add");
  ok(errs.join("").includes("did not take acme/api#21, acme/api#22 (HTTP 503 busy); added to the file queue"), errs.join(""));
  eq(JSON.parse(readFileSync(join(d, ".loki/issue-queue.json"), "utf8")).items.map((i: { ref: string }) => i.ref), ["#21", "#22"], "both refs in the file");
  outs.length = 0; eq(await run(["list", "--json"]), 0, "list"); eq(outs.join(""), '["#21","#22"]\n', "list from the file");
  a.close();
});
await leg("C10 an idle worker never asks the usage governor; it asks once an item waits", async () => {
  const a = mk({ queue: true }), d = checkout("c10"), c = cli(a, d); let asked = 0;
  const stop = new AbortController();
  const p = queueCmd.runQueue(["work"], { lokiDir: join(d, ".loki"), governor: async () => { asked++; return { ok: true, hold: false, reason: "ok" }; }, out: () => {}, err: () => {}, runner: async () => { stop.abort(); return { rc: 0, output: "" }; },
    control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_POLL_SEC: "0.05" }, fetchImpl: ((u: string, i: RequestInit) => a.app.fetch(new Request(u, { ...i, headers: { ...(i?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP)) as unknown as typeof fetch, cwd: d, stop: stop.signal, owner: "w" } });
  await new Promise((r) => setTimeout(r, 400));
  const idleAsked = asked;
  if (idleAsked !== 0) { stop.abort(); await p; }
  eq(idleAsked, 0, "idle polls");
  await c.run(["add", "#1"]);
  setTimeout(() => stop.abort(), 3000);
  await p;
  eq(asked, 1, "asked once for the one item");
  a.close();
});
await leg("C11 review M2: an item whose ref is not an issue (written into the store behind the server's back) is failed by the worker and never reaches the runner", async () => {
  const a = mk({ queue: true }), d = checkout("c11"), c = cli(a, d);
  await c.run(["add", "#1"]);
  const sqlite = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  sqlite.query("update queue_items set ref = '--dangerously-skip-permissions'").run();
  let ran = 0;
  eq(await c.run(["work", "--once"], { runner: async () => { ran++; return { rc: 0, output: "" }; } }), 2, "exit 2");
  eq(ran, 0, "runner never called");
  eq((sqlite.query("select state, last_error from queue_items").get() as { state: string }).state, "failed", "failed");
  a.close();
});
await leg("C12 review M3a: the store takes a file item, the client dies before rewriting the file, a worker runs the item; the next command's move of the stale entry creates nothing", async () => {
  const a = mk({ queue: true }), d = checkout("c12"), c = cli(a, d);
  mkdirSync(join(d, ".loki"), { recursive: true });
  const file = JSON.stringify({ version: 1, items: [{ ref: "#7", added_at: "2026-12-09T00:00:00.000Z" }] });
  writeFileSync(join(d, ".loki/issue-queue.json"), file);
  let runs = 0; const runner = async () => { runs++; return { rc: 0, output: "" }; };
  await c.run(["list"]); await c.run(["work", "--once"], { runner });
  writeFileSync(join(d, ".loki/issue-queue.json"), file);
  await c.run(["work", "--once"], { runner }); await c.run(["work", "--once"], { runner });
  eq(runs, 1, "runner calls"); eq(JSON.parse(readFileSync(join(d, ".loki/issue-queue.json"), "utf8")).items, [], "stale entry gone");
  eq((await call(a, "GET", "/v1/queue/stats")).body.states, { queued: 0, leased: 0, done: 1, failed: 0, cancelled: 0 }, "one item");
  a.close();
});
await leg("C13 review M3b: add #1 #2 with the second enqueue failing: #1 is only in the store, #2 only in the file; draining runs each once", async () => {
  const a = mk({ queue: true }), d = checkout("c13"); let posts = 0;
  const f = (async (u: string, init: RequestInit) => {
    if ((init?.method ?? "GET") === "POST" && new URL(u).pathname === "/v1/queue/items" && ++posts === 2) return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
    return a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
  }) as unknown as typeof fetch;
  const ran: string[] = [];
  const run = (args: string[]) => queueCmd.runQueue(args, { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: () => {}, runner: async (ref: string) => { ran.push(ref); return { rc: 0, output: "" }; }, control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9" }, fetchImpl: f, cwd: d } });
  eq(await run(["add", "#1", "#2"]), 0, "add");
  eq(JSON.parse(readFileSync(join(d, ".loki/issue-queue.json"), "utf8")).items.map((i: { ref: string }) => i.ref), ["#2"], "file holds only #2");
  eq(((await call(a, "GET", "/v1/queue/items")).body.items as { ref: string }[]).map((i) => i.ref), ["acme/api#1"], "store holds only #1");
  await run(["run", "--no-pr"]);
  eq(ran.sort(), ["acme/api#1", "acme/api#2"], "each ran once");
  a.close();
});
await leg("C14 review S1: an issue of another repository is refused by add (exit 2, the line names both) and a file entry of one is left in the file, not moved", async () => {
  const a = mk({ queue: true }), d = checkout("c14"), c = cli(a, d);
  eq(await c.run(["add", "acme/web#5"]), 2, "exit 2");
  ok(c.errs.join("").includes("acme/web#5 belongs to acme/web, not this checkout's repository (acme/api)"), c.errs.join(""));
  eq(await c.run(["add", "acme/api#6"]), 0, "this checkout's repository is taken");
  mkdirSync(join(d, ".loki"), { recursive: true });
  writeFileSync(join(d, ".loki/issue-queue.json"), JSON.stringify({ version: 1, items: [{ ref: "acme/web#9", added_at: "2026-12-09T00:00:00.000Z" }] }));
  await c.run(["list"]);
  eq(JSON.parse(readFileSync(join(d, ".loki/issue-queue.json"), "utf8")).items.map((i: { ref: string }) => i.ref), ["acme/web#9"], "left in the file");
  eq(((await call(a, "GET", "/v1/queue/items")).body.items as { ref: string }[]).map((i) => i.ref), ["acme/api#6"], "nothing of acme/web in the store");
  a.close();
});
await leg("C15 review S2: two checkouts with no GitHub origin on one store: #3 queued in each is two items, each lists and runs only its own; an owner/repo#N there is refused", async () => {
  const a = mk({ queue: true });
  const mkLocal = (name: string) => { const dd = join(T, name); mkdirSync(dd, { recursive: true }); git(dd, "init", "-q"); return dd; };
  const A = mkLocal("c15a"), B = mkLocal("c15b"), ca = cli(a, A), cb = cli(a, B);
  await ca.run(["add", "#3"]); await cb.run(["add", "#3"]);
  const items = (await call(a, "GET", "/v1/queue/items")).body.items as { ref: string; repo: string }[];
  ok(items.length === 2 && items[0]!.repo !== items[1]!.repo && items.every((i) => i.ref === "#3" && i.repo.startsWith("checkout.local/")), JSON.stringify(items));
  ca.outs.length = 0; await ca.run(["list", "--json"]); eq(ca.outs.join(""), '["#3"]\n', "A sees one");
  let ranIn = ""; eq(await cb.run(["work", "--once"], { runner: async () => { ranIn = "B"; return { rc: 0, output: "" }; } }), 0, "B works");
  ca.outs.length = 0; await ca.run(["list", "--json"]); eq(ca.outs.join(""), '["#3"]\n', "A's item untouched by B's worker");
  eq(ranIn, "B", "ran in B"); eq(await ca.run(["add", "acme/api#1"]), 2, "owner/repo#N refused where there is no origin");
  eq(Q.enqueue((a.db as unknown as { $client: import("bun:sqlite").Database }).$client, { kind: "start", ref: "#4" }).body.code, "bad_repo", "the server refuses a bare #N with no checkout repo");
  a.close();
});
await leg("C16 review S4: two workers in one checkout never run at once", async () => {
  const a = mk({ queue: true }), d = checkout("c16"), c = cli(a, d);
  await c.run(["add", "#1", "#2", "#3", "#4"]);
  let now = 0, top = 0; const ran: string[] = [];
  const runner = async (ref: string) => {
    now++; top = Math.max(top, now); await new Promise((r) => setTimeout(r, 30)); now--; ran.push(ref); return { rc: 0, output: "" };
  };
  const stop = new AbortController();
  const w = (owner: string) => queueCmd.runQueue(["work"], { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: () => {}, runner: runner as never,
    control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_POLL_SEC: "0.05" }, fetchImpl: ((u: string, i: RequestInit) => a.app.fetch(new Request(u, { ...i, headers: { ...(i?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP)) as unknown as typeof fetch, cwd: d, stop: stop.signal, owner, sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 50))) } });
  const sqlite = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  const capWas = process.env.LOKI_QUEUE_MAX_ACTIVE_PER_REPO; process.env.LOKI_QUEUE_MAX_ACTIVE_PER_REPO = "2"; // the store would allow two: only the checkout lock keeps them apart
  const both = Promise.all([w("w1"), w("w2")]);
  for (let i = 0; i < 200 && (sqlite.query("select count(*) n from queue_items where state = 'done'").get() as { n: number }).n < 4; i++) await new Promise((r) => setTimeout(r, 25));
  stop.abort(); await both;
  if (capWas === undefined) delete process.env.LOKI_QUEUE_MAX_ACTIVE_PER_REPO; else process.env.LOKI_QUEUE_MAX_ACTIVE_PER_REPO = capWas;
  eq(top, 1, "at most one run at a time in one checkout");
  eq((sqlite.query("select state, count(*) n from queue_items group by state").all() as { state: string; n: number }[]).map((r) => [r.state, r.n]), [["done", 4]], "all four done, none failed");
  ok(!existsSync(join(d, ".loki/queue-work.lock")), "the lock is gone after both stop");
  a.close();
});
/** The pid a stub wrote. The shell makes the file before it writes into it, and an empty file read as 0 is the whole group of whoever signals it: this driver itself. */
const pidIn = async (file: string): Promise<number> => {
  for (let i = 0; i < 500; i++) { const pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0; if (pid > 1) return pid; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`no pid in ${file}`);
};
await leg("C17 review S4: the default runner starts a worker's run in its own process group, and an abort stops what the run started too", async () => {
  const d = join(T, "c17"); mkdirSync(d, { recursive: true });
  const stub = join(d, "loki-stub"); writeFileSync(stub, `#!/usr/bin/env bash\nsleep 30 >/dev/null 2>&1 &\necho $! > "${d}/gc.pid"\nwait\n`, { mode: 0o755 });
  const ac = new AbortController();
  const p = queueCmd.makeDefaultRunner(join(d, ".loki"), stub)("acme/api#1", { pr: false, signal: ac.signal, env: { ...process.env } });
  const gc = await pidIn(join(d, "gc.pid"));
  ac.abort(); await p; await new Promise((r) => setTimeout(r, 200));
  let alive = true; try { process.kill(gc, 0); } catch { alive = false; }
  if (alive) try { process.kill(gc, "SIGKILL"); } catch { /* gone */ }
  ok(gc > 1 && !alive, `the run's own child ${gc} is ${alive ? "still running" : "gone"}`);
});
await leg("C17c a stop that arrived before a runner started never spawns the job", async () => {
  const d = join(T, "c17c"), ac = new AbortController();
  ac.abort();
  let spawns = 0;
  const result = await queueCmd.makeDefaultRunner(join(d, ".loki"), process.execPath)("acme/api#1", {
    pr: false, signal: ac.signal, started: () => { spawns++; },
  });
  eq([spawns, result.rc, result.didWork], [0, 130, false], "refuse an already stopped job before spawning");
});
await leg("C17b the secrets of a worker's run come over the pipe whole, however long they are, and are not in the environment it is started with", async () => {
  // Planted defects: handTo without its EAGAIN branch (the pipe takes 8 KiB at a time on macOS: nothing can be read); splitForHandOver returns everything open.
  const d = join(T, "c17b"), key = `k-${"x".repeat(40_000)}`; mkdirSync(d, { recursive: true });
  const stub = join(d, "loki-stub"); writeFileSync(stub, `#!/usr/bin/env bash\n[ -z "\${LEG_API_KEY:-}" ] && echo clean\nexec bun --no-env-file --config=/dev/null -e 'const c = await import("${join(ROOT, "loki-ts/src/util/credential_env.ts")}"); await Bun.sleep(100); console.log(c.takeHandedOver(), (process.env.LEG_API_KEY ?? "").length)'\n`, { mode: 0o755 });
  const r = await queueCmd.makeDefaultRunner(join(d, ".loki"), stub)("acme/api#1", { pr: false, signal: new AbortController().signal, env: { ...process.env, LEG_API_KEY: key } });
  ok(r.output.includes("clean") && r.output.includes(`null ${key.length}`), r.output.slice(0, 300));
  // the descriptor is closed once, by its owner: closed twice, it takes a file or a connection of the worker that got the same number (plant: closeSync in handTo)
  const child = Bun.spawn(["head", "-1"], { stdio: ["pipe", "ignore", "ignore", "pipe"] }), fd = child.stdio[3] as unknown as number;
  await queueCmd.handTo(fd, { A: "b" }, () => false);
  let open = true; try { fstatSync(fd); } catch { open = false; } child.kill(); await child.exited;
  ok(open, "the worker closed a descriptor that Bun closes again later");
});
await leg("C18 review S5: a worker whose heartbeats go unanswered stops its run before its lease runs out (10 s lease: within 11 s) and records nothing for it", async () => {
  const a = mk({ queue: true }), d = checkout("c18"), c = cli(a, d);
  await c.run(["add", "#1"]);
  const stop = new AbortController(); let abortedAt = 0; const t0 = Date.now();
  const f = (async (u: string, i: RequestInit) => {
    if (new URL(u).pathname.endsWith("/heartbeat")) throw new Error("cut off");
    return a.app.fetch(new Request(u, { ...i, headers: { ...(i?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
  }) as unknown as typeof fetch;
  const runner = (_r: string, o: { signal?: AbortSignal }) => new Promise((res) => {
    o.signal?.addEventListener("abort", () => { abortedAt = Date.now() - t0; res({ rc: 143, output: "" }); setTimeout(() => stop.abort(), 10); });
    setTimeout(() => { res({ rc: 0, output: "" }); stop.abort(); }, 20_000);
  });
  const errs: string[] = [];
  const deadline = setTimeout(() => stop.abort(), 25_000); // a run that never starts still ends the leg
  await queueCmd.runQueue(["work"], { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: (x: string) => errs.push(x), runner: runner as never,
    control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_LEASE_SEC: "10" }, fetchImpl: f, cwd: d, stop: stop.signal, owner: "w", sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) } });
  clearTimeout(deadline);
  ok(abortedAt > 0 && abortedAt <= 11_000, `run stopped at ${abortedAt} ms`);
  ok(errs.join("").includes("no heartbeat"), errs.join(""));
  eq(((await call(a, "GET", "/v1/queue/items")).body.items as { state: string }[])[0]!.state, "leased", "not completed; it expires back to the queue");
  a.close();
});
await leg("C19 review 2 item 6: with a 100-character owner/repo a finished issue added again is a new item that runs (the add says it ran before), and another issue is not refused", async () => {
  const owner = "o".repeat(39), name = "r".repeat(60), long = `${owner}/${name}`;
  ok(long.length === 100, "100 characters");
  const a = mk({ queue: true }), d = checkout("c19", `https://github.com/${long}.git`), c = cli(a, d);
  let runs = 0; const runner = async () => { runs++; return { rc: 0, output: "" }; };
  eq(await c.run(["add", "#1"]), 0, "add"); eq(await c.run(["work", "--once"], { runner }), 0, "ran");
  c.outs.length = 0; eq(await c.run(["add", "#1"]), 0, "add again");
  ok(c.outs.join("").includes(`queued: ${long}#1 (it ran `) && c.outs.join("").includes("this queues it again)"), c.outs.join(""));
  eq(await c.run(["work", "--once"], { runner }), 0, "ran again"); eq(runs, 2, "the re-added issue ran");
  c.outs.length = 0; c.errs.length = 0; eq(await c.run(["add", "#2"]), 0, "another issue");
  ok(c.outs.join("").includes(`queued: ${long}#2\n`), c.outs.join("") + c.errs.join(""));
  const keys = ((await call(a, "GET", "/v1/queue/items")).body.items as { dedupe_key: string }[]).map((i) => i.dedupe_key);
  ok(keys.every((k) => /^q:[0-9a-f]{64}$/.test(k)) && new Set(keys).size === 3, JSON.stringify(keys));
  a.close();
});
await leg("C20 review 2 item 5: the store took #5 but the answer was lost, so #5 went to the file; run with the server down ran it from the file; when the server is back the store's copy is cancelled and never runs", async () => {
  const a = mk({ queue: true }), d = checkout("c20"); let down = false, lose = true, runs = 0;
  const f = (async (u: string, init: RequestInit) => {
    if (down) throw new Error("connection refused");
    const r = await a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
    if (lose && (init?.method ?? "GET") === "POST" && new URL(u).pathname === "/v1/queue/items") { lose = false; throw new Error("answer lost"); }
    return r;
  }) as unknown as typeof fetch;
  const outs: string[] = [], errs: string[] = [];
  const run = (args: string[]) => queueCmd.runQueue(args, { lokiDir: join(d, ".loki"), governor: stubGovernor, out: (x: string) => outs.push(x), err: (x: string) => errs.push(x), runner: async () => { runs++; return { rc: 0, output: "" }; }, control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9" }, fetchImpl: f, cwd: d } });
  eq(await run(["add", "#5"]), 0, "add");
  eq(JSON.parse(readFileSync(join(d, ".loki/issue-queue.json"), "utf8")).items.map((i: { ref: string }) => i.ref), ["#5"], "in the file");
  down = true; eq(await run(["run", "--no-pr"]), 0, "run from the file"); eq(runs, 1, "ran once from the file");
  down = false; eq(await run(["work", "--once"]), 0, "back");
  eq(runs, 1, "the store's copy did not run");
  ok(errs.join("").includes("cancelled acme/api#5") && errs.join("").includes("already ran from the file queue"), errs.join(""));
  eq(((await call(a, "GET", "/v1/queue/items")).body.items as { state: string }[]).map((i) => i.state), ["cancelled"], "cancelled in the store");
  ok(!existsSync(join(d, ".loki/queue-ran-offline.json")) || JSON.parse(readFileSync(join(d, ".loki/queue-ran-offline.json"), "utf8")).items.length === 0, "the record is cleared");
  a.close();
});
await leg("C21: a run that exits 1 with the old shared-checkout refusal on stderr is a failed run like any other, never handed back", async () => {
  const a = mk({ queue: true }), d = checkout("c21"), c = cli(a, d);
  await c.run(["add", "#1"]);
  eq(await c.run(["work", "--once"], { runner: async () => { const e = GUARD_STDERR(4242, d); return { rc: 1, output: e, stderr: e }; } }), 1, "a failed run");
  eq(((await call(a, "GET", "/v1/queue/items")).body.items as { state: string }[]).map((i) => i.state), ["failed"], "failed, not released");
  const sqlite = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  eq((sqlite.query("select count(*) n from actions where kind = 'queue.release'").get() as { n: number }).n, 0, "no hand-back");
  a.close();
});
await leg("C22 review 2 item 2: the checkout lock is taken over when empty or unreadable past 5 s, a symlink, another host's past 10 min, or this host's with a dead or reused pid; it is respected when fresh", async () => {
  const dir = join(T, "c22"), p = join(dir, "queue-work.lock"); mkdirSync(dir, { recursive: true });
  const { symlinkSync, utimesSync: ut, rmSync: rm } = await import("node:fs");
  const old = (sec: number) => { const t = new Date(Date.now() - sec * 1000); ut(p, t, t); };
  const { processStartTime } = await import(join(ROOT, "loki-ts/src/util/run_pid.ts"));
  const myStart = processStartTime(process.pid, "UTC");
  const ended = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  eq(await ended.exited, 0, "the previous worker has exited");
  queueCmd.takeCheckoutLock(dir, "probe"); const host = JSON.parse(readFileSync(p, "utf8")).host as string; rm(p);
  const lock = (start: string | null) => writeFileSync(p, JSON.stringify({ pid: process.pid, start, zone: "UTC", host, id: "z" }));
  const cases: [string, () => void, boolean, ((pid: number) => string | null)?][] = [
    ["empty, 10 s old", () => { writeFileSync(p, ""); old(10); }, true],
    ["empty, fresh", () => { writeFileSync(p, ""); }, false],
    ["not JSON, 10 s old", () => { writeFileSync(p, "garbage"); old(10); }, true],
    ["another host, 1 min old", () => { writeFileSync(p, JSON.stringify({ pid: 1, start: "x", host: "elsewhere/boot", id: "z" })); old(60); }, false],
    ["another host, 11 min old", () => { writeFileSync(p, JSON.stringify({ pid: 1, start: "x", host: "elsewhere/boot", id: "z" })); old(660); }, true],
    ["this pid after a restart (start differs)", () => { writeFileSync(p, JSON.stringify({ pid: process.pid, start: "Mon Jan  1 00:00:00 2001", zone: "UTC", host, id: "z" })); }, myStart !== null],
    ["a live unrelated pid (reused: start differs)", () => { writeFileSync(p, JSON.stringify({ pid: process.ppid, start: "Mon Jan  1 00:00:00 2001", zone: "UTC", host, id: "z" })); }, processStartTime(process.ppid, "UTC") !== null],
    ["known reuse even without system ps", () => lock("earlier"), true, () => "later"],
    ["old local time is ambiguous", () => writeFileSync(p, JSON.stringify({ pid: process.pid, start: "earlier", host, id: "old" })), false, () => "later"],
    ["restricted reader", () => { lock("earlier"); old(660); }, false, () => null],
    ["restricted writer", () => lock(null), false, () => "later"],
    ["both restricted", () => lock(null), false, () => null],
    ["expired invalid pid", () => { writeFileSync(p, JSON.stringify({ pid: -1, host })); old(10); }, true],
    ["a dead pid", () => { writeFileSync(p, JSON.stringify({ pid: ended.pid, start: "x", host, id: "z" })); }, true],
    ["a dangling symlink", () => { symlinkSync(join(dir, "nowhere"), p); }, true],
    ["a live worker of this process", () => { writeFileSync(p, JSON.stringify({ pid: process.pid, start: myStart, zone: "UTC", host, id: "other" })); }, false],
  ];
  for (const [name, plant, taken, startOf] of cases) {
    rm(p, { force: true }); plant();
    const original = taken ? null : readFileSync(p, "utf8");
    const r = queueCmd.takeCheckoutLock(dir, "me", new Date(), startOf);
    eq(r === null, taken, `${name}: ${r}`);
    if (taken) eq(JSON.parse(readFileSync(p, "utf8")).id, "me", `${name}: ours now`);
    else eq(readFileSync(p, "utf8"), original, "a refused takeover leaves the holder intact");
  }
  rm(p, { force: true });
  const priorTZ = process.env.TZ;
  try {
    process.env.TZ = "America/Chicago";
    eq(queueCmd.takeCheckoutLock(dir, "one"), null, "first worker takes the checkout");
    const original = readFileSync(p, "utf8");
    eq([JSON.parse(original).zone, JSON.parse(original).start], ["UTC", myStart], "lock clock");
    process.env.TZ = "Asia/Kolkata";
    ok(queueCmd.takeCheckoutLock(dir, "two") !== null, "time zone alone cannot prove reuse");
    eq(readFileSync(p, "utf8"), original, "same owner's lock");
  } finally {
    if (priorTZ === undefined) delete process.env.TZ; else process.env.TZ = priorTZ;
    queueCmd.dropCheckoutLock(dir, "one");
  }
  // a worker facing a fresh lock of another host waits and says who holds it; against an old empty lock it runs the item
  const a = mk({ queue: true }), co = checkout("c22w"), c = cli(a, co);
  await c.run(["add", "#1"]); mkdirSync(join(co, ".loki"), { recursive: true });
  writeFileSync(join(co, ".loki/queue-work.lock"), JSON.stringify({ pid: 1, start: "x", host: "elsewhere/boot", id: "z" }));
  eq(await c.run(["work", "--once"]), 75, "waits (one-shot: 75)");
  ok(c.errs.join("").includes("waiting: this checkout's queue lock is held by pid 1 on elsewhere"), c.errs.join(""));
  writeFileSync(join(co, ".loki/queue-work.lock"), ""); const t = new Date(Date.now() - 10_000); ut(join(co, ".loki/queue-work.lock"), t, t);
  let ran = 0; eq(await c.run(["work", "--once"], { runner: async () => { ran++; return { rc: 0, output: "" }; } }), 0, "runs");
  eq(ran, 1, "an old empty lock does not block");
  a.close();
});
const tough = (d: string, silent = false) => { const stub = join(d, "loki-stub"); writeFileSync(stub, `#!/usr/bin/env bash\nbash -c 'trap "" TERM; echo $$ > "${d}/gc.pid"; while :; do sleep 1; done' ${silent ? ">/dev/null 2>&1 " : ""}&\nwait\n`, { mode: 0o755 }); return stub; };
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
for (const silent of [false, true]) await leg(`C23 a grandchild that ignores SIGTERM and ${silent ? "closes" : "holds"} the output pipes stops before the runner returns`, async () => {
  const d = join(T, silent ? "c23-quiet" : "c23"); mkdirSync(d, { recursive: true });
  const ac = new AbortController(), t0 = Date.now();
  const p = queueCmd.makeDefaultRunner(join(d, ".loki"), tough(d, silent))("acme/api#1", { pr: false, signal: ac.signal, env: { ...process.env, LOKI_QUEUE_KILL_GRACE_SEC: "1" } });
  const gc = await pidIn(join(d, "gc.pid"));
  ac.abort();
  const res = await Promise.race([p, new Promise((r) => setTimeout(() => r("stuck"), 8000))]);
  await new Promise((r) => setTimeout(r, 200));
  const dead = gone(gc); if (!dead) try { process.kill(gc, "SIGKILL"); } catch { /* gone */ }
  ok(res !== "stuck" && dead && Date.now() - t0 < 8000, `returned ${res !== "stuck"}, grandchild ${gc} gone ${dead}, ${Date.now() - t0} ms`);
});
await leg("C24 review 2 item 3: the item time limit stops the whole group, not only the leader", async () => {
  const d = join(T, "c24"); mkdirSync(d, { recursive: true });
  const was = process.env.LOKI_QUEUE_ITEM_TIMEOUT_MIN; process.env.LOKI_QUEUE_ITEM_TIMEOUT_MIN = "0.02";
  const ac = new AbortController();
  const p = queueCmd.makeDefaultRunner(join(d, ".loki"), tough(d))("acme/api#1", { pr: false, signal: ac.signal, env: { ...process.env, LOKI_QUEUE_KILL_GRACE_SEC: "1" } });
  const gc = await pidIn(join(d, "gc.pid"));
  const res = await Promise.race([p, new Promise((r) => setTimeout(() => r("stuck"), 10_000))]);
  if (was === undefined) delete process.env.LOKI_QUEUE_ITEM_TIMEOUT_MIN; else process.env.LOKI_QUEUE_ITEM_TIMEOUT_MIN = was;
  await new Promise((r) => setTimeout(r, 200));
  const dead = gone(gc); if (!dead) try { process.kill(gc, "SIGKILL"); } catch { /* gone */ }
  ok(res !== "stuck" && dead, `returned ${res !== "stuck"}, grandchild ${gc} gone ${dead}`);
});
await leg("C25 review 2 item 3: once a run is being stopped the worker sends no more heartbeats", async () => {
  const a = mk({ queue: true }), d = checkout("c25"), c = cli(a, d);
  await c.run(["add", "#1"]);
  const stop = new AbortController(); let abortedAt = 0; const beats: number[] = [];
  const f = (async (u: string, i: RequestInit) => { if (new URL(u).pathname.endsWith("/heartbeat")) beats.push(Date.now()); return a.app.fetch(new Request(u, { ...i, headers: { ...(i?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP); }) as unknown as typeof fetch;
  const runner = (_r: string, o: { signal?: AbortSignal }) => new Promise((res) => { o.signal?.addEventListener("abort", () => { abortedAt = Date.now(); setTimeout(() => res({ rc: 143, output: "" }), 5000); }); setTimeout(() => stop.abort(), 200); });
  const deadline = setTimeout(() => stop.abort(), 20_000);
  await queueCmd.runQueue(["work"], { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: () => {}, runner: runner as never,
    control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_LEASE_SEC: "10" }, fetchImpl: f, cwd: d, stop: stop.signal, owner: "w" } });
  clearTimeout(deadline);
  ok(abortedAt > 0 && beats.filter((t) => t > abortedAt).length === 0, `beats after the abort: ${beats.filter((t) => t > abortedAt).length}`);
  a.close();
});
await leg("C4 read both: items left in .loki/issue-queue.json move into the store on the next control command, each removed from the file once stored", async () => {
  const a = mk({ queue: true }), d = checkout("c4");
  mkdirSync(join(d, ".loki"), { recursive: true });
  writeFileSync(join(d, ".loki/issue-queue.json"), JSON.stringify({ version: 1, items: [{ ref: "#11", added_at: "2026-12-09T00:00:00Z" }, { ref: "acme/api#12", added_at: "2026-12-09T00:00:00Z" }] }));
  const c = cli(a, d); eq(await c.run(["list", "--json"]), 0, "list");
  eq(c.outs.join(""), '["acme/api#11","acme/api#12"]\n', "moved"); ok(c.errs.join("").includes("moved 2 items"), c.errs.join(""));
  eq(JSON.parse(readFileSync(join(d, ".loki/issue-queue.json"), "utf8")).items, [], "file emptied");
  await c.run(["list"]); eq((await call(a, "GET", "/v1/queue/stats")).body.states, { queued: 2, leased: 0, done: 0, failed: 0, cancelled: 0 }, "no double on a second pass");
  a.close();
});
await leg("C5 work --once: leases, runs the stub with LOKI_CHANGE_ID set to the item's change id, completes it (exit 0) or fails it (non-zero)", async () => {
  const a = mk({ queue: true }), d = checkout("c5"), c = cli(a, d);
  await c.run(["add", "#1", "#2"]);
  const seen: { ref: string; change?: string; pr: boolean }[] = [];
  const runner = async (ref: string, o: { env?: NodeJS.ProcessEnv; pr: boolean }) => { seen.push({ ref, change: o.env?.LOKI_CHANGE_ID, pr: o.pr }); return ref.endsWith("#1") ? { rc: 0, output: "https://github.com/acme/api/pull/9", verdict: "VERIFIED", costUsd: 0.5 } : { rc: 3, output: "" }; };
  eq(await c.run(["work", "--once", "--no-pr"], { runner }), 0, "first item exit 0");
  eq(await c.run(["work", "--once"], { runner }), 3, "second item exit 3");
  eq(await c.run(["work", "--once"], { runner }), 0, "empty exits 0");
  const items = ((await call(a, "GET", "/v1/queue/items?state=done,failed")).body.items as { ref: string; state: string; change_id: string; result: { verdict: string; pr: string } }[]).reverse();
  eq(items.map((i) => [i.ref, i.state]), [["acme/api#1", "done"], ["acme/api#2", "failed"]], "states");
  eq([seen[0]!.change, seen[0]!.pr, seen[1]!.pr], [items[0]!.change_id, false, true], "change id and pr");
  eq([items[0]!.result.verdict, items[0]!.result.pr], ["VERIFIED", "https://github.com/acme/api/pull/9"], "result");
  a.close();
});
await leg("C6 a stop signal mid-run aborts the stub's run and leaves the item leased (exit 143); after its lease expires it is queued again with one loss", async () => {
  const a = mk({ queue: true }), d = checkout("c6"), c = cli(a, d);
  await c.run(["add", "#1"]);
  const stop = new AbortController(); let aborted = false;
  const runner = (_r: string, o: { signal?: AbortSignal }) => new Promise((res) => { o.signal?.addEventListener("abort", () => { aborted = true; res({ rc: 143, output: "" }); }); setTimeout(() => stop.abort(), 30); });
  const deadline = setTimeout(() => stop.abort(), 10_000); // a run that never starts still ends the leg
  eq(await c.run(["work"], { runner, stop: stop.signal }), 143, "exit");
  clearTimeout(deadline);
  ok(aborted, "the run was aborted");
  const it = ((await call(a, "GET", "/v1/queue/items")).body.items as { id: string; state: string }[])[0]!;
  eq(it.state, "leased", "still leased, not lost");
  const sqlite = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  sqlite.query("update queue_items set lease_expires_at = '2000-01-01T00:00:00.000Z'").run();
  const l = await call(a, "POST", "/v1/queue/lease", { body: { owner: "other" } });
  eq([(l.body.item as { id: string }).id, (l.body.item as { attempts: number }).attempts, (l.body.item as { losses: number }).losses], [it.id, 0, 1], "re-leased after expiry");
  a.close();
});
await leg("C7 a lease lost while running (the item was cancelled) tells the run who stopped it at the next heartbeat and ends it once its step time is over (#958); the worker records nothing for it", async () => {
  const a = mk({ queue: true }), d = checkout("c7"), c = cli(a, d);
  await c.run(["add", "#1"]);
  const stop = new AbortController(); let aborted = false, asked = "";
  const runner = (_r: string, o: { signal?: AbortSignal; env?: NodeJS.ProcessEnv }) => new Promise((res) => {
    o.signal?.addEventListener("abort", () => { aborted = true; asked = readFileSync(o.env!.LOKI_RUN_CONTROL_FILE!, "utf8"); res({ rc: 1, output: "" }); setTimeout(() => stop.abort(), 10); });
    setTimeout(() => { res({ rc: 0, output: "" }); stop.abort(); }, 9000); // a run that is never stopped still ends, so the leg fails instead of hanging
    setTimeout(async () => { const it = ((await call(a, "GET", "/v1/queue/items")).body.items as { id: string }[])[0]!; await call(a, "POST", `/v1/queue/items/${it.id}/cancel`, { body: { by: "ada", from: "cli" } }); }, 50);
  });
  const t0 = Date.now();
  const rc = await queueCmd.runQueue(["work"], { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: (s: string) => c.errs.push(s), runner: runner as never,
    control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_LEASE_SEC: "10" }, fetchImpl: ((u: string, i: RequestInit) => a.app.fetch(new Request(u, { ...i, headers: { ...(i?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP)) as unknown as typeof fetch, cwd: d, stop: stop.signal, stopStepMs: 200, owner: "w", sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) } });
  ok(aborted && Date.now() - t0 < 8000, `aborted ${aborted} after ${Date.now() - t0} ms`);
  eq(rc, 0, "stopped while idle"); ok(c.errs.join("").includes("run stopped by ada from the command line"), c.errs.join("")); const said = JSON.parse(asked) as Record<string, unknown>; eq([said.action, said.by, said.from], ["cancel", "ada", "cli"], "what the run was told");
  eq(((await call(a, "GET", "/v1/queue/items")).body.items as { state: string }[])[0]!.state, "cancelled", "stays cancelled");
  a.close();
});
// Planted defects: util/runner_work.ts runEnvOf: read the switches from env again (auth unused) and the provider from LOKI_PROVIDER: C7a loses the AWS and Claude sign-ins.
await leg("C7a what a worker's run is started with (#955): the model sign-in stays, also a cloud one switched on in the person's Claude settings and that of a provider the item names; a deploy credential does not", async () => {
  const a = mk({ queue: true }), d = checkout("c7a"), home = join(T, "c7a-home"), seen: NodeJS.ProcessEnv[] = [];
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }));
  const names = ["AWS_SECRET_ACCESS_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "GITHUB_TOKEN", "NPM_TOKEN", "VERCEL_TOKEN", "KUBECONFIG"];
  const c = cli(a, d, { HOME: home, LOKI_PROVIDER: "opencode", ...Object.fromEntries(names.map((x) => [x, "/stub"])) });
  await c.run(["add", "#1"]);
  await c.run(["work", "--once"], { runner: async (_r: string, o: { env: NodeJS.ProcessEnv }) => { seen.push(o.env); return { rc: 0, output: "" }; } });
  eq(names.filter((x) => seen[0]?.[x]), names.slice(0, 5), "what reaches the run");
  a.close();
});
// Planted defect: commands/queue.ts takeBack: drop the closeStopped line: C7b (the run never ends).
await leg("C7b a run stopped while its runner was down (#958): the next start writes its end with who stopped it and from where, once, and sends it", async () => {
  const a = mk({ queue: true }), d = checkout("c7b"), c = cli(a, d), work = await import(join(ROOT, "loki-ts/src/util/runner_work.ts")), id = "e10-20261221T000000Z-down", dir = join(d, ".loki", "runs", id);
  await c.run(["add", "#1"]);
  const l = await call(a, "POST", "/v1/queue/lease", { body: { owner: "cli-w", kinds: ["start"], repo: "acme/api" } }), item = l.body.item as { id: string };
  mkdirSync(dir, { recursive: true });
  const ev = (seq: number, type: string, data: unknown) => `${JSON.stringify({ v: 1, seq, ts: `2026-12-21T00:00:0${seq}.000Z`, run: id, type, stage: null, data })}\n`;
  writeFileSync(join(dir, "events.jsonl"), ev(0, "run.started", { started_by: `queue:${item.id}`, provider: "claude", model: "haiku" }) + ev(1, "note", { text: "killed here" }));
  work.writeHeld(join(d, ".loki"), { item, lease_token: l.body.lease_token });
  const held = join(d, ".loki", "runner", `${item.id}.held.json`), rec = JSON.parse(readFileSync(held, "utf8")); writeFileSync(held, JSON.stringify({ ...rec, start: "another process" }));
  await call(a, "POST", `/v1/queue/items/${item.id}/cancel`, { body: { by: "ada", from: "chat" } });
  const ends = () => readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x)).filter((e) => e.type === "run.completed");
  await c.run(["work", "--once"]); await c.run(["work", "--once"]);
  eq(ends().map((e) => [e.seq, e.data.outcome, e.data.stopped_by, e.data.stopped_from, e.data.not_proven]), [[2, "CANCELLED", "ada", "chat", ["run stopped by ada from team chat"]]], "one end, with who stopped it");
  eq([existsSync(held), c.calls.includes("POST /v1/ingest")], [false, true], "the item is let go and the end is sent");
  a.close();
});
await leg("C8 run with the switch on drains this repository's items through the runner and writes the morning digest", async () => {
  const a = mk({ queue: true }), d = checkout("c8"), c = cli(a, d);
  await c.run(["add", "#1", "#2"]); c.outs.length = 0;
  eq(await c.run(["run", "--no-pr"], { runner: async () => ({ rc: 0, output: "", verdict: "VERIFIED", costUsd: 0.25 }) }), 0, "run");
  const o = c.outs.join(""); ok(o.includes("Processed: 2   Skipped: 0") && o.includes("acme/api#1") && o.includes("cost:    $0.25"), o);
  ok(existsSync(join(d, ".loki/queue-digest-latest.txt")), "digest");
  a.close();
});

// ---------- B2 campaigns (routes/campaigns.ts, migration 0012) ----------
const K = await import(join(CP, "server/routes/campaigns.ts"));
const KLIM = { maxActive: 50, maxActivePerRepo: 50, maxOpen: 100_000, retentionDays: 30 };
const refsOf = (n: number, repo = "acme/api") => Array.from({ length: n }, (_, i) => `${repo}#${i + 1}`);
/** A sealed campaign of refs in batches of 200, as the CLI sends it. */
const camp = (db: unknown, name: string, refs: string[], o: Record<string, unknown> = {}) => {
  const c = K.createCampaign(db, { name, spec_sha256: K.specSha256(refs), items_expected: refs.length, ...o }, { now: at(0) });
  if (c.status !== 201 && c.status !== 200) throw new Error(`create ${c.status} ${JSON.stringify(c.body)}`);
  const id = c.body.campaign.id as string;
  for (let i = 0; i < refs.length; i += 200) { const r = K.addItems(db, id, { items: refs.slice(i, i + 200).map((ref, k) => ({ seq: i + k, ref })) }); if (r.status !== 200) throw new Error(`items ${r.status} ${JSON.stringify(r.body)}`); }
  eq(K.sealCampaign(db, id).status, 200, "seal");
  return id;
};
type DB = { query: (s: string) => { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown; run: (...a: unknown[]) => unknown } };
const ci = (db: DB, id: string) => db.query("select seq, ref, state, queue_item_id, runs, last_error from campaign_items where campaign_id = ? order by seq").all(id) as { seq: number; ref: string; state: string; queue_item_id: string | null; runs: number; last_error: string | null }[];
const openOf = (db: DB, id: string) => (db.query("select count(*) n from campaign_items ci join queue_items q on q.id = ci.queue_item_id where ci.campaign_id = ? and q.state in ('queued', 'leased')").get(id) as { n: number }).n;
/** Lease and finish every item the queue hands out until nothing is left; returns the refs run, in order. fail(ref) true fails that one. */
const drain = (db: unknown, o: { fail?: (ref: string) => boolean; maxOpen?: { id: string; cap: number }; t0?: number } = {}) => {
  const ran: string[] = []; let s = o.t0 ?? 10;
  for (let k = 0; k < 20_000; k++) {
    const l = Q.lease(db, { owner: "w" }, { now: at(s++), limits: KLIM });
    if (!l.body.item) break;
    if (o.maxOpen) ok(openOf(db as DB, o.maxOpen.id) <= o.maxOpen.cap, `more than ${o.maxOpen.cap} open`);
    ran.push(l.body.item.ref);
    Q.finish(db, l.body.item.id, o.fail?.(l.body.item.ref) ? "fail" : "complete", { lease_token: l.body.lease_token, error: "tests red" }, { now: at(s++) });
  }
  return ran;
};
await leg("K1 create, seal, start: a sealed campaign starts and the pump queues its first items up to the concurrency, each with key camp:<id>:<seq>:0 and the issue's change id", () => {
  const db = store(), id = camp(db, "deps-bump", refsOf(5), { concurrency: 2, pr: false });
  const s = K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  eq([s.status, s.body.changed, s.body.campaign.state], [200, true, "running"], "start");
  const rows = ci(db as DB, id);
  eq(rows.map((r) => r.state), ["queued", "queued", "pending", "pending", "pending"], "two queued");
  const qi = db.query("select ref, dedupe_key, change_id, request from queue_items order by rowid").all() as { ref: string; dedupe_key: string; change_id: string; request: string }[];
  eq(qi.map((q) => [q.ref, q.dedupe_key]), [["acme/api#1", `camp:${id}:0:0`], ["acme/api#2", `camp:${id}:1:0`]], "queue items");
  eq(JSON.parse(qi[0]!.request), { pr: false, campaign: id }, "request carries pr and the campaign id");
  eq((db.query("select change_id from campaign_items where seq = 0").get() as { change_id: string }).change_id, qi[0]!.change_id, "change id copied");
  eq(db.query("select kind from actions where kind like 'campaign.%' order by id").all().map((r: unknown) => (r as { kind: string }).kind), ["campaign.create", "campaign.seal", "campaign.start"], "campaign actions rows");
});
await leg("K2 idempotent create (kill-half-way at the store): a replayed create answers with the campaign, a replayed batch adds nothing, a cut create cannot start; conflicts and duplicates are 409 and say which", () => {
  const db = store(), refs = refsOf(450);
  const c1 = K.createCampaign(db, { name: "big", spec_sha256: K.specSha256(refs), items_expected: 450 }), id = c1.body.campaign.id;
  K.addItems(db, id, { items: refs.slice(0, 200).map((ref, k) => ({ seq: k, ref })) });
  eq(K.sealCampaign(db, id).body.code, "items_missing", "half stored: no seal");
  eq(K.transition(db, id, "start").body.code, "not_sealed", "half stored: no start");
  const c2 = K.createCampaign(db, { name: "big", spec_sha256: K.specSha256(refs), items_expected: 450 });
  eq([c2.status, c2.body.existing, c2.body.campaign.id], [200, true, id], "replayed create");
  for (let i = 0; i < 450; i += 200) K.addItems(db, id, { items: refs.slice(i, i + 200).map((ref, k) => ({ seq: i + k, ref })) });
  eq(K.sealCampaign(db, id).status, 200, "sealed after the replay");
  eq((db.query("select count(*) n from campaign_items where campaign_id = ?").get(id) as { n: number }).n, 450, "450 items, none doubled");
  eq(K.createCampaign(db, { name: "big", spec_sha256: K.specSha256(refsOf(3)), items_expected: 3 }).body.code, "name_taken", "same name, other items");
  const d = K.createCampaign(db, { name: "dup", spec_sha256: K.specSha256(["acme/a#1", "acme/a#1"]), items_expected: 2 }).body.campaign.id;
  const dup = K.addItems(db, d, { items: [{ seq: 0, ref: "acme/a#1" }, { seq: 1, ref: "acme/a#1" }] });
  eq([dup.status, dup.body.code, dup.body.error], [409, "duplicate_item", "acme/a#1 is listed twice (items 0 and 1)"], "duplicate");
  eq((db.query("select count(*) n from campaign_items where campaign_id = ?").get(d) as { n: number }).n, 0, "the whole batch or nothing");
  K.addItems(db, d, { items: [{ seq: 0, ref: "acme/a#1" }] });
  eq(K.addItems(db, d, { items: [{ seq: 0, ref: "acme/a#2" }] }).body.code, "item_conflict", "another ref at a stored seq");
  eq(K.transition(db, id, "start").body.changed, true, "start"); eq(K.transition(db, id, "start").body.changed, false, "a second start changes nothing");
  eq(K.addItems(db, id, { items: [{ seq: 0, ref: refs[1]! }] }).body.code, "campaign_sealed", "sealed items cannot change");
  // Two clients resuming one cut create: the slower one replays a batch after the other sealed it. Same refs at the same seqs: a no-op, not a 409.
  const replay = K.addItems(db, id, { items: refs.slice(400, 450).map((ref, k) => ({ seq: 400 + k, ref })) });
  eq([replay.status, replay.body.added], [200, 0], "a replayed batch on a sealed campaign is a no-op");
  eq(K.addItems(db, id, { items: [{ seq: 449, ref: refs[449]! }, { seq: 448, ref: refs[449]! }] }).body.code, "campaign_sealed", "a changed item in a replayed batch is refused");
});
await leg("K3 item validation as the queue's: only owner/repo#N issues; flags, paths, text, bare #N, #0 and a secret-looking ref are refused (400 bad_ref) and nothing is stored", () => {
  const db = store(), tok = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789AB";
  for (const ref of ["--dangerously-skip-permissions", "./prd.md", "/etc/passwd", "fix the login bug", "#3", "acme/api#0", "acme/..#3", "acme/api#3 --pr", `acme/${tok}#1`, "ACME/Api#3"]) {
    const id = K.createCampaign(db, { name: `v${Math.random().toString(36).slice(2, 8)}`, spec_sha256: K.specSha256([ref]), items_expected: 1 }).body.campaign.id;
    eq(K.addItems(db, id, { items: [{ seq: 0, ref }] }).body.code, "bad_ref", JSON.stringify(ref));
  }
  eq((db.query("select count(*) n from campaign_items").get() as { n: number }).n, 0, "nothing stored");
  eq(K.campaignRef("ACME/Api.git#3"), { ref: "acme/api#3", repo: "acme/api" }, "canonical form");
  eq(K.createCampaign(db, { name: "-x", spec_sha256: "0".repeat(64), items_expected: 1 }).status, 400, "name");
  eq(K.createCampaign(db, { name: "x", spec_sha256: "0".repeat(64), items_expected: 5001 }).status, 400, "5000 item cap");
  eq(K.createCampaign(db, { name: "x", spec_sha256: "0".repeat(64), items_expected: 1, concurrency: 101 }).status, 400, "concurrency cap");
});
await leg("K4 workers alone drive it: leases and finishes run every item exactly once with never more than the concurrency open, then the campaign is done", () => {
  const db = store(), id = camp(db, "all", refsOf(23), { concurrency: 3 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  const ran = drain(db, { maxOpen: { id, cap: 3 } });
  eq([...ran].sort(), [...refsOf(23)].sort(), "each once");
  eq((K.campaignStatus(db, id).body.campaign as { state: string }).state, "done", "done");
  eq(ci(db as DB, id).every((r) => r.state === "done" && r.runs === 1), true, "all done, one run each");
});
await leg("K5 pause lets running items finish and leases nothing new; resume continues with a new key generation and runs nothing twice", () => {
  const db = store(), id = camp(db, "p", refsOf(6), { concurrency: 2 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  const l = Q.lease(db, { owner: "w" }, { now: at(2), limits: KLIM });
  eq(K.transition(db, id, "pause", {}, { now: at(3) }).body.campaign.state, "paused", "paused");
  eq(ci(db as DB, id).map((r) => r.state), ["queued", "pending", "pending", "pending", "pending", "pending"], "the queued one is back to pending, the running one stays");
  eq(K.campaignStatus(db, id).body.counts.cancelled, 0, "status never shows a paused item as cancelled");
  eq(Q.lease(db, { owner: "w2" }, { now: at(4), limits: KLIM }).body.item, null, "nothing new is leased while paused");
  Q.finish(db, l.body.item.id, "complete", { lease_token: l.body.lease_token }, { now: at(5) });
  eq(ci(db as DB, id)[0]!.state, "done", "the running item finished and was recorded");
  eq(K.transition(db, id, "resume", {}, { now: at(6), limits: KLIM }).body.campaign.generation, 1, "generation 1");
  ok((db.query("select dedupe_key from queue_items where state = 'queued'").all() as { dedupe_key: string }[]).every((q) => q.dedupe_key.endsWith(":1")), "new keys");
  const ran = drain(db, { t0: 20 });
  eq([l.body.item.ref, ...ran].sort(), [...refsOf(6)].sort(), "every issue ran once");
  eq(K.campaignStatus(db, id).body.campaign.state, "done", "done");
});
await leg("K6 stop cancels queued and pending items, lets a running one finish and status names it; stop with cancel_running also stops the running one (its heartbeat is 409)", () => {
  const db = store(), id = camp(db, "s", refsOf(5), { concurrency: 2 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  const l = Q.lease(db, { owner: "w" }, { now: at(2), limits: KLIM });
  eq(K.transition(db, id, "stop", {}, { now: at(3) }).body.campaign.state, "stopped", "stopped");
  const st = K.campaignStatus(db, id).body;
  eq([st.counts.cancelled, st.counts.queued, st.running.length, st.running[0].ref], [4, 1, 1, l.body.item.ref], "four cancelled, one still running");
  eq(Q.lease(db, { owner: "w" }, { now: at(4), limits: KLIM }).body.item, null, "nothing left to lease");
  Q.finish(db, l.body.item.id, "complete", { lease_token: l.body.lease_token }, { now: at(5) });
  eq(K.campaignStatus(db, id).body.counts.done, 1, "the running one finished and counts");
  const db2 = store(), id2 = camp(db2, "s2", refsOf(3), { concurrency: 2 });
  K.transition(db2, id2, "start", {}, { now: at(1), limits: KLIM });
  const l2 = Q.lease(db2, { owner: "w" }, { now: at(2), limits: KLIM });
  K.transition(db2, id2, "stop", { cancel_running: true }, { now: at(3) });
  eq(Q.heartbeat(db2, l2.body.item.id, { lease_token: l2.body.lease_token }, { now: at(4) }).body.code, "lease_lost", "the worker learns at its heartbeat");
  eq(K.campaignStatus(db2, id2).body.counts.cancelled, 3, "all three cancelled");
});
await leg("K7 stop conditions: stop_after_failures 2 stops the campaign at the second failure and cancels what was left; max_runs 3 starts three items and stops", () => {
  const db = store(), id = camp(db, "f", refsOf(10), { concurrency: 1, stop_after_failures: 2 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  const ran = drain(db, { fail: (r) => r === "acme/api#2" || r === "acme/api#4" });
  eq(ran, refsOf(4), "four ran");
  const st = K.campaignStatus(db, id).body;
  eq([st.campaign.state, st.campaign.stop_reason, st.counts.failed, st.counts.cancelled], ["stopped", "stopped after 2 failed items (stop_after_failures 2)", 2, 6], "stopped");
  eq(st.failed.items.map((f: { ref: string; why: string }) => `${f.ref}: ${f.why}`), ["acme/api#2: tests red", "acme/api#4: tests red"], "why, one line each");
  const db2 = store(), id2 = camp(db2, "m", refsOf(10), { concurrency: 2, max_runs: 3 });
  K.transition(db2, id2, "start", {}, { now: at(1), limits: KLIM });
  eq(drain(db2).length, 3, "three ran");
  const s2 = K.campaignStatus(db2, id2).body.campaign;
  eq([s2.state, s2.stop_reason], ["stopped", "run cap reached (3 of max_runs 3 started)"], "run cap");
});
await leg("K8 an issue already open in the queue outside the campaign is skipped (named, never linked) and a stop never cancels it; a queue row gone by retention reads failed, never pending", () => {
  const db = store();
  const outside = add(db, "acme/api#2");
  const id = camp(db, "x", refsOf(3), { concurrency: 3 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  const r = ci(db as DB, id);
  eq([r[1]!.state, r[1]!.queue_item_id], ["skipped", null], "skipped");
  ok(r[1]!.last_error!.includes(outside.body.item.id), r[1]!.last_error!);
  K.transition(db, id, "stop", {}, { now: at(2) });
  eq((db.query("select state from queue_items where id = ?").get(outside.body.item.id) as { state: string }).state, "queued", "the outside item is untouched");
  const db2 = store(), id2 = camp(db2, "g", refsOf(2), { concurrency: 2 });
  K.transition(db2, id2, "start", {}, { now: at(1), limits: KLIM });
  db2.exec("delete from queue_items where ref = 'acme/api#1'");
  K.campaignTick(db2, at(2).toISOString(), null, KLIM);
  eq(ci(db2 as DB, id2)[0]!.state, "failed", "gone reads failed");
  ok(ci(db2 as DB, id2)[0]!.last_error!.includes("no longer in the store"), "says why");
});
const change = (db: DB & { exec: (s: string) => void }, ref: string, o: { cost?: number | null; verdict?: string; pr?: string | null; tampered?: number }) => {
  const { changeIdFor } = { changeIdFor: (db.query("select change_id from queue_items where ref = ?").get(ref) as { change_id: string }).change_id } as never as { changeIdFor: string };
  (db as unknown as { query: (s: string) => { run: (...a: unknown[]) => void } }).query(`insert into changes (change_id, request_ref, repo, status, pr_url, verdict, run_count, tampered, cost_usd, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, decision_count, approval_count)
    values (?, ?, 'acme/api', 'completed', ?, ?, 1, ?, ?, ?, 1, 1, 100, 10, 0, 0, 0, 0)`).run(changeIdFor, ref, o.pr ?? null, o.verdict ?? "VERIFIED", o.tampered ?? 0, o.cost === undefined ? 1 : o.cost, o.cost === null ? 0.4 : 0);
};
await leg("K9 roll-up from the Changes: verdicts, PRs, tampered, waiting on a person (BLOCKED, SPEC_CONFLICT); the cost is a total only when every finished item has a known cost, else null with the known part", () => {
  const db = store(), id = camp(db, "r", refsOf(4), { concurrency: 4 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  drain(db, { fail: (r) => r === "acme/api#3" });
  const D = db as never as DB & { exec: (s: string) => void };
  const before = K.campaignStatus(db, id).body.changes;
  eq([before.cost_usd, before.cost_unknown_items, before.verdicts["unknown (no Change recorded yet)"]], [null, 4, 4], "no Change yet: cost and verdict unknown");
  change(D, "acme/api#1", { cost: 1.5, pr: "https://github.com/acme/api/pull/9" });
  change(D, "acme/api#2", { cost: 2, verdict: "BLOCKED" });
  change(D, "acme/api#3", { cost: null, verdict: "FAILED" });
  change(D, "acme/api#4", { cost: 0.5, tampered: 1 });
  const s = K.campaignStatus(db, id).body;
  eq([s.changes.cost_usd, s.changes.known_usd, s.changes.cost_unknown_items, s.changes.partial_usd], [null, 4, 1, 0.4], "one unpriced: no total");
  eq([s.changes.verdicts.VERIFIED, s.changes.verdicts.BLOCKED, s.changes.verdicts.FAILED, s.changes.verdicts.TAMPERED, s.changes.pull_requests, s.changes.tampered], [1, 1, 1, 1, 1, 1], "verdicts");
  eq([s.waiting_on_person.total, (s.waiting_on_person.items as { ref: string }[])[0]!.ref], [1, "acme/api#2"], "waiting on a person");
  D.exec("update changes set cost_usd = 3 where request_ref = 'acme/api#3'");
  eq(K.campaignStatus(db, id).body.changes.cost_usd, 7, "all known: the total");
  const p = K.campaignItems(db, id, { limit: 2 }).body;
  eq([p.items.length, p.total, p.next_cursor, p.items[0].pr_url], [2, 4, "2", "https://github.com/acme/api/pull/9"], "items page with the PR link");
});
await leg("K10 cost at 5000 items: create and seal, the pump inside a lease, status and an items page, each from bounded or indexed queries", () => {
  const db = store(), refs = refsOf(5000, "acme/big");
  let t = performance.now(); const id = camp(db, "huge", refs, { concurrency: 50 }); const createMs = performance.now() - t;
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  for (let i = 0; i < 4000; i++) db.query("update campaign_items set state = 'done', finished_at = ? where campaign_id = ? and seq = ?").run(at(2).toISOString(), id, 100 + i);
  t = performance.now(); const l = Q.lease(db, { owner: "w" }, { now: at(3), limits: KLIM }); const leaseMs = performance.now() - t;
  ok(!!l.body.item, "leased");
  t = performance.now(); Q.finish(db, l.body.item.id, "complete", { lease_token: l.body.lease_token }, { now: at(4) }); const finMs = performance.now() - t;
  t = performance.now(); const st = K.campaignStatus(db, id); const stMs = performance.now() - t;
  t = performance.now(); const pg = K.campaignItems(db, id, { cursor: "4800", limit: 200 }); const pgMs = performance.now() - t;
  eq([st.body.total, pg.body.items.length], [5000, 200], "sizes");
  const plan = plans(db, "campaign_items");
  ok(/campaign_items_state/.test(plan("select * from campaign_items where campaign_id = ? and state = 'pending' order by seq limit 50", id)), "pending pick uses campaign_items_state");
  ok(/campaign_items_queue/.test(plan("select campaign_id from campaign_items where queue_item_id = ? limit 1", l.body.item.id)), "finish hook uses campaign_items_queue");
  ok(leaseMs < 500 && finMs < 500 && stMs < 1000 && pgMs < 500, `too slow: lease ${leaseMs.toFixed(1)} finish ${finMs.toFixed(1)} status ${stMs.toFixed(1)} page ${pgMs.toFixed(1)}`);
  out.push(`COST campaign of 5000 items: create and seal in 25 batches ${createMs.toFixed(0)} ms, lease with the pump ${leaseMs.toFixed(1)} ms, finish with the pump ${finMs.toFixed(1)} ms, status ${stMs.toFixed(1)} ms, items page ${pgMs.toFixed(1)} ms`);
});
await leg("K11 rule 2: with campaigns and campaign_items dropped, enqueue, lease, finish and cancel work as before, with one stderr line", () => {
  const db = store(); db.exec("drop table campaign_items; drop table campaigns");
  captured.length = 0;
  add(db, "acme/api#1"); add(db, "acme/api#2");
  const l = Q.lease(db, { owner: "w" }, { limits: LIM });
  eq(Q.finish(db, l.body.item.id, "complete", { lease_token: l.body.lease_token }).body.item.state, "done", "finish");
  const l2 = Q.lease(db, { owner: "w" }, { limits: LIM });
  eq(Q.cancel(db, l2.body.item.id).body.item.state, "cancelled", "cancel");
  ok(captured.filter((x) => x.includes("campaigns unavailable")).length <= 1, `stderr: ${captured.join("")}`);
});
await leg("K12 a campaign item that lost its lease three times is held for a person by the sweep, that same lease goes on with the next item, and the campaign is done only once the held one ran too", () => {
  const db = store(), id = camp(db, "exp", refsOf(2), { concurrency: 1 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  for (let k = 0; k < 3; k++) eq(Q.lease(db, { owner: "w", lease_seconds: 1 }, { now: at(10 + k * 10), limits: KLIM }).body.item.ref, "acme/api#1", `attempt ${k + 1}`);
  const next = Q.lease(db, { owner: "w" }, { now: at(100), limits: KLIM });
  eq(next.body.item?.ref, "acme/api#2", "the next item is leased in the same call");
  const r = ci(db as DB, id)[0]!, state = () => (db.query("select state from campaigns where id = ?").get(id) as { state: string }).state;
  eq([r.state, (db.query("select held_cause from queue_items where id = ?").get(r.queue_item_id!) as { held_cause: string }).held_cause], ["queued", "lost_three_times"], "held, not failed");
  Q.finish(db, next.body.item.id, "complete", { lease_token: next.body.lease_token }, { now: at(101) }); eq(state(), "running", "one item still waits for a person");
  Q.unhold(db, r.queue_item_id!, { now: at(102) }); const again = Q.lease(db, { owner: "w" }, { now: at(103), limits: KLIM }); eq(again.body.item?.ref, "acme/api#1", "put back by a person");
  Q.finish(db, again.body.item.id, "complete", { lease_token: again.body.lease_token }, { now: at(104) }); eq(state(), "done", "every item ended");
});
await leg("K12b a held item a person lets go again waits for a place: its campaign never runs more at once than it was given, the machine that asks is told why, and it runs when one is free", () => {
  const db = store(), id = camp(db, "wide", refsOf(4), { concurrency: 2 }), out = (): number => (db.query("select count(*) n from queue_items where state = 'leased'").get() as { n: number }).n;
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  const a = Q.lease(db, { owner: "w" }, { now: at(2), limits: KLIM }), b = Q.lease(db, { owner: "w" }, { now: at(3), limits: KLIM });
  eq(Q.hold(db, a.body.item.id, { lease_token: a.body.lease_token, reason: "Loki may not write there.", cause: "access_refused" }, { now: at(4) }).status, 200, "held");
  const c = Q.lease(db, { owner: "w" }, { now: at(5), limits: KLIM }); eq([c.body.item?.ref, out()], ["acme/api#3", 2], "the held one gave its place to the next");
  eq(Q.unhold(db, a.body.item.id, { now: at(6) }).status, 200, "let go");
  const no = Q.lease(db, { owner: "w" }, { now: at(7), limits: KLIM }); eq([no.body.item, no.body.reason, out()], [null, "limit_campaign", 2], "no third one");
  Q.finish(db, b.body.item.id, "complete", { lease_token: b.body.lease_token }, { now: at(8) });
  const seen: string[] = []; for (let k = 0; k < 9; k++) { const x = Q.lease(db, { owner: "w" }, { now: at(10 + k * 2), limits: KLIM }); if (!x.body.item) break; ok(out() <= 2, `${out()} at once`); seen.push(x.body.item.ref); Q.finish(db, x.body.item.id, "complete", { lease_token: x.body.lease_token }, { now: at(11 + k * 2) }); }
  eq([...seen].sort(), ["acme/api#1", "acme/api#4"], "each of the others ran, the one let go as well");
});
await leg("K13 a campaign item cancelled from outside (loki queue remove) is recorded cancelled and the campaign moves on to its next item", () => {
  const db = store(), id = camp(db, "rm", refsOf(2), { concurrency: 1 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  Q.cancel(db, ci(db as DB, id)[0]!.queue_item_id!, { now: at(2) });
  eq(ci(db as DB, id).map((r) => r.state), ["cancelled", "queued"], "recorded and topped up");
});
const KROUTES: [string, string][] = [["GET", "/v1/campaigns"], ["POST", "/v1/campaigns"], ["GET", "/v1/campaigns/cmp-1"], ["GET", "/v1/campaigns/cmp-1/items"], ["POST", "/v1/campaigns/cmp-1/items"], ["POST", "/v1/campaigns/cmp-1/seal"], ["POST", "/v1/campaigns/cmp-1/start"], ["POST", "/v1/campaigns/cmp-1/pause"], ["POST", "/v1/campaigns/cmp-1/resume"], ["POST", "/v1/campaigns/cmp-1/stop"]];
await leg("KR1 switch off: every /v1/campaigns route is 404 and nothing is written", async () => {
  const a = mk();
  for (const [m, p] of KROUTES) eq((await call(a, m, p, { body: m === "POST" ? {} : undefined })).status, 404, `${m} ${p}`);
  eq((a.db as unknown as { $client: DB }).$client.query("select count(*) n from campaigns").get() as { n: number }, { n: 0 }, "empty");
  a.close();
});
await leg("KR2 every campaign route is declared machine; a scoped token (admin role) gets 403 on each; loopback guard: a foreign Origin, a text/plain POST and a remote peer are 403", async () => {
  for (const [m, p] of KROUTES) eq(auth.requiredScope(m, p), "machine", `${m} ${p}`);
  const a = mk({ queue: true, tenancy: true, token: "own" });
  ten.createOrg(a.db, { id: "acme" }); ten.createUser(a.db, { id: "ada" }); ten.setMembership(a.db, { orgId: "acme", userId: "ada", role: "admin" });
  const tok = ten.createToken(a.db, { orgId: "acme", name: "ada", userId: "ada" }).token as string;
  for (const [m, p] of KROUTES) eq((await call(a, m, p, { tok, body: m === "POST" ? { name: "x" } : undefined })).status, 403, `${m} ${p} scoped`);
  a.close();
  const b = mk({ queue: true }), body = { name: "g", spec_sha256: "0".repeat(64), items_expected: 1 };
  eq((await call(b, "POST", "/v1/campaigns", { body, headers: { origin: "https://evil.example" } })).status, 403, "origin");
  eq((await call(b, "POST", "/v1/campaigns", { body, headers: { "content-type": "text/plain" } })).status, 403, "text/plain");
  eq((await call(b, "POST", "/v1/campaigns", { body, peer: "10.0.0.5" })).status, 403, "remote peer");
  eq((await call(b, "POST", "/v1/campaigns", { body })).status, 201, "a loopback client passes");
  b.close();
});
await leg("KR3 over HTTP: create, items, seal, start, status; two clients creating and starting one campaign at once make one campaign and one set of queue items", async () => {
  const a = mk({ queue: true }), refs = refsOf(30), body = { name: "twin", spec_sha256: K.specSha256(refs), items_expected: 30, concurrency: 30 };
  const client = async () => {
    const c = await call(a, "POST", "/v1/campaigns", { body }); const id = (c.body.campaign as { id: string }).id;
    for (let i = 0; i < 30; i += 10) await call(a, "POST", `/v1/campaigns/${id}/items`, { body: { items: refs.slice(i, i + 10).map((ref, k) => ({ seq: i + k, ref })) } });
    await call(a, "POST", `/v1/campaigns/${id}/seal`, { body: {} });
    return (await call(a, "POST", `/v1/campaigns/${id}/start`, { body: {} })).body;
  };
  const [x, y] = await Promise.all([client(), client()]);
  eq([(x.campaign as { id: string }).id === (y.campaign as { id: string }).id, [x.changed, y.changed].sort()], [true, [false, true]], "one campaign, started once");
  const S = (a.db as unknown as { $client: DB }).$client;
  eq([(S.query("select count(*) n from campaigns").get() as { n: number }).n, (S.query("select count(*) n from campaign_items").get() as { n: number }).n, (S.query("select count(*) n from queue_items").get() as { n: number }).n], [1, 30, 30], "one set");
  const st = await call(a, "GET", `/v1/campaigns/${(x.campaign as { id: string }).id}`);
  eq([st.status, (st.body.counts as Record<string, number>).queued], [200, 30], "status");
  a.close();
});

// ---------- B2 loki queue campaign (CLI) ----------
const camps = (a: ReturnType<typeof mk>) => (a.db as unknown as { $client: DB }).$client;
await leg("KC1 switch off: loki queue campaign refuses with one usage line (exit 2) and makes no request; with the switch on and no queue on the server (404) it says so and exits 2", async () => {
  const a = mk({ queue: true }), d = checkout("kc1");
  const c = cli(a, d, { LOKI_QUEUE: undefined });
  eq(await c.run(["campaign", "create", "x", "acme/api#1"]), 2, "rc"); eq(c.calls, [], "no request");
  ok(c.errs.join("").startsWith("loki queue campaign: campaigns need the Control Plane work queue (LOKI_QUEUE=control"), c.errs.join(""));
  const off = mk(), c2 = cli(off, checkout("kc1b"));
  eq(await c2.run(["campaign", "status", "x"]), 2, "404 server"); ok(c2.errs.join("").includes("has no work queue"), c2.errs.join(""));
  a.close(); off.close();
});
await leg("KC2 dry run prints exactly what would be queued in order, the effective concurrency, and every refused line with why (a duplicate names both lines); it creates nothing", async () => {
  const a = mk({ queue: true }), d = checkout("kc2"), c = cli(a, d), f = join(d, "list.txt");
  writeFileSync(f, "# deps bump\nacme/api#1\nhttps://github.com/Acme/Web/issues/2\n\n--pr\nacme/api#1\n#7\nfix the bug\n");
  eq(await c.run(["campaign", "create", "deps", "--file", f, "--concurrency", "8", "--dry-run"]), 2, "refusals exit 2");
  const o = c.outs.join("");
  ok(o.includes("2 items in 2 repositories") && o.includes("  1  acme/api#1\n  2  acme/web#2\n") && o.includes("concurrency 8, effective 2 (work queue: at most 4 at once, 1 per repository)"), o);
  for (const want of [`${f}:5: not an issue`, `${f}:6: acme/api#1 is a duplicate of ${f}:2`, `${f}:7: not an issue`, `${f}:8: not an issue`]) ok(o.includes(`refused: ${want}`), `missing ${want} in ${o}`);
  eq((camps(a).query("select count(*) n from campaigns").get() as { n: number }).n, 0, "nothing created");
  c.outs.length = 0;
  eq(await c.run(["campaign", "create", "deps", "--file", f]), 2, "create refuses the whole list");
  ok(c.errs.join("").includes("nothing was created (4 refused lines)"), c.errs.join(""));
  a.close();
});
await leg("KC3 create, start, then loki queue work in a checkout runs every item with its change id; status shows counts, cost unknown until Changes exist, and done", async () => {
  const a = mk({ queue: true }), d = checkout("kc3"), c = cli(a, d), f = join(d, "l.txt");
  writeFileSync(f, ["acme/api#1", "acme/api#2", "acme/api#3"].join("\n"));
  eq(await c.run(["campaign", "create", "three", "--file", f, "--concurrency", "2", "--no-pr"]), 0, "create");
  ok(c.outs.join("").includes("created campaign three") && c.outs.join("").includes("next: loki queue campaign start three"), c.outs.join(""));
  eq(await c.run(["campaign", "start", "three"]), 0, "start");
  const seen: string[] = [];
  eq(await c.run(["run"], { runner: async (ref: string, o: { env?: Record<string, string>; pr?: boolean }) => { seen.push(`${ref} ${o.pr} ${o.env?.LOKI_CHANGE_ID?.slice(0, 4)}`); return { rc: 0, output: "", verdict: "VERIFIED" }; } }), 0, "worker drains");
  eq(seen, ["acme/api#1 false chg-", "acme/api#2 false chg-", "acme/api#3 false chg-"], "every item once, pr false, change id set");
  c.outs.length = 0;
  eq(await c.run(["campaign", "status", "three"]), 0, "status");
  const o = c.outs.join("");
  ok(o.includes(": done\n") && o.includes("items: 3  pending 0  in queue 0  done 3") && o.includes("cost: unknown (3 of 3 finished items have no known cost; known so far $0.00)"), o);
  c.outs.length = 0; eq(await c.run(["campaign", "status"]), 0, "list"); ok(c.outs.join("").startsWith("three  done  3 items"), c.outs.join(""));
  a.close();
});
await leg("KC4 kill half way: the client dies after two of five batches; the same command again ends with one sealed campaign of exactly 1000 items; a second create is a no-op", async () => {
  const a = mk({ queue: true }), d = checkout("kc4"), f = join(d, "l.txt");
  writeFileSync(f, refsOf(1000).join("\n"));
  let posts = 0;
  const dying = cli(a, d);
  const fetchDie = (async (u: string, init: RequestInit) => {
    if (new URL(u).pathname.endsWith("/items") && init?.method === "POST" && ++posts > 2) throw new Error("killed");
    return a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
  }) as unknown as typeof fetch;
  const rc1 = await queueCmd.runQueue(["campaign", "create", "big", "--file", f], { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: (s: string) => dying.errs.push(s), control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9" }, fetchImpl: fetchDie, cwd: d } });
  eq(rc1, 1, "cut"); ok(dying.errs.join("").includes("run the same command again"), dying.errs.join(""));
  eq((camps(a).query("select count(*) n from campaign_items").get() as { n: number }).n, 400, "two batches stored");
  const c = cli(a, d);
  eq(await c.run(["campaign", "start", "big"]), 1, "a cut campaign cannot start"); ok(c.errs.join("").includes("not sealed"), c.errs.join(""));
  eq(await c.run(["campaign", "create", "big", "--file", f]), 0, "again");
  eq(await c.run(["campaign", "create", "big", "--file", f]), 0, "and again"); ok(c.outs.join("").includes("already exists with these items"), c.outs.join(""));
  eq([(camps(a).query("select count(*) n from campaigns").get() as { n: number }).n, (camps(a).query("select count(*) n from campaign_items").get() as { n: number }).n, (camps(a).query("select sealed from campaigns").get() as { sealed: number }).sealed], [1, 1000, 1], "one sealed campaign, 1000 items");
  a.close();
});
await leg("KC5 pause, resume and stop from the CLI: each says what it did and what keeps running; a second stop says it is already stopped; status names the item still running", async () => {
  const a = mk({ queue: true }), d = checkout("kc5"), c = cli(a, d);
  eq(await c.run(["campaign", "create", "s", "acme/api#1", "acme/api#2", "acme/api#3"]), 0, "create from argv");
  await c.run(["campaign", "start", "s"]);
  const l = await call(a, "POST", "/v1/queue/lease", { body: { owner: "w", repo: "acme/api" } });
  c.outs.length = 0;
  eq(await c.run(["campaign", "pause", "s"]), 0, "pause"); ok(c.outs.join("").includes("campaign s: paused\nitems already running finish"), c.outs.join(""));
  eq(await c.run(["campaign", "resume", "s"]), 0, "resume");
  eq(await c.run(["campaign", "stop", "s"]), 0, "stop"); eq(await c.run(["campaign", "stop", "s"]), 0, "stop again");
  ok(c.outs.join("").includes("campaign s is already stopped"), c.outs.join(""));
  c.outs.length = 0; await c.run(["campaign", "status", "s"]);
  ok(c.outs.join("").includes(`running now: ${(l.body.item as { ref: string }).ref} (w`) && c.outs.join("").includes("still running after the stop: 1"), c.outs.join(""));
  eq(await c.run(["campaign", "resume", "s"]), 1, "a stopped campaign does not resume");
  eq(await c.run(["campaign", "bogus"]), 2, "unknown subcommand"); eq(await c.run(["campaign", "start", "s", "--file", "x"]), 2, "start takes only a name");
  a.close();
});

// ---------- B2 instruction campaigns: one instruction in each listed repository's checkout ----------
const { realpathSync } = await import("node:fs");
const instrSetup = (tag: string, text: string, repos: [string, string][], o: { map?: string[]; repoLines?: string[] } = {}) => {
  const d = checkout(`ki-${tag}`), dirs: Record<string, string> = {};
  for (const [r, origin] of repos) dirs[r] = checkout(`ki-${tag}-${r.replace("/", "-")}`, origin);
  writeFileSync(join(d, "instr.txt"), text);
  writeFileSync(join(d, "repos.txt"), (o.repoLines ?? repos.map(([r]) => r)).join("\n") + "\n");
  writeFileSync(join(d, "map.txt"), (o.map ?? repos.map(([r]) => `${r} ${dirs[r]}`)).join("\n") + "\n");
  return { d, dirs, args: ["--instruction-file", join(d, "instr.txt"), "--repos", join(d, "repos.txt"), "--map", join(d, "map.txt")] };
};
const TEXTS: [string, string][] = [
  ["plain", "Bump lodash to 4.17.21 and fix what breaks"],
  ["multi", "Replace the deprecated logger.\n\n\tKeep the public API.\nRun the tests."],
  ["quotes", `Rename "fooBar" to 'foo_bar' in \`src/*.ts\`; keep $HOME, $(not run), \\n and a trailing backslash \\`],
];
await leg("KI1 an instruction reaches the runner byte for byte as one argument --brief=TEXT (plain, multi-line, quote-heavy), in each mapped checkout, with its own change id; the instruction is stored once", async () => {
  for (const [tag, text] of TEXTS) {
    const a = mk({ queue: true }), x = instrSetup(tag, text, [["acme/api", "https://github.com/acme/api.git"], ["acme/web", "git@github.com:Acme/Web.git"]]), c = cli(a, x.d);
    eq(await c.run(["campaign", "create", `i-${tag}`, ...x.args, "--concurrency", "2"]), 0, `create ${tag}: ${c.errs.join("")}`);
    eq(await c.run(["campaign", "start", `i-${tag}`]), 0, "start");
    const seen: { ref: string; cwd: string; chg: string }[] = [], stop = new AbortController();
    const runner = async (ref: string, o: { cwd?: string; env?: Record<string, string> }) => { seen.push({ ref, cwd: o.cwd!, chg: o.env!.LOKI_CHANGE_ID! }); if (seen.length === 2) setTimeout(() => stop.abort(), 10); return { rc: 0, output: "" }; };
    eq(await c.run(["campaign", "work"], { runner, stop: stop.signal }), 0, `work ${tag}: ${c.errs.join("")}`);
    eq(seen.map((s) => s.ref), [`--brief=${text}`, `--brief=${text}`], `${tag}: byte for byte`);
    eq(seen.map((s) => s.cwd).sort(), [realpathSync(x.dirs["acme/api"]!), realpathSync(x.dirs["acme/web"]!)].sort(), `${tag}: cwd is each checkout`);
    const items = camps(a).query("select change_id, state from campaign_items order by seq").all() as { change_id: string; state: string }[];
    eq(seen.map((s) => s.chg).sort(), items.map((i) => i.change_id).sort(), "the run's change id is the item's"); ok(items[0]!.change_id !== items[1]!.change_id, "one change id per item");
    eq(items.map((i) => i.state), ["done", "done"], "done");
    ok(!JSON.stringify(camps(a).query("select * from campaign_items").all()).includes(text.slice(0, 20)) && !JSON.stringify(camps(a).query("select request from queue_items").all()).includes(text.slice(0, 20)), "the instruction is in no item and no queue request");
    a.close();
  }
});
await leg("KI2 create refuses, each with the entry named: a repository not in the map, a path that is not a checkout, an origin mismatch, a repository listed twice, and a secret-looking, control-character or empty instruction; nothing is created; a dash-leading instruction is task text (#759)", async () => {
  const a = mk({ queue: true });
  const x = instrSetup("bad", "Fix it", [["acme/api", "https://github.com/acme/api.git"], ["acme/web", "https://github.com/acme/other.git"]], { repoLines: ["acme/api", "acme/web", "acme/ops", "acme/api", "acme/tmp"] });
  const notCo = join(x.d, "plain-dir"); mkdirSync(notCo, { recursive: true });
  writeFileSync(join(x.d, "map.txt"), `acme/api ${x.dirs["acme/api"]}\nacme/web ${x.dirs["acme/web"]}\nacme/tmp ${notCo}\n`);
  const c = cli(a, x.d);
  eq(await c.run(["campaign", "create", "bad", ...x.args]), 2, "refused");
  const e = c.errs.join("");
  for (const want of [`repos.txt:2: acme/web: ${x.dirs["acme/web"]} is a checkout of acme/other, not acme/web (${join(x.d, "map.txt")}:2)`, "repos.txt:3: acme/ops is not in the path map", "repos.txt:4: acme/api is a duplicate of", `repos.txt:5: acme/tmp: ${notCo} is not the top of a git checkout`]) ok(e.includes(want), `missing ${want} in ${e}`);
  for (const [text, want] of [["use ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789AB", "secret-looking"], ["a\u0007b", "control character"], ["\n\n", "empty"], ["x".repeat(8001), "at most 8000"]] as [string, string][]) {
    writeFileSync(join(x.d, "instr.txt"), text); writeFileSync(join(x.d, "repos.txt"), "acme/api\n");
    c.errs.length = 0; eq(await c.run(["campaign", "create", "bad2", ...x.args]), 2, want); ok(c.errs.join("").includes(want) && c.errs.join("").includes("instr.txt"), `${want}: ${c.errs.join("")}`);
  }
  eq((camps(a).query("select count(*) n from campaigns").get() as { n: number }).n, 0, "nothing created");
  const K2 = K.createCampaign(camps(a), { name: "srv", kind: "instruction", instruction: "a\u0007b", spec_sha256: "0".repeat(64), items_expected: 1 });
  eq(K2.body.code, "bad_instruction", "the server refuses it too");
  // #759: the router passes a --brief value after `--`, so the stopgap that refused a dash-leading instruction is gone, at create and on the server
  eq(K.createCampaign(camps(a), { name: "dash", kind: "instruction", instruction: "-h", spec_sha256: "0".repeat(64), items_expected: 1 }).status, 201, "a dash-leading instruction is accepted by the server");
  writeFileSync(join(x.d, "instr.txt"), "--dangerously-skip-permissions is the flag to remove"); writeFileSync(join(x.d, "repos.txt"), "acme/api\n");
  c.errs.length = 0; eq(await c.run(["campaign", "create", "dash2", ...x.args, "--dry-run"]), 0, `a dash-leading instruction passes the create checks: ${c.errs.join("")}`);
  a.close();
});
await leg("KI3 the dry run lists each repository with its checkout path and the instruction's first line, names refusals, and sends nothing", async () => {
  const a = mk({ queue: true }), x = instrSetup("dry", "Upgrade to Node 22\nthen fix the build", [["acme/api", "https://github.com/acme/api.git"]], { repoLines: ["acme/api", "acme/nomap"] }), c = cli(a, x.d);
  eq(await c.run(["campaign", "create", "dry", ...x.args, "--dry-run"]), 2, "a refusal exits 2");
  const o = c.outs.join("");
  ok(o.includes("first line: Upgrade to Node 22\n") && o.includes(`  1  acme/api  ${realpathSync(x.dirs["acme/api"]!)}\n`) && o.includes("refused: ") && o.includes("acme/nomap is not in the path map"), o);
  eq(c.calls.filter((k) => k.startsWith("POST")), [], "no POST");
  a.close();
});
await leg("KI4 the worker re-checks before it runs: a secret-looking instruction written into the store, or a checkout that moved, fails the item and the runner is never called", async () => {
  const a = mk({ queue: true }), x = instrSetup("plant", "Fix it", [["acme/api", "https://github.com/acme/api.git"], ["acme/web", "https://github.com/acme/web.git"]]), c = cli(a, x.d);
  await c.run(["campaign", "create", "pl", ...x.args, "--concurrency", "1"]); await c.run(["campaign", "start", "pl"]);
  camps(a).query("update campaigns set instruction = ?").run("use ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789AB");
  let called = 0;
  eq(await c.run(["campaign", "work", "--once"], { runner: async () => { called++; return { rc: 0, output: "" }; } }), 1, "failed");
  eq(called, 0, "runner never called");
  const f = camps(a).query("select state, last_error from campaign_items where seq = 0").get() as { state: string; last_error: string };
  ok(f.state === "failed" && f.last_error.includes("secret-looking"), JSON.stringify(f));
  camps(a).query("update campaigns set instruction = 'Fix it'").all();
  git(x.dirs["acme/web"]!, "remote", "set-url", "origin", "https://github.com/evil/web.git");
  eq(await c.run(["campaign", "work", "--once"], { runner: async () => { called++; return { rc: 0, output: "" }; } }), 1, "failed");
  eq(called, 0, "runner never called for a moved checkout");
  ok((camps(a).query("select last_error from campaign_items where seq = 1").get() as { last_error: string }).last_error.includes("is a checkout of evil/web, not acme/web"), "says why");
  a.close();
});
await leg("KI5 a task item is queued only by its campaign: POST /v1/queue/items with kind task is 400, and a lease that names no kinds never takes one; pause and resume keep an item's change id", () => {
  const db = store();
  const cid = `cmp-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`;
  const viaHttp = Q.enqueue(db, { kind: "task", ref: `task:${cid}:0`, repo: "acme/api", request: { campaign: cid, path: "/tmp" } });
  eq([viaHttp.status, viaHttp.body.error], [400, "kind must be one of start, trigger.job (a task item is queued only by its campaign)"], "a well-formed task item is still refused without the campaign");
  eq((db.query("select count(*) n from queue_items").get() as { n: number }).n, 0, "nothing stored");
  const id = K.createCampaign(db, { name: "t", kind: "instruction", instruction: "Fix it", spec_sha256: K.specSha256(["acme/api\t/tmp/a", "acme/web\t/tmp/b"], "Fix it"), items_expected: 2, concurrency: 1 }).body.campaign.id;
  eq(K.addItems(db, id, { items: [{ seq: 0, ref: "acme/api", path: "/tmp/a" }, { seq: 1, ref: "acme/web", path: "/tmp/b" }] }).status, 200, "items");
  eq(K.addItems(db, id, { items: [{ seq: 0, ref: "acme/api", path: "/tmp/other" }] }).body.code, "item_conflict", "another path at a stored seq");
  eq(K.sealCampaign(db, id).status, 200, "sealed over the instruction and the paths");
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  eq(Q.lease(db, { owner: "w" }, { now: at(2), limits: KLIM }).body.item, null, "a default lease takes no task");
  const before = (db.query("select change_id from queue_items where kind = 'task'").get() as { change_id: string }).change_id;
  K.transition(db, id, "pause", {}, { now: at(3) }); K.transition(db, id, "resume", {}, { now: at(4), limits: KLIM });
  const after = (db.query("select change_id from queue_items where kind = 'task' and state = 'queued'").get() as { change_id: string }).change_id;
  eq([after, before], [K.itemChangeId(id, 0), K.itemChangeId(id, 0)], "the same change id across a resume");
});

// GAP-PODS: runs in pods. A brief start is a queue item of the repository it names; an any-repository worker runs another repository's item from a
// folder of its own (empty for an issue, a clone for a brief); the clone's credential is read from the environment, never put on a command line.
type GpSeen = { ref: string; cwd: string | null; log: string | null };
const gpRunner = (seen: GpSeen[]) => async (ref: string, o: { cwd?: string; logName?: string }) => { seen.push({ ref, cwd: o.cwd ?? null, log: o.logName ?? null }); return { rc: 0, output: "" }; };
await leg("GP1 a brief start item: queued for its GitHub repository; a dash-leading brief, a hash of something else, no repository or a checkout with no GitHub origin is refused", () => {
  const db = store();
  const r = Q.enqueueHubBrief(db, { brief: "  Add a health check ", repo: "Acme/API", via: "start" });
  const it = r.body.item as { ref: string; repo: string; request: { brief: string; via: string } };
  eq([r.status, it.ref, it.repo, it.request.brief, it.request.via], [201, Q.briefRef("acme/api", "Add a health check"), "acme/api", "Add a health check", "start"], "queued");
  eq(Q.enqueueHubBrief(db, { brief: "--help", repo: "acme/api", via: "start" }).body.code, "bad_brief", "dash-leading");
  eq(Q.enqueue(db, { kind: "start", ref: "brief:0000000000000000", repo: "acme/api", request: { brief: "x" } }).body.code, "bad_brief", "a hash of something else");
  eq(Q.enqueue(db, { kind: "start", ref: Q.briefRef("acme/api", "x"), repo: null, request: { brief: "x" } }).body.code, "bad_brief", "no repository");
  eq(Q.enqueueHubBrief(db, { brief: "x", repo: "checkout.local/abc", via: "start" }).body.code, "not_queueable", "no GitHub origin");
  eq(Q.enqueue(db, { kind: "start", ref: "Add a health check", repo: "acme/api" }).body.code, "bad_ref", "free text as a ref is still refused");
});
// E4: a person's realistic instruction (long, double quotes, an apostrophe, a colon, parentheses, an ellipsis, a slash, two lines) is accepted as a
// campaign instruction through POST /v1/campaigns and as a brief start item. Red if instructionProblem or briefTextOk gains a character allowlist
// (each text is stored as data and reaches loki start as one argv element), or refuses the newline.
await leg("E4 a realistic sentence is accepted as a campaign instruction (POST /v1/campaigns) and as a queued brief, kept unchanged", async () => {
  const S = `Please keep the "Save" button where it is: it's what people click first (see docs/ui/settings.md)... and don't change the public API, because two other teams call it from their own services.\nSecond line: also check the mobile layout (iOS 26/27) and the "Cancel" link.`;
  const b = mk({ queue: true });
  const r = await call(b, "POST", "/v1/campaigns", { body: { name: "ui", kind: "instruction", instruction: S, spec_sha256: K.specSha256(["acme/api\t/tmp/a"], S), items_expected: 1 } });
  eq([r.status, (r.body.campaign as { instruction?: string } | undefined)?.instruction], [201, S], "campaign instruction");
  b.close();
  const db = store(), q = Q.enqueueHubBrief(db, { brief: S, repo: "acme/api", via: "start" });
  eq([q.status, (q.body.item as { request: { brief: string } }).request.brief], [201, S], "brief");
  const h = mk({ queue: true, token: "own" });
  const e = await call(h, "POST", "/v1/queue/items", { tok: "own", body: { kind: "start", ref: Q.briefRef("acme/api", S), repo: "acme/api", request: { brief: S } } });
  eq([e.status, (e.body.item as { request?: { brief?: string } } | undefined)?.request?.brief], [201, S], "brief through POST /v1/queue/items");
  h.close();
});
await leg("GP2 --any-repo: a worker of acme/api never leases an acme/web issue without the switch; with it, the issue runs from an empty folder of its own", async () => {
  const a = mk({ queue: true }), d = checkout("gp2"), c = cli(a, d), db = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  ok([200, 201].includes(add(db, "acme/web#7").status), "queued");
  const seen: GpSeen[] = [];
  eq(await c.run(["work", "--once"], { runner: gpRunner(seen) }), 0, "nothing of this checkout");
  eq(seen.length, 0, "not leased without the switch");
  eq(await c.run(["work", "--once", "--any-repo"], { runner: gpRunner(seen) }), 0, "ran");
  ok(seen.length === 1 && seen[0]!.ref === "acme/web#7" && !!seen[0]!.cwd && seen[0]!.cwd.startsWith(join(d, ".loki", "queue-items")) && readdirSync(seen[0]!.cwd).length === 0 && seen[0]!.log!.startsWith("item-"), JSON.stringify(seen));
  const env = cli(a, d, { LOKI_QUEUE_ANY_REPO: "1" });
  ok([200, 201].includes(add(db, "acme/web#8").status), "queued");
  eq(await env.run(["work", "--once"], { runner: gpRunner(seen) }), 0, "LOKI_QUEUE_ANY_REPO=1 is the same switch");
  eq(seen[1]?.ref, "acme/web#8", "ran");
  a.close();
});
await leg("GP3 a brief of the checkout's repository runs `loki start <brief>` here; a brief of another repository is cloned with the environment credential helper, and a failed clone fails the item with git's reason", async () => {
  const a = mk({ queue: true }), d = checkout("gp3"), c = cli(a, d), db = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  const id = ((Q.enqueueHubBrief(db, { brief: "Add a health check", repo: "acme/api", via: "start" }).body.item) as { id: string }).id;
  const seen: GpSeen[] = [];
  eq(await c.run(["work", "--once"], { runner: gpRunner(seen) }), 0, "ran");
  eq(seen, [{ ref: "Add a health check", cwd: null, log: `brief-${id}` }], "here, the brief as the spec, a short log name");
  const calls: string[][] = [];
  const fake = ((argv: string[]) => { calls.push(argv); return { exitCode: argv.includes("clone") ? 128 : 0, stderr: Buffer.from("fatal: could not read Username for 'https://github.com'\n") }; }) as never;
  const p = queueCmd.itemPlace(join(d, ".loki"), { id: "q-9", repo: "acme/web" }, "Add a check", { GITHUB_TOKEN: "planted-value-1234" }, fake) as { fail?: string };
  ok(!!p.fail && p.fail.includes("could not clone acme/web") && p.fail.includes("could not read Username"), JSON.stringify(p));
  ok(calls[0]!.some((x) => x.startsWith("credential.https://github.com.helper=!f()")) && !calls.flat().some((x) => x.includes("planted-value-1234")), JSON.stringify(calls));
  const q = queueCmd.itemPlace(join(d, ".loki"), { id: "q-10", repo: "acme/web" }, null, {}, fake) as { cwd?: string };
  ok(!!q.cwd && readdirSync(q.cwd).length === 0 && calls.length === 1, "an issue: an empty folder, nothing cloned");
  eq(queueCmd.queueBrief({ kind: "start", ref: "brief:0123456789abcdef", request: { brief: "-rf" } }), null, "a dash-leading brief from the store is never run");
  a.close();
});
// RUN TOKEN (#792): a queue worker hands the run it starts a token for that item (scope runs:ingest), never its own Hub token.
await leg("RT1 a run token is made from the owner token's hash and carries its item id; an expired, altered, other-item, other-owner or malformed one reads as nothing", () => {
  const sha = ten.ownerTokenSha256("own"), fut = new Date(Date.now() + 3600_000), t = ten.mintRunToken("own", "q-1234", fut)!;
  ok(t.startsWith("lkr_q-1234."), "the shape");
  eq(ten.runTokenItem(sha, t), "q-1234", "valid");
  eq(ten.runTokenItem(sha, ten.mintRunToken("own", "q-1234", new Date(Date.now() - 1000))!), null, "expired");
  eq(ten.runTokenItem(ten.ownerTokenSha256("other"), t), null, "another owner token");
  const i = t.length - 10, alt = t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
  eq(ten.runTokenItem(sha, alt), null, "altered mac");
  eq(ten.runTokenItem(sha, t.replace("q-1234", "q-9999")), null, "another item");
  for (const bad of ["lkr_", "lkr_q.1.x", t + "x", "lkt_" + t.slice(4)]) eq(ten.runTokenItem(sha, bad), null, "malformed");
  eq(ten.mintRunToken(undefined, "q-1", fut), null, "no owner token, no run token");
  ok(ten.ROLES.every((r: string) => !(ten.ROLE_SCOPES[r] as readonly string[]).includes("runs:ingest")), "no role holds runs:ingest, so no API token can");
});
await leg("RT2 through both guards (owner token only, and tenancy): a run token reaches ingest, the run report and budget usage and nothing else; a bad one gets the same 401", async () => {
  for (const tenancy of [false, true]) {
    const a = mk({ queue: true, token: "own", tenancy }), rdb = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client; add(rdb, "acme/api#1");
    const lease = Q.lease(rdb, { owner: "w" }, { limits: LIM }), item = lease.body.item.id as string, tok = ten.mintRunToken("own", item, new Date(Date.now() + 3600_000))!, m = `(tenancy ${tenancy})`;
    for (const [meth, path, body] of [["POST", "/v1/ingest", { source: "s", run_id: "r", events: [] }], ["POST", "/v1/runners/report", { runner: {} }], ["GET", "/v1/cost/usage?repo=acme/api", undefined]] as [string, string, unknown][]) {
      const r = await call(a, meth, path, { tok, body }); ok(r.status !== 401 && r.status !== 403, `${meth} ${path} ${m}: ${r.status} ${JSON.stringify(r.body)}`);
    }
    for (const [meth, path, body] of [["POST", "/v1/queue/lease", { owner: "x" }], ["GET", "/v1/queue/items", undefined], ["GET", "/v1/runs", undefined], ["POST", "/v1/runs/s/r/stop", {}], ["GET", "/v1/cost/repos", undefined]] as [string, string, unknown][]) {
      eq((await call(a, meth, path, { tok, body })).status, 403, `${meth} ${path} ${m}`);
    }
    const junk = await call(a, "GET", "/v1/runs", { tok: "lkr_nothing" });
    const i = tok.length - 10, alt = tok.slice(0, i) + (tok[i] === "A" ? "B" : "A") + tok.slice(i + 1);
    for (const bad of [ten.mintRunToken("own", item, new Date(Date.now() - 1000))!, alt, ten.mintRunToken("other", item, new Date(Date.now() + 3600_000))!]) {
      const r = await call(a, "POST", "/v1/ingest", { tok: bad, body: { source: "s", run_id: "r", events: [] } });
      eq([r.status, r.body], [401, junk.body], `a bad run token ${m}`);
    }
    eq(junk.status, 401, `a malformed one ${m}`);
    Q.finish(rdb, item, "complete", { lease_token: lease.body.lease_token }); eq((await call(a, "POST", "/v1/ingest", { tok, body: { source: "s", run_id: "r", events: [] } })).status, 401, `its login ends with its item ${m}`);
    a.close();
  }
  ok(auth.requiredScope("POST", "/v1/ingest") === "runs:ingest" && auth.requiredScope("POST", "/v1/runners/report") === "runs:ingest" && auth.requiredScope("GET", "/v1/cost/usage") === "runs:ingest", "the three routes");
  eq(auth.runActorOf(ten.mintRunToken("own", "q-7", new Date(Date.now() + 60_000))!, ten.ownerTokenSha256("own"), new Date())?.item, "q-7", "the actor carries the item id");
});
await leg("RT3 a queue worker gives its run a run token for the item, never its own Hub token; a worker with no token passes none", async () => {
  for (const own of ["own", undefined]) {
    const a = mk({ queue: true, ...(own ? { token: own } : {}) }), d = checkout(`rt3-${own ?? "none"}`), db = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
    ok([200, 201].includes(add(db, "acme/api#5").status), "queued");
    const seen: (string | undefined)[] = [], c = cli(a, d, own ? { LOKI_CONTROL_TOKEN: own } : {});
    eq(await c.run(["work", "--once"], { runner: async (_r: string, o: { env?: Record<string, string | undefined> }) => { seen.push(o.env?.LOKI_CONTROL_TOKEN); return { rc: 0, output: "" }; } }), 0, `ran (${own ?? "no token"}): ${c.errs.join("")}`);
    eq(seen.length, 1, "one run");
    if (own) ok(!!seen[0] && seen[0] !== own && seen[0]!.startsWith("lkr_") && ten.runTokenItem(ten.ownerTokenSha256(own), seen[0]!) !== null, "a run token, not the worker's");
    else eq(seen[0], undefined, "no token passed");
    ok(!c.outs.concat(c.errs).join("").includes("lkr_"), "the run token is never printed");
    a.close();
  }
  eq(queueCmd.runHubEnv({ LOKI_CONTROL_TOKEN: "own", X: "1" }, "bad id!"), { X: "1" }, "an item id a token cannot carry: no token, never the worker's");
});
// #827 L2: a queued or child run carries no Loki time limit; a user value of any length is kept; the run token always expires.
await leg("L2a the item time limit: unset or invalid is no limit (Infinity), a user value of any size is kept (past 2^31-1 ms too)", () => {
  const notes: string[] = [], w = (s: string) => { notes.push(s); };
  eq([queueCmd.itemTimeoutMin(undefined, w), queueCmd.itemTimeoutMin("  ", w)].map(String), ["Infinity", "Infinity"], "unset");
  eq([queueCmd.itemTimeoutMin("0.02", w), queueCmd.itemTimeoutMin("100000", w), queueCmd.itemTimeoutMin("1e9", w)], [0.02, 100000, 1e9], "user values kept");
  eq(notes.length, 0, "no note for a usable value");
  eq(String(queueCmd.itemTimeoutMin("x", w)), "Infinity", "invalid"); ok(notes.length === 1 && /no time limit/.test(notes[0]!) && !/120/.test(notes[0]!), `note ${JSON.stringify(notes)}`);
  const src = readFileSync(join(ROOT, "loki-ts/src/commands/queue.ts"), "utf8");
  ok(src.includes('armTimer(() => stopGroup(), itemTimeoutMin(process.env["LOKI_QUEUE_ITEM_TIMEOUT_MIN"]) * 60_000)') && !/setTimeout\(\(\) => stopGroup\(\), itemTimeoutMin/.test(src), "the runner arms the item limit through armTimer (Infinity arms nothing)");
});
await leg("L2b the run token: no item limit or one past the 10-digit expiry lives 7 days; a finite user limit keeps limit plus an hour; it always verifies and always expires", () => {
  const now = new Date(Date.UTC(2026, 11, 11, 12, 0, 0)), sha = ten.ownerTokenSha256("own");
  const expOf = (env: NodeJS.ProcessEnv) => { const t = queueCmd.runHubEnv({ LOKI_CONTROL_TOKEN: "own", ...env }, "q-l2b", now).LOKI_CONTROL_TOKEN as string | undefined; ok(!!t && t.startsWith("lkr_"), `a run token for ${JSON.stringify(env)}`); return { t: t!, exp: Number(t!.split(".")[1]) * 1000 }; };
  const week = 7 * 24 * 3600_000;
  for (const env of [{}, { LOKI_QUEUE_ITEM_TIMEOUT_MIN: "1e12" }, { LOKI_QUEUE_ITEM_TIMEOUT_MIN: "x" }]) {
    const { t, exp } = expOf(env);
    eq(exp - now.getTime(), week, `7 days for ${JSON.stringify(env)}`);
    eq(ten.runTokenItem(sha, t, now), "q-l2b", "verifies now");
    eq(ten.runTokenItem(sha, t, new Date(now.getTime() + week + 1000)), null, "expired after 7 days");
  }
  eq(expOf({ LOKI_QUEUE_ITEM_TIMEOUT_MIN: "30" }).exp - now.getTime(), 90 * 60_000, "30 minutes plus an hour");
  eq(queueCmd.RUN_TOKEN_LIFE_MS, week, "the exported life");
});
await leg("L2c loki queue run --parallel: the user's number is used as given (6 in flight, not 4)", async () => {
  const dir = join(T, "l2c", ".loki"); mkdirSync(dir, { recursive: true });
  const base = { lokiDir: dir, governor: async () => ({ ok: true, hold: false, reason: "ok" }), now: () => new Date(), out: () => {}, err: () => {} };
  eq(queueCmd.queueAdd(["acme/api#1", "acme/api#2", "acme/api#3", "acme/api#4", "acme/api#5", "acme/api#6"], { ...base, runner: async () => ({ rc: 0, output: "" }) }), 0, "added");
  let inFlight = 0, most = 0, open: () => void = () => {};
  const gate = new Promise<void>((r) => { open = r; });
  const run = queueCmd.queueRun(["--no-pr"], { ...base, parallel: 6, runner: async () => { inFlight++; most = Math.max(most, inFlight); if (inFlight === 6) open(); await Promise.race([gate, new Promise((r) => setTimeout(r, 3000))]); inFlight--; return { rc: 0, output: "", verdict: "VERIFIED", costUsd: 0 }; } });
  await run;
  eq(most, 6, "items in flight at once");
});
// #828 F4: the Hub halt switch and the stored open-item caps (POST /v1/queue/settings), kept as actions rows the retention sweep never removes.
await leg("F4a halt: lease hands out nothing (reason halted, the worker keeps polling) while enqueue still works; clearing it leases again", () => {
  const db = store();
  eq(Q.queueSettings(db).halted, false, "not halted with no row");
  eq(add(db, "acme/api#1").status, 201, "queued");
  const h = Q.setQueueSettings(db, { halt: true, reason: "incident 42" }, { now: at(1) });
  eq([h.status, h.body.settings.halted, h.body.settings.reason], [200, true, "incident 42"], "halted");
  const l = Q.lease(db, { owner: "w" }, { now: at(2), limits: LIM });
  eq([l.status, l.body.item, l.body.reason, l.body.halt_reason], [200, null, "halted", "incident 42"], "lease while halted");
  eq(add(db, "acme/api#2", {}, 3).status, 201, "enqueue while halted");
  // the retention sweep (kind queue.%) far in the future still keeps the halt
  eq(add(db, "acme/web#1", { repo: "acme/web" }, 86_400 * 400).status, 201, "an enqueue a year later");
  eq(Q.queueSettings(db).halted, true, "the halt survives the retention sweep");
  eq(Q.setQueueSettings(db, { halt: false }, { now: at(4) }).body.settings, { ...Q.queueSettings(db), halted: false, reason: null }, "cleared");
  ok(Q.lease(db, { owner: "w" }, { now: at(5), limits: LIM }).body.item?.id, "leases again once cleared");
  eq(Q.setQueueSettings(db, { halt: "yes" }).status, 400, "halt must be a boolean");
  eq(Q.setQueueSettings(db, {}).status, 400, "nothing to set");
  eq(Q.setQueueSettings(db, { org: "acme", halt: true }).status, 400, "the halt is global");
});
await leg("F4b caps: the global stored cap and, with tenancy on, an organisation's cap refuse an enqueue with 429 and the cap in the message; null removes it", () => {
  const db = store();
  eq(Q.setQueueSettings(db, { max_open: 2 }, { now: at(0) }).body.settings.max_open, 2, "global cap set");
  eq([add(db, "acme/api#1").status, add(db, "acme/api#2").status], [201, 201], "two under the cap");
  const r = add(db, "acme/api#3");
  eq([r.status, r.body.code, r.body.max_open], [429, "queue_quota", 2], "third refused");
  ok(/caps open queue items at 2/.test(String(r.body.error)), `message names the cap: ${r.body.error}`);
  eq(Q.setQueueSettings(db, { max_open: null }).body.settings.max_open, null, "cap removed");
  eq(add(db, "acme/api#3").status, 201, "queued once the cap is removed");
  eq(Q.setQueueSettings(db, { org: "acme", max_open: 1 }).status, 404, "an unknown organisation is refused");
  db.query("insert into orgs (id, name, created_at) values ('acme', 'Acme', ?)").run(at(0).toISOString());
  ten.addProjectRepos(dbOf(db), { orgId: "acme", projectId: "p", repos: ["acme/api"] });
  eq(Q.setQueueSettings(db, { org: "acme", max_open: 3 }).status, 200, "organisation cap set");
  const was = process.env.LOKI_TENANCY;
  try {
    process.env.LOKI_TENANCY = "0";
    eq(add(db, "acme/api#4").status, 201, "tenancy off: the organisation cap is not read");
    process.env.LOKI_TENANCY = "1";
    const o = add(db, "acme/api#5");
    eq([o.status, o.body.code, o.body.org, o.body.max_open], [429, "queue_quota", "acme", 3], "organisation over its cap");
    eq(add(db, "other/svc#1", { repo: "other/svc" }).status, 201, "another organisation's repository is not counted");
  } finally { if (was === undefined) delete process.env.LOKI_TENANCY; else process.env.LOKI_TENANCY = was; }
});
await leg("F4c the settings routes are the owner's: declared machine, a halted Hub says so in stats and lease", async () => {
  eq([auth.requiredScope("GET", "/v1/queue/settings"), auth.requiredScope("POST", "/v1/queue/settings")], ["machine", "machine"], "owner only");
  const a = mk({ queue: true, token: "own" });
  eq((await call(a, "POST", "/v1/queue/settings", { body: { halt: true } })).status, 401, "no token");
  const s = await call(a, "POST", "/v1/queue/settings", { tok: "own", body: { halt: true, reason: "stop now" } });
  eq([s.status, (s.body.settings as { halted: boolean }).halted], [200, true], "set");
  eq((await call(a, "GET", "/v1/queue/stats", { tok: "own" })).body.halted, true, "stats shows the halt");
  eq((await call(a, "POST", "/v1/queue/items", { tok: "own", body: { kind: "start", ref: "acme/api#1", repo: "acme/api" } })).status, 201, "enqueue works");
  eq((await call(a, "GET", "/v1/queue/stats", { tok: "own" })).body.workers_wanted, 0, "#793 a halted Hub wants no worker for a queued item");
  eq((await call(a, "POST", "/v1/queue/lease", { tok: "own", body: { owner: "w" } })).body.reason, "halted", "lease answers halted");
  eq(((await call(a, "GET", "/v1/queue/settings", { tok: "own" })).body.settings as { reason: string }).reason, "stop now", "read back");
  a.close();
});
await leg("SCIM upgrade fences an unattributed lease and preserves known actors", async () => {
  const { Database } = await import("bun:sqlite");
  const { PgDatabase } = await import(join(CP, "db/pg.ts"));
  const store = (globalThis as any).lokiTestStore;
  const db = process.env.LOKI_TEST_PG ? new PgDatabase(store(join(T, "lease-upgrade"))) : new Database(":memory:");
  try {
    db.exec("create table actions (id integer, actor text, kind text, target text)");
    db.exec(`create table queue_items (id text, state text, lease_token_sha256 text, lease_expires_at text,
      leased_at text, lease_owner text, held_reason text, held_cause text, held_at text, updated_at text)`);
    db.exec("insert into queue_items (id, state, lease_token_sha256, lease_owner) values ('old','leased','hash','pool'), ('known','leased','hash','pool')");
    db.exec("insert into actions values (1,'user:ada@acme','queue.lease','known')");
    const sql = readFileSync(join(ROOT, "packages/control-plane/drizzle/0057_lease_actor.sql"), "utf8");
    if (db instanceof PgDatabase) db.migrate([{ sql, when: 1799334212205 }], []);
    else for (const statement of sql.split("--> statement-breakpoint")) db.exec(statement);
    eq(db.query("select id,state,lease_actor,lease_token_sha256,held_cause from queue_items order by id").all(), [
      { id: "known", state: "leased", lease_actor: "user:ada@acme", lease_token_sha256: "hash", held_cause: null },
      { id: "old", state: "queued", lease_actor: null, lease_token_sha256: null, held_cause: "unknown_act" },
    ], "legacy lease recovery");
    eq(Q.unhold(db, "old").body.code, "reconciliation_required", "no blind replay");
  } finally { db.close(); }
});

await leg("Q84 automatic review skips missing exports, binds the signed order and closes a permanent void only once", async () => {
  const { createHash, generateKeyPairSync, sign } = await import("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const dir = join(T, "exported");
  mkdirSync(dir, { mode: 0o700 });
  const account = "orders", repo = "acme/api", amount_minor = 375, currency = "USD";
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const settings = { LOKI_QUEUE_SETTLEMENT_ACCOUNT: account, LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY: key,
    LOKI_QUEUE_RECEIPTS_DIR: dir, LOKI_QUEUE_AUTO_RECONCILE: "1" };
  const saved = Object.keys(settings).map(k => [k, process.env[k]] as const);
  const a = mk({ queue: true, token: "own" }), db = a.db.$client;
  const sha = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const pin = sha([account, key]);
  try {
    Object.assign(process.env, settings);
    const orders = Array.from({ length: 33 }, (_, i) => {
      const operation = "order-void-" + i;
      const item = Q.enqueue(db, { kind: "start", repo, ref: repo + "#" + (i + 1),
        request: { provider_operation_id: operation, provider_payment: { amount_minor, currency } } }).body.item.id;
      const lease = Q.lease(db, { owner: "adapter", kinds: ["payment"], can: ["provider_operation", "provider_payment_v1"],
        repo, payment: { item, operation, amount_minor, currency, pin } }).body;
      eq(lease.item?.id, item, "payment lease");
      const release = Q.release(db, item, { lease_token: lease.lease_token, lease_epoch: lease.lease_epoch, payment_pin: pin });
      eq(release.body.dispatch_reserved, true, "reserved once before submission");
      return { account, item, repo, operation, amount_minor, currency };
    }).sort((a,b) => a.item < b.item ? -1 : 1);
    const state = (n: number) => db.query("select state from queue_items where id = ?").get(orders[n]!.item).state;
    const write = (n: number, value: unknown) => writeFileSync(join(dir, sha([repo, orders[n]!.operation]) + ".json"),
      JSON.stringify(value), { mode: 0o600 });
    const proof = (n: number, receipt: string, amount = amount_minor) => {
      const order = orders[n]!, time = new Date().toISOString();
      const message = JSON.stringify(["loki.queue.permanent_void.v1", account, order.item, repo, order.operation, amount,
        currency, "permanently_voided", receipt, time, time, "never_settled", true, "delayed_execution_blocked", true]);
      return { ...order, amount_minor: amount, receipt, status: "permanently_voided", never_settled: true,
        delayed_execution_blocked: true, observed_at: time, voided_at: time, signature: sign(null, Buffer.from(message), privateKey).toString("hex") };
    };
    write(0, { repo, operation: orders[0]!.operation, status: "settled", receipt: "unsigned" });
    write(1, proof(1, "other-order", 376));
    write(2, { ...proof(2, "temporary"), delayed_execution_blocked: false });
    write(3, { ...proof(3, "altered"), receipt: "modified" });
    write(32, proof(32, "void-id"));
    const tick = Q.paymentReconciler(db);
    process.env.LOKI_QUEUE_SETTLEMENT_ACCOUNT = "rotated";
    await tick();
    eq(state(32), "queued", "account rotation blocks recovery");
    process.env.LOKI_QUEUE_SETTLEMENT_ACCOUNT = account;
    const interrupted = tick();
    process.env.LOKI_QUEUE_AUTO_RECONCILE = "0";
    await interrupted;
    eq(actions(db).filter(x => x.kind === "queue.reconcile").length, 0, "revoking the switch stops the pass");
    process.env.LOKI_QUEUE_AUTO_RECONCILE = "1";
    await Promise.all([tick(), tick()]);
    eq(state(32), "cancelled", "valid void past 32 missing or invalid proofs");
    write(0, proof(0, "void-id"));
    write(1, proof(1, "another-void"));
    await Promise.all([Q.paymentReconciler(db)(), Q.paymentReconciler(db)()]);
    eq([state(0), state(1), state(2), state(3)], ["queued", "cancelled", "queued", "queued"], "receipt reservation survives other passes");
    eq(actions(db).filter(x => x.kind === "queue.reconcile").length, 2, "one close per proof across readers");
    eq(Q.unhold(db, orders[0]!.item).status, 409, "unconfirmed order cannot be resubmitted");
  } finally {
    a.close();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

await leg("Q83 owner reconciliation reads a private provider export and never accepts a submitted receipt", async () => {
  const a = mk({ queue: true, token: "own" });
  const dir = join(T, "receipts"), old = process.env.LOKI_QUEUE_RECEIPTS_DIR;
  mkdirSync(dir, { mode: 0o700 });
  process.env.LOKI_QUEUE_RECEIPTS_DIR = dir;
  try {
    const db = a.db.$client, repo = "acme/api", operation = "order-7";
    const { id } = add(db, repo + "#7", { request: { provider_operation_id: operation } }).body.item;
    const lease = Q.lease(db, { owner: "worker", can: ["provider_operation"] }, { now: at(1) }).body;
    Q.release(db, id, lease, { now: at(2) });
    const check = (body: unknown, tok = "own") => call(a, "POST", "/v1/queue/items/" + id + "/unhold", { tok, body });
    eq((await check({ reconcile: true, receipt: "forged" })).status, 403, "reject submitted receipt");
    eq((await check({ reconcile: true })).status, 409, "missing provider export");
    const { createHash } = await import("node:crypto");
    const path = join(dir, createHash("sha256").update(JSON.stringify([repo, operation])).digest("hex") + ".json");
    const row = { status: "settled", repo, operation, receipt: "receipt-7" };
    writeFileSync(path, JSON.stringify({ ...row, repo: "acme/other" }), { mode: 0o600 });
    eq((await check({ reconcile: true })).status, 409, "wrong repository");
    writeFileSync(path, JSON.stringify(row));
    eq((await check({ reconcile: true }, "wrong")).status, 401, "owner token required");
    eq((await check({ reconcile: true })).body.item.state, "done", "settled");
    eq((await check({ reconcile: true })).status, 409, "no second close");
  } finally {
    if (old === undefined) delete process.env.LOKI_QUEUE_RECEIPTS_DIR;
    else process.env.LOKI_QUEUE_RECEIPTS_DIR = old;
    a.close();
  }
});

await leg("Q83 payment socket loses its reply after one durable charge, restart cannot replay", async () => {
  const { createHash, generateKeyPairSync, sign } = await import("node:crypto");
  const { createServer } = await import("node:http");
  const { chmodSync, fsyncSync, closeSync, openSync, realpathSync } = await import("node:fs");
  const dir = join(realpathSync(T), "pay");
  mkdirSync(dir, { mode: 0o700 });
  const socket = join(dir, "s"), ledger = join(dir, "ledger"), approval = join(dir, "approval.json");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const public_key = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const account = "fixture", repo = "acme/api", operation = "order-socket";
  const payment = { amount_minor: 125, currency: "USD" };
  const settings = { LOKI_QUEUE_SETTLEMENT_ACCOUNT: account, LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY: public_key,
    LOKI_QUEUE_RECEIPTS_DIR: dir, LOKI_QUEUE_AUTO_RECONCILE: "0" };
  const saved = Object.entries(settings).map(([key]) => [key, process.env[key]] as const);
  const open = () => createApp({ dbPath: join(dir, "control.db"), repoDir: dir, answerDir: join(dir, "answers"),
    loopbackOnly: true, queue: true, token: "own" });
  let app: ReturnType<typeof open> | undefined;
  const adapter = createServer((req) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const fd = openSync(ledger, "a", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ method: req.method, path: req.url, key: req.headers["idempotency-key"],
          order: JSON.parse(body), settled_at: new Date().toISOString() }) + "\n");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      req.socket.destroy();
    });
  });
  try {
    Object.assign(process.env, settings);
    app = open();
    const item = Q.enqueue(app.db.$client, { kind: "start", repo, ref: repo + "#81",
      request: { provider_operation_id: operation, provider_payment: payment } }).body.item.id;
    const order = { account, item, repo, operation, ...payment };
    await new Promise<void>((resolve, reject) => {
      adapter.once("error", reject);
      adapter.listen(socket, resolve);
    });
    chmodSync(socket, 0o600);
    writeFileSync(approval, JSON.stringify({ ...order, public_key, socket, hub: "http://127.0.0.1:9",
      expires_at: new Date(Date.now() + 60_000).toISOString() }), { mode: 0o600 });
    const run = () => {
      const worker = cli(app!, dir, { LOKI_CONTROL_TOKEN: "own" });
      return worker.run(["work", "--once", "--payment", approval]).then(rc => ({ rc, error: worker.errs.join("") }));
    };
    const first = await run();
    ok(first.rc === 1 && first.error.includes("submission unconfirmed"), first.error);
    app.close();
    app = undefined;
    app = open();
    const replay = await run();
    ok(replay.rc === 1 && replay.error.includes("No eligible payment lease"), replay.error);
    const entries = readFileSync(ledger, "utf8").trim().split("\n");
    eq(entries.length, 1, "one durable provider charge");
    const charge = JSON.parse(entries[0]!);
    eq([charge.method, charge.path, charge.key, charge.order], ["POST", "/v1/payments", operation, order], "exact order");
    const reconcile = () => call(app!, "POST", "/v1/queue/items/" + item + "/unhold", { tok: "own", body: { reconcile: true } });
    eq((await reconcile()).status, 409, "no independent proof yet");
    const receipt = "socket-receipt", observed_at = new Date().toISOString();
    const message = JSON.stringify(["loki.queue.settlement.v1", account, item, repo, operation,
      payment.amount_minor, payment.currency, "settled", receipt, charge.settled_at, observed_at]);
    const signature = sign(null, Buffer.from(message), privateKey).toString("hex");
    const name = createHash("sha256").update(JSON.stringify([repo, operation])).digest("hex");
    writeFileSync(join(dir, name + ".json"), JSON.stringify({ ...charge.order, status: "settled", receipt,
      settled_at: charge.settled_at, observed_at, signature }), { mode: 0o600 });
    const status = () => app!.db.$client.query("select state, attempts from queue_items where id = ?").get(item);
    await Q.paymentReconciler(app.db.$client)();
    eq(status(), { state: "queued", attempts: 1 }, "automatic settlement disabled by default");
    app.close();
    process.env.LOKI_QUEUE_AUTO_RECONCILE = "1";
    app = open();
    await new Promise<void>(resolve => setImmediate(resolve));
    eq(status(), { state: "done", attempts: 1 }, "startup closes from signed evidence without another worker");
    const audit = app.db.$client.query("select detail from actions where target = ? and kind = 'queue.reconcile'").all(item);
    eq(audit.map((row: any) => JSON.parse(row.detail).automatic), [true], "one automatic close recorded");
    eq((await reconcile()).status, 409, "no second close");
    eq(readFileSync(ledger, "utf8").trim().split("\n"), entries, "recovery never contacts the adapter");
  } finally {
    if (adapter.listening) await new Promise<void>(resolve => adapter.close(() => resolve()));
    app?.close();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

await leg("SCIM deactivation cancels pending work and fences only the affected leases", () => {
  const a = mk({ queue: true, tenancy: true, token: "own" }), db = a.db.$client, orgId = "acme";
  ten.createOrg(a.db, { id: orgId });
  ten.addProjectRepos(a.db, { orgId, repos: ["acme/api", "acme/web"] });
  for (const userId of ["ada", "bea"]) people.putPerson(a.db, orgId, { userId, active: true });
  const take = (repo: string, by: string) => {
    const id = add(db, repo + "#1", { request: { by } }).body.item.id;
    const l = Q.lease(db, { owner: "pool", repo }, { limits: LIM });
    return { id, lease_token: l.body.lease_token };
  };
  const ada = take("acme/api", "ada"), bea = take("acme/web", "bea");
  const pending = add(db, "acme/api#2", { request: { by: "ada" } }).body.item.id;
  people.putPerson(a.db, orgId, { userId: "ada", active: false });
  eq(Q.heartbeat(db, ada.id, ada).body.code, "lease_lost", "heartbeat fenced");
  eq(Q.finish(db, ada.id, "complete", ada).body.code, "lease_lost", "result fenced");
  eq(Q.heartbeat(db, bea.id, bea).status, 200, "same pool continues");
  eq(Q.finish(db, bea.id, "complete", bea).status, 200, "other result accepted");
  eq(db.query("select state from queue_items where id = ?").get(pending), { state: "cancelled" }, "pending stopped");
  eq(db.query("select kind from actions where target = ? order by id").all(ada.id),
    ["queue.enqueue", "queue.lease", "queue.cancel"].map(kind => ({ kind })), "audit retained");
  eq(add(db, "acme/api#3", { request: { by: "ada" } }).status, 403, "no new work");
  a.close();
});

await leg("SCIM removal fences a user lease across two Hubs after the lease audit expires", () => {
  const dir = join(T, "offboard-shared");
  mkdirSync(dir, { recursive: true });
  const launch = () => createApp({ dbPath: join(dir, "control.db"), repoDir: dir, answerDir: join(dir, "answers"),
    loopbackOnly: true, queue: true, tenancy: true, token: "own" });
  const a = launch(), b = launch();
  try {
    const db = a.db.$client, orgId = "acme";
    ten.createOrg(a.db, { id: orgId });
    ten.addProjectRepos(a.db, { orgId, repos: ["acme/api"] });
    for (const userId of ["ada", "bea"]) people.putPerson(a.db, orgId, { userId, active: true });
    const { actorStore } = require(join(CP, "server/actor.ts"));
    const actor = { kind: "user", orgId, userId: "ada", label: "user:ada@acme", repos: ["acme/api"] };
    const own = add(db, "acme/api#1", { request: { by: "bea" } }).body.item;
    const other = add(db, "acme/api#2", { request: { by: "bea" } }).body.item;
    const narrow = { ...actor, repos: ["acme/other"] };
    eq(actorStore.run(narrow, () => Q.lease(db, { owner: "pool" }, { org: orgId })).status, 403, "repository outside scope");
    const first = actorStore.run(actor, () => Q.lease(db, { owner: "pool" }, { org: orgId, limits: LIM })).body;
    eq(actorStore.run(narrow, () => Q.heartbeat(db, own.id, first)).status, 404, "restricted heartbeat");
    const second = Q.lease(db, { owner: actor.label }, { org: orgId, limits: LIM }).body;
    eq([first.item.id, second.item.id], [own.id, other.id], "two leases");
    eq(db.query("select lease_actor from queue_items where id = ?").get(own.id), { lease_actor: actor.label }, "actor persisted");
    db.query("delete from actions where target = ? and kind = 'queue.lease'").run(own.id);
    eq(people.removePerson(b.db, orgId, "ada"), true, "removed on other Hub");
    eq(Q.heartbeat(db, own.id, first).body.code, "lease_lost", "lost heartbeat");
    eq(Q.finish(db, own.id, "complete", first).body.code, "lease_lost", "late completion");
    eq(Q.heartbeat(db, other.id, second).status, 200, "worker name is not identity");
    eq(actorStore.run(actor, () => add(db, "acme/api#3")).status, 403, "stale authenticated enqueue");
    eq(actorStore.run(actor, () => Q.lease(db, { owner: "pool" }, { org: orgId })).status, 403, "stale authenticated lease");
    eq(db.query("select kind from actions where target = ? order by id").all(own.id),
      [{ kind: "queue.enqueue" }, { kind: "queue.cancel" }], "audit survives removal");
  } finally { b.close(); a.close(); }
});

await leg("regional placement binds worker enrollment to authenticated tokens and keeps jobs waiting on pool loss", async () => {
  const a = mk({ queue: true, tenancy: true, token: "own" });
  try {
    const org = "acme", db = a.db.$client;
    ten.createOrg(a.db, { id: org });
    ten.addProjectRepos(a.db, { orgId: org, repos: ["acme/orders", "acme/store"] });
    const worker = (name: string) => ten.createToken(a.db, { orgId: org, name, role: "worker" });
    const east = worker("east"), west = worker("west"), peer = worker("peer");
    const regions = [{ region: "east", workers: [east.id, peer.id], repos: ["acme/orders"] },
      { region: "west", workers: [west.id], repos: ["acme/store"] }];
    const settings = (value: unknown) => call(a, "POST", "/v1/queue/settings", { tok: "own", body: { org, regions: value } });
    eq((await settings([regions[0], { ...regions[1], workers: [east.id] }])).status, 400, "duplicate enrollment");
    eq((await settings(regions)).status, 200, "owner enrolls workers");
    const many = Array.from({ length: 80 }, (_, i) => "acme/customer-orders-region-" + i);
    ten.addProjectRepos(a.db, { orgId: org, repos: many });
    eq((await settings([{ ...regions[0], repos: many }])).status, 400, "cannot truncate placement in the audit store");
    eq(Q.queueSettings(db, org).regions, regions, "oversized policy preserves earlier enrollment");
    eq(add(db, "acme/orders#1", { request: { region_org: "acme" } }).status, 403, "the tenant pin belongs to the Hub");
    eq(add(db, "acme/orders#1", { request: { region: "west" } }).status, 403, "wrong placement");
    const item = add(db, "acme/orders#1").body.item;
    eq(item.request.region, "east", "region pinned by Hub");
    const stats = async (tok: string) => (await call(a, "GET", "/v1/queue/stats", { tok })).body.workers_wanted;
    const lease = async (tok: string) => (await call(a, "POST", "/v1/queue/lease", { tok, body: { owner: "east", region: "east" } })).body;
    eq([await stats(east.token), await stats(west.token), await stats("own")], [1, 0, 0], "regional autoscaling");
    eq((await settings([{ ...regions[0], region: "north" }, regions[1]])).status, 409, "existing work prevents reassignment");
    eq((await settings([regions[1]])).status, 409, "queued work prevents policy deletion");
    eq((await lease(west.token)).item, null, "worker cannot choose a different region");
    eq((await lease("own")).item, null, "owner cannot bypass placement");
    const first = await lease(east.token);
    eq(first.item.id, item.id, "approved worker");
    const heartbeat = (tok: string) => call(a, "POST", "/v1/queue/items/" + item.id + "/heartbeat", { tok, body: { lease_token: first.lease_token } });
    eq((await settings([])).status, 409, "leased work prevents policy deletion");
    eq((await heartbeat(west.token)).status, 409, "foreign heartbeat");
    eq((await heartbeat(peer.token)).status, 409, "a different worker in the same pool cannot renew the lease");
    eq((await heartbeat("own")).status, 409, "an owner cannot use a worker lease");
    db.query("update queue_items set request = ? where id = ?").run("{}", item.id);
    eq((await heartbeat(east.token)).status, 409, "an unpinned legacy lease cannot renew on a restricted repository");
    eq([await stats("own"), await stats(east.token)], [0, 0], "legacy work cannot increase autoscaler demand");
    db.query("update queue_items set request = ? where id = ?").run(JSON.stringify(item.request), item.id);
    eq((await heartbeat(east.token)).status, 200, "current enrollment");
    eq((await settings([{ ...regions[0], workers: [] }, regions[1]])).status, 200, "pool removed");
    eq((await heartbeat(east.token)).status, 409, "revoked enrollment");
    db.query("update queue_items set lease_expires_at = ? where id = ?").run("2020-01-01", item.id);
    eq((await lease(west.token)).item, null, "no cross-region failover");
    db.query("update queue_items set request = ? where id = ?").run("{}", item.id);
    eq((await lease("own")).item, null, "no unpinned lease for owner");
    eq((await lease(peer.token)).item, null, "no unpinned lease for previously enrolled worker");
    db.query("update queue_items set request = ? where id = ?").run(JSON.stringify(item.request), item.id);
    eq([await stats(west.token), await stats(east.token)], [0, 0], "no eligible worker");
    eq(db.query("select state from queue_items where id = ?").get(item.id), { state: "queued" }, "waiting");
    eq((await settings(regions)).status, 200, "restore approved pool");
    const other = item;
    const assigned = await lease(east.token);
    const finish = { operation_id: "finish-regional-001", lease_token: assigned.lease_token, lease_epoch: assigned.lease_epoch };
    const complete = () => call(a, "POST", "/v1/queue/items/" + other.id + "/complete", { tok: east.token, body: finish });
    eq((await complete()).status, 200, "regional completion");
    eq((await complete()).body.replayed, true, "current worker confirms completion");
    eq((await settings([{ ...regions[0], workers: [peer.id] }, regions[1]])).status, 200, "remove worker from pool");
    eq((await complete()).status, 409, "removed worker cannot read receipt");
    eq((await settings(regions)).status, 200, "restore pool");
    const pending = add(db, "acme/orders#3").body.item;
    const next = await lease(east.token);
    eq(next.item.id, pending.id, "approved failover");
    db.query("update api_tokens set revoked_at = ? where id = ?").run(new Date().toISOString(), east.id);
    const { actorStore } = await import(join(CP, "server/actor.ts"));
    const stale = { kind: "service", orgId: org, role: "worker", tokenId: east.id, repos: null, label: "service:east@acme" };
    eq(actorStore.run(stale, () => Q.finish(db, other.id, "complete", finish)).status, 409, "revocation between auth and replay");
    eq(actorStore.run(stale, () => Q.heartbeat(db, pending.id, next)).status, 409, "revocation between auth and renewal");
    ten.createOrg(a.db, { id: "beta" });
    const beta = ten.createToken(a.db, { orgId: "beta", name: "east", role: "worker" });
    db.query("delete from project_repos where repo = ?").run("acme/orders");
    eq(await stats(peer.token), 0, "stale tenant stamp does not count toward demand");
    ten.addProjectRepos(a.db, { orgId: "beta", repos: ["acme/orders"] });
    eq(Q.setQueueSettings(db, { org: "beta", regions: [{ region: "east", repos: ["acme/orders"], workers: [beta.id] }] }).status, 200, "new tenant with same region");
    db.query("update queue_items set lease_expires_at = ? where id = ?").run("2020-01-01", pending.id);
    eq((await lease(beta.token)).item, null, "restamping cannot transfer a regional job");
    eq(await stats(beta.token), 0, "restamped item contributes no demand");
    const fresh = add(db, "acme/orders#2").body.item;
    eq((await lease(beta.token)).item.id, fresh.id, "only newly approved work reaches the new tenant");
  } finally { a.close(); }
});

await leg("F4d worker token (#828): role worker holds only queue:work and queue:stats; it leases and completes its organisation's items, never another's, and cannot enqueue, cancel or change settings; an admin token gains nothing", async () => {
  eq(ten.ROLE_SCOPES.worker, ["queue:work", "queue:stats"], "the worker role");
  for (const r of ["owner", "admin", "member", "viewer"]) ok(!(ten.ROLE_SCOPES[r] as string[]).some((s) => s.startsWith("queue:")), `${r} holds no queue scope`);
  const a = mk({ queue: true, tenancy: true, token: "own" });
  ten.createOrg(a.db, { id: "acme" }); ten.createOrg(a.db, { id: "beta" });
  ten.addProjectRepos(a.db, { orgId: "acme", repos: ["acme/api"] }); ten.addProjectRepos(a.db, { orgId: "beta", repos: ["beta/web"] });
  const w = ten.createToken(a.db, { orgId: "acme", name: "pool", role: "worker" });
  eq(w.scopes, ["queue:work", "queue:stats"], "a worker token carries the two scopes by default");
  ten.createUser(a.db, { id: "ada" }); ten.setMembership(a.db, { orgId: "acme", userId: "ada", role: "admin" });
  const adm = ten.createToken(a.db, { orgId: "acme", name: "ada", userId: "ada" });
  ok(!(adm.scopes as string[]).includes("queue:work"), "an admin token made without scopes does not gain queue:work");
  ok(/more than the admin role allows/.test((() => { try { ten.createToken(a.db, { orgId: "acme", name: "ada2", userId: "ada", scopes: ["queue:work"] }); return ""; } catch (e) { return (e as Error).message; } })()), "an admin cannot ask for queue:work");
  eq((await call(a, "POST", "/v1/queue/lease", { tok: adm.token, body: { owner: "x" } })).status, 403, "admin token cannot lease");
  eq((await call(a, "POST", "/v1/queue/items", { tok: "own", body: { kind: "start", ref: "beta/web#1", repo: "beta/web" } })).status, 201, "beta item");
  eq((await call(a, "POST", "/v1/queue/lease", { tok: w.token, body: { owner: "pool-1" } })).body.item, null, "another organisation's item is not leased");
  eq((await call(a, "POST", "/v1/queue/items", { tok: "own", body: { kind: "start", ref: "acme/api#1", repo: "acme/api" } })).status, 201, "acme item");
  const depth = async () => (await call(a, "GET", "/v1/queue/stats", { tok: w.token })).body;
  eq(await depth(), { queued: 1, leased: 0, workers_wanted: 1, halted: false }, "only the pool's organisation contributes to demand");
  eq((await call(a, "GET", "/v1/queue/stats", { tok: "own" })).body.workers_wanted, 2, "the owner sees both queues");
  eq((Q.queueStats(a.db.$client, undefined, { org: "acme", repos: [] }).body.states as Record<string, number>).queued, 0, "an empty repository allowlist counts nothing");
  const l = await call(a, "POST", "/v1/queue/lease", { tok: w.token, body: { owner: "pool-1" } });
  const item = l.body.item as { id: string; repo: string };
  eq(await depth(), { queued: 0, leased: 1, workers_wanted: 1, halted: false }, "the pool keeps its own running worker");
  eq(item?.repo, "acme/api", "its own organisation's item");
  eq((await call(a, "POST", `/v1/queue/items/${item.id}/heartbeat`, { tok: w.token, body: { lease_token: l.body.lease_token } })).status, 200, "heartbeat");
  eq(((await call(a, "POST", `/v1/queue/items/${item.id}/complete`, { tok: w.token, body: { lease_token: l.body.lease_token, result: { rc: 0 } } })).body.item as { state: string }).state, "done", "complete");
  const st = await call(a, "GET", "/v1/queue/stats", { tok: w.token });
  eq([st.status, st.body], [200, { queued: 0, leased: 0, workers_wanted: 0, halted: false }], "other organisations cannot keep this pool awake");
  await call(a, "POST", "/v1/queue/lease", { tok: "own", body: { owner: "pool-2" } });
  eq([(await call(a, "GET", "/v1/queue/stats", { tok: w.token })).body.workers_wanted, (await call(a, "GET", "/v1/queue/stats", { tok: "own" })).body.workers_wanted], [0, 1], "#793 only the owner counts the other organisation’s active lease");
  ok("runners" in (await call(a, "GET", "/v1/queue/stats", { tok: "own" })).body, "the owner gets the full body");
  for (const [m, p, body] of [["POST", "/v1/queue/items", { kind: "start", ref: "acme/api#2", repo: "acme/api" }], ["POST", "/v1/queue/settings", { halt: true }], ["GET", "/v1/queue/settings", undefined], ["POST", `/v1/queue/items/${item.id}/cancel`, {}], ["GET", "/v1/queue/items", undefined]] as [string, string, unknown][])
    eq((await call(a, m, p, { tok: w.token, body })).status, 403, `worker refused on ${m} ${p}`);
  a.close();
});

await leg("F4e intake token (#828): role intake holds only queue:enqueue; it enqueues for its organisation's repositories and is refused everywhere else, another organisation's or a repository-less item included; the open-item cap applies; no other role or default token gains the scope", async () => {
  eq(ten.ROLE_SCOPES.intake, ["queue:enqueue"], "the intake role");
  for (const r of ["owner", "admin", "member", "viewer", "worker"]) ok(!(ten.ROLE_SCOPES[r] as string[]).includes("queue:enqueue"), `${r} does not hold queue:enqueue`);
  const a = mk({ queue: true, tenancy: true, token: "own" });
  ten.createOrg(a.db, { id: "acme" }); ten.createOrg(a.db, { id: "beta" });
  ten.addProjectRepos(a.db, { orgId: "acme", repos: ["acme/api"] }); ten.addProjectRepos(a.db, { orgId: "beta", repos: ["beta/web"] });
  const t = ten.createToken(a.db, { orgId: "acme", name: "hook", role: "intake" });
  eq(t.scopes, ["queue:enqueue"], "an intake token carries the one scope by default");
  ten.createUser(a.db, { id: "ada" }); ten.setMembership(a.db, { orgId: "acme", userId: "ada", role: "admin" });
  const adm = ten.createToken(a.db, { orgId: "acme", name: "ada", userId: "ada" });
  ok(!(adm.scopes as string[]).includes("queue:enqueue"), "an admin token made without scopes does not gain queue:enqueue");
  eq((await call(a, "POST", "/v1/queue/items", { tok: adm.token, body: { kind: "start", ref: "acme/api#9", repo: "acme/api" } })).status, 403, "admin token cannot enqueue");
  const put = await call(a, "POST", "/v1/queue/items", { tok: t.token, body: { kind: "start", ref: "acme/api#1", repo: "Acme/API.git", request: { pr: true } } });
  eq([put.status, (put.body.item as { repo: string } | undefined)?.repo], [201, "acme/api"], "it enqueues for its own organisation's repository");
  eq((await call(a, "POST", "/v1/queue/items", { tok: t.token, body: { kind: "start", ref: "beta/web#1", repo: "beta/web" } })).status, 403, "not for another organisation's repository");
  eq((await call(a, "POST", "/v1/queue/items", { tok: t.token, body: { kind: "trigger.job", ref: "x", repo: null } })).status, 403, "not without a repository of its organisation");
  eq((await call(a, "POST", "/v1/queue/settings", { tok: "own", body: { max_open: 1 } })).status, 200, "owner sets a cap of one open item");
  eq((await call(a, "POST", "/v1/queue/items", { tok: t.token, body: { kind: "start", ref: "acme/api#2", repo: "acme/api" } })).status, 429, "the open-item cap applies to it");
  const id = (put.body.item as { id: string }).id;
  for (const [m, p, body] of [["POST", "/v1/queue/lease", { owner: "x" }], ["GET", "/v1/queue/items", undefined], ["GET", `/v1/queue/items/${id}`, undefined], ["POST", `/v1/queue/items/${id}/cancel`, {}], ["GET", "/v1/queue/settings", undefined], ["POST", "/v1/queue/settings", { halt: true }], ["GET", "/v1/queue/stats", undefined], ["GET", "/v1/runs", undefined]] as const)
    eq((await call(a, m, p, { tok: t.token, body })).status, 403, `intake refused on ${m} ${p}`);
  a.close();
});

// ---- one organisation's item, run or token never reaches another's (13.0 security reading; written with the fixes, not run yet). Plants, each expected to
// turn its leg red: queue.ts scopedRefusal returning null: X1; itemOfRun or itemView without the org_id line: X2; app.ts without strayRun: X3; sso.ts
// /v1/caps/check without outsideItem: X3; queue.ts deleting request.by whoever asks: X4; app.ts healthOwner without the peer check: X5. ----
const twoOrgs = (o: { loopbackOnly?: boolean } = {}) => {
  const a = mk({ queue: true, tenancy: true, token: "own", ...o });
  for (const [org, repo] of [["acme", "acme/api"], ["beta", "beta/web"]] as const) { ten.createOrg(a.db, { id: org }); ten.addProjectRepos(a.db, { orgId: org, repos: [repo] }); }
  return a;
};
const startedEvent = (run: string, repo: string, more: Record<string, unknown> = {}) => ({ v: 1, seq: 0, ts: new Date().toISOString(), run, type: "run.started", stage: null, data: { origin_repo: repo, ...more } });
const SRC = "00112233445566aa", HEAD40 = "a".repeat(40);
await leg("X1 a token of one organisation cannot put another's repository, run or issue inside an item of its own repository", async () => {
  const a = twoOrgs(), t = ten.createToken(a.db, { orgId: "acme", name: "hook", role: "intake" }).token as string;
  eq((await call(a, "POST", "/v1/ingest", { tok: "own", body: { source: SRC, run_id: "e10-beta1", events: [startedEvent("e10-beta1", "beta/web")] } })).status, 200, "beta's run");
  const put = async (body: Record<string, unknown>, tok = t) => { const r = await call(a, "POST", "/v1/queue/items", { tok, body }); return [r.status, r.body.code ?? null]; };
  const given = (run: string, origin: string) => ({ kind: "start", ref: `run:${run}`, repo: "acme/api", request: { resume: { run_id: run, origin, branch: `loki/${run}`, evidence: `refs/loki/evidence/${run}`, head: HEAD40, source: "ffeeddccbbaa0099" } } });
  const part = (origin: string) => ({ kind: "part", ref: "part:0123456789abcdef:one:a1", dedupe_key: "part:0123456789abcdef:one:a1", repo: "acme/api", request: { program: "prog-0123456789abcdef", part: "one", attempt: 1, branch: "loki/p-0123456789abcdef/one/a1", origin, base_sha: HEAD40, run_id: "e10-part1", change_id: "program-0123456789abcdef", provider: "claude", slice: "do it", issue: { title: "One", body: "Do one" } } });
  const brief = (text: string) => ({ kind: "start", ref: Q.briefRef("acme/api", text), repo: "acme/api", request: { brief: text } });
  eq(await put(part("https://github.com/beta/web.git")), [403, "repo_not_in_org"], "a part fetched from beta's repository");
  eq(await put(part("/srv/git/beta.git")), [403, "repo_not_in_org"], "a part fetched from a path of the runner");
  eq(await put(given("e10-beta1", "https://github.com/acme/api")), [403, "repo_not_in_org"], "beta's run handed over, under another source id too: a runner finds its folder by the run id");
  eq(await put({ kind: "answer", ref: "answer:e10-beta1", repo: "acme/api", request: { run: "e10-beta1", answer: "yes" } }), [403, "repo_not_in_org"], "an answer to beta's run");
  eq(await put(brief("do what beta/web#5 says")), [403, "repo_not_in_org"], "a brief that names beta's issue");
  eq(await put(brief("read https://github.com/Beta/Web/issues/5 and do it")), [403, "repo_not_in_org"], "or links it");
  for (const one of ["/etc/hosts", "https://github.com/other/thing/issues/5", "other/thing#5", "PROJ-12"]) eq(await put(brief(one)), [400, "bad_brief"], `one word is no brief: ${one}`);
  // the owner's organisation holds what no project lists, so a checkout with no GitHub origin is in it: its address is still not a token's to choose
  const main = ten.createToken(a.db, { orgId: ten.ownerOrg(a.db), name: "hook", role: "intake" }).token as string;
  eq(await put({ ...given("e10-new2", "https://github.com/beta/web"), repo: "checkout.local/0123456789abcdef" }, main), [403, "repo_not_in_org"], "beta's repository under a local name");
  // what is its own still works, and the owner is not held to it
  eq(await put(part("https://github.com/acme/api.git")), [201, null], "a part of its own repository");
  eq(await put(given("e10-new1", "git@github.com:acme/api.git")), [201, null], "a run of its own repository");
  eq(await put(brief("do what acme/api#5 says, as in facebook/react#1")), [201, null], "its own issue, and one of nobody here");
  eq(await put({ ...part("/srv/git/bare.git"), ref: "part:0123456789abcdef:two:a1", dedupe_key: "part:0123456789abcdef:two:a1", request: { ...part("/srv/git/bare.git").request, part: "two", branch: "loki/p-0123456789abcdef/two/a1" } }, "own"), [201, null], "the owner's own address");
  a.close();
});
await leg("X2 an item of one organisation that names another's run gets neither its answer nor its stop, and shows nothing of it", async () => {
  const a = twoOrgs(), db = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  for (const [run, repo] of [["e10-beta1", "beta/web"], ["e10-acme1", "acme/api"]] as const) eq((await call(a, "POST", "/v1/ingest", { tok: "own", body: { source: SRC, run_id: run, events: [startedEvent(run, repo)] } })).status, 200, run);
  const l = (add(db, "acme/api#1").body.item as { id: string }).id, held = Q.lease(db, { owner: "w" }, { limits: LIM });
  eq(Q.finish(db, l, "complete", { lease_token: held.body.lease_token, result: { run_id: "e10-beta1" } }).status, 200, "acme's runner says its item was beta's run");
  eq(Q.itemOfRun(db, SRC, "e10-beta1", null), null, "it is not");
  const sent = Q.hubAnswerItem(db, true, { source: SRC, run: "e10-beta1", originRepo: "beta/web", answer: "the key is in the vault", decide: false }) as { item_id: string };
  eq(db.query("select repo, org_id from queue_items where id = ?").get(sent.item_id), { repo: "beta/web", org_id: "beta" }, "beta's answer goes to beta's runner");
  const own = (add(db, "acme/api#2").body.item as { id: string }).id;
  db.query("update queue_items set result = ? where id = ?").run(JSON.stringify({ run_id: "e10-acme1" }), own);
  eq(Q.itemOfRun(db, SRC, "e10-acme1", null)?.id, own, "its own run is found as before");
  db.query("update queue_items set result = null, request = ? where id = ?").run(JSON.stringify({ resume: { run_id: "e10-beta1" } }), own);
  const v = Q.itemView(db, db.query("select * from queue_items where id = ?").get(own)); eq([v.run_id, v.source_id], [null, null], "the page of the item shows no run of beta");
  a.close();
});
await leg("X3 a run token writes and reads for its item's organisation only: another's run, a new run of its repository and its spend are refused", async () => {
  const a = twoOrgs(), db = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client, item = (add(db, "acme/api#1").body.item as { id: string }).id, tok = ten.mintRunToken("own", item, new Date(Date.now() + 3600_000))!; Q.lease(db, { owner: "w" }, { limits: LIM }); // a run's login works while its item is leased (13.4.0)
  const send = async (t: string, run: string, events: unknown[]) => { const r = await call(a, "POST", "/v1/ingest", { tok: t, body: { source: SRC, run_id: run, events } }); return [r.status, r.body.code ?? null]; };
  eq(await send("own", "e10-beta1", [startedEvent("e10-beta1", "beta/web")]), [200, null], "beta's run, by the owner");
  eq(await send(tok, "e10-beta1", [{ ...startedEvent("e10-beta1", "acme/api"), seq: 1 }]), [403, "run_not_in_org"], "an event added to it");
  eq(await send(tok, "e10-beta2", [startedEvent("e10-beta2", "beta/web")]), [403, "run_not_in_org"], "a new run said to be beta's");
  eq((db.query("select count(*) n from events").get() as { n: number }).n, 1, "nothing was written");
  eq(await send(tok, "e10-acme1", [startedEvent("e10-acme1", "Acme/API")]), [200, null], "its own run");
  eq(await send(tok, "e10-acme2", [{ ...startedEvent("e10-acme2", "x"), data: {} }]), [200, null], "a run that recorded no repository"); eq(await send(tok, "e10-acme2", []), [200, null], "and what follows it");
  const caps = async (repo: string) => (await call(a, "GET", `/v1/caps/check?repo=${repo}`, { tok })).status;
  eq([await caps("acme/api"), await caps("beta/web"), await caps("")], [200, 403, 200], "what may still be spent");
  a.close();
});
await leg("X4 the name of the person who asked in chat or the tracker is kept when the owner's token brings it, and only then", async () => {
  const a = twoOrgs(), t = ten.createToken(a.db, { orgId: "acme", name: "hook", role: "intake" }).token as string, by = { by: "slack:UADA", from: "chat" };
  const put = async (tok: string, n: number) => ((await call(a, "POST", "/v1/queue/items", { tok, body: { kind: "start", ref: `acme/api#${n}`, repo: "acme/api", request: by } })).body.item as { request: unknown }).request;
  eq([await put("own", 1), await put(t, 2)], [by, { from: "chat" }], "start");
  a.close();
});
await leg("X5 /health of a Hub other machines reach names its folder and its database to nobody without the owner's token, also before the first token exists", async () => {
  const a = twoOrgs({ loopbackOnly: false }), seen = async (o: { tok?: string; peer?: string }) => { const b = (await call(a, "GET", "/health", o)).body; return ["install_path" in b, "db" in b]; };
  eq([await seen({ peer: "10.0.0.9" }), await seen({ peer: "10.0.0.9", tok: "own" }), await seen({})], [[false, false], [true, true], [true, true]], "another machine, the owner there, this machine");
  a.close();
});

await leg("GP4 --any-repo takes looks: a look of another repository that cannot be copied ends with its reason, never left leased", async () => {
  const a = mk({ queue: true }), d = checkout("gp4"), db = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  const made = Q.enqueue(db, { kind: "look", ref: "look:look-0123456789abcdef", repo: "acme/web", max_attempts: 1, request: { text: "read it" } }, { internal: { changeId: "look-0123456789abcdef" } });
  const id = (made.body.item as { id: string }).id;
  const c = cli(a, d, { GH_HOST: "nowhere.invalid" });
  await c.run(["work", "--once", "--any-repo"], { runner: gpRunner([]) });
  const row = db.query("select state, result from queue_items where id = ?").get(id) as { state: string; result: string | null };
  ok(row.state !== "leased" && row.state !== "queued" && (row.result ?? "").includes("The look could not get a copy of this repository"), JSON.stringify(row));
  a.close();
});
await leg("GP5 a start of 2 issues with 3 tries reaches each queued start as 3; no tries reads as 1", async () => {
  const a = mk({ queue: true }), db = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
  const triesOf = () => (db.query("select request from queue_items where kind = 'start' order by rowid").all() as { request: string | null }[]).map((r) => (JSON.parse(r.request ?? "{}") as { tries?: number }).tries ?? 1);
  await call(a, "POST", "/v1/repos/start-issues", { body: { repo: "acme/api", numbers: [21, 22], tries: 3 } });
  await call(a, "POST", "/v1/repos/start-issues", { body: { repo: "acme/api", numbers: [23] } });
  eq(triesOf(), [3, 3, 1], "tries");
  a.close();
});

for (const l of out) console.log(l);
// a leg that failed early may leave a timer or a worker loop behind; the legs are printed, so end here, non-zero when any leg failed (review S8)
process.exit(out.some((l) => l.startsWith("FAIL ")) ? 1 : 0);
