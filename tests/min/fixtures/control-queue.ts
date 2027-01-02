import "./home-guard.ts";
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
import { copyFileSync, existsSync, fstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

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
  // Ready once the store has answered this worker's first look for work: its loop is running, so control-ui.sh adds items without a settling pause.
  let ready = false;
  const fetchImpl = (async (u: string, i: RequestInit) => { const res = await fetch(u, i); if (!ready && u.includes("/v1/queue/items?")) { ready = true; writeFileSync(`${outFile}.ready`, ""); } return res; }) as unknown as typeof fetch;
  const rc = await queueCmd.runQueue(["work", "--no-pr"], {
    lokiDir: join(checkout!, ".loki"), governor: stubGovernor, out: () => {}, err: () => {},
    runner: async (ref: string) => { await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 40))); writeFileSync(outFile!, `${ref}\n`, { flag: "a" }); return { rc: 0, output: "" }; },
    control: { env: { ...process.env, LOKI_QUEUE: "control", LOKI_CONTROL_URL: url!, LOKI_QUEUE_POLL_SEC: "0.05", LOKI_QUEUE_LEASE_SEC: process.env.B2_WORKER_LEASE_SEC ?? "300" }, cwd: checkout!, stop: stop.signal, owner: `w-${process.pid}`, fetchImpl },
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
// Each group owns its home, checkout tree and database paths. The Postgres preload
// derives each database name from its path. Keep one wall deadline for all groups.
const END_S = process.env.LOKI_TEST_PG ? 900 : 240;
const groups = ["base", "single", "writer", "receiver"] as const;
type Group = typeof groups[number];
const part = process.argv[4];
if (part === "--parallel") {
  const preload = process.env.LOKI_TEST_PG ? ["--preload", join(import.meta.dir, "on-postgres.ts")] : [];
  const start = performance.now();
  const launch = (group: Group) => {
    const dir = join(T, group), home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    // A grandchild holding stdout open must not delay the deadline or the result.
    const log = join(dir, "queue.log");
    const child = Bun.spawn([process.execPath, ...preload, import.meta.path, ROOT, dir, group], {
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), TMPDIR: dir },
      stdout: Bun.file(log), stderr: "inherit", stdin: "ignore", detached: true,
    });
    return { group, child, log };
  };
  const jobs: ReturnType<typeof launch>[] = [];
  const reap = ({ child }: ReturnType<typeof launch>) => {
    try { process.kill(-child.pid, "SIGKILL"); }
    catch { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); }
  };
  const stop = () => jobs.forEach(job => { if (job.child.exitCode === null && !job.child.signalCode) reap(job); });
  process.on("exit", stop);
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
  for (const group of groups) jobs.push(launch(group));
  let expired = false;
  const timer = setTimeout(() => { expired = true; stop(); }, END_S * 1000 - (performance.now() - start));
  const results = await Promise.all(jobs.map(async (job) => {
    const { group, child, log } = job;
    const rc = await child.exited, ms = Math.round(performance.now() - start);
    reap(job);
    return { group, rc, ms, lines: readFileSync(log, "utf8").trimEnd().split("\n") };
  }));
  clearTimeout(timer);
  let failed = expired, complete = !expired, total = 0;
  if (expired) console.log(`FAIL queue: exceeded the shared ${END_S} s deadline`);
  const completed: string[] = [];
  for (const { group, rc, ms, lines } of results) {
    const done = lines.at(-1)?.match(/^QUEUE_DONE (\d+) (\d+)$/);
    if (done) lines.pop(); else complete = false;
    const passes = lines.filter(l => l.startsWith("PASS ")).map(l => l.slice(5));
    completed.push(...passes);
    if (done && !total) total = Number(done[1]);
    for (const line of lines) if (!line.startsWith("QUEUE_ACTIVE ")) console.log(line);
    console.log(`TIME queue ${group}: ${ms} ms, ${passes.length} passed, exit ${rc}`);
    if (rc || !done || Number(done[1]) !== total || !passes.length || Number(done[2]) !== passes.length) {
      console.log(`FAIL queue ${group}: incomplete or failed after ${ms} ms (exit ${rc}, limit ${END_S} s), ${lines.filter(l => l.startsWith("QUEUE_ACTIVE ")).at(-1) ?? "during startup"}`);
      failed = true;
    }
  }
  if (!total || completed.length !== total || new Set(completed).size !== total) {
    console.log(`FAIL queue coverage: ${new Set(completed).size} distinct passes, ${completed.length} passes, expected ${total}`);
    failed = true;
  }
  if (process.env.LOKI_TEST_PG && complete) console.log("PG_FIXTURE_COMPLETE");
  process.exit(results.find(r => r.rc >= 128)?.rc ?? (failed ? 1 : 0));
}
if (part && !groups.some(g => g === part)) throw new Error("unknown queue fixture group");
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
const running = new Set<string>();
setTimeout(() => { for (const l of out) console.log(l); console.log(`FAIL ${[...running].join("; ")}: did not finish within ${END_S} s`); process.exit(1); }, END_S * 1000).unref();
// LOKI_LEG runs only the legs whose name matches it (a regular expression), to work on one; unset, every leg runs.
const ONLY = new RegExp(process.env.LOKI_LEG ?? "");
// A SQLite error also prints its extended code and where it was thrown: "disk I/O error" alone does not say which file operation failed.
const why = (e: Error & { code?: string }): string => `${e.message}${e.code?.startsWith("SQLITE_") ? ` [${e.code}] ${e.stack?.split("\n").slice(1, 6).map((l) => l.trim()).join(" <- ")}` : ""}`;
let known = 0, selected = 0;
const reportLeg = (line: string) => { if (part) console.log(line); else out.push(line); };
const active = () => { if (part) console.log(`QUEUE_ACTIVE ${[...running].join("; ")}`); };
let failedLeg = false;
const leg = async (name: string, f: () => void | Promise<void>, group: Group = "base") => {
  known++;
  if (part ? part !== group : !ONLY.test(name)) return;
  selected++;
  running.add(name); active();
  try { await f(); reportLeg(`PASS ${name}`); }
  catch (e) { failedLeg = true; reportLeg(`FAIL ${name}: ${why(e as Error)}`); }
  finally { running.delete(name); active(); }
};
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const captured: string[] = [];
process.stderr.write = ((s: string | Uint8Array) => { captured.push(String(s)); return true; }) as typeof process.stderr.write;

const GUARD_STDERR = (pid: number, dir: string) => `\x1b[0;31mError: another loki run (pid ${pid}) is active in this checkout (${dir}).\x1b[0m\n\x1b[1;33mRunning several issues at once from ONE checkout + shared .loki/ collides on worktrees and branches.\x1b[0m\n\x1b[1;33mGive each issue its own worktree AND state dir, e.g.:\x1b[0m\n\x1b[1;33m  git worktree add ../repo-issue-N -b loki/issue-N && (cd ../repo-issue-N && LOKI_DIR="$PWD/.loki" loki start owner/repo#N --pr --detach)\x1b[0m\n\x1b[1;33mSee 'skills/github-integration.md' (Multiple issues at once). Override with LOKI_ALLOW_SHARED_CHECKOUT=1.\x1b[0m\n`;
let n = 0;
// The migrations run once per driver; store() and mk() each get their own copy of that empty migrated file, so no leg sees another's rows. On Postgres
// each leg's database is made and migrated as before. A leg about migrating opens its own path.
let template = "";
const migrated = (path: string): string => {
  if (process.env.LOKI_TEST_PG) return path;
  if (!template) { const made = join(T, "template.db"), d = openDb(join(T, "template-source.db")).sqlite; d.exec(`VACUUM INTO '${made}'`); d.close(); template = made; }
  copyFileSync(template, path);
  return path;
};
const store = () => { const dir = join(T, `s-${++n}`); mkdirSync(dir, { recursive: true }); return openDb(migrated(join(dir, "control.db"))).sqlite; };
// Async route probes need rollback across await, or one deliberately rejected
// audit write. The Postgres preload owns the isolated database and transaction.
function queueProbe(db: ReturnType<typeof store>, fault?: "goal.plan" | "goal.rehearsal" | "goal.observation" | "goal.observation_repair"): () => void {
  if (db instanceof PgDatabase) {
    const scoped = (globalThis as Record<string, unknown>).lokiTestQueueScope;
    if (typeof scoped !== "function") throw new Error("Missing scoped Postgres queue fixture");
    return scoped(db, fault);
  }
  if (!fault) {
    db.exec("savepoint queue_probe");
    return () => db.exec("rollback to queue_probe; release queue_probe");
  }
  db.exec(`create temp trigger interrupt_action before insert on main.actions
    when new.kind='${fault}'${fault === "goal.plan" ? " and new.result='ok'" : ""}
    begin select raise(abort,'interrupted action retention'); end`);
  return () => db.exec("drop trigger interrupt_action");
}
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

// A lost dispatched item is never cancelled blind: a plain cancel is refused, and the owner closes what was reviewed.
const ASSIGNED = JSON.stringify({ assignment_sha256: "d".repeat(64) });
const closeLost = async (db: unknown, id: string, now: Date) => {
  const { actorStore } = await import(join(CP, "server/actor.ts"));
  eq(Q.cancel(db, id, { now }).body.code, "reconciliation_required", "a lost dispatch is not cancelled blind");
  return actorStore.run({ kind: "owner", label: "owner" }, () => {
    const seen = Q.closeWithoutReplay(db, id, {}, { now }).body.close_without_replay;
    ok(seen, "it can be reviewed for closing");
    eq(Q.closeWithoutReplay(db, id, { ...seen, reason: "the worker is gone" }, { now }).status, 200, "held assignments remain closable");
    return (db as { query: (s: string) => { get: (i: string) => { state: string } } }).query("select state from queue_items where id = ?").get(id).state;
  });
};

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

await leg("A retained goal claim or drive fences its assignment through expiry and generic hand-backs", async () => {
  const { recordAction } = await import(join(CP, "server/audit.ts"));
  const db = store(), org = "acme";
  ten.createOrg(dbOf(db), { id: org });
  ten.addProjectRepos(dbOf(db), { orgId: org, repos: ["acme/api"] });
  const take = (owner: string, seconds: number) =>
    Q.lease(db, { owner, lease_seconds: 5 }, { org, now: at(seconds), limits: LIM }).body;
  let issue = 80;
  const enqueue = () => add(db, "acme/api#" + ++issue).body.item.id;
  const mark = (target: string, kind: string, tenant = org) =>
    recordAction(db, { ts: at(2).toISOString(), org: tenant, target, kind, actor: "service:first@" + tenant, result: "bound", detail: ASSIGNED });
  const read = (id: string) => db.query("select state, held_cause, lease_epoch, lease_owner, lease_token_sha256, lease_expires_at from queue_items where id = ?").get(id);
  for (const ending of ["expire", "renew", "late", "release", "wait", "hold", "fail", "legacy", "cancel", "complete"]) {
    const id = enqueue(), first = take("first", 1);
    eq(first.item.id, id, ending);
    const token = { lease_token: first.lease_token, lease_epoch: first.lease_epoch };
    mark(id, ["expire", "wait", "fail", "late", "complete"].includes(ending) ? "goal.worker_claim" : "goal.drive");
    const live = { now: at(3) }, expired = { now: at(6) };
    if (ending === "complete") {
      const done = { ...token, operation_id: "goal-completion-001", result: { run_id: "local" } };
      eq(Q.finish(db, id, "complete", done, live).body.code, "goal_output_unconfirmed",
        "a lease and a claim marker alone cannot supply the approved program output");
      eq(Q.finish(db, id, "complete", done, expired).status, 409, "a missing terminal commitment cannot be replayed");
    }
    if (ending === "cancel") {
      eq(Q.cancel(db, id, live).body.held, true, "cancellation still stops a live assignment");
      eq(Q.heartbeat(db, id, token, live).status, 409, "the cancelled worker cannot renew");
      eq(await closeLost(db, id, live.now), "cancelled", "and the fenced assignment closes after review");
      continue;
    }
    if (ending === "expire") eq(Q.standStill(db, at(6)), 0, "a Hub restart cannot extend a claimed assignment");
    if (ending === "renew") eq(Q.heartbeat(db, id, token, expired).status, 409, "no renewal after expiry");
    if (ending === "late") eq(Q.finish(db, id, "complete", token, expired).status, 409, "no stale completion");
    if (ending === "release" || ending === "wait")
      eq(Q.release(db, id, { ...token, provider_wait: ending === "wait" }, live).body.held, true, ending);
    if (ending === "hold") Q.hold(db, id, { ...token, cause: "login_expired", reason: "worker stopped" }, live);
    if (ending === "fail") Q.finish(db, id, "fail", token, live);
    if (ending === "legacy") db.query("update queue_items set state='queued', lease_token_sha256=null, lease_expires_at=null where id=?").run(id);
    const next = enqueue();
    mark(next, "goal.drive", "other");
    const picked = take("other", 7);
    eq(picked.item?.id, next, "unrelated work stays available despite an action from a different tenant");
    eq(Q.finish(db, next, "complete", picked, { now: at(8) }).status, 200, "ordinary completion");
    if (ending === "legacy") db.query("update queue_items set held_reason='older hold', held_cause='access_refused' where id=?").run(id);
    const row = read(id);
    eq([row.state, row.held_cause, row.lease_epoch, row.lease_owner, row.lease_token_sha256, row.lease_expires_at],
      ["queued", ending === "legacy" ? "access_refused" : "unknown_act", first.lease_epoch, "first", null, null], ending);
    eq(Q.unhold(db, id).body.code, "reconciliation_required", "a generic unhold cannot clear the original assignment");
    eq(take("third", 9).item, null, "no repeat dispatch");
    // a row from before the fence existed is fenced by the first cancel
    if (ending === "legacy") eq(Q.cancel(db, id, { now: at(10) }).body.held, true, "the first cancel only fences it");
    // a claim alone proves nothing was driven, so those still cancel; a driven one is closed after review
    if (["renew", "release", "hold", "legacy"].includes(ending)) eq(await closeLost(db, id, at(10)), "cancelled", ending);
    else eq(Q.cancel(db, id, { now: at(10) }).body.item.state, "cancelled", "held assignments remain cancellable");
  }
});

await leg("A project transfer fences the original goal, holds other open work in its own tenant, and audit retention keeps its open claim", async () => {
  const { recordAction } = await import(join(CP, "server/audit.ts"));
  const { applyRetention, setRetention } = await import(join(CP, "db/prune.ts"));
  const db = store(), tx = dbOf(db), repo = "acme/api";
  const project = (org: string, id: string, repos: string[]) =>
    ({ id: org, name: org, projects: [{ id, name: id, repos }] });
  const original = project("acme", "original", [repo]);
  ten.saveWorkspaceOrgs(tx, [original, project("beta", "second", [])]);
  const take = (org: string) => Q.lease(db, { owner: "first" }, { now: at(1), limits: LIM, org }).body;
  const row = (id: string) => db.query("select org_id, state, held_cause, lease_token_sha256 from queue_items where id=?").get(id);
  const mark = (target: string, kind: string, org = "acme") => recordAction(db, {
    ts: at(2).toISOString(), org, target, kind, actor: "service:worker@" + org, result: "ok", detail: JSON.stringify({ project: "original", assignment_sha256: "d".repeat(64) }),
  });
  const first = add(db, repo + "#1").body.item.id, claim = take("acme");
  mark(first, "goal.worker_claim");
  mark(first, "goal.drive");
  mark(first, "goal.start");
  mark(first, "goal.drive", "beta");
  const second = add(db, repo + "#2").body.item.id;
  eq(take("acme").item.id, second, "independent lease");
  mark(second, "goal.drive");
  const ordinary = add(db, repo + "#3").body.item.id;
  ten.saveWorkspaceOrgs(tx, [original]);
  eq(row(first).state, "leased", "the same project does not disrupt a live assignment");
  for (const org of ["acme", "beta"]) eq(setRetention(db, org, { audit: 1 }, "owner", at(2)), null, "audit policy");
  const prune = () => applyRetention(db, at(2 * 86400));
  const guards = () => db.query("select kind from actions where kind like 'goal.%' and target = ? order by id").all(first).map((r: { kind: string }) => r.kind);
  prune();
  eq(guards(), ["goal.worker_claim", "goal.drive"], "an open item protects only its two scoped dispatch records");
  ten.saveWorkspaceOrgs(tx, [project("acme", "moved", [repo])]);
  const held = { org_id: "acme", state: "queued", held_cause: "unknown_act", lease_token_sha256: null };
  eq(row(first), held, "even an in-tenant project replacement invalidates the original lease");
  eq(Q.heartbeat(db, first, claim, { now: at(3) }).status, 409, "the worker cannot renew after transfer");
  ten.saveWorkspaceOrgs(tx, [project("acme", "moved", []), project("beta", "second", [repo])]);
  eq(row(second), held, "a drive alone prevents transferring the item to a different tenant");
  eq(row(first), held, "a held goal stays in its original tenant");
  eq(row(ordinary), { org_id: "acme", state: "queued", held_cause: "access_refused", lease_token_sha256: null }, "open work never changes tenant");
  eq(take("beta").item, null, "no work crosses tenants");
  ten.saveWorkspaceOrgs(tx, [original, project("beta", "second", [])]);
  prune();
  eq(guards(), ["goal.worker_claim", "goal.drive"], "a queued reconciliation still needs its dispatch records");
  eq(Q.unhold(db, first).body.code, "reconciliation_required", "restoring ownership never restores permission");
  eq(take("acme").item, null, "neither assignment can be leased again");
  eq(await closeLost(db, first, at(3)), "cancelled", "close the original goal");
  prune();
  eq(guards(), [], "the closed item's audit history ages out normally");
});

await leg("Audit retention keeps only live scope revisions and never frees a reserved rehearsal", async () => {
  const { recordAction, recordGoalOwnerAction } = await import(join(CP, "server/audit.ts"));
  const { actorStore } = await import(join(CP, "server/actor.ts"));
  const { createHash } = await import("node:crypto");
  const { applyRetention, setRetention } = await import(join(CP, "db/prune.ts"));
  const { holdTo } = await import(join(CP, "db/company.ts"));
  const db = store(), tx = dbOf(db), org = "acme", repo = "acme/api", userId = "operator", actor = "user:admin@acme";
  const home = ten.ensureOwnerTenant(tx, "host", at(0)).org;
  const project = (repos: string[]) => ten.saveWorkspaceOrgs(tx,
    [{ id: org, name: org, projects: [{ id: "original", name: org, repos }] }], at(0));
  project([repo]);
  ten.createUser(tx, { id: userId, at: at(0) });
  ten.setMembership(tx, { orgId: org, userId, role: "operator", at: at(0) });
  for (const tenant of [org, home]) eq(setRetention(db, tenant, { audit: 1 }, "owner", at(0)), null, "audit policy");
  const scope = (repos: string[], t: number, teams: string[] = []) => {
    holdTo(tx, { org, userId, repos, teams, by: actor, at: at(t) });
    return recordAction(db, { org, actor, target: userId, ts: at(t).toISOString(), kind: "member.scope", result: "ok" });
  };
  const changes = () => db.query("select id from actions where kind='repo.scope_changed' and target=? order by id").all(repo)
    .map((r: { id: number }) => r.id);
  const grants = () => db.query("select id from actions where kind='member.scope' and actor <> 'service:authority' order by id").all().map((r: { id: number }) => r.id);
  const withdrawals = () => db.query("select detail from actions where kind='member.scope' and actor='service:authority' and target=? order by id")
    .all(userId).map((r: { detail: string }) => r.detail.replace("consent withdrawn: ", ""));
  const prune = () => {
    // Workspace project edits use the clock of the service, not the test's clock.
    db.query("update actions set ts=? where kind='repo.scope_changed'").run(at(1).toISOString());
    applyRetention(db, at(2 * 86400));
  };
  const first = scope([repo], 2), original = changes();
  eq(original.length, 1, "one project revision");
  for (const tenant of [org, home]) recordAction(db, { org: tenant, actor, target: userId, ts: at(3).toISOString(),
    kind: "member.scope", result: tenant === org ? "refused" : "ok" });
  const operation = "a".repeat(64), pending = JSON.stringify({ binding: "b".repeat(64), review_sha256: "c".repeat(64) });
  db.query("insert into queue_operation_keys (digest,start_receipt) values (?,?)").run(operation, pending);
  recordAction(db, { org, actor: "owner", target: "closed", kind: "goal.rehearsal_reserved", result: operation, ts: at(3).toISOString() });
  const item = "q-00000000-0000-4000-8000-000000000001", program = "program-" + "1".repeat(16), ts = at(3).toISOString();
  db.query(`insert into queue_items (id,kind,repo,ref,request,dedupe_key,state,created_at,updated_at,lease_epoch,org_id)
    values (?,'goal',?,?,'{}',?,'leased',?,?,1,?)`).run(item, repo, item, item, ts, ts, org);
  const named = (kind: string, target: string, detail: string, result = "ok") => actorStore.run(
    { kind: "owner", label: "Local Owner" }, () => recordGoalOwnerAction(db, { org, ts, kind, target, result, detail }));
  const receipts = [named("goal.start", item, "{}"), named("goal.plan", program, JSON.stringify({ item })), named("goal.resume", item, "{}")];
  const links = () => db.query("select result from actions where kind='goal.owner_attribution' order by id")
    .all().map((r: { result: string }) => r.result);
  for (const mismatch of [{ org: home }, { ts: at(4).toISOString() }, { target: program }, { detail: "goal.resume" }])
    recordAction(db, { org, ts, actor: "Other", target: item, kind: "goal.owner_attribution",
      result: String(receipts[0]), detail: "goal.start", ...mismatch });
  const hash = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const correction = hash(["loki.local-correction/1", org, "closed", "assignment", "boundary", "miss"]);
  const arm = hash(["loki.local-correction-arm/1", correction]);
  const fence = db.query("insert into queue_operation_keys (digest,start_receipt) values (?,?) on conflict do nothing");
  const blocked = [[correction, "goal.correction_reserved", JSON.stringify({ review_sha256: operation, miss: "miss" })],
    [arm, "goal.correction_armed", JSON.stringify({ review_sha256: operation, repair: "repair", hold: "hold", action_sha256: arm })]] as const;
  for (const [key, kind, detail] of blocked) {
    eq(fence.run(key, detail).changes, 1, "one local correction reservation and arm");
    named(kind, "closed", detail, correction);
  }
  prune();
  eq(links(), receipts.map(String), "only the exact named start, plan and resume evidence follows an active goal");
  db.query("update queue_items set state='queued' where id=?").run(item);
  prune();
  eq(links(), receipts.map(String), "a goal awaiting reconciliation keeps its owner evidence");
  db.query("update queue_items set state='cancelled', finished_at=? where id=?").run(ts, item);
  prune();
  eq(links(), [], "the original named audit links expire on closure");
  eq(db.query("select count(*) n from actions where result=? and target='closed'").get(correction).n, 0,
    "the correction audit expires without creating another dispatch opportunity");
  for (const [key, , detail] of blocked) eq([fence.run(key, "repeated").changes,
    db.query("select start_receipt from queue_operation_keys where digest=?").get(key)?.start_receipt],
    [0, detail], "an unconfirmed correction still occupies its original keys with unchanged receipts");
  eq([grants(), changes()], [[first], original], "live pins survive before intake, refused and unrelated actions expire");
  eq(withdrawals(), ["held to less"], "the record that access was taken away outlives the audit age");
  eq(db.query("select count(*) n from actions where kind='goal.rehearsal_reserved'").get().n, 0, "closed audit ages out");
  eq(db.query("select start_receipt from queue_operation_keys where digest=?").get(operation)?.start_receipt, pending,
    "the operation stays reserved without a claim of completion");
  scope([], 4);
  project([]);
  project([repo]);
  const next = scope([repo], 5), latest = changes().at(-1);
  ok(next !== first && latest && latest !== original[0], "a restored grant has new revisions");
  prune();
  eq([grants(), changes()], [[next], [latest]], "only the new revisions survive a revoke and regrant");
  ten.createTeam(tx, { orgId: org, id: "ops", at: at(6) });
  ten.addTeamRepos(tx, { orgId: org, teamId: "ops", repos: [repo] });
  const team = scope([], 7, ["ops"]);
  prune();
  eq(grants(), [team], "the latest team scope also supplies a current grant");
  ten.removeMembership(tx, { orgId: org, userId, at: at(8) });
  prune();
  eq([grants(), changes()], [[], [latest]], "an orphaned scope cannot keep a removed member's grant");
  eq(withdrawals(), ["held to less", "held to less", "membership removed"], "every loss of access is still on record");
  ten.setMembership(tx, { orgId: org, userId, role: "operator", at: at(9) });
  scope([repo], 10);
  project([]);
  prune();
  eq([grants(), changes()], [[], []], "no mapped project remains to keep the pins");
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
// routes/queue.ts and, once split (scripts/dev/split-hub-routes.ts), its queue_*.ts modules
const queueSource = (): string => readdirSync(join(CP, "server/routes")).filter((f) => /^queue(_\w+)?\.ts$/.test(f)).map((f) => readFileSync(join(CP, "server/routes", f), "utf8")).join("\n");
await leg("Q14 review N2: the lease token hash is compared in constant time", () => {
  const src = queueSource();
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
  ok(!queueSource().includes("b.checkpoint !== r.last_checkpoint"), "one rule for progress");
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
    depth: 0, mark: null, // a Hub that has read no action yet takes the writer lock with one statement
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
// A start of picked issues lists the open pull requests with gh. Without a stand-in that is the real gh over the network, and a machine with no sign-in answers 502.
const ghNoPulls = async (argv: string[]) => argv[0] === "pr" && argv[1] === "list" ? { code: 0, stdout: "[]", stderr: "" } : { code: 1, stdout: "", stderr: "stub" };
const mk = (o: { queue?: boolean; tenancy?: boolean; token?: string; loopbackOnly?: boolean } = {}) => { const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true }); return createApp({ dbPath: migrated(join(dir, "control.db")), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, ghImpl: ghNoPulls as never, ...o }); };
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
// A leg that removes the newest audit row to stage a fault writes one after it: a Postgres writer that finds the newest row gone takes the
// store for one that went back (db/pg.ts), and stops all work.
const pastRemoved = (db: { query: (sql: string) => { run: (...a: unknown[]) => unknown } }) =>
  db.query("insert into actions(ts,actor,kind,target,result) values (?,'fixture','fixture.removed','fixture','ok')").run(new Date().toISOString());
const git = (cwd: string, ...a: string[]) => { const p = Bun.spawnSync(["git", ...a], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }); if (p.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${p.stderr}`); };
const checkout = (name: string, origin = "https://github.com/acme/api.git") => { const d = join(T, name); mkdirSync(d, { recursive: true }); git(d, "init", "-q"); git(d, "remote", "add", "origin", origin); return d; };
async function withCheckoutReplacement(path: string, name: string, exercise: () => Promise<void>, metadataOnly = false, origin?: string) {
  const donor = checkout(name, origin), original = join(T, name + "-original"), target = metadataOnly ? join(path, ".git") : path;
  const replacement = metadataOnly ? join(donor, ".git") : donor;
  renameSync(target, original);
  try {
    renameSync(replacement, target);
    try { await exercise(); } finally { renameSync(target, replacement); }
  } finally { renameSync(original, target); }
}
await leg("Local goal claim binds one accepted operator brief to its worker, grant revision, checkout and original lease", async () => {
  const { programKey } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  const { actorStore } = await import(join(CP, "server/actor.ts"));
  const before = process.env.LOKI_HUB_GOALS;
  const dir = join(T, "goal-hub");
  mkdirSync(dir, { recursive: true });
  const opts = { queue: true, tenancy: true, token: "own", repoDir: realpathSync(checkout("local-goal")),
    answerDir: join(dir, "answers"), dbPath: join(dir, "control.db") };
  const a = createApp({ ...opts, loopbackOnly: false }), db = a.db.$client;
  let local = createApp({ ...opts, loopbackOnly: true });
  const org = "acme", repo = "acme/api", project = "orders", requester = "ada", provider = "claude";
  const goal = "Restore the pending order after a failed dispatch.", invocation = "b24e4666-6cbc-44cb-b351-43031e9f8d84";
  try {
    const placement = { queue: true, sqlite: db, act: a.app, app: a.app };
    eq([Q.hubQueues(placement, true, {}), Q.hubQueues(placement, true, { LOKI_HUB_WORK: "queue" })], [false, true], "explicit queue placement for a local folder");
    ten.createOrg(a.db, { id: org });
    ten.addProjectRepos(a.db, { orgId: org, projectId: project, repos: [repo, "acme/other"] });
    for (const [userId, role] of [[requester, "operator"], ["bea", "admin"]]) {
      ten.createUser(a.db, { id: userId });
      ten.setMembership(a.db, { orgId: org, userId, role });
    }
    const person = ten.createToken(a.db, { orgId: org, name: requester, userId: requester }).token;
    const admin = ten.createToken(a.db, { orgId: org, name: "bea", userId: "bea" }).token;
    const worker = ten.createToken(a.db, { orgId: org, name: "first", role: "worker" });
    const peer = ten.createToken(a.db, { orgId: org, name: "other", role: "worker" });
    const scope = async (...repos: string[]) => eq((await call(a, "PUT", `/v1/org/members/${requester}/scope`,
      { tok: admin, body: { repos, teams: [] } })).status, 200, "admin scopes the operator");
    await scope(repo, "acme/other");
    const agreement = { goal_sha256: programKey(goal), owner: requester, request_ref: "req-" + invocation,
      metric: "order_errors", baseline: 1, direction: "decrease", target: 0, window_seconds: 60 };
    const intake = { target: goal, repo, provider, request_id: invocation, program: true, local_goal: { project, agreement } };
    const start = (change = {}, tok = person) => call(a, "POST", "/v1/start", { tok, body: { ...intake, ...change } });
    delete process.env.LOKI_HUB_GOALS;
    eq((await start()).status, 403, "feature disabled");
    process.env.LOKI_HUB_GOALS = "1";
    eq((await start({}, "own")).status, 403, "machine owner cannot impersonate the operator");
    const options = await call(a, "GET", "/v1/goal-options", { tok: person });
    const destinations = options.body.destinations as { repo: string; project: string; checkout_ready: boolean }[];
    eq([options.status, destinations.map(d => [d.repo, d.project, d.checkout_ready])],
      [200, [[repo, project, true], ["acme/other", project, false]]], "operator scope and serving checkout readiness are separate");
    const receipt = () => call(a, "GET", "/v1/start-receipts/" + invocation, { tok: person });
    const intakeRows = () => [db.query("select count(*) n from queue_items").get(),
      db.query("select count(*) n from queue_operation_keys").get()];
    const initialRows = intakeRows();
    const unavailable = await start({ repo: "acme/other" });
    eq([unavailable.status, unavailable.body.code, (await receipt()).status, intakeRows()],
      [409, "goal_checkout_unavailable", 404, initialRows], "no item or reservation for an authorized but unavailable checkout");
    const noCheckout = (body: unknown) => ok(!/checkout(_identity|_binding)?_sha256/.test(JSON.stringify(body)) &&
      !JSON.stringify(body).includes(opts.repoDir), "checkout paths and pins stay private");
    noCheckout([options.body, unavailable.body]);
    await scope(repo);
    for (const change of [{ program: false }, { request_id: undefined }, { provider: undefined }, { tries: 2 },
      { local_goal: { project, agreement: { ...agreement, owner: "bea" } } }])
      eq((await start(change)).status, 400, "opt-in shape and identity are required");
    const poll = (hub: typeof a, body: unknown, tok = worker.token) => call(hub, "POST", "/v1/queue/lease", { tok, body });
    const { createHash } = await import("node:crypto");
    const operation = (item: string, phase: "lease" | "finish") =>
      createHash("sha256").update(JSON.stringify(["loki.local-goal/1", phase, repo, item])).digest("hex");
    const take = (item: string) => ({ owner: "local-goal-worker", repo, kinds: ["goal"], goal: { item }, lease_seconds: 120,
      operation_id: operation(item, "lease") });
    const additional = async (suffix: string) => {
      const target = goal + " Case " + suffix, request_id = invocation.slice(0, -1) + suffix;
      const r = await start({ target, request_id, local_goal: { project, agreement: { ...agreement,
        request_ref: "req-" + request_id, goal_sha256: programKey(target) } } });
      eq(r.status, 200, "additional scoped brief");
      return r.body.item_id as string;
    };
    const stale = await additional("1");
    await scope("acme/other");
    await scope(repo);
    eq((await poll(local, take(stale))).body.code, "goal_stale", "a replacement grant cannot authorize even the first lease");
    eq((await call(a, "POST", `/v1/queue/items/${stale}/cancel`, { tok: person, body: {} })).status,
      200, "the original scoped operator can cancel a stale unclaimed goal remotely");
    const abandoned = await additional("2"), first = await poll(local, take(abandoned));
    eq(first.status, 200, "an unclaimed goal can take its original lease");
    const returned = await call(local, "POST", `/v1/queue/items/${abandoned}/release`, { tok: worker.token,
      body: { lease_epoch: first.body.lease_epoch, lease_token: first.body.lease_token } });
    eq(returned.body.held, true, "interrupted preclaim goes to review");
    eq(Q.unhold(db, abandoned).body.code, "reconciliation_required", "no generic restart");
    eq((await poll(local, take(abandoned))).body.code, "lease_ack_lost", "no new worker lease after interruption");
    eq(Q.cancel(db, abandoned).status, 200, "the held original remains cancellable");
    const request = await start();
    eq([request.status, request.body.queued], [200, true], "scoped operator goal queued");
    const item = request.body.item_id as string;
    ok(Q.acceptedStartFor(db, org, requester, invocation, item), "prior successful operator receipt");
    const accepted = await receipt();
    eq([accepted.status, accepted.body.state, accepted.body.item_id], [200, "accepted", item], "original queued receipt");
    noCheckout([request.body, accepted.body]);
    eq((await start()).status, 409, "replayed operator request stays reserved");
    const specific = take(item);
    const statusIds = { repo, lease_operation_id: specific.operation_id, finish_operation_id: operation(item, "finish") };
    const statusRead = (change = {}, hub = local) => call(hub, "POST", `/v1/queue/items/${item}/goal/status`,
      { tok: worker.token, body: { ...statusIds, ...change } });
    const inspectStatus = async (phase: "ready" | "leased") => {
      const snapshot = () => [
        db.query("select state, lease_epoch, lease_expires_at, updated_at from queue_items where id=?").get(item),
        db.query("select count(*) n from actions where target=? or kind='queue.lease_receipt'").get(item),
      ];
      const beforeRead = snapshot();
      const r = await statusRead(), body = r.body;
      if (phase === "ready" || r.status === 200) {
        eq([r.status, body.item_id, body.repo, body.lease_operation_id, body.finish_operation_id],
          [200, item, repo, statusIds.lease_operation_id, statusIds.finish_operation_id], "readback names the exact worker operations");
        if (phase === "ready") eq([body.state, body.lease_epoch, body.assignment_sha256], ["ready", 0, undefined], "never leased");
        else ok(body.state === "active" && body.lease_epoch === 1 &&
          typeof body.continuation === "string" && /^[0-9a-f]{64}$/.test(body.continuation),
          "the original worker can rejoin an active lease without taking a new epoch");
      } else eq(r.status, 409, "active lease withheld");
      ok(!("output" in body || "result_sha256" in body || "lease_token" in body || "request" in body) &&
        !JSON.stringify(body).includes(goal), "status never discloses the brief, lease or unproved output");
      for (const change of [{ lease_operation_id: operation(abandoned, "lease") },
        { finish_operation_id: operation(abandoned, "finish") }, { repo: "acme/other" }]) {
        const wrong = await statusRead(change);
        ok([400,403,404,409].includes(wrong.status) && !("assignment_sha256" in wrong.body || "output" in wrong.body ||
          "result_sha256" in wrong.body || "lease_token" in wrong.body), "mismatched operation or repo cannot read proof");
      }
      eq(snapshot(), beforeRead, "status reads never lease, renew or create receipts");
    };
    await inspectStatus("ready");
    ok([403,404,409].includes((await statusRead({}, a)).status), "no remote worker status");
    eq((await poll(local, { owner: "first", repo })).body.item, null, "generic worker cannot take the reserved goal");
    eq((await poll(a, specific)).status, 403, "remote listener cannot offer a local worker");
    eq((await poll(local, specific, "own")).status, 403, "a worker credential is mandatory");
    git(opts.repoDir, "remote", "set-url", "origin", "https://github.com/acme/other.git");
    eq((await poll(local, specific)).status, 403, "wrong Hub checkout cannot consume the first lease");
    git(opts.repoDir, "remote", "set-url", "origin", "https://github.com/acme/api.git");
    const raw = db.query("select request from queue_items where id=?").get(item).request;
    const replace = db.query("update queue_items set request=? where id=?");
    const physical = Q.goalCheckoutPin(opts.repoDir, repo);
    const binding = createHash("sha256").update(JSON.stringify(["loki.goal.intake-checkout/1", org, repo, invocation,
      physical?.checkout_sha256, physical?.checkout_identity_sha256])).digest("hex");
    const queued = JSON.parse(raw);
    ok(physical && queued.local_goal.checkout_binding_sha256 === binding, "private intake pin binds this operation to the exact checkout");
    const beforeLease = () => [db.query("select state,lease_epoch,updated_at from queue_items where id=?").get(item), intakeRows(),
      db.query("select count(*) n from actions where kind='queue.lease_receipt'").get()];
    const admitted = beforeLease();
    const changedBindings = [undefined, "f".repeat(64)].map(checkout_binding_sha256 =>
      JSON.stringify({ ...queued, local_goal: { ...queued.local_goal, checkout_binding_sha256 } }));
    // Recreate the earlier single-goal request with its own valid dedupe key.
    // A stale key alone would stop the request before checkout verification.
    const { heldTo } = await import(join(CP, "db/company.ts"));
    const grant = db.query("select id,actor,ts from actions where org_id=? and target=? and kind='member.scope' and result='ok' order by id desc limit 1").get(org, requester);
    const membership = db.query("select role,created_at from memberships where org_id=? and user_id=?").get(org, requester);
    const limits = db.query("select scope,subject,set_by,set_at from member_scopes where org_id=? and user_id=? order by scope,subject").all(org, requester);
    const intakeKey = (text: string) => "local-goal:" + createHash("sha256").update(JSON.stringify(
      [org, "github.com", repo, text, grant, heldTo(a.db, org, requester), membership, limits])).digest("hex");
    const swapRequest = db.query("update queue_items set request=?,dedupe_key=? where id=?");
    ok(db.query("select dedupe_key from queue_items where id=?").get(item).dedupe_key === intakeKey(raw), "reconstruct original intake authority");
    for (const changed of changedBindings) {
      swapRequest.run(changed, intakeKey(changed), item);
      try {
        const denied = await poll(local, specific);
        eq([denied.status, denied.body.code, beforeLease()], [409, "goal_stale", admitted],
          "missing or altered checkout authority cannot qualify for a first lease");
      } finally { swapRequest.run(raw, intakeKey(raw), item); }
    }
    for (const part of ["root", "git"]) {
      await withCheckoutReplacement(opts.repoDir, "goal-before-lease-" + part, async () => {
        const read = await statusRead(), denied = await poll(local, specific);
        ok((read.status === 200 && read.body.state === "reconcile") || [403,404,409].includes(read.status),
          "a same-origin replacement cannot advertise readiness");
        eq([denied.status, denied.body.code, denied.body.lease_token, beforeLease()],
          [409, "goal_stale", undefined, admitted], "same-origin replacement cannot take the first lease or consume its operation");
        eq((await receipt()).body, accepted.body, "historical acceptance remains readable during checkout loss");
        noCheckout([read.body, denied.body]);
      }, part === "git");
      await inspectStatus("ready");
    }
    const leased = await poll(local, specific);
    const picked = leased.body.item as { id: string; kind: string; lease_owner: string };
    eq([leased.status, picked?.id, picked?.kind, picked?.lease_owner, leased.body.lease_epoch], [200, item, "goal", "first", 1], "one exact lease with authenticated name");
    await inspectStatus("leased");
    const legacy = changedBindings[0]!;
    const issued = db.query("select target from actions where kind='queue.lease_receipt' and json_extract(detail,'$.item_id')=?")
      .get(item) as { target: string };
    const leaseKey = createHash("sha256").update(JSON.stringify(["loki.goal.lease.checkout/1", issued.target])).digest("hex");
    const saved = db.query("select start_receipt from queue_operation_keys where digest=?").get(leaseKey) as { start_receipt: string };
    const updateLease = db.query("update queue_operation_keys set start_receipt=? where digest=?");
    const { request_sha256, ...oldReceipt } = JSON.parse(saved.start_receipt);
    eq(request_sha256, createHash("sha256").update(raw).digest("hex"), "new leases pin the original intake bytes");
    swapRequest.run(legacy, intakeKey(legacy), item);
    try {
      eq((await statusRead()).body.state, "reconcile", "a new lease cannot be downgraded by dropping the request binding");
      updateLease.run(JSON.stringify(oldReceipt), leaseKey);
      const prior = await statusRead();
      eq([prior.status, prior.body.state, prior.body.phase, prior.body.lease_epoch], [200, "active", "leased", 1],
        "an already issued legacy lease retains its original physical checkout proof");
      noCheckout(prior.body);
    } finally {
      updateLease.run(saved.start_receipt, leaseKey);
      swapRequest.run(raw, intakeKey(raw), item);
    }
    eq((await receipt()).body, accepted.body, "leasing preserves the original operator receipt");
    const publicItem = await call(a, "GET", "/v1/queue/items/" + item, { tok: person });
    eq(publicItem.status, 200, "operator can read the leased item");
    noCheckout([leased.body, publicItem.body]);
    ok(!JSON.stringify([leased.body, publicItem.body, accepted.body]).includes(binding), "no private checkout binding in worker or operator replies");
    eq((await poll(local, specific)).body.code, "lease_ack_lost", "no second lease after a lost reply");
    const spec = { org, repo, project, item, requester, invocation, goal, provider, model: null, checkout: opts.repoDir,
      workerCredential: worker.token, leaseToken: leased.body.lease_token as string, lease_epoch: 1, agreement };
    const bind = (change: Record<string, unknown> = {}) => Q.bindLocalGoalClaim(db, { ...spec, ...change });
    const twin = realpathSync(checkout("same-origin"));
    const asTwin = async (claimed: boolean) => {
      const snapshot = () => [
        db.query("select * from queue_items where id=?").get(item),
        db.query("select id,kind,detail from actions where target=? order by id").all(item),
      ];
      const before = snapshot();
      const alternate = createApp({ ...opts, repoDir: twin, loopbackOnly: true });
      try {
        eq(snapshot(), before, "starting a Hub on another checkout changes nothing of the lease");
        const base = { lease_token: spec.leaseToken, lease_epoch: 1 };
        for (const transition of ["heartbeat", "complete", "fail", "hold", "release", "goal"]) {
          const reply = await call(alternate, "POST", `/v1/queue/items/${item}/${transition}`, {
            tok: worker.token, body: transition === "heartbeat" ? { ...base, stage: "local goal claim" } : base,
          });
          eq(reply.status, transition === "goal" ? 409 : 403, `different same-origin checkout denied ${transition} ${claimed ? "after claim" : "before claim"}`);
          if (transition === "complete") eq(snapshot(), before, "a refused completion from another checkout changes nothing");
        }
        const state = await statusRead({}, alternate);
        eq([state.body.state, state.body.output], ["reconcile", undefined], "another checkout cannot reopen the lease");
        eq(snapshot(), before, "another checkout cannot renew, claim or change the original lease");
      } finally { alternate.close(); }
    };
    await asTwin(false);
    for (const transition of ["heartbeat", "complete", "fail", "hold", "release"]) {
      const path = `/v1/queue/items/${item}/${transition}`;
      const params = { tok: worker.token, body: { lease_token: spec.leaseToken, lease_epoch: 1 } };
      eq((await call(a, "POST", path, params)).status, 403, "remote worker cannot " + transition);
      delete process.env.LOKI_HUB_GOALS;
      eq((await call(local, "POST", path, params)).status, 403, "disabled worker cannot " + transition);
      process.env.LOKI_HUB_GOALS = "1";
    }
    const beat = async (stage: string, epoch: number | null = 1) => (await call(local, "POST", `/v1/queue/items/${item}/heartbeat`,
      { tok: worker.token, body: { lease_token: spec.leaseToken, lease_epoch: epoch, stage } })).status;
    eq(bind(), null, "lease alone is insufficient");
    const leaseAudit = db.query("select detail from actions where kind='queue.lease_receipt' and json_extract(detail,'$.item_id')=?").get(item);
    eq(leaseAudit, { detail: JSON.stringify({ item_id: item, lease_epoch: 1 }) }, "audit omits the private checkout pin");
    const expiry = () => db.query("select lease_expires_at from queue_items where id=?").get(item);
    const replacement = async () => {
      const before = expiry();
      eq(await beat("local goal claim"), 403, "replacement at the same path cannot act with the original lease");
      eq(bind(), null, "replacement at the same path cannot bind the original lease");
      eq(expiry(), before, "the original lease was not renewed");
    };
    await withCheckoutReplacement(spec.checkout, "goal-replacement-before-claim", replacement);
    await withCheckoutReplacement(spec.checkout, "goal-replacement-git-dir", replacement, true);
    git(spec.checkout, "-c", "user.name=Goal Fixture", "-c", "user.email=goal@example.invalid", "-c", "commit.gpgSign=false",
      "commit", "-q", "--allow-empty", "-m", "advance source without replacing checkout");
    eq(await beat("reading"), 200, "ordinary progress");
    eq(await beat("local goal claim", null), 409, "claim heartbeat requires explicit epoch");
    eq(bind(), null, "unrelated progress is insufficient");
    eq(await beat("local goal claim"), 200, "named heartbeat");
    const wrong = realpathSync(checkout("different-origin", "https://github.com/acme/other.git"));
    const unrelated = "cf23e15d-fd77-4d9e-b6ba-c1fce79c4b2d";
    for (const change of [{ checkout: wrong }, { workerCredential: peer.token }, { leaseToken: "unrelated" }, { lease_epoch: 2 },
      { project: "other" }, { model: "haiku" }, { provider: "codex" }, { agreement: { ...spec.agreement, owner: "bea" } },
      { invocation: unrelated, agreement: { ...spec.agreement, request_ref: "req-" + unrelated } },
      { goal: "Other task", agreement: { ...spec.agreement, goal_sha256: programKey("Other task") } }])
      eq(bind(change), null, "a different offer cannot claim this receipt");
    for (const changed of [...changedBindings, JSON.stringify({ ...queued, tries: 2 })]) {
      replace.run(changed, item);
      try { eq(bind(), null, "an altered checkout binding or multi-try work cannot claim an issued lease"); }
      finally { replace.run(raw, item); }
    }
    const postOffer = (tok = worker.token, change = {}, hub = local) =>
      call(hub, "POST", `/v1/queue/items/${item}/goal`, { tok, body: { lease_token: spec.leaseToken, lease_epoch: 1, ...change } });
    const inbox = (tok = "own", hub = local) => call(hub, "GET", "/v1/programs/assignments", { tok });
    const privateReply = (reply: unknown, owner = false) => {
      const value = JSON.stringify(reply);
      ok([worker.token, peer.token, spec.leaseToken, person, admin, spec.checkout, ...(owner ? [] : [goal, agreement.metric])]
        .every(secret => !value.includes(secret)), "no credentials, checkout or unauthorized brief in the reply");
    };
    const deny = (reply: Awaited<ReturnType<typeof call>>) => {
      ok([401,403,404,409].includes(reply.status), "request must be denied");
      privateReply(reply);
    };
    deny(await postOffer(peer.token));
    deny(await postOffer("own"));
    deny(await postOffer(worker.token, { lease_epoch: 2 }));
    deny(await postOffer(worker.token, { lease_token: "unrelated" }));
    deny(await postOffer(worker.token, { checkout: spec.checkout }));
    deny(await postOffer(worker.token, {}, a));
    eq((await inbox()).body.offers, [], "no unconfirmed slots visible");
    const firstOffer = await postOffer();
    privateReply(firstOffer);
    const assignment = bind();
    ok(assignment && Q.liveGoalAssignment(db, assignment) && Q.localGoalOfferMatches(db, assignment, spec), "exact live local offer");
    const pin = Q.liveGoalAssignment(db, assignment).assignment_sha256;
    eq([firstOffer.status, firstOffer.body.item_id, firstOffer.body.lease_epoch, firstOffer.body.assignment_sha256, firstOffer.body.state],
      [200, item, 1, pin, "waiting"], "the original worker advertises the pending goal");
    eq((await postOffer()).body, firstOffer.body, "a duplicate worker offer reopens the same slot");
    const progress = await call(a, "GET", `/v1/queue/items/${item}`, { tok: person });
    privateReply(progress, true);
    eq([progress.status, (progress.body.goal_assignment_progress as { phase: string })?.phase], [200, "claimed"],
      "the remote operator can still read progress for this assignment");
    for (const token of [person, admin, worker.token, peer.token]) deny(await inbox(token));
    deny(await inbox(person, a));
    const lookup = (query = "item=" + item, tok = "own") =>
      call(local, "GET", "/v1/programs/assignments?" + query, { tok });
    for (const tok of [person, admin, worker.token]) deny(await lookup(undefined, tok));
    for (const query of ["item=", "item=not-an-item", "item=" + item + "&item=" + item, "item=" + item + "&repo=acme/api", "other=" + item]) {
      const bad = await lookup(query);
      eq([bad.status, bad.body.code, bad.body.offers], [400, "bad_assignment_query", undefined], "invalid filters never open the full inbox");
    }
    const unavailableLookup = async (id: string) => {
      const r = await lookup("item=" + id);
      privateReply(r);
      eq([r.status, r.body.lookup_item, r.body.offers, r.body.recovery, r.body.recent_decisions,
        r.body.recovery_more, r.body.recent_more], [200, id, [], [], [], false, false], "lookup reveals no unrelated or unconfirmed assignment");
    };
    await unavailableLookup(abandoned);
    const visible = async () => {
      const opened = await inbox();
      privateReply(opened, true);
      const offers = opened.body.offers as Record<string, unknown>[];
      eq([opened.status, opened.body.enabled, offers.length], [200, true, 1], "one machine owner offer");
      const exact = await lookup();
      eq([exact.status, exact.body.lookup_item, exact.body.offers, exact.body.recovery, exact.body.recent_decisions],
        [200, item, offers, [], []], "only the live offer for this exact item takes precedence");
      const slot = offers[0], outcome = slot.agreement as Record<string, unknown>;
      eq([slot.item_id, slot.assignment_sha256, slot.worker, slot.operator, slot.request_ref, slot.goal, slot.action,
        outcome.id, outcome.observation], [item, pin, "first", requester, agreement.request_ref, goal, "accept",
        assignment.expectation_sha256, "pending"], "operator, worker, goal and exact agreement remain distinct");
    };
    await visible();
    const staleResume = (key: string) => call(local, "POST", `/v1/programs/assignments/${key}/start`,
      { tok: "own", body: { action: "resume", approved_revision: "0".repeat(64) } });
    deny(await staleResume(pin));
    deny(await staleResume("0".repeat(64)));
    local.close();
    local = createApp({ ...opts, loopbackOnly: true });
    await inspectStatus("leased");
    const disconnected = (await inbox()).body;
    eq(disconnected.offers, [], "a restart forgets the ephemeral rendezvous");
    const lost = (disconnected.recovery as Record<string, unknown>[]).find(r => r.item_id === item)!;
    eq((await lookup()).body.recovery, [lost], "exact lookup after restart returns the same disconnected claim");
    eq([lost.repo, lost.operator, lost.request_ref, lost.phase], [repo, requester, agreement.request_ref, "claimed"],
      "the durable owner inbox still accounts for the disconnected worker");
    ok(!("action" in lost || "goal" in lost || "lease_token" in lost || "program_id" in lost) &&
      !JSON.stringify(lost).includes(goal), "the historical claim grants no new start or program link");
    process.env.LOKI_HUB_GOALS = "0";
    const disabled = (await inbox()).body;
    await unavailableLookup(item);
    eq([disabled.enabled, disabled.offers], [false, []], "turning off the worker closes the live inbox");
    ok((disabled.recovery as Record<string, unknown>[]).some(r => r.item_id === item), "recovery remains visible when disabled");
    process.env.LOKI_HUB_GOALS = "1";
    deny(await staleResume(pin));
    deny(await postOffer(peer.token));
    eq((await postOffer()).body, firstOffer.body, "only the same worker can recover the original offer");
    ok(!((await inbox()).body.recovery as Record<string, unknown>[]).some(r => r.item_id === item), "a live offer is not a second recovery task");
    await inspectStatus("leased");
    await visible();
    eq(db.query("select count(*) n from actions where target=? and kind in ('goal.start','goal.drive','goal.resume')").get(item).n,
      0, "reading and reoffering never launches a program");
    const offer = () => Q.offerLocalItem(db, item, { lease_epoch: 1, lease_token: spec.leaseToken }, spec.checkout);
    eq(offer(), null, "a bearer in the body cannot substitute for the authenticated worker");
    eq(actorStore.run(ten.resolveToken(a.db, peer.token), offer), null, "different scoped worker");
    eq(actorStore.run(ten.resolveToken(a.db, worker.token), offer)?.assignment, assignment, "authenticated worker receives the exact assignment");
    eq(await beat("reading"), 200, "progress after binding");
    eq(await beat("local goal claim"), 200, "lost heartbeat reply");
    eq(bind(), assignment, "lost claim reply reopens the same binding");
    // A terminal state string alone cannot stand in for a committed goal.
    // Plant the inconsistent row only for this read and restore the real lease.
    const localDb = local.db.$client;
    const undo_goal_status_missing_proof = queueProbe(localDb);
    try {
      localDb.query("update queue_items set state='done', result='{}', finished_at=?, lease_token_sha256=null, lease_expires_at=null where id=?")
        .run(new Date().toISOString(), item);
      const unproved = await statusRead();
      eq([unproved.status, unproved.body.state, unproved.body.output, unproved.body.result_sha256],
        [200, "reconcile", undefined, undefined], "a terminal row with no signed output or finish receipt stays held");
    } finally {
      undo_goal_status_missing_proof();
    }
    eq(bind({ checkout: twin }), null, "cannot move the binding to a different checkout of the same repo");
    await asTwin(true);
    await withCheckoutReplacement(spec.checkout, "goal-replacement-after-claim", async () => {
      await replacement();
      eq(Q.localGoalOfferMatches(db, assignment, spec), false, "a cached owner offer rejects a replacement clone");
      const status = await statusRead();
      eq([status.body.state, status.body.output], ["reconcile", undefined], "same-path replacement cannot reopen a claim");
    });
    eq(Q.localGoalOfferMatches(db, assignment, { ...spec, checkout: twin }), false, "dispatch rechecks the checkout");
    git(spec.checkout, "remote", "set-url", "origin", "https://github.com/acme/other.git");
    eq(Q.localGoalOfferMatches(db, assignment, spec), false, "dispatch rechecks the origin");
    git(spec.checkout, "remote", "set-url", "origin", "https://github.com/acme/api.git");
    const claims = db.query("select detail from actions where org_id=? and target=? and kind='goal.worker_claim'").all(org, item);
    eq([claims.length, JSON.parse(claims[0].detail).scope], [1, "local_goal_worker"], "one local claim");
    ok([worker.token, spec.leaseToken, goal, spec.checkout].every(secret => !claims[0].detail.includes(secret)), "claim omits credentials, brief and local folder");
    await scope("acme/other");
    ok(!Q.liveGoalAssignment(db, assignment) && bind() === null, "revocation stops the offer");
    deny(await postOffer());
    eq((await inbox()).body.offers, [], "the owner cannot act on a revoked slot");
    await unavailableLookup(item);
    await scope(repo);
    await unavailableLookup(item);
    ok(!Q.liveGoalAssignment(db, assignment) && bind() === null, "restoring access never revives an earlier claim");
    deny(await postOffer());
    const unopened = await additional("3");
    const mapping = (id: string, name: string, repos: string[]) => ({ id, name: id, projects: [{ id: name, name, repos }] });
    const read = () => db.query("select org_id, held_cause from queue_items where id=?").get(unopened);
    ten.saveWorkspaceOrgs(a.db, [mapping(org, project, [repo, "acme/other"])]);
    eq(read(), { org_id: org, held_cause: null }, "unchanged mapping preserves first lease eligibility");
    ten.saveWorkspaceOrgs(a.db, [mapping(org, "replacement", [repo, "acme/other"])]);
    eq(read(), { org_id: org, held_cause: "unknown_act" }, "project replacement holds the goal before any claim");
    ten.saveWorkspaceOrgs(a.db, [mapping(org, "replacement", ["acme/other"]), mapping("beta", "orders", [repo])]);
    eq(read(), { org_id: org, held_cause: "unknown_act" }, "new tenant cannot inherit an earlier brief");
    const incoming = ten.createToken(a.db, { orgId: "beta", name: "incoming", role: "worker" });
    deny(await postOffer(incoming.token));
    deny(await inbox(incoming.token));
    const revoked = (await inbox()).body;
    eq(revoked.offers, [], "no worker offer survives transfer");
    const reference = (revoked.recovery as Record<string, unknown>[]).find(r => r.item_id === unopened)!;
    ok(reference.phase === "unknown" && !("operator" in reference || "request_ref" in reference || "action" in reference),
      "a disputed assignment exposes neither a former operator nor a dispatch action");
    eq(Q.cancel(db, unopened).status, 200, "original owner may cancel after project transfer");
  } finally {
    if (before === undefined) delete process.env.LOKI_HUB_GOALS;
    else process.env.LOKI_HUB_GOALS = before;
    local.close(); a.close();
  }
});
type DependencyRequest = import("../../../packages/control-plane/ui/src/api.ts").GoalDependencyRequest;
async function fixtureReader(dir: string, scope: {
  org: string; project: string; host: string; repo: string; requester: string; scope_action: number;
  reader: string; reader_scope_action: number; receiver: string; observer_sha256: string;
}) {
  const { createHash, generateKeyPairSync } = await import("node:crypto");
  const { receiverDigest } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  const { signDeployRecord } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const signing = generateKeyPairSync("ed25519");
  const public_key = Buffer.from(signing.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");
  const head = "c".repeat(40), base_ref = "refs/heads/main", installation_sha256 = hash("independent installation");
  const enrollment = JSON.stringify({ schema: "loki.receiver-enrollment/1", ...scope, head, base_ref, installation_sha256, public_key });
  const enrollment_sha256 = process.env.LOKI_HUB_RECEIVER_ATTESTATION_SHA256 = hash(enrollment);
  const receiver_sha256 = receiverDigest(scope.host, scope.receiver, base_ref, head);
  const pins = { enrollment_sha256, receiver_sha256, installation_sha256, reader_scope_action: scope.reader_scope_action };
  const file = (request?: DependencyRequest) => join(dir, request ? "joint-" + request.assignment_sha256 + ".json" : "peer.json");
  const proof = (expires: number, request?: DependencyRequest) => {
    const now = Date.now(), at = (offset: number) => new Date(now + offset).toISOString();
    const { schema: _, ...subject } = request ?? { schema: undefined, ...pins };
    const signed = signDeployRecord({ schema: "loki.receiver-attestation/1", phase: request ? "joint" : "peer",
      ...subject, observed_at: at(request ? 0 : -5000), expires_at: at(expires * 1000), passed: true }, signing.privateKey);
    if (!signed) throw new Error("Cannot sign the fixture reader report");
    const raw = JSON.stringify(signed);
    writeFileSync(file(request), raw, { mode: 0o600 });
    return raw;
  };
  const privateFields = [scope.receiver, scope.reader, head, public_key, dir];
  return { enrollment, proof, file, pins, privateFields, head, base_ref };
}
await leg("Local goal dependency requires a separate reader and keeps its enrollment private", async () => {
  const { createHash, generateKeyPairSync } = await import("node:crypto");
  const { programKey } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const org = "acme", project = "orders", host = "github.enterprise.test", repo = "acme/api", receiver = "acme/private-stockroom";
  const requester = "ada", reader = "separate-reader", setting = "LOKI_HUB_RECEIVER_ATTESTATION_SHA256";
  const env = process.env, saved = ["HOME", "GH_HOST", "LOKI_WORKSPACES", "LOKI_HUB_GOALS", "LOKI_HUB_GOAL_WRITERS",
    "LOKI_HUB_GOAL_RECEIVER", "LOKI_HUB_GOAL_OBSERVER", setting].map(k => [k, env[k]] as const);
  const home = join(realpathSync(T), "dependency-home"), dir = join(home, ".loki", "receiver-attestation");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const opts = { dbPath: join(home, "hub.db"), answerDir: join(home, "answers"), token: "own", queue: true,
    tenancy: true, repoDir: realpathSync(checkout("dependency-primary", "https://" + host + "/" + repo + ".git")) };
  const a = createApp({ ...opts, loopbackOnly: false }), hub = createApp({ ...opts, loopbackOnly: true }), db = a.db.$client;
  try {
    Object.assign(env, { HOME: home, GH_HOST: host, LOKI_WORKSPACES: "0", LOKI_HUB_GOALS: "1", LOKI_HUB_GOAL_WRITERS: "1" });
    delete env.LOKI_HUB_GOAL_RECEIVER;
    git(opts.repoDir, "symbolic-ref", "HEAD", "refs/heads/main");
    git(opts.repoDir, "-c", "user.name=Goal Fixture", "-c", "user.email=goal@example.invalid", "-c", "commit.gpgSign=false",
      "commit", "-q", "--allow-empty", "-m", "primary only");
    ten.createOrg(a.db, { id: org });
    ten.addProjectRepos(a.db, { orgId: org, projectId: project, repos: [repo, receiver, "acme/archive"] });
    const token = (userId: string, role: string) => {
      ten.createUser(a.db, { id: userId });
      ten.setMembership(a.db, { orgId: org, userId, role });
      return ten.createToken(a.db, { orgId: org, name: userId, userId }).token;
    };
    const person = token(requester, "operator"), viewer = token(reader, "viewer"), admin = token("bea", "admin");
    const worker = ten.createToken(a.db, { orgId: org, name: "first", role: "worker" }).token;
    const scope = async (user: string, slug: string) => {
      const grant = await call(a, "PUT", "/v1/org/members/" + user + "/scope", { tok: admin, body: { repos: [slug], teams: [] } });
      eq(grant.status, 200, "one explicit scoped grant");
      return db.query("select id from actions where org_id=? and target=? and kind='member.scope' and result='ok' order by id desc limit 1").get(org, user).id;
    };
    const scope_action = await scope(requester, repo), reader_scope_action = await scope(reader, receiver);
    const measuring = generateKeyPairSync("ed25519");
    const public_key = Buffer.from(measuring.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");
    const observer = { public_key, max_age_s: 120, min_samples: 2, target: "orders", environment: "preview" };
    const observer_sha256 = hash(JSON.stringify(observer));
    env.LOKI_HUB_GOAL_OBSERVER = JSON.stringify({ org, project, repositories: [repo], observer });
    const { enrollment, proof, pins, privateFields, head, base_ref } = await fixtureReader(dir, { org, project, host, repo, requester,
      scope_action, reader, reader_scope_action, receiver, observer_sha256 });
    const opaque = (value: unknown) => {
      const text = JSON.stringify(value);
      ok([home, opts.repoDir, ...privateFields, observer.public_key, pins.installation_sha256, pins.receiver_sha256,
        pins.enrollment_sha256].every(privateValue => !text.includes(privateValue)), "no reader coordinates, private evidence or key in replies");
    };
    const option = async () => {
      const r = await call(a, "GET", "/v1/goal-options", { tok: person });
      eq(r.status, 200, "primary operator can inspect assigned destinations");
      opaque(r.body);
      const rows = r.body.destinations as { repo: string; dependency?: { read_only: boolean; intake_sha256: string }; receiver?: unknown; workspace?: unknown }[];
      ok(rows.every(row => row.repo === repo && !row.receiver && !row.workspace), "no accessible peer or writer roster");
      const dependency = rows.find(row => row.repo === repo)?.dependency;
      eq(rows.length, dependency ? 1 : 0, "an unavailable dependency cannot fall back to an ordinary destination");
      if (dependency) ok(dependency.read_only === true && Object.keys(dependency).length === 2, "the dependency offers only an opaque read-only choice");
      return dependency?.intake_sha256;
    };
    eq(await option(), undefined, "missing configured enrollment cannot offer a dependency");
    writeFileSync(join(dir, "enrollment.json"), enrollment, { mode: 0o600 });
    proof(-1);
    eq(await option(), undefined, "expired peer evidence cannot authorize intake");
    proof(240);
    const pin = await option();
    if (!pin || !/^[a-f0-9]{64}$/.test(pin)) throw new Error("Missing opaque dependency option");
    const submit = async (suffix: string, dependency_sha256: string | undefined, tok = person) => {
      const request_id = "ca6520ba-9c23-434a-a4dc-738b4b0ea3a" + suffix, target = "Restore the pending order " + suffix;
      const agreement = { goal_sha256: programKey(target), request_ref: "req-" + request_id, owner: requester, metric: "order_errors",
        baseline: 1, direction: "decrease", target: 0, window_seconds: 60 };
      const r = await call(a, "POST", "/v1/start", { tok, body: { target, repo, provider: "claude", program: true, request_id,
        local_goal: { project, agreement, observer_sha256, dependency_sha256 } } });
      opaque(r.body);
      return r;
    };
    eq((await submit("1", pin, viewer)).status, 403, "viewer cannot submit the primary request");
    for (const invalid of [undefined, hash("stale intake")]) {
      const r = await submit("1", invalid);
      eq([r.status, r.body.code], [409, "dependency_changed"], "omitted or stale dependency cannot silently become a single goal");
    }
    env.LOKI_HUB_GOAL_RECEIVER = JSON.stringify({ org, project, repo, receiver, base_ref, head });
    eq(await option(), undefined, "the assigned worker cannot also access a local receiver");
    delete env.LOKI_HUB_GOAL_RECEIVER;
    env.LOKI_WORKSPACES = "1";
    eq(await option(), undefined, "workspace discovery conflicts with an independent receiver");
    env.LOKI_WORKSPACES = "0";
    const admit = async (suffix: string) => {
      const r = await submit(suffix, pin);
      eq(r.status, 200, "current attestation admits a primary-only request");
      return r.body.item_id as string;
    };
    const first = await admit("1");
    const operation = (item: string, verb: "lease" | "finish") => hash(JSON.stringify(["loki.local-goal/1", verb, repo, item]));
    const firstStatus = async (state: "reconcile" | "ready") => {
      const r = await call(hub, "POST", "/v1/queue/items/" + first + "/goal/status", { tok: worker,
        body: { repo, lease_operation_id: operation(first, "lease"), finish_operation_id: operation(first, "finish") } });
      opaque(r.body);
      eq([r.status, r.body.item_id, r.body.state, r.body.lease_epoch, r.body.lease_token], [200, first, state, 0, undefined],
        "the worker sees current dependency readiness without claiming the item");
    };
    const lease = async (item: string) => {
      const r = await call(hub, "POST", "/v1/queue/lease", { tok: worker, body: { owner: "local-goal-worker", repo,
        kinds: ["goal"], goal: { item }, lease_seconds: 120, operation_id: operation(item, "lease") } });
      opaque(r.body);
      return r;
    };
    proof(-1);
    await firstStatus("reconcile");
    const expired = await lease(first);
    eq([expired.status, expired.body.code, expired.body.lease_token], [409, "goal_stale", undefined],
      "an expired peer check cannot consume the original lease operation");
    proof(240);
    await firstStatus("ready");
    const active = await lease(first);
    eq([active.status, (active.body.item as { id: string })?.id, active.body.lease_epoch], [200, first, 1], "primary worker lease");
    const job = active.body.item as { request: { local_goal: object } };
    eq(Object.keys(job.request.local_goal).sort(), ["agreement", "invocation", "project"], "work-goal receives a single ordinary assignment");
    const listed = await call(a, "GET", "/v1/queue/items/" + first, { tok: person });
    eq(listed.status, 200, "the operator can read primary progress");
    opaque(listed.body);
    eq((await call(a, "GET", "/v1/queue/items/" + first, { tok: viewer })).status, 404, "viewer cannot read primary work");
    const returned = await call(hub, "POST", "/v1/queue/items/" + first + "/release", { tok: worker,
      body: { lease_token: active.body.lease_token, lease_epoch: 1 } });
    eq(returned.body.held, true, "end the original lease without a worker dispatch");
    const next = await admit("2");
    await scope(reader, "acme/archive");
    eq(await option(), undefined, "withdrawn reader hides the option");
    const stale = await lease(next);
    eq([stale.status, stale.body.code, stale.body.lease_token], [409, "goal_stale", undefined], "revocation fences the next lease");
    eq(db.query("select state,lease_epoch from queue_items where id=?").get(next), { state: "queued", lease_epoch: 0 },
      "revocation leaves the original unclaimed request untouched");
    await scope(reader, receiver);
    eq(await option(), undefined, "a replacement scope action cannot inherit the original enrollment");
  } finally {
    hub.close(); a.close();
    for (const [k, value] of saved) if (value === undefined) delete env[k]; else env[k] = value;
  }
});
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
await leg("D1 a completion whose reply is lost is confirmed by the same worker, and the work is not reported as open to run again", async () => {
  const a = mk({ queue: true }), d = checkout("d1"), c = cli(a, d);
  await c.run(["add", "#1"]);
  let dropped = 0; const errs: string[] = [];
  const fetchImpl = (async (u: string, init: RequestInit) => {
    const res = await a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
    if (new URL(u).pathname.endsWith("/complete") && !dropped++) throw new Error("reply lost");
    return res;
  }) as unknown as typeof fetch;
  eq(await queueCmd.runQueue(["work", "--once"], { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: (s: string) => errs.push(s),
    runner: async () => ({ rc: 0, output: "" }), control: { env: { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9" }, fetchImpl, cwd: d, owner: "d1", sleep: async () => {} } }), 0, "exit");
  ok(!errs.join("").includes("may run again") && !errs.join("").includes("was not recorded"), errs.join(""));
  eq((await call(a, "GET", "/v1/queue/stats")).body.states, { queued: 0, leased: 0, done: 1, failed: 0, cancelled: 0 }, "one item");
  a.close();
});

await leg("D2 a kept end survives a refused token at restart and is sent once the token works, with no second run", async () => {
  const a = mk({ queue: true }), d = checkout("d2"), c = cli(a, d);
  await c.run(["add", "#1"]);
  let refuse = true, runs = 0;
  const stop = new AbortController();
  // A later start is over once it has sent the kept end and then looked for work twice more; its timer below only bounds a start that never does.
  let later: AbortController | null = null, told = false, looks = 0;
  const fetchImpl = (async (u: string, init: RequestInit) => {
    const path = new URL(u).pathname;
    if (path.endsWith("/complete")) told = true; else if (told && path === "/v1/queue/items" && ++looks === 2) later?.abort();
    // the runner is stopped once the end itself is refused: a stop before that keeps no end to send
    if (refuse && /\/(complete|heartbeat)$/.test(path) && runs) { if (u.endsWith("/complete")) stop.abort(); return new Response("{}", { status: 401 }); }
    return a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
  }) as unknown as typeof fetch;
  const work = (signal: AbortSignal) => queueCmd.runQueue(["work"], { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: () => {},
    runner: async () => { runs++; return { rc: 0, output: "" }; }, control: { env: { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_POLL_SEC: "0.05" }, fetchImpl, cwd: d, stop: signal, owner: "d2" } });
  await work(stop.signal);
  const restart = async (bound: number) => { const c = new AbortController(); later = c; told = false; looks = 0; const t = setTimeout(() => c.abort(), bound); await work(c.signal); clearTimeout(t); };
  await restart(500); // still refused: the record stays
  refuse = false;
  await restart(1000);
  eq(runs, 1, "runner calls");
  eq((await call(a, "GET", "/v1/queue/stats")).body.states, { queued: 0, leased: 0, done: 1, failed: 0, cancelled: 0 }, "told once");
  a.close();
});

const sql = (a: ReturnType<typeof mk>) => (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;

/** A dispatched goal whose worker holds lease 1, live until `lapse`. */
const lostGoal = (id: string, ref: string) => {
  const a = mk({ queue: true }), db = sql(a), old = new Date(Date.now() - 60_000).toISOString();
  db.query(`insert into queue_items (id,kind,repo,ref,request,state,created_at,updated_at,lease_epoch,lease_owner,lease_token_sha256,lease_expires_at,org_id,attempts,max_attempts)
    values (?,'goal','acme/api',?,'{}','leased',?,?,1,'w','x',?,'local',0,1)`).run(id, ref, old, old, new Date(Date.now() + 60_000).toISOString());
  db.query("insert into actions (ts,actor,kind,target,result,detail,org_id) values (?,'service:w@local','goal.drive',?,'ok',?,'local')")
    .run(old, id, JSON.stringify({ assignment_sha256: "a".repeat(64) }));
  const lapse = () => db.query("update queue_items set lease_expires_at=? where id=?").run(old, id);
  const ask = (body: object) => call(a, "POST", `/v1/queue/items/${id}/cancel`, { body });
  return { a, db, lapse, ask };
};

await leg("D3 a goal whose worker was lost closes once without replay, is never done and never comes back", async () => {
  const id = "q-00000000-0000-4000-8000-000000000d03", { a, db, lapse, ask } = lostGoal(id, "brief:0000000000000d03");
  eq((await ask({ close_without_replay: true })).body.code, "lease_live", "a live lease is not closed");
  lapse();
  const review = (await ask({ close_without_replay: true })).body.close_without_replay as Record<string, unknown>;
  const pins = { close_without_replay: true, lease_epoch: review.lease_epoch, assignment_sha256: review.assignment_sha256, review_sha256: review.review_sha256, reason: "the machine is gone" };
  eq((await ask({ ...pins, review_sha256: "0".repeat(64) })).body.code, "review_changed", "stale review");
  const first = await ask(pins), again = await ask(pins);
  eq(again.body, first.body, "a lost reply returns the same receipt");
  const row = db.query("select state,result,lease_token_sha256 from queue_items where id=?").get(id) as { state: string; result: string; lease_token_sha256: string | null };
  eq([row.state, row.lease_token_sha256, JSON.parse(row.result).closed_without_replay.effect], ["cancelled", null, "unknown"], "closed, fenced, not done");
  eq(Q.finish(db, id, "complete", { lease_token: "x", lease_epoch: 1, result: {} }).status, 409, "late finish refused");
  a.close();
});

await leg("D4 work asked for by a person whose permission was withdrawn is held at lease, does not block, and a new request replaces it", async () => {
  const db = store(), id = add(db, "acme/api#1", { request: { by: "sam" } }).body.item.id;
  add(db, "acme/api#2", {}, 1);
  // a lease offers an item only in the organisation its repository belongs to, so this one has to exist and own it
  ten.createOrg(dbOf(db), { id: "local" });
  db.query("update orgs set owner = 1 where id = 'local'").run();
  db.query("update queue_items set org_id='local'").run();
  ten.withdrawConsent(dbOf(db), "local", "sam", "test", at(2));
  eq(Q.lease(db, { owner: "w" }, { now: at(3), limits: LIM }).body.item.ref, "acme/api#2", "the next item is not blocked");
  eq(Q.unhold(db, id).body.code, "request_again", "release needs a new request");
  eq(add(db, "acme/api#1", {}, 4).body.deduped, false, "a new request is its own item");
});

await leg("Q93 with the footprint switch on, an item that touches a running item's files waits; with it off it is leased", () => {
  const db = store(), org = "", lim = { ...LIM, maxActivePerRepo: 5, maxActiveTotal: 5 };
  const [first, second] = ["acme/api#1", "acme/api#2"].map((ref, i) => Q.enqueue(db, { kind: "start", ref, repo: "acme/api" }, { now: at(i), limits: lim }).body.item.id as string);
  for (const id of [first, second]) db.query("insert into footprints (org_id, item_id, repo, files, at) values (?, ?, 'acme/api', ?, ?)").run(org, id, JSON.stringify(["src/a.ts"]), at(2).toISOString());
  db.query("insert into org_switches (org_id, name, state, at, by) values (?, 'footprint', 'on', ?, 'owner')").run(org, at(2).toISOString());
  eq(Q.lease(db, { owner: "w" }, { now: at(3), limits: lim }).body.item.id, first, "the first item runs");
  const held = Q.lease(db, { owner: "w2" }, { now: at(4), limits: lim }).body;
  eq([held.item, held.reason, held.behind, held.shared], [null, "waits_same_files", first, ["src/a.ts"]], "the second waits for it");
  db.query("update org_switches set state = 'off' where org_id = ? and name = 'footprint'").run(org);
  eq(Q.lease(db, { owner: "w2" }, { now: at(5), limits: lim }).body.item.id, second, "switched off, it is leased");
});

await leg("D5 a lost brief run that had started to send is held, not run again", async () => {
  const db = store(), ref = Q.briefRef("acme/api", "x");
  const id = Q.enqueue(db, { kind: "start", ref, repo: "acme/api", request: { brief: "x" } }, { now: at(0), limits: LIM }).body.item.id;
  Q.lease(db, { owner: "w", lease_seconds: 1 }, { now: at(1), limits: LIM });
  const insert = (table: string, given: Record<string, unknown>) => {
    const columns = process.env.LOKI_TEST_PG ? `select column_name name, data_type type, 1 "notnull", null dflt_value from information_schema.columns
      where table_schema = current_schema() and table_name = '${table}' and is_nullable = 'NO' and column_default is null` : `pragma table_info(${table})`;
    const need = (db.query(columns).all() as { name: string; type: string; notnull: number; dflt_value: unknown }[])
      .filter((c) => c.notnull && c.dflt_value === null && !(c.name in given));
    const row = { ...Object.fromEntries(need.map((c) => [c.name, /INT|REAL|DOUBLE|NUMERIC/i.test(c.type) ? 0 : ""])), ...given };
    db.query(`insert into ${table} (${Object.keys(row).join(",")}) values (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row) as string[]);
  };
  insert("runs", { source_id: "s", run_id: "r", started_by: `queue:${id}` });
  insert("events", { source_id: "s", run_id: "r", seq: 1, type: "act.intent", data: "{}" });
  eq(Q.lease(db, { owner: "w2" }, { now: at(10), limits: LIM }).body.item, null, "not leased again");
  eq((db.query("select held_cause from queue_items where id=?").get(id) as { held_cause: string }).held_cause, "unknown_act", "held for a person");
});

await leg("D6 an unreadable writer roster is said in the review and changes its hash", async () => {
  const id = "q-00000000-0000-4000-8000-000000000d06", { a, db, lapse, ask } = lostGoal(id, "brief:0000000000000d06");
  const review = async () => (await ask({ close_without_replay: true })).body.close_without_replay as Record<string, unknown>;
  lapse();
  const before = await review();
  const { createHash } = await import("node:crypto");
  db.query("insert into queue_operation_keys (digest,start_receipt) values (?,'{}')")
    .run(createHash("sha256").update(JSON.stringify(["loki.goal.writer-grant/1", id])).digest("hex"));
  const after = await review();
  eq([before.released_repositories_complete, after.released_repositories_complete], [true, false], "the gap is said");
  ok(String(after.warning).includes("incomplete") && before.review_sha256 !== after.review_sha256, "and reviewed");
  eq((await ask({ close_without_replay: true, lease_epoch: before.lease_epoch, assignment_sha256: before.assignment_sha256,
    review_sha256: before.review_sha256, reason: "the machine is gone" })).body.code, "review_changed", "the earlier review no longer closes it");
  a.close();
});

await leg("D7 a company budget promised to other runs hands the item back as a wait", async () => {
  const a = mk({ queue: true }), d = checkout("d7"), c = cli(a, d);
  await c.run(["add", "#1"]);
  await c.run(["work", "--once"], { runner: async () => ({ rc: 3, output: "loki: run not started: acme has spent $1.00 of the $10.00 a month an admin of local allows, and $9.00 more is set aside for runs that have not reported their cost.\n" }) });
  const row = sql(a).query("select state, held_reason, attempts, lease_expires_at from queue_items").get() as Record<string, unknown>;
  eq([row.state, row.held_reason, row.attempts, typeof row.lease_expires_at], ["queued", null, 0, "string"], "deferred, not failed or held");
  a.close();
});

/** A worker that leased this item and died: its checkout holds the record, with no end to tell. */
const diedHolding = async (name: string, kinds: string[], item: Record<string, unknown>) => {
  const a = mk({ queue: true }), d = checkout(name), lokiDir = join(d, ".loki");
  const id = Q.enqueue(sql(a), item, { now: new Date(), limits: LIM, ...(item.kind === "look" ? { internal: { changeId: "look-0123456789abcdef" } } : {}) }).body.item.id as string;
  const taken = Date.now(), l = (await call(a, "POST", "/v1/queue/lease", { body: { owner: "cli-w", repo: "acme/api", kinds } })).body;
  const work = await import(join(ROOT, "loki-ts/src/util/runner_work.ts"));
  work.writeHeld(lokiDir, { item: { ...l.item, lease_taken_at: taken }, lease_token: l.lease_token, lease_epoch: l.lease_epoch });
  const ran: unknown[] = [];
  const restart = () => cli(a, d).run(["work", "--once"], { runner: async (_ref: string, o: { argv?: string[] }) => { ran.push(o.argv); return { rc: 0, output: "" }; } });
  const row = () => sql(a).query("select state, result from queue_items where id=?").get(id) as { state: string; result: string | null };
  return { a, d, id, lokiDir, restart, ran, row };
};

await leg("D8 a restarted worker tells a finished brief run's end and resumes an unfinished one, never starting it twice", async () => {
  for (const finished of [true, false]) {
    const name = finished ? "d8-finished" : "d8-unfinished", run = "e10-20261230T000000Z-" + (finished ? "d8f0" : "d8a0");
    const w = await diedHolding(name, ["start"], { kind: "start", ref: Q.briefRef("acme/api", "add a health check"), repo: "acme/api", request: { brief: "add a health check" } });
    const dir = join(w.lokiDir, "runs", run);
    const at = new Date().toISOString(), event = (seq: number, type: string, data: object) => JSON.stringify({ v: 1, seq, ts: at, run, type, stage: null, data }) + "\n";
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), event(0, "run.started", { started_by: "queue:" + w.id }) +
      (finished ? event(1, "run.completed", { verdict: "VERIFIED", pr_url: "https://github.com/acme/api/pull/8" }) : ""));
    // an ending is told only on the run's settled result, and a proven one only with its receipt beside it
    if (finished) {
      writeFileSync(join(dir, "result.json"), JSON.stringify({ v: 1, run_id: run, at, label: "VERIFIED", verdict: "VERIFIED", done: "", left: [], next: { say: "" } }));
      writeFileSync(join(dir, "receipt.json"), "{}");
    }
    await w.restart();
    eq(w.ran, finished ? [] : [["start", "--resume", run]], name + ": runner calls");
    if (finished) eq(w.row().state, "done", "the kept end is told");
    w.a.close();
  }
});

await leg("D9 a part already pushed by a worker that died is completed from origin, not run again", async () => {
  const gi = await import(join(ROOT, "loki-ts/src/util/group_integrate.ts"));
  const names = gi.attemptNames("0123456789abcdef", "one", 1), source = checkout("d9-source"), origin = join(T, "d9-origin.git");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-qm", "part work");
  git(source, "init", "-q", "--bare", origin);
  git(source, "push", "-q", origin, "HEAD:refs/heads/" + names.branch, "HEAD:" + names.evidence);
  const w = await diedHolding("d9", ["part"], { kind: "part", ref: "part:0123456789abcdef:one:a1", dedupe_key: "part:0123456789abcdef:one:a1", repo: "acme/api",
    request: { program: "prog-0123456789abcdef", part: "one", attempt: 1, branch: names.branch, origin, base_sha: "a".repeat(40),
      run_id: "e10-20261230T000000Z-00d9", change_id: "program-0123456789abcdef", provider: "claude", slice: "do it", issue: { title: "One", body: "Do one" } } });
  // The clone preparePart would make, with an identity of its own so that it never asks gh for one.
  const { createHash } = await import("node:crypto");
  const clone = join(w.lokiDir, "parts", createHash("sha256").update(origin).digest("hex").slice(0, 16));
  mkdirSync(join(w.lokiDir, "parts"), { recursive: true });
  git(w.d, "clone", "-q", "--no-checkout", origin, clone);
  git(clone, "config", "user.name", "Fixture");
  git(clone, "config", "user.email", "fixture@example.invalid");
  await w.restart();
  eq([w.ran, w.row().state], [[], "done"], "completed with no run");
  w.a.close();
});

await leg("D10 a look held by a worker that died ends with the reason and is not paid for again", async () => {
  const w = await diedHolding("d10", ["look"], { kind: "look", ref: "look:look-0123456789abcdef", repo: "acme/api", max_attempts: 1, request: { text: "read it" } });
  await w.restart();
  // a look that gave no answer is an ending too: it completes with the reason, so nobody pays for it again
  eq(w.row().state, "done", "ended");
  const said = JSON.parse(w.row().result!) as { answer: unknown; why: string };
  ok(said.answer === null && said.why.includes("The runner restarted while this look ran"), `and says why: ${w.row().result}`);
  eq(w.ran, [], "no runner call");
  w.a.close();
});
for (const [ownerSettlement, writerRoster, rehearsal, closePlanning, receiverCase, pairedObserver = false, independent = false, twoRounds = false] of [
  [false, false, false, false, false], [true, false, false, false, false], [true, true, false, true, false],
  [true, true, false, false, false], [true, true, true, false, false],
  [true, false, false, true, true], [true, false, false, false, true], [false, false, false, false, true],
  [false, false, false, false, true, true],
  [false, false, false, false, false, false, true],
  [false, false, false, false, false, false, false, true],
  [false, false, false, false, true, false, false, true], [false, true, false, false, false, false, false, true],
] as const) await leg(twoRounds && receiverCase
  ? "Local read-only receiver goal that reaches a second round stays at reconcile with no second dispatch"
  : twoRounds && writerRoster
  ? "Local workspace writer goal that reaches a second round stays at reconcile with no second dispatch"
  : twoRounds
  ? "Local assigned goal built over two rounds waits for its own Go, survives a restart and reads its output from the last drive"
  : independent
  ? "Local single writer requires an independent signed dependency report through rehearsal and recovery"
  : pairedObserver
  ? "Local read-only receiver preview retains a signed miss, owner repair and fresh recovery without another dispatch"
  : receiverCase
  ? closePlanning
    ? "Local read-only receiver releases expired planning only with untouched original checkouts"
    : ownerSettlement
    ? "Local read-only receiver owner settles the original held output once after a lost reply"
    : "Local read-only receiver worker reopens the committed output after a lost finish reply"
  : closePlanning
  ? "Only a first unanswered plan may release expired writer reservations after owner review and restart"
  : rehearsal
  ? "Terminal scoped writer output binds a local two-service preview and staging rehearsal"
  : writerRoster
  ? "Scoped writer goal leases and proves its declared Git workspace, then reopens the original owner settlement"
  : ownerSettlement
  ? "Local goal owner settles held output once after cancellation and reopens the lost reply"
  : "Local goal CLI reopens a committed result after a lost finish reply and Hub restart", async () => {
  const { createHash, generateKeyPairSync, sign, verify } = await import("node:crypto");
  const { programKey, receiverDigest, workspaceWriterDigest, outcomeId, outcomeInput } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  const { planRound } = await import(join(ROOT, "loki-ts/src/plan/planner.ts"));
  const { EventLog } = await import(join(ROOT, "loki-ts/src/engine10/events.ts"));
  const { compositeHash } = await import(join(ROOT, "loki-ts/src/util/composite_seal.ts"));
  const { computeReceiptHash, verifyReceipt } = await import(join(ROOT, "loki-ts/src/engine10/verify_cmd.ts"));
  const { signReceipt } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const invocation = twoRounds ? "cb3db205-878f-4a80-a797-cce1752b10" + (receiverCase ? "8a" : writerRoster ? "9a" : "7a") : independent ? "cb3db205-878f-4a80-a797-cce1752b106a" : pairedObserver ? "cb3db205-878f-4a80-a797-cce1752b105a" : receiverCase ? (closePlanning ? "cb3db205-878f-4a80-a797-cce1752b104a" :
      ownerSettlement ? "cb3db205-878f-4a80-a797-cce1752b102a" : "cb3db205-878f-4a80-a797-cce1752b103a")
    : rehearsal ? "cb3db205-878f-4a80-a797-cce1752b101a" : writerRoster ? "cb3db205-878f-4a80-a797-cce1752b100a"
    : ownerSettlement ? "945fa304-f971-4ef2-968e-b0ae635ed711" : "b24e4666-6cbc-44cb-b351-43031e9f8d84";
  const repo = rehearsal ? "writer-demo/api" : "acme/api", org = "acme", project = "orders";
  const { writerOrder, writerContract } = await import("./writer-order.ts");
  const goal = "Restore successful order dispatch.", file = "order.txt";
  const acceptance = rehearsal ? "Refund a cancelled order once at settlement and reconcile to the agreed amount in order.txt." : "Record the ready order in order.txt.";
  const peerRepo = rehearsal ? "writer-demo/fulfillment" : "acme/fulfillment", peerFile = "fulfillment.txt";
  const peerAcceptance = rehearsal ? "Block cancelled shipments and ship a normal paid order once in fulfillment.txt." : "Record ready fulfillment in fulfillment.txt.";
  const paymentRule = rehearsal ? writerContract("payment") : "ready";
  const shippingRule = rehearsal ? writerContract("fulfillment") : "ready";
  const singleRehearsal = !ownerSettlement && !writerRoster && !closePlanning && !receiverCase && !twoRounds;
  const secondFile = "second.txt", secondAcceptance = "Record the ready follow-up in second.txt.";
  let laterRounds = 0, resumes = 0, firstRevision = "";
  const signedOutput = rehearsal || singleRehearsal || receiverCase;
  const observerKey = rehearsal || singleRehearsal || pairedObserver ? generateKeyPairSync("ed25519") : undefined;
  const observer = observerKey ? {
    public_key: Buffer.from(observerKey.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex"),
    max_age_s: 120, min_samples: 2, target: "orders", environment: pairedObserver ? "preview" as const : "staging" as const,
  } : undefined;
  const key = programKey(goal), goalPath = "/v1/programs/" + key.slice(0, 16) + "/plan";
  const fixture = twoRounds ? "goal-two-rounds" + (receiverCase ? "-receiver" : writerRoster ? "-writers" : "") : independent ? "goal-independent-reader" : pairedObserver ? "goal-receiver-observed" : receiverCase ? (closePlanning ? "goal-receiver-close" : ownerSettlement ? "goal-receiver-settlement" : "goal-receiver-restart")
    : closePlanning ? "goal-close-planning" : rehearsal ? "goal-writer-rehearsal" : writerRoster ? "goal-writer-roster" : ownerSettlement ? "goal-owner-settlement" : "goal-cli-restart";
  const goalHost = singleRehearsal ? "github.enterprise.test:8443" : "github.com";
  const goalOrigin = "https://" + goalHost + "/" + repo + ".git";
  const d = realpathSync(checkout(fixture, goalOrigin));
  git(d, "symbolic-ref", "HEAD", "refs/heads/main");
  git(d, "config", "user.name", "Fixture");
  git(d, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(d, "README.md"), "Order dispatch fixture\n");
  const peerPath = writerRoster || receiverCase ? realpathSync(checkout(fixture + "-peer", "https://github.com/" + peerRepo + ".git")) : null;
  if (peerPath) {
    git(peerPath, "symbolic-ref", "HEAD", "refs/heads/main");
    git(peerPath, "config", "user.name", "Fixture");
    git(peerPath, "config", "user.email", "fixture@example.invalid");
    writeFileSync(join(peerPath, ".gitignore"), ".loki/\n");
    git(peerPath, "add", ".gitignore");
    if (receiverCase) {
      writeFileSync(join(peerPath, peerFile), shippingRule + "\n");
      git(peerPath, "add", peerFile);
    }
    if (rehearsal) {
      writeFileSync(join(peerPath, "part-check.sh"), `test "$(cat ${peerFile} 2>/dev/null)" = '${shippingRule}'\n`);
      git(peerPath, "add", "part-check.sh");
    }
    git(peerPath, "commit", "-qm", "fulfillment base");
    writeFileSync(join(d, ".gitignore"), ".loki/\n");
    writeFileSync(join(d, "loki.yml"), `workspaces:
  dispatch:
    repos:
      - {repo: ${repo}, path: .}
      - {repo: ${peerRepo}, path: ../${fixture}-peer}
    integration:
      proof: {script: joint.sh, assertion: order and fulfillment ready}
`);
    const peerEnv = "LOKI_WS_DIR_" + peerRepo.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
    writeFileSync(join(d, "joint.sh"), `if [ "$(cat order.txt 2>/dev/null)" = '${paymentRule}' ] && [ "$(cat "$${peerEnv}/fulfillment.txt" 2>/dev/null)" = '${shippingRule}' ]; then
  echo "PASS order and fulfillment ready"
else
  echo "FAIL order and fulfillment ready"
  exit 1
fi
`);
    git(d, "add", ".gitignore", "loki.yml", "joint.sh");
    if (rehearsal || receiverCase) {
      writeFileSync(join(d, "part-check.sh"), `test "$(cat ${file} 2>/dev/null)" = '${paymentRule}'\n`);
      git(d, "add", "part-check.sh");
    }
  }
  if (singleRehearsal || twoRounds) {
    writeFileSync(join(d, ".gitignore"), ".loki/\n");
    writeFileSync(join(d, "part-check.sh"), `test "$(cat ${file} 2>/dev/null)" = '${paymentRule}'\n`);
    git(d, "add", ".gitignore", "part-check.sh");
  }
  git(d, "add", "README.md");
  git(d, "commit", "-qm", "base");
  const readGit = (cwd: string, ...argv: string[]) => {
    const result = Bun.spawnSync(["git", ...argv], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    eq(result.exitCode, 0, "read Git fixture " + argv[0]);
    return result.stdout.toString().trim();
  };
  const headOf = (cwd: string) => readGit(cwd, "rev-parse", "HEAD");
  const primaryHead = headOf(d);
  const members = peerPath ? [
    { alias: ".", host: "github.com", repo, base_ref: "refs/heads/main", base_sha: primaryHead, start_sha: primaryHead },
    { alias: "fulfillment", host: "github.com", repo: peerRepo, base_ref: "refs/heads/main", base_sha: headOf(peerPath), start_sha: headOf(peerPath) },
  ] : null;
  const writerPin = writerRoster && members ? workspaceWriterDigest(members) : null;
  const peer = receiverCase && members ? members[1] : undefined;
  const receiverPin = peer && receiverDigest(peer.host, peer.repo, peer.base_ref, peer.start_sha);
  const receiverView = receiverPin && { receiver_sha256: receiverPin, members };
  if (receiverCase) ok(receiverView, "exact read-only receiver identity from the fixture peer");
  if (writerRoster) ok(writerPin, "exact writer roster from synthetic Git");
  const replaceWriter = async (stage: string, exercise: () => Promise<void>) => {
    if (!peerPath) throw new Error("writer fixture has no peer");
    const copy = join(T, fixture + "-same-writer-" + stage);
    git(d, "clone", "--quiet", "--no-hardlinks", peerPath, copy);
    git(copy, "remote", "set-url", "origin", "https://github.com/" + peerRepo + ".git");
    eq(headOf(copy), headOf(peerPath), "same-path replacement carries the same origin and current HEAD");
    const metadata = join(peerPath, ".git"), replacement = join(copy, ".git"), kept = join(copy, "kept-original");
    renameSync(metadata, kept);
    try {
      renameSync(replacement, metadata);
      try { await exercise(); } finally { renameSync(metadata, replacement); }
    } finally { renameSync(kept, metadata); }
  };
  const proof = { candidates: [{ id: "order.txt", reading: "old-test", author: "old", before: "assertion",
    standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }] };
  const signingKey = generateKeyPairSync("ed25519");
  let dispatches = 0;
  let beforeAccount: (() => void) | undefined, accountInterruptions = 0;
  let observedPart: { run_id: string; trace_id: string; change_id: string; started_by: string; goal_id: string } | undefined;
  // The planner and individual part receipts use offline fixture stand-ins.
  // All authority, durable goal output, completion and readback use Hub routes.
  const localGoalInject: NonNullable<Parameters<typeof createApp>[0]["localGoalInject"]> = {
    out: text => { if (text.startsWith("\nProgram prog-")) beforeAccount?.(); },
    read: async () => ({ lines: writerRoster ? [acceptance, peerAcceptance] : [acceptance], reading: { source: "goal", job: null, assumptions: [] }, questions: [] }),
    plan: (o) => planRound({ ...o, sessions: { run: async (q) => {
      eq(o.env?.LOKI_LOCAL_HUB_RUN_ORIGIN, undefined, "the planner does not receive the local part attribution stamp");
      const proposal = {
        product: { for_whom: "order operators", parts: [{ name: "Order dispatch", must_do: [acceptance], lines: ["L1"] },
          ...(writerRoster ? [{ name: "Fulfillment", must_do: [peerAcceptance], lines: ["L2"] }] : [])], not_included: [] },
        technical: { structure: "One order record", interfaces: [{ name: "orders", between: ["writer", "reader"], contract: rehearsal ? "Read the settlement and cancellation rules for both orders" : "Read the ready state" }],
          data: "Order state", risks: [{ risk: "Duplicate order", answer: "Keep a single record" }] },
        orders: [{ id: "order", title: rehearsal ? "Apply the settlement refund rule" : "Record ready order", lines: ["L1"], acceptance: [acceptance], files: [file], depends_on: [], hands_over: [file] },
          ...(writerRoster ? [{ id: "fulfillment", repo: "fulfillment", title: rehearsal ? "Apply the shipment rule" : "Record ready fulfillment", lines: ["L2"],
            acceptance: [peerAcceptance], files: [peerFile], depends_on: [], hands_over: [peerFile] }] : [])],
      };
      const followUp = { orders: [{ id: "second", title: "Record ready follow-up", lines: writerRoster ? ["L1", "L2"] : ["L1"], acceptance: [secondAcceptance], files: [secondFile], depends_on: [], hands_over: [secondFile] }] };
      writeFileSync(q.outputs![0]!, JSON.stringify(o.program.first ? proposal : twoRounds && laterRounds++ === 0 ? followUp
        : { complete: true, orders: [], account: "Ready order recorded." }));
      return { exit: 0, markers: { done: true, alreadyDone: null, specConflict: null }, durationS: 0, killed: false, stderrTail: "", summary: "" };
    } } }),
    landDeps: async () => [],
    ...(peerPath ? {} : { runCheck: async () => ({ exitCode: 0 }) }),
    // the stand-in proves each line a part of these goals can carry: a second round's follow-up is the goal's second line, and an unproven line does not land
    reprove: async () => ({ exit: 0, seconds: 0, proved: 2, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0,
      lines: { "1": { proved: 1, failed: 0 }, "2": { proved: 1, failed: 0 } } }),
    verifyReceipt: async (receipt) => {
      if (signedOutput) return verifyReceipt(receipt);
      const record = JSON.parse(readFileSync(receipt, "utf8"));
      const composite = receipt.endsWith("/composite.json");
      if (composite) {
        const [header, claims, signature] = (record.verification?.jwt as string).split(".");
        const body = JSON.parse(Buffer.from(claims!, "base64url").toString("utf8"));
        eq([record.verdict, body.run_id, body.receipt_sha256],
          ["VERIFIED", record.run_id, compositeHash(record)], "signed composite pins the current engine output");
        ok(verify(null, Buffer.from(header + "." + claims), signingKey.publicKey, Buffer.from(signature!, "base64url")),
          "reopened composite verifies against the fixture's signing key");
      }
      return { verdict: "VERIFIED", reasons: [], ...(composite ? { programOutcome: "VERIFIED" } : {}) };
    },
    runner: async (_task, o) => {
      ok(++dispatches <= (writerRoster || twoRounds ? 2 : 1), "only the owner-authorized writer orders dispatch");
      const cwd = o.cwd!, runId = o.env!.LOKI_E10_PRESET_RUN_ID!;
      const { LOKI_TRACE_ID, LOKI_CHANGE_ID, LOKI_STARTED_BY, LOKI_GOAL_ID } = o.env!;
      ok(/^queue:q-/.test(LOKI_STARTED_BY ?? ""), "the local assigned part names its exact queue item");
      eq([o.env!.LOKI_LOCAL_HUB_RUN_ORIGIN, o.env!.LOKI_CONTROL_URL, o.env!.LOKI_CONTROL_HUB_URL],
        [LOKI_STARTED_BY?.slice("queue:".length), undefined, undefined],
        "authenticated assignment passes its item-bound local origin marker without routing changes");
      if (LOKI_TRACE_ID && LOKI_CHANGE_ID && LOKI_STARTED_BY && LOKI_GOAL_ID)
        observedPart = { run_id: runId, trace_id: LOKI_TRACE_ID, change_id: LOKI_CHANGE_ID, started_by: LOKI_STARTED_BY, goal_id: LOKI_GOAL_ID };
      const issue = JSON.parse(readFileSync(o.env!.LOKI_E10_ISSUE_JSON!, "utf8"));
      const tagged = (issue.body as string).split("\n").filter(l => /^- \[L\d+\] /.test(l)).map(l => l.slice(2));
      ok(tagged.length, "one acceptance line passed to the part");
      const dir = join(cwd, ".loki", "runs", runId);
      mkdirSync(dir, { recursive: true });
      const events = join(dir, "events.jsonl"), log = new EventLog(events, runId);
      const changed = tagged.some(line => line.includes(secondAcceptance)) ? secondFile
        : tagged.some(line => line.includes(peerAcceptance)) ? peerFile : file;
      const base = headOf(cwd);
      if (signedOutput) {
        log.append("run.started", null, { provider: "claude", model: "sonnet" });
        log.append("stage.completed", "intake", { task: goal, base_sha: base });
        eq(Bun.spawnSync(["sh", "part-check.sh"], { cwd }).exitCode, 1, "the tracked check disagrees before its own build");
      }
      writeFileSync(join(cwd, changed), (changed === peerFile ? shippingRule : paymentRule) + "\n");
      git(cwd, "add", changed);
      git(cwd, "commit", "-qm", rehearsal ? "Record the approved order rule" : "Record ready order");
      const head = headOf(cwd);
      const receipt = { verdict: "VERIFIED", head_sha: head, checks: [], proof, issue_acceptance: tagged.map(line => ({ line, status: "met" })) };
      if (signedOutput) {
        eq(Bun.spawnSync(["sh", "part-check.sh"], { cwd }).exitCode, 0, "the tracked member proof reads the changed files");
        const tree = readGit(cwd, "rev-parse", "HEAD^{tree}");
        const proof = { candidates: [{ id: "part-check.sh", reading: "old-test", author: "old", before: "assertion",
          standin: "not needed", after: "pass", statement: { text: "The approved service rule must match", line: 1 },
          rests_on: { kept: [changed], invented: [] }, kept_lines_ran: null }] };
        const signed = { ...receipt, schema: "loki.v10.receipt/1", run_id: runId, base_sha: base, tree, proof,
          checks: [{ name: "sh:part-check.sh", cmd: "sh part-check.sh", cwd: ".", argv: ["sh", "part-check.sh"], result: "pass" }],
          time: { stages: {} }, events_sha256: digest(readFileSync(events, "utf8")), log_seal: true };
        const receipt_sha256 = computeReceiptHash(signed);
        const verification = signReceipt(runId, receipt_sha256);
        ok(verification.jwt && verification.kid, "fixture member receipt is signed");
        writeFileSync(join(dir, "receipt.json"), JSON.stringify({ ...signed, receipt_sha256, verification }));
        log.append("receipt.sealed", "seal", { verdict: receipt.verdict, signed: true, kid: verification.kid, receipt_sha256 });
        log.append("run.completed", null, { verdict: receipt.verdict });
        const events_sha256 = digest(readFileSync(events, "utf8"));
        log.append("log.sealed", null, { tampered: false, kid: verification.kid, events_sha256,
          sig: sign(null, Buffer.from(events_sha256 + ":false"), signingKey.privateKey).toString("base64url") });
      } else {
        log.append("run.completed", null, { verdict: receipt.verdict });
        writeFileSync(join(dir, "receipt.json"), JSON.stringify(receipt));
      }
      writeFileSync(join(dir, "loki-proof.sh"), "true\n");
      return { rc: 0, output: "", verdict: "VERIFIED", runId };
    },
  };
  const keyFile = join(T, fixture + "-ed25519.pem");
  writeFileSync(keyFile, signingKey.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  const saved = { HOME: process.env.HOME, LOKI_HUB_GOALS: process.env.LOKI_HUB_GOALS, LOKI_HUB_GOAL_WRITERS: process.env.LOKI_HUB_GOAL_WRITERS, GH_HOST: process.env.GH_HOST,
    LOKI_WORKSPACES: process.env.LOKI_WORKSPACES, LOKI_HUB_RECEIVER_ATTESTATION_SHA256: process.env.LOKI_HUB_RECEIVER_ATTESTATION_SHA256,
    LOKI_HUB_GOAL_OBSERVER: process.env.LOKI_HUB_GOAL_OBSERVER, LOKI_HUB_GOAL_RECEIVER: process.env.LOKI_HUB_GOAL_RECEIVER,
    LOKI_RECORD_LOOKUP: process.env.LOKI_RECORD_LOOKUP, LOKI_TRACE_ENDPOINT: process.env.LOKI_TRACE_ENDPOINT,
    LOKI_OTEL_ENDPOINT: process.env.LOKI_OTEL_ENDPOINT, LOKI_TRACE_FILE: process.env.LOKI_TRACE_FILE,
    LOKI_RECEIPT_SIGNING_KEY_FILE: process.env.LOKI_RECEIPT_SIGNING_KEY_FILE,
    LOKI_RECEIPT_SIGNING_KEY: process.env.LOKI_RECEIPT_SIGNING_KEY };
  // Every leg of this family states the same goal on the same repository, and Loki refuses a goal it knows from two folders on one machine
  // (goal_in_two_folders). Each leg is a machine of its own.
  { const home = join(realpathSync(T), fixture + "-home");
    mkdirSync(home, { mode: 0o700 });
    process.env.HOME = home; }
  if (independent) process.env.LOKI_WORKSPACES = "0";
  process.env.LOKI_HUB_GOALS = "1";
  delete process.env.LOKI_HUB_GOAL_RECEIVER;
  if (writerRoster || singleRehearsal || receiverCase) {
    if (peer) {
      delete process.env.LOKI_HUB_GOAL_WRITERS;
      process.env.LOKI_HUB_GOAL_RECEIVER = JSON.stringify({ org, project, repo, receiver: peer.repo, base_ref: peer.base_ref, head: peer.start_sha });
    } else process.env.LOKI_HUB_GOAL_WRITERS = "1";
    process.env.GH_HOST = goalHost; process.env.LOKI_RECORD_LOOKUP = "0";
    delete process.env.LOKI_TRACE_ENDPOINT; delete process.env.LOKI_OTEL_ENDPOINT; delete process.env.LOKI_TRACE_FILE;
    if (observer) process.env.LOKI_HUB_GOAL_OBSERVER = JSON.stringify({ org, project,
      repositories: singleRehearsal ? [repo] : [repo, peerRepo], ...(pairedObserver ? { receiver_sha256: receiverPin } : {}), observer });
    else delete process.env.LOKI_HUB_GOAL_OBSERVER;
  }
  process.env.LOKI_RECEIPT_SIGNING_KEY_FILE = keyFile;
  delete process.env.LOKI_RECEIPT_SIGNING_KEY;
  const opts = { dbPath: join(T, fixture + ".db"), repoDir: d, answerDir: join(T, fixture + "-answers"),
    token: "own", queue: true, tenancy: true, startWatchMs: 0 };
  const operatorApp = createApp({ ...opts, loopbackOnly: false });
  type Enrollment = import("../../../packages/control-plane/src/server/routes/programs.ts").LocalOutcomeCorrection;
  let enrolled: Enrollment | undefined;
  const localOutcomeCorrection: Enrollment = (scope, source) => enrolled?.(scope, source);
  const ownerLabel = pairedObserver ? "Fixture Named Owner" : "owner";
  const openOwner = () => createApp({ ...opts, owner: ownerLabel, loopbackOnly: true, localGoalInject, localOutcomeCorrection });
  let hub = openOwner();
  try {
    ten.createOrg(operatorApp.db, { id: org });
    ten.addProjectRepos(operatorApp.db, { orgId: org, projectId: project, repos: peerPath || independent ? [repo, peerRepo] : [repo] });
    for (const [userId, role] of [["ada", "operator"], ["bea", "admin"]]) {
      ten.createUser(operatorApp.db, { id: userId });
      ten.setMembership(operatorApp.db, { orgId: org, userId, role });
    }
    const person = ten.createToken(operatorApp.db, { orgId: org, name: "ada", userId: "ada" }).token;
    const admin = ten.createToken(operatorApp.db, { orgId: org, name: "bea", userId: "bea" }).token;
    const enrollment = ten.createToken(operatorApp.db, { orgId: org, name: "first", role: "worker" }), worker = enrollment.token;
    const scope = async (repos: string[]) => eq((await call(operatorApp, "PUT", "/v1/org/members/ada/scope", { tok: admin, body: { repos, teams: [] } })).status, 200, "scoped operator");
    const agreement = { goal_sha256: key, request_ref: "req-" + invocation, owner: "ada", metric: "order_errors",
      baseline: 1, direction: "decrease", target: 0, window_seconds: observer ? 1 : 60 };
    const expectedAgreement = outcomeInput({ ...agreement, ...(observer ? { observer } : {}) }, key);
    ok(expectedAgreement, "canonical scoped model of the expected agreement");
    const expectedOutcome = outcomeId(expectedAgreement!);
    const observerPublic = observer && { observer_sha256: digest(JSON.stringify(expectedAgreement!.observer)),
      target: observer.target, environment: observer.environment, max_age_s: observer.max_age_s, min_samples: observer.min_samples };
    const singleObserverPin = singleRehearsal ? observerPublic?.observer_sha256 : undefined;
    const local = { project, agreement, ...(writerPin ? { workspace_sha256: writerPin, intake_sha256: digest("unavailable roster") } : {}),
      ...(receiverPin ? { receiver_sha256: receiverPin, intake_sha256: digest("unavailable receiver") } : {}),
      ...(singleObserverPin ? { observer_sha256: singleObserverPin } : {}) };
    const intake = { target: goal, repo, provider: "claude", model: "sonnet", request_id: invocation, program: true, local_goal: local };
    const submit = (body = intake, tok = person) => call(operatorApp, "POST", "/v1/start", { tok, body });
    await scope([repo]);
    const reader = "separate-reader";
    let attestor: Awaited<ReturnType<typeof fixtureReader>> | undefined;
    // Raw bytes, rows and replies only. An assessor draws the conclusions.
    const readerLog = { reservation: undefined as unknown, observations: [] as { stage: string; report: string }[],
      refusals: [] as object[], installations: [] as object[] };
    if (independent) {
      if (!singleObserverPin || peerPath) throw new Error("Expected only the primary checkout and its observer");
      ten.createUser(operatorApp.db, { id: reader });
      ten.setMembership(operatorApp.db, { orgId: org, userId: reader, role: "viewer" });
      const granted = await call(operatorApp, "PUT", "/v1/org/members/" + reader + "/scope",
        { tok: admin, body: { repos: [peerRepo], teams: [] } });
      eq(granted.status, 200, "the independent viewer sees only the peer");
      const grant = (user: string) => operatorApp.db.$client.query(
        "select id from actions where org_id=? and target=? and kind='member.scope' and result='ok' order by id desc limit 1").get(org, user).id;
      const dir = join(process.env.HOME!, ".loki", "receiver-attestation");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      attestor = await fixtureReader(dir, { org, project, host: goalHost, repo, requester: "ada", scope_action: grant("ada"),
        reader, reader_scope_action: grant(reader), receiver: peerRepo, observer_sha256: singleObserverPin });
      writeFileSync(join(dir, "enrollment.json"), attestor.enrollment, { mode: 0o600 });
      readerLog.observations.push({ stage: "intake", report: attestor.proof(240) });
    }
    const options = async () => {
      const read = await call(operatorApp, "GET", "/v1/goal-options", { tok: person });
      eq(read.status, 200, "operator reads own intake choices");
      return (read.body.destinations as { repo: string; project: string; workspace?: { intake_sha256?: string } }[]).find(o => o.repo === repo && o.project === project)?.workspace;
    };
    const refreshIntake = async () => {
      const workspace = await options(), pin = workspace?.intake_sha256;
      if (typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin)) throw new Error("writer roster lacks a canonical intake pin");
      const advertised = workspace as { workspace_sha256?: string; members?: unknown; observer?: unknown };
      eq([advertised.workspace_sha256, advertised.members, advertised.observer], [writerPin, members, observerPublic],
        "operator sees only exact roster and public observer metadata");
      if (observer) ok(!JSON.stringify(workspace).includes(observer.public_key), "intake omits observer key material");
      local.intake_sha256 = pin;
    };
    const { setCap } = await import(join(CP, "db/caps.ts"));
    const limitPeer = (usd: number | null) => setCap(operatorApp.db, org, { scope: "project", subject: peerRepo, usd }, "owner");
    if (receiverView && peerPath) {
      const choices = async () => {
        const r = await call(operatorApp, "GET", "/v1/goal-options", { tok: person });
        eq(r.status, 200, "operator reads only the eligible receiver destination");
        return r.body.destinations;
      };
      eq([await choices(), (await submit()).body.code], [[], "receiver_changed"], "home scope alone cannot select a receiver");
      await scope([repo, peerRepo]);
      const destinations = await choices();
      const pin = destinations[0]?.receiver?.intake_sha256;
      if (typeof pin !== "string" || !/^[0-9a-f]{64}$/.test(pin)) throw new Error("missing receiver intake pin");
      local.intake_sha256 = pin;
      eq(destinations, [{ project, repo, receiver: { receiver_sha256: receiverPin, intake_sha256: pin, members,
        ...(observerPublic ? { observer: observerPublic } : {}) } }],
        "only one home with a read-only receiver, no alternate writer or peer offer");
      if (pairedObserver) {
        const original = process.env.LOKI_HUB_GOAL_OBSERVER!;
        ok(!JSON.stringify(destinations).includes(observer!.public_key), "intake exposes no paired observer key");
        try {
          for (const changed of [undefined, { ...JSON.parse(original), receiver_sha256: digest("another pair") },
            { ...JSON.parse(original), repositories: [peerRepo, repo] }]) {
            if (changed) process.env.LOKI_HUB_GOAL_OBSERVER = JSON.stringify(changed);
            else delete process.env.LOKI_HUB_GOAL_OBSERVER;
            eq((await submit()).status, 409, "reviewed observation cannot silently lose or change its ordered pair");
          }
        } finally { process.env.LOKI_HUB_GOAL_OBSERVER = original; }
      }
      eq((await submit(intake, "own")).status, 403, "owner cannot originate the scoped receiver request");
      for (const local_goal of [{ project, agreement }, { ...local, receiver_sha256: digest("wrong receiver") },
          { ...local, intake_sha256: digest("earlier intake") }])
        eq((await submit({ ...intake, local_goal })).body.code, "receiver_changed", "no omitted, stale or replaced receiver");
      for (const extra of [{ workspace_sha256: workspaceWriterDigest(members) }, { observer_sha256: digest("observer") }])
        eq((await submit({ ...intake, local_goal: { ...local, ...extra } })).status, 400, "read-only scope cannot gain writer or observer authority");
      await replaceWriter("intake", async () => {
        eq((await submit()).body.code, "receiver_changed", "the same commit in a replacement receiver needs new review");
      });
      process.env.LOKI_HUB_GOAL_WRITERS = "1";
      try { eq([await choices(), (await submit()).body.code], [[], "receiver_changed"], "conflicting writer enablement holds"); }
      finally { delete process.env.LOKI_HUB_GOAL_WRITERS; }
      eq(operatorApp.db.$client.query("select id from queue_items where kind='goal'").all(), [], "receiver refusals created no work");
    }
    if (writerPin && peerPath && members) {
      eq(await options(), undefined, "operator scoped to home cannot see a peer roster");
      eq((await submit()).body.code, "workspace_changed", "partial grant has no writer admission");
      await scope([repo, peerRepo]);
      await refreshIntake();
      if (observer) {
        const fixedObserver = process.env.LOKI_HUB_GOAL_OBSERVER!;
        const rotated = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
        process.env.LOKI_HUB_GOAL_OBSERVER = JSON.stringify({ org, project, repositories: [repo, peerRepo],
          observer: { ...observer, public_key: Buffer.from(rotated, "base64url").toString("hex") } });
        try {
          ok((await options())?.intake_sha256 !== local.intake_sha256, "a changed configured observer invalidates the reviewed intake");
          eq((await submit()).status, 409, "the stale intake cannot adopt a different configured observer");
        } finally { process.env.LOKI_HUB_GOAL_OBSERVER = fixedObserver; }
        await refreshIntake();
      }
      eq((await submit(intake, "own")).status, 403, "machine owner cannot submit as this operator");
      for (const local_goal of [{ ...local, workspace_sha256: digest("old workspace") }, { ...local, intake_sha256: digest("old intake") },
        { ...local, members: members.slice(0, 1) }, { ...local, members: members.slice().reverse() },
        { ...local, agreement: { ...agreement, owner: "bea" } },
        { ...local, agreement: { ...agreement, observer: { observer_sha256: digest("operator-selected observer") } } }]) {
        const denied = await submit({ ...intake, local_goal });
        ok([400, 409].includes(denied.status) && !denied.body.item_id, "unretained roster, order, actor or revision cannot create a writer goal");
      }
      git(peerPath, "commit", "--allow-empty", "-qm", "advanced peer");
      try {
        eq((await submit()).body.code, "workspace_changed", "a moved branch invalidates the presented roster");
      } finally { git(peerPath, "reset", "--hard", members[1]!.start_sha); }
      const policy = (regions: unknown) => call(hub, "POST", "/v1/queue/settings", { tok: "own", body: { org, regions } });
      const west = ten.createToken(operatorApp.db, { orgId: org, name: "west", role: "worker" });
      eq((await policy([{ region: "east", workers: [enrollment.id], repos: [repo] },
        { region: "west", workers: [west.id], repos: [peerRepo] }])).status, 200, "split regional enrollment");
      eq(await options(), undefined, "cross-region workspace is not advertised");
      eq((await submit()).body.code, "workspace_changed", "cross-region writer request is refused");
      eq((await policy([])).status, 200, "restore one unpartitioned worker pool");
      limitPeer(0);
      try {
        eq(await options(), undefined, "cap on a peer with no separate queued work hides the writer offer");
        eq((await submit()).body.code, "workspace_changed", "peer cap blocks writer admission");
      } finally { limitPeer(null); }
      await refreshIntake();
      const oldRequest = "cb3db205-878f-4a80-a797-cce1752b100c", oldGoal = goal + " Under the previous grant.";
      const old = await submit({ ...intake, target: oldGoal, request_id: oldRequest, local_goal: {
        ...local, agreement: { ...agreement, goal_sha256: programKey(oldGoal), request_ref: "req-" + oldRequest },
      } });
      eq(old.status, 200, "the original grant authorized the earlier intake");
      const oldItem = old.body.item_id as string;
      const staleLease = async () => {
        const r = await call(hub, "POST", "/v1/queue/lease", { tok: worker, body: {
          owner: "local-goal-worker", repo, kinds: ["goal"], goal: { item: oldItem }, lease_seconds: 120,
          operation_id: digest(JSON.stringify(["loki.local-goal/1", "lease", repo, oldItem])),
        } });
        ok(!r.body.item && !r.body.lease_token, "an obsolete grant cannot lease the previous item");
      };
      await scope([repo]);
      await staleLease();
      await scope([repo, peerRepo]);
      await staleLease();
      eq((await submit()).status, 409, "an identical regrant cannot reuse the old intake pin");
      eq(operatorApp.db.$client.query("select state,lease_epoch from queue_items where id=?").get(oldItem),
        { state: "queued", lease_epoch: 0 }, "an identical replacement grant does not inherit the original action");
      eq((await call(hub, "POST", `/v1/queue/items/${oldItem}/cancel`, { tok: "own", body: {} })).status, 200,
        "owner cancels the retired fixture item without dispatch");
      await refreshIntake();
    }
    if (singleRehearsal) {
      ok(singleObserverPin && observer && observerPublic, "single destination has its own configured observer");
      const read = await call(operatorApp, "GET", "/v1/goal-options", { tok: person });
      const dependency = independent ? read.body.destinations[0]?.dependency : undefined;
      if (independent) {
        if (!dependency?.read_only || !/^[0-9a-f]{64}$/.test(dependency.intake_sha256)) throw new Error("Missing independent check");
        Object.assign(local, { dependency_sha256: dependency.intake_sha256 });
      }
      eq([read.status, read.body.operator, read.body.destinations], [200, "ada", [{ project, repo, checkout_ready: true, observer: observerPublic,
        ...(independent ? { dependency: { read_only: true, intake_sha256: dependency.intake_sha256 } } : {}) }]],
        "one exact repository is offered without workspace expansion");
      ok(!JSON.stringify(read.body).includes(observer!.public_key), "requester cannot read the configured observer key");
      eq((await submit(intake, "own")).status, 403, "owner cannot originate the operator request");
      const fixedObserver = process.env.LOKI_HUB_GOAL_OBSERVER!;
      const absent = { project, agreement };
      const wrongDigest = await submit({ ...intake, local_goal: { ...local, observer_sha256: digest("wrong observer") } });
      eq([wrongDigest.status, wrongDigest.body.code, (await submit({ ...intake, local_goal: absent })).status],
        [409, "observer_changed", 409], "stale or omitted observer consent cannot admit measured work");
      const callerKey = await submit({ ...intake, local_goal: { ...local, agreement: { ...agreement, observer: observer! } } });
      eq([callerKey.status, callerKey.body.code], [400, "bad_local_goal"], "operator cannot substitute a key in the agreement");
      process.env.LOKI_HUB_GOAL_OBSERVER = JSON.stringify({ org, project, repositories: [repo, peerRepo], observer });
      try {
        const changed = await call(operatorApp, "GET", "/v1/goal-options", { tok: person });
        eq(changed.body.destinations, independent ? [] : [{ project, repo, checkout_ready: true, observer: null }],
          "a multi-repository policy withholds the single-repository measurement offer");
        eq((await submit()).body.code, independent ? "dependency_changed" : "observer_changed", "cannot take one member of a multi-repository policy");
      } finally { process.env.LOKI_HUB_GOAL_OBSERVER = fixedObserver; }
      eq(operatorApp.db.$client.query("select id from queue_items where kind='goal'").all(), [],
        "denied single requests reserved no queue items");
    }
    const attempts = peerPath ? await Promise.all([submit(), submit()]) : [await submit()];
    const accepted = attempts.find(r => r.status === 200 && r.body.queued) ?? attempts[0]!;
    eq([accepted.status, accepted.body.queued], [200, true], "actual operator intake");
    const item = accepted.body.item_id as string, path = "/v1/queue/items/" + item, status = path + "/goal/status";
    let db = hub.db.$client;
    const grantRows = () => ({
      actions: db.query(`select id,ts,actor,org_id,kind,target,result,detail from actions where org_id=? and target in ('ada',?)
        and kind in ('member.scope','member.set','member.remove') order by id`).all(org, reader),
      scopes: db.query(`select org_id,user_id,scope,subject,set_by,set_at from member_scopes where org_id=? and user_id in ('ada',?)
        order by user_id,scope,subject`).all(org, reader),
    });
    if (independent) readerLog.reservation = { grants: grantRows(),
      item: db.query("select id,org_id,repo,kind,state,lease_epoch,request,created_at from queue_items where id=?").get(item) };
    if (!ownerSettlement && !writerRoster && !receiverCase) beforeAccount = () => {
      const output = db.query(`select a.ts,a.actor,a.detail,q.state,q.lease_expires_at from actions a join queue_items q
        on q.id=a.target and q.org_id=a.org_id where q.id=? and a.kind='goal.output'`).all(item) as
        { ts: string; actor: string; detail: string; state: string; lease_expires_at: string }[];
      eq(output.map(row => [row.actor, row.state, row.ts < row.lease_expires_at]), [["service:first@" + org, "leased", true]],
        "the exact worker output is retained once before the engine returns and before its lease expires");
      ok(JSON.parse(output[0]!.detail).composite_sha256, "the retained output binds a signed composite");
      beforeAccount = undefined;
      accountInterruptions++;
      throw new Error("Fixture lost the engine's final account response");
    };
    if (singleRehearsal) {
      const read = await call(operatorApp, "GET", "/v1/start-receipts/" + invocation, { tok: person });
      eq([read.status, read.body.state, read.body.item_id], [200, "accepted", item], "confirmed original measured request");
      eq(Q.savedWriters(db, item), undefined, "measured single intake retains no writer-roster grant");
      const fixedObserver = process.env.LOKI_HUB_GOAL_OBSERVER!;
      delete process.env.LOKI_HUB_GOAL_OBSERVER;
      try {
        const denied = await call(hub, "POST", "/v1/queue/lease", { tok: worker, body: {
          owner: "local-goal-worker", repo, kinds: ["goal"], goal: { item }, lease_seconds: 120,
          operation_id: digest(JSON.stringify(["loki.local-goal/1", "lease", repo, item])),
        } });
        ok([200, 403, 409].includes(denied.status) && !denied.body.item && !denied.body.lease_token,
          "withdrawn observer policy refuses lease of the exact already accepted item");
        eq(db.query("select state,lease_epoch from queue_items where id=?").get(item), { state: "queued", lease_epoch: 0 },
          "observer withdrawal does not alter the original item");
      } finally { process.env.LOKI_HUB_GOAL_OBSERVER = fixedObserver; }
    }
    let rivalItem: string | undefined;
    if ((writerPin || receiverPin) && peerPath) {
      ok(attempts.every(r => r.status === 409 || r.body.item_id === item), "duplicate intake reports only the original item or an explicit hold");
      const read = await call(operatorApp, "GET", "/v1/start-receipts/" + invocation, { tok: person });
      eq([read.status, read.body.state, read.body.mode, read.body.item_id], [200, "accepted", "queued", item], "original scoped intake receipt");
      eq(db.query("select id from queue_items where kind='goal' and state='queued'").all(), [{ id: item }], "concurrent intake created one active goal");
      const take = (tok = worker) => call(hub, "POST", "/v1/queue/lease", { tok, body: {
        owner: "local-goal-worker", repo, kinds: ["goal"], goal: { item }, lease_seconds: 120,
        operation_id: digest(JSON.stringify(["loki.local-goal/1", "lease", repo, item])),
      } });
      const denied = async (why: string) => {
        const refused = await take();
        ok([200, 403, 409].includes(refused.status) && !refused.body.item && !refused.body.lease_token, why);
        eq(db.query("select state,lease_epoch from queue_items where id=?").get(item), { state: "queued", lease_epoch: 0 }, why + " leaves no lease");
      };
      await replaceWriter("lease", () => denied("a replacement peer checkout is refused"));
      if (receiverPin) {
        const original = process.env.LOKI_HUB_GOAL_RECEIVER!;
        delete process.env.LOKI_HUB_GOAL_RECEIVER;
        try { await denied("removing receiver authority cannot silently narrow the original request"); }
        finally { process.env.LOKI_HUB_GOAL_RECEIVER = original; }
        eq([Q.savedWriters(db, item), Q.savedReceiver(db, item)?.receiver_sha256], [undefined, receiverPin],
          "durable receiver grant cannot be reused as a writer grant");
      }
      limitPeer(0);
      try { await denied("a newly exhausted peer budget blocks the workspace lease"); }
      finally { limitPeer(null); }
      const pinKey = digest(JSON.stringify([receiverPin ? "loki.goal.receiver-grant/1" : "loki.goal.writer-grant/1", item]));
      for (const damage of [
        () => db.query("delete from queue_operation_keys where digest=?").run(pinKey),
        () => {
          const saved = receiverPin ? Q.savedReceiver(db, item) : Q.savedWriters(db, item);
          ok(saved, "durable workspace grant before tamper");
          db.query("update queue_operation_keys set start_receipt=? where digest=?")
            .run(JSON.stringify({ ...saved, members: saved!.members.slice().reverse() }), pinKey);
        },
      ]) {
        const undo_writer_grant_fixture = queueProbe(db);
        try { damage(); await denied("missing or reordered durable roster"); }
        finally { undo_writer_grant_fixture(); }
      }
      const secondId = "cb3db205-878f-4a80-a797-cce1752b100b", secondGoal = goal + " In another request.";
      const rival = await submit({ ...intake, target: secondGoal, request_id: secondId, local_goal: {
        ...local, agreement: { ...agreement, goal_sha256: programKey(secondGoal), request_ref: "req-" + secondId } } });
      eq(rival.status, 200, "a separate authorized request may queue without reserving the workspace");
      rivalItem = rival.body.item_id as string;
      ok(rivalItem !== item, "distinct request has a distinct item");
    }
    const planTarget = "program-" + key.slice(0, 16);
    const priorPlan = (n: number, pins: { item?: string; request_ref?: string; assignment_sha256?: string } = {}) => {
      const decision = { request_ref: pins.request_ref ?? "30fa1311-2260-43eb-93cb-470980eb332" + n,
        revision: digest("revision-" + n), outcome_id: digest("agreement-" + n),
        assignment_sha256: pins.assignment_sha256 ?? digest("assignment-" + n) };
      db.query("insert into actions(ts,org_id,actor,kind,target,result,detail) values (?,?,'owner','goal.plan',?,'ok',?)")
        .run(new Date().toISOString(), org, planTarget, JSON.stringify({ decision, operator: "ada",
          checkout_sha256: digest("checkout-" + n), item: pins.item ?? "other-item-" + n, goal_sha256: key }));
    };
    // More than one history page of approvals for the same text in other
    // checkouts must leave this claim, owner handoff and restart readable.
    for (let n = 0; n < 7; n++) priorPlan(n);
    const snapshot = () => ({
      row: db.query("select * from queue_items where id=?").get(item),
      actions: db.query("select id, kind, detail from actions where target=? or kind in ('goal.plan','queue.finish_receipt','queue.lease_receipt') order by id").all(item),
    });
    const receiverHistory = async (result: string, phase: "settled" | "committed") => {
      const output = JSON.parse(result);
      const path = goalPath + "?repo=" + encodeURIComponent(repo) + "&assignment=" + output.assignment_sha256;
      const read = await call(hub, "GET", path, { tok: "own" });
      const work = read.body.assignment_work;
      eq([read.status, read.body.waiting, work?.item_id, work?.receiver, work?.progress?.phase,
          work?.progress?.result_sha256, work?.approval_history],
        [200, false, item, receiverView, phase, digest(result),
          { state: "retained", revision: output.plan_revision, outcome_id: expectedOutcome }],
        "owner reads the signed history of this one assignment and exact receiver after restart");
      const other = await call(hub, "GET", path, { tok: person });
      ok(other.status >= 400 && !other.body.assignment_work, "operator cannot reopen the owner's assignment detail");
      const mine = "/v1/work/assigned-requests";
      const original = mine + "?" + new URLSearchParams({ item, request: "req-" + invocation });
      const exact = async (tok = person) => {
        const answer = await call(operatorApp, "GET", original, { tok });
        const detail = (answer.body.requests as Record<string, unknown>[] | undefined)?.[0];
        return { status: answer.status, detail };
      };
      const { status, detail } = await exact();
      eq([status, detail?.item_id, detail?.phase, detail?.repo_key, detail?.receiver, detail?.observer_configured],
        [200, item, phase, "github.com/" + repo, receiverView, pairedObserver], "scoped requester reopens the exact original pair");
      ok(detail && ["worker","terminal","checkout","authority","approval_history","outcome_history","rehearsal_evidence"]
        .every(field => !Object.hasOwn(detail, field)), "requester receives no owner or delivery evidence");
      const list = await call(operatorApp, "GET", mine, { tok: person });
      ok((list.body.requests as Record<string, unknown>[]).every(r => !Object.hasOwn(r, "receiver")),
        "no peer references in the compact list");
      eq((await exact(admin)).status, 404, "a different person cannot read the original receiver");
      await replaceWriter("operator", async () => {
        const unconfirmed = await exact();
        eq([unconfirmed.status, unconfirmed.detail?.phase, unconfirmed.detail?.receiver], [200, "reconcile", null],
          "a replacement checkout cannot supply the original receiver evidence");
      });
      const requesterDb = operatorApp.db.$client;
      const undo_receiver_requester_visibility = queueProbe(requesterDb);
      try {
        requesterDb.query("delete from member_scopes where org_id=? and user_id='ada' and subject=?").run(org, peerRepo);
        eq((await exact()).status, 404, "withdrawn peer access hides the entire request");
      } finally { undo_receiver_requester_visibility(); }
    };
    type Stage = "preview" | "staging";
    type Plan = import("../../../packages/control-plane/ui/src/api.ts").GoalRehearsalPlan;
    type Measurement = NonNullable<ReturnType<typeof import("../../../loki-ts/src/ship/business_outcome.ts").measurementView>["measurement"]>;
    type Review = Omit<Plan, "observation"> & {
      observation?: Omit<NonNullable<Plan["observation"]>, "measurement"> & { measurement?: Measurement };
    };
    const { outcomeMessage } = await import(join(ROOT, "loki-ts/src/ship/business_outcome.ts"));
    const orderWindow = async (boundary_sha256: string, generation: number, notBefore: string, sample: () => Promise<number>) => {
      if (!observer || !observerKey) throw new Error("No approved order observer");
      if (generation === 2 && Date.now() <= Date.parse(notBefore)) await Bun.sleep(2);
      const start = Date.now(), end = start + agreement.window_seconds * 1000;
      ok(start >= Date.parse(notBefore) + Number(generation === 2), "the observer begins after the required boundary");
      const samples: number[] = [];
      for (let n = 0; n < observer.min_samples; n++) {
        await Bun.sleep(Math.max(0, start + Math.floor((end - start) * n / observer.min_samples) - Date.now()));
        samples.push(Number(await sample() !== 302));
        ok(Date.now() < end, "sample is inside the observation window");
      }
      await Bun.sleep(Math.max(0, end - Date.now()));
      const report = { schema: "loki.outcome-window/1" as const, boundary_sha256, generation,
        started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString(), observed_at: new Date().toISOString(),
        samples: samples.length, value: Math.max(...samples), complete: true as const };
      const message = outcomeMessage(report);
      return { sha256: digest(message), report: { ...report, signature: sign(null, Buffer.from(message), observerKey.privateKey).toString("hex") } };
    };
    // Only the owner listener gets the service. No request can provide a service, a path or a replacement adjustment.
    const enrollCorrection = async (program: string, target: string, environment: Stage,
        pins: { receipt: { assignment_sha256: string }; expectation_sha256: string; boundary_sha256: string }, miss: string, miss_sha256: string,
        reference: string, adjustment: { subject_sha256: string; service_evidence_sha256: string; adjustment_sha256: string },
        service: {
          read(token: string, repair: string): "pending" | "applied" | "conflict";
          write(token: string, repair: string, current: () => boolean): void;
        }, plan: () => Promise<{ body: Review }>) => {
      const description = "Correct the recorded order amount from 301 to 302";
      const enrollment_sha256 = digest(JSON.stringify(["loki.fixture.local-correction/1", program, target, environment,
        pins.boundary_sha256, miss, miss_sha256, reference, adjustment.subject_sha256]));
      const counts = { writes: 0, attempts: 0, readbacks: 0 };
      const key = digest(JSON.stringify(["loki.local-correction/1", org, item, pins.receipt.assignment_sha256, pins.boundary_sha256, miss]));
      const armKey = digest(JSON.stringify(["loki.local-correction-arm/1", key]));
      let withholdEffect = false, interruptReservation = false;
      enrolled = scope => {
        if (!isDeepStrictEqual(scope, { program, target, environment, ...pins, miss, miss_sha256 })) return;
        if (interruptReservation && db.query("select 1 from queue_operation_keys where digest=?").get(key)) return;
        return { enrollment_sha256, description, reference, adjustment, open({ action_sha256, repair, current, mode }) {
          return { adjustment_sha256: adjustment.adjustment_sha256,
            read(token, context) {
              if (token !== action_sha256 || context.action_sha256 !== token || context.repair !== repair ||
                  context.reference !== reference || context.miss !== miss) return "conflict";
              if (mode === "reconcile") {
                counts.readbacks++;
                if (withholdEffect) return "pending";
              }
              return service.read(token, repair);
            },
            ...(mode === "apply" ? { applyOnce(token: string, context: import("../../../loki-ts/src/ship/business_outcome.ts").LocalOutcomeBinding) {
              counts.attempts++;
              if (token !== action_sha256 || context.action_sha256 !== token || context.repair !== repair ||
                  context.reference !== reference || context.miss !== miss || !current() || !context.current())
                throw new Error("Stale service authority");
              // Check the engine's write fence synchronously. Never span an await with the fixture clock.
              const clock = Date.now;
              try {
                Date.now = () => clock() + 86_400_000;
                eq(context.current(), false, "an expired missed window cannot authorize the service write");
              } finally { Date.now = clock; }
              service.write(token, repair, () => current() && context.current());
              counts.writes++;
              throw new Error("Local adjustment reply lost after commit");
            } } : {}) };
        } };
      };
      const offer = (await plan()).body.observation?.correction;
      if (!offer || offer.state !== "available" || offer.miss !== miss || offer.reference !== reference ||
          offer.description !== description || !/^[0-9a-f]{64}$/.test(offer.review_sha256)) throw new Error("Missing exact owner correction offer");
      const send = async (mode: "apply" | "resume" | "reconcile", extra: object = {}, tok = "own") => {
        const reply = await call(hub, "POST", "/v1/programs/" + program + "/local-correction", { tok,
          body: { ...pins, miss, review_sha256: offer.review_sha256, mode, ...extra } });
        return { status: reply.status, body: reply.body as unknown as Review };
      };
      const wrongActor = await send("apply", {}, person), authoredRepair = await send("apply", { by: "bea" });
      eq([wrongActor.status, authoredRepair.status, (await send("apply", { review_sha256: digest("stale") })).status,
        (await send("resume")).status, (await send("reconcile")).status], [403, 400, 409, 409, 409],
        "only the reviewed owner can arm a new adjustment");
      const reserveOnly = async () => {
        // Lose the service enrollment after the reservation commits but before the signed hold.
        try {
          interruptReservation = true;
          eq((await send("apply")).status, 409, "lost enrollment leaves the owner decision reserved");
        } finally { interruptReservation = false; }
        const reservation = readOwnerReservation(key);
        hub.close(); hub = openOwner(); db = hub.db.$client;
        const saved = (await plan()).body.observation?.correction;
        eq([saved?.state, saved?.review_sha256, saved?.action_sha256, (await send("apply")).status,
          (await send("resume", { review_sha256: digest("different reservation") })).status, (await send("reconcile")).status,
          readOwnerReservation(key), !!db.query("select 1 from queue_operation_keys where digest=?").get(armKey), counts.attempts],
          ["reserved", offer.review_sha256, undefined, 409, 409, 409, reservation, false, 0],
          "restart preserves one unarmed decision and requires explicit confirmation of the same review");
        const expires = (await plan()).body.observation?.measurement?.expires_at, clock = Date.now;
        try {
          const late = Date.parse(expires!) - clock() + 1000;
          Date.now = () => clock() + late;
          eq([(await plan()).body.observation?.correction?.state, (await send("resume")).status, counts.attempts, readOwnerReservation(key)],
            ["unconfirmed", 409, 0, reservation], "a reserved correction past its miss reads unconfirmed and cannot be resumed");
        } finally { Date.now = clock; }
      };
      const reopen = async (action: string, hold: string) => {
        const pending = (await plan()).body.observation;
        eq([pending?.correction?.state, pending?.correction?.action_sha256, pending?.measurement?.incident?.effect?.state,
          (await send("apply")).status, (await send("resume")).status,
          (await send("reconcile", { review_sha256: digest("different action") })).status],
          ["unconfirmed", action, "awaiting_effect", 409, 409, 409], "restart offers readback only for the original armed action");
        const arm = readOwnerReservation(armKey);
        const restore = queueProbe(db);
        try {
          eq(db.query("delete from actions where org_id=? and target=? and kind='goal.correction_armed' and result=? and detail=?")
            .run(org, item, key, arm.start_receipt).changes, 1, "withhold the arm audit row but retain its durable reservation");
          eq([(await send("resume")).status, (await send("reconcile")).status, counts.attempts, readOwnerReservation(arm.digest)],
            [409, 409, 1, arm], "a lost arm receipt cannot reauthorize an uncertain service write");
        } finally { restore(); }
        const reads = counts.readbacks;
        try {
          withholdEffect = true;
          eq([(await send("reconcile")).status, counts.readbacks > reads, counts.attempts],
            [409, true, 1], "missing service proof cannot authorize a second adjustment");
        } finally { withholdEffect = false; }
        const before = counts.readbacks;
        const result = await send("reconcile");
        const incident = result.body.observation?.measurement?.incident;
        const effect = incident?.effect;
        if (result.status !== 200 || counts.readbacks <= before || effect?.state !== "applied" || effect.action_sha256 !== action || effect.hold !== hold ||
            result.body.observation?.correction?.state !== "applied" || !effect.record || !effect.observed_at)
          throw new Error("No owner readback of the original adjustment");
        const retry = await send("reconcile");
        eq([retry.status, retry.body.observation?.measurement?.incident?.effect, counts.attempts, counts.writes],
          [200, effect, 1, 1], "reconciliation returns the same effect without repeating the service write");
        return effect;
      };
      const requireReadback = async (submit: () => Promise<{ status: number }>) => {
        const restore = queueProbe(db);
        try {
          eq(db.query("delete from actions where org_id=? and target=? and kind='goal.correction_observed'")
            .run(org, item).changes, 1, "withhold only the original owner readback");
          eq((await submit()).status, 409, "a signed window cannot replace the missing owner readback");
        } finally { restore(); }
      };
      const witness = () => {
        const actions = db.query(`select id,ts,actor,org_id,target,kind,result,detail from actions where org_id=? and target=?
          and kind in ('goal.correction_reserved','goal.correction_armed','goal.correction_observed') order by id limit 4`)
          .all(org, item) as { kind: string; result: string }[];
        eq(actions.map(a => [a.kind, a.result]), ["reserved", "armed", "observed"].map(k => ["goal.correction_" + k, key]),
          "one scoped reservation, one armed write and one observed correction");
        return { reservation: readOwnerReservation(key), arm: readOwnerReservation(armKey), actions };
      };
      return { send, reserveOnly, reopen, counts, witness, requireReadback, wrongActor, authoredRepair };
    };
    const readOwnerReservation = (digest: string) => {
      const rows = db.query("select digest,start_receipt from queue_operation_keys where digest=? limit 2").all(digest) as
        { digest: string; start_receipt: string }[];
      if (rows.length !== 1 || rows[0]!.digest !== digest || typeof rows[0]!.start_receipt !== "string")
        throw new Error("Missing exact owner rehearsal reservation.");
      return rows[0]!;
    };
    const ownerIntake = (program: string, bytes: string, committed: boolean) => {
      const receiptKey = (principal: string[]) => {
        const seat = "rq-ui-" + digest(JSON.stringify([principal, invocation]));
        return digest("hub-retry:" + digest(JSON.stringify([null, seat])));
      };
      const queue = db.query(`select id,org_id,repo,kind,ref,change_id,trace_id,request,created_at,leased_at,finished_at,
        lease_owner,lease_epoch,attempts,state,result,lease_actor,dedupe_key from queue_items where org_id=? and id=?`).get(org, item) as
        { lease_actor?: string; dedupe_key?: string } | null;
      const operator_receipt = readOwnerReservation(receiptKey([org, "ada"]));
      const owner_receipt = readOwnerReservation(receiptKey(["owner"]));
      const actions = db.query(`select id,ts,actor,org_id,kind,target,result,detail from actions where org_id=?
        and ((target=? and kind in ('goal.worker_claim','goal.start','goal.drive','goal.resume','goal.output',
          'queue.hold','queue.goal_settled','queue.complete','queue.cancel')) or
          (target=? and kind='goal.plan' and json_extract(detail,'$.item')=?) or kind='queue.finish_receipt')
        order by id limit 12`).all(org, item, "program-" + program, item) as { kind: string; detail?: string }[];
      eq(actions.map(a => a.kind), ["goal.worker_claim", "goal.start", "goal.drive", "goal.plan", "goal.resume",
        "goal.drive", "goal.output", ...(committed ? ["queue.finish_receipt", "queue.complete"] : ["queue.hold", "queue.goal_settled"])],
        "only the original request and exact terminal decision can back rehearsal");
      eq(actions[6]?.detail, bytes, "retain the exact original worker output");
      if (!queue) throw new Error("Missing original writer queue row.");
      const intake = { queue, operator_receipt, owner_receipt, actions };
      // Both terminal decisions require the original lease, without the credential or checkout paths.
      if (!/^worker:[a-f0-9]{64}$/.test(queue.lease_actor ?? "") || !/^local-goal:[a-f0-9]{64}$/.test(queue.dedupe_key ?? ""))
        throw new Error("Missing original worker lease identity.");
      const operation = digest(JSON.stringify(["loki.local-goal/1", "lease", repo, item]));
      const key = digest(JSON.stringify([queue.lease_actor, operation]));
      const rows = db.query(`select id,ts,actor,org_id,kind,target,result,detail from actions where
        (kind='queue.lease_receipt' and target=?) or
        (kind='queue.stage' and org_id=? and target=? and result='local goal claim') order by id limit 3`).all(key, org, item);
      if (rows.length !== 2) throw new Error("Expected one worker lease receipt and claim stage.");
      const checkout = readOwnerReservation(digest(JSON.stringify(["loki.goal.lease.checkout/1", key])));
      return { ...intake, lease: { issued: rows[0], stage: rows[1], checkout } };
    };
    const observationAuthority = async (program: string, target: string, receipt: unknown) => {
      const { actorStore } = await import(join(CP, "server/actor.ts"));
      const { retainedWriterObservationCurrent } = await import(join(CP, "server/routes/programs.ts"));
      const asOwner = <T>(fn: () => T) => actorStore.run({ kind: "owner", label: "owner" }, fn) as T;
      const current = await asOwner(() => retainedWriterObservationCurrent(db, d, program, target, receipt));
      return current && (() => asOwner(current) === true);
    };
    const requireRepairAction = async (program: string, target: string, receipt: unknown, assignment: string,
        boundary: string, miss: string, record: string, root: string, current: () => boolean) => {
      const key = digest(JSON.stringify(["loki.request.repair/1", item, assignment, boundary, miss]));
      const action = () => db.query(`select * from actions where org_id=? and target=? and actor='owner'
        and kind='goal.observation_repair' and result=?`).get(org, item, key) as { id: number } | null;
      const original = action();
      const journal = () => readFileSync(join(root, "ship.jsonl"), "utf8");
      const signed = journal();
      if (!original || !current() || !signed.includes(record)) throw new Error("Missing original repair note or Hub decision");
      const restore = queueProbe(db);
      try {
        eq(db.query("delete from actions where id=?").run(original.id).changes, 1, "withhold only the current owner repair action");
        eq(current(), false, "the retained authority refuses an unconfirmed repair");
        ok(await observationAuthority(program, target, receipt) === undefined, "the signed repair note alone cannot authorize a fresh adapter");
        eq(digest(journal()), digest(signed), "a denied read leaves the signed repair intact");
      } finally { restore(); }
      eq(action(), original, "rollback restores the exact original owner action");
      const reopened = await observationAuthority(program, target, receipt);
      eq([current(), reopened?.()], [true, true], "the same owner decision restores both retained and fresh authority");
    };
    const receiverPreview = async (result: string) => {
      if (!peer || !peerPath || !receiverPin || !!observer !== pairedObserver) throw new Error("Expected the reviewed receiver and observer scope");
      const { moveTo, placeOf } = await import(join(ROOT, "loki-ts/src/ship/environments.ts"));
      const { rehearsedCommit, readInstalledWriterArchive } = await import(join(ROOT, "loki-ts/src/ship/providers.ts"));
      const { deployProgram } = await import(join(ROOT, "loki-ts/src/ship/program_deploy.ts"));
      const { execFileSync } = await import("node:child_process");
      const program = key.slice(0, 16), route = "/v1/programs/" + program, target = "orders", environment = "preview";
      const output = JSON.parse(result), assignment = output.assignment_sha256;
      const plan = async (stage: Stage = environment) => {
        const response = await call(hub, "GET", route + "/plan-delivery?" +
          new URLSearchParams({ target, environment: stage, assignment }), { tok: "own" });
        return { ...response, body: response.body as unknown as Review };
      };
      const act = (body: unknown) => call(hub, "POST", route + "/rehearse", { tok: "own", body });
      const primary = placeOf(d).recordDir, receiver = placeOf(peerPath).recordDir;
      const environments = ["preview", "staging", "production"];
      const configure = (dir: string, port: number, service: string) => {
        mkdirSync(join(dir, ".loki"), { recursive: true });
        writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { targets: [{
          name: target, provider: "rehearsal", environments, health_path: "/health",
          url: Object.fromEntries(environments.map(stage => [stage, `http://127.0.0.1:${port}/${service}/${stage}`])),
        }] } }));
      };
      let protectedDigest = "";
      const orderPath = join(primary, "fixture-paired-order.sqlite");
      let orders: import("bun:sqlite").Database | undefined;
      const state = () => {
        const row = orders?.query("select order_sha256,amount,adjustments,action_sha256,repair,applied_at from orders").get() as
          { order_sha256: string; amount: number; adjustments: number; action_sha256: string | null;
            repair: string | null; applied_at: string | null } | undefined;
        if (!row) throw new Error("Missing paired order");
        return row;
      };
      const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
        const path = new URL(request.url).pathname;
        if (request.method !== "GET") return new Response(null, { status: 405 });
        const peerStage = path === "/peer/staging/health" ? "staging" : "preview";
        if ((path === "/peer/" + peerStage + "/health" || path === "/peer/preview/orders") &&
            rehearsedCommit(receiver, target, peerStage) === peer.start_sha &&
            readFileSync(join(peerPath, peerFile), "utf8") === shippingRule + "\n")
          return path.endsWith("/health") ? new Response("ready") :
            Response.json(JSON.parse(readFileSync(join(receiver, "rehearsal", target + ".preview.json"), "utf8")));
        if (path === "/primary/preview/health" || (pairedObserver && path === "/primary/preview/orders")) {
          const installed = readInstalledWriterArchive(primary, target, environment);
          if (installed && installed.receipt_sha256 === protectedDigest && installed.commit === output.integrated_head) {
            const content = execFileSync("tar", ["-xOf", "-", file], { input: installed.archive,
              env: { PATH: process.env.PATH }, timeout: 3000, maxBuffer: 4096 });
            if (content.equals(Buffer.from(paymentRule + "\n"))) return path.endsWith("/health") ? new Response("ready") :
              Response.json({ primary: { deployment: installed.deployment, head: installed.commit, archive_sha256: installed.archive_sha256 },
                state: state() });
          }
        }
        return new Response(null, { status: 503 });
      } });
      try {
        configure(d, listener.port, "primary");
        configure(peerPath, listener.port, "peer");
        const absent = await plan();
        eq([absent.status, absent.body.ready, absent.body.approval], [200, false, undefined],
          "matching configuration cannot substitute for the receiver owner's existing installation");
        const preparePeer = (stage: "preview" | "staging") => moveTo(placeOf(peerPath, { ...process.env, LOKI_JUDGE: "off" }),
          { target, environment: stage, commit: peer.start_sha, by: "owner" });
        const seed = await preparePeer("preview");
        eq([seed.ok, seed.end, rehearsedCommit(receiver, target, environment)], [true, "accepted", peer.start_sha],
          "the receiver owner independently rehearses the unchanged peer");
        if (pairedObserver) eq((await preparePeer("staging")).ok, true, "the peer is already healthy at the next stage");
        const journal = (dir: string) => digest(readFileSync(join(dir, "ship.jsonl"), "utf8"));
        const unchanged = () => [dispatches, finishCalls, snapshot().row,
          db.query("select id,kind from actions where kind in ('queue.lease_receipt','queue.finish_receipt','queue.complete','goal.plan') order by id").all(),
          ...[d, peerPath].map(dir => [headOf(dir), readGit(dir, "show-ref"), readGit(dir, "status", "--porcelain")]),
          journal(receiver), ...readdirSync(join(receiver, "rehearsal")).sort().map(name =>
            [name, digest(readFileSync(join(receiver, "rehearsal", name), "base64"))])];
        const before = unchanged();
        const reviewed = await plan(), approval = reviewed.body.approval, protectedMembers = reviewed.body.protected_members;
        eq([reviewed.status, reviewed.body.ready, protectedMembers?.length, reviewed.body.steps?.length],
          [200, true, 1, 1], "the approved pair has exactly one protected writer");
        if (!approval || !protectedMembers?.[0] || approval.scope_kind !== "paired_receiver" || !/^[a-f0-9]{64}$/.test(approval.single_sha256))
          throw new Error("Missing paired primary approval");
        protectedDigest = approval.protected_sha256;
        eq([approval.assignment_sha256, approval.receiver_sha256, approval.workspace_sha256, approval.heads_sha256,
          reviewed.body.writer_evidence, reviewed.body.steps[0], protectedMembers[0].repo, protectedMembers[0].base_sha, protectedMembers[0].head],
          [assignment, receiverPin, undefined, undefined, { repo, item_id: item, result_sha256: digest(result),
            scope_kind: "paired_receiver", single_sha256: approval.single_sha256, receiver_sha256: receiverPin },
          { service: repo, commit: output.integrated_head }, repo, primaryHead, output.integrated_head],
          "only the terminal primary head is writable under the exact receiver grant");
        const cliMove = await deployProgram(d, { program, target, environment, by: "owner",
          composite_sha256: approval.composite_sha256, require_workspace_digest: true });
        eq([cliMove.ok, cliMove.moved, cliMove.move_id], [false, [], undefined], "the CLI cannot supply Hub authority");
        if (pairedObserver) {
          const policy = join(d, ".loki", "policies.json"), saved = readFileSync(policy);
          const shared = JSON.parse(saved.toString());
          shared.production.targets[0].url.preview = `http://127.0.0.1:${listener.port}/peer/preview/`;
          try {
            writeFileSync(policy, JSON.stringify(shared));
            const overlap = await plan();
            ok((overlap.status === 409 || (overlap.status === 200 && overlap.body.ready === false)) &&
              !overlap.body.approval, "one normalized health endpoint cannot represent two installations");
            eq((await act(approval)).status, 409, "a shared probe blocks the original approval before dispatch");
          } finally { writeFileSync(policy, saved); }
          eq((await plan()).body.approval, approval, "restoring distinct endpoints restores the exact preview review");
        }
        eq((await act({ ...approval, receiver_sha256: digest("another peer") })).status, 409, "a different peer cannot act");
        eq((await act({ ...approval, single_sha256: digest("another primary") })).status, 409, "a different primary cannot act");
        if (pairedObserver) {
          const original = process.env.LOKI_HUB_GOAL_OBSERVER!;
          delete process.env.LOKI_HUB_GOAL_OBSERVER;
          try { eq((await act(approval)).status, 409, "withdrawn paired observer consent blocks a reviewed preview"); }
          finally { process.env.LOKI_HUB_GOAL_OBSERVER = original; }
        }
        const restore = queueProbe(db);
        try {
          db.query("delete from member_scopes where org_id=? and user_id='ada' and subject=?").run(org, peerRepo);
          eq((await act(approval)).status, 409, "withdrawal after review blocks the original pair before merge");
        } finally { restore(); }
        eq(unchanged(), before, "refused approvals never write a checkout, change the receiver or repeat work");
        const bare = join(primary, "writer-groups", assignment + ".git");
        eq([existsSync(bare), rehearsedCommit(primary, target, environment)],
          [false, null], "no private merge or installation on refusal");
        // Lose the successful response. Recover only through the exact restarted owner read.
        eq((await act(approval)).status, 200, "the restored owner can rehearse the primary once");
        const completed = journal(primary);
        hub.close(); hub = openOwner(); db = hub.db.$client;
        const reopened = await plan(), receipt = reopened.body.receipt;
        if (reopened.status !== 200 || typeof receipt?.move_id !== "string") throw new Error("Missing restarted paired preview receipt");
        eq(receipt, { ...approval, rehearsed: true, program, move_id: receipt.move_id }, "readback retains every paired approval pin");
        eq((await plan()).body.receipt, receipt, "repeat read returns only the same move");
        eq(readGit(bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"),
          "refs/heads/rehearsal/writer-0 " + output.integrated_head, "the private merge contains only the protected primary");
        const installed = readInstalledWriterArchive(primary, target, environment);
        eq([installed?.commit, installed?.receipt_sha256, journal(primary)], [output.integrated_head, protectedDigest, completed],
          "restart preserves the one protected primary installation");
        const request = "req-" + invocation;
        const path = "/v1/work/assigned-requests?" + new URLSearchParams({ item, request });
        const requestDetail = async () => ((await call(operatorApp, "GET", path, { tok: person })).body.requests as
          import("../../../packages/control-plane/ui/src/api.ts").RequestedGoal[] | undefined)?.[0];
        const detail = await requestDetail();
        const evidence = detail?.rehearsal_delivery;
        eq([detail?.receiver, evidence?.scope, evidence?.item_id, evidence?.request_ref, evidence?.agreement_sha256,
          evidence?.stages?.length, evidence?.stages?.[0]?.environment, evidence?.stages?.[0]?.receipt_sha256, detail?.outcome_history],
          [receiverView, "rehearsal", item, request, expectedOutcome, 1, environment, digest(JSON.stringify(receipt)), undefined],
          "requester sees the exact paired preview separately from a measured outcome");
        const lostAccess = async () => {
          const reader = operatorApp.db.$client;
          const snapshot = () => ({
            grant: reader.query(`select id,ts,actor,org_id,kind,target,result,detail from actions
              where org_id=? and target='ada' and kind='member.scope' and result='ok' order by id desc limit 1`).get(org),
            limits: reader.query(`select scope,subject,set_by,set_at from member_scopes
              where org_id=? and user_id='ada' order by scope,subject limit 3`).all(org),
          });
          const original = snapshot();
          const memberships = reader.query(`select org_id,user_id,role,created_at from memberships
            where org_id=? and user_id in ('ada','bea') order by user_id`).all(org);
          const rights = reader.query(`select p.repo,p.org_id,p.project_id,a.id,a.actor,a.ts from project_repos p join actions a
            on a.org_id=p.org_id and a.target=p.repo and a.kind='repo.scope_changed' and a.result='recorded'
            where p.org_id=? and p.project_id=? and a.id=(select max(id) from actions where target=p.repo
              and kind='repo.scope_changed' and result='recorded') order by p.repo limit 3`).all(org, project);
          const grant = readOwnerReservation(digest(JSON.stringify(["loki.goal.receiver-grant/1", item])));
          const restoreAccess = queueProbe(reader);
          try {
            await scope([repo]);
            const withdrawn = snapshot();
            const lost = await call(operatorApp, "GET", path, { tok: person });
            eq([lost.status, lost.body.code, lost.body.requests], [404, "goal_request_unavailable", undefined],
              "withdrawn receiver scope hides the preview and any outcome");
            return { original, withdrawn, memberships, rights, grant, intake_sha256: local.intake_sha256,
              lookup_sha256: digest(JSON.stringify(["GET", path, org, "ada", assignment, receipt])),
              status: lost.status, code: lost.body.code };
          } finally { restoreAccess(); }
        };
        if (!pairedObserver) {
          eq([reopened.body.observation, reopened.body.regression_example], [undefined, undefined],
            "an unobserved pair cannot claim measurement or learning");
          await lostAccess();
        } else {
          const due = reopened.body.observation;
          if (!due || !observerPublic || !observer || !observerKey || !installed) throw new Error("Missing paired preview observation boundary");
          eq([due.observation, due.next_generation, due.expectation_sha256, due.release_sha256, due.observer_sha256],
            ["pending", 1, expectedOutcome, protectedDigest, observerPublic.observer_sha256], "the paired preview awaits its own observer");
          const pins = { receipt, expectation_sha256: expectedOutcome, boundary_sha256: due.boundary_sha256 };
          const observe = (body: object, tok = "own") => call(hub, "POST", route + "/observation", { tok, body });
          const read = (service: "primary" | "peer", path: "orders" | "health" = "orders") => fetch(`http://127.0.0.1:${listener.port}/${service}/preview/${path}`,
            { redirect: "error", signal: AbortSignal.timeout(2_000) });
          const { Database } = await import("bun:sqlite");
          const { readShip } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
          const journalRows = () => readShip(primary) as import("../../../loki-ts/src/ship/ledger.ts").ReadLine[];
          const moves = () => journalRows().filter(r => r.kind === "program" || r.kind === "deploy");
          const deployments = moves();
          eq(deployments.filter(row => row.kind === "deploy" && row.data.end === "accepted")
            .map(row => row.id), [installed.deployment], "the paired preview has exactly one accepted deployment");
          const parent = deployments.find(row => row.id === receipt.move_id && row.trusted && row.data.ok === true);
          const peers = parent?.data.receiver_pins;
          if (!Array.isArray(peers) || peers.length !== 1 || peers[0].deployment !== seed.id || peers[0].commit !== peer.start_sha)
            throw new Error("The signed preview does not bind the original peer");
          const order = { schema: "loki.fixture.paired-order/1", org, project, item_id: item, request_ref: request,
            goal_sha256: key, expectation_sha256: expectedOutcome, assignment_sha256: assignment, receiver_sha256: receiverPin,
            boundary_sha256: due.boundary_sha256, installation_sha256: due.installation_sha256,
            primary: { deployment: installed.deployment, head: output.integrated_head, archive_sha256: protectedMembers[0].archive_sha256 },
            peer_sha256: digest(JSON.stringify(peers[0])) };
          const identity = JSON.stringify(order), order_sha256 = digest(identity);
          if (existsSync(orderPath)) throw new Error("The paired order must start in its own primary record");
          orders = new Database(orderPath, { create: true });
          orders.exec(`create table orders(identity text not null,order_sha256 text primary key,amount integer not null,
            adjustments integer not null,action_sha256 text unique,repair text,applied_at text,
            check ((amount=301 and adjustments=0 and action_sha256 is null and repair is null and applied_at is null)
              or (amount=302 and adjustments=1 and action_sha256 is not null and repair is not null and applied_at is not null))) strict;
            create trigger immutable_identity before update of identity,order_sha256 on orders
              begin select raise(abort,'immutable order identity'); end;`);
          orders.query("insert into orders values (?,?,301,0,null,null,null)").run(identity, order_sha256);
          const original = state();
          const windows: { report: import("../../../packages/control-plane/ui/src/api.ts").SignedGoalWindow; samples: unknown[] }[] = [];
          const measure = async (generation: number, after: string) => {
            const samples: unknown[] = [];
            const window = await orderWindow(due.boundary_sha256, generation, after, async () => {
              const [writer, receiver, primaryHealth, peerHealth] = await Promise.all([
                read("primary"), read("peer"), read("primary", "health"), read("peer", "health"),
              ]);
              const health = { primary: primaryHealth.status, peer: peerHealth.status };
              eq([writer.status, receiver.status, health, await primaryHealth.text(), await peerHealth.text()],
                [200, 200, { primary: 200, peer: 200 }, "ready", "ready"], "both health probes are green even for the wrong amount");
              const reading = await writer.json() as { primary: typeof order.primary; state: ReturnType<typeof state> };
              const upstream = await receiver.json() as { id: string; commit: string };
              eq([reading.primary, reading.state.order_sha256, upstream.id, upstream.commit],
                [order.primary, order_sha256, seed.id, peer.start_sha],
                "every sample covers the protected primary and the pre-existing receiver");
              samples.push({ at: new Date().toISOString(), primary: reading.primary, peer: upstream, health, state: reading.state });
              return reading.state.amount;
            });
            windows.push({ report: window.report, samples });
            return window;
          };
          const first = await measure(1, due.deployed_at);
          eq(first.report.value, 1, "a healthy pair serves the wrong amount");
          eq((await observe({ ...pins, boundary_sha256: digest("a different pair"), report: first.report })).status, 409,
            "a signed miss cannot be transferred to a different installation");
          eq((await observe({ ...pins, report: first.report })).status, 200, "admit the signed paired miss");
          const missed = (await plan()).body.observation, miss = missed?.measurement?.incident?.miss;
          if (!miss) throw new Error("No retained paired miss");
          eq([missed?.observation, missed?.measurement?.sha256, (await requestDetail())?.outcome_history?.state],
            ["missed", first.sha256, "missed"], "owner and requester see the same miss");
          const blocked = await plan("staging");
          eq([blocked.status, blocked.body.ready, blocked.body.approval], [200, false, undefined],
            "the missed preview prevents staging despite both healthy installations");
          const journalBeforeConsent = journal(primary);
          const adjustment = { subject_sha256: order_sha256, service_evidence_sha256: digest(JSON.stringify(windows[0]!.samples)),
            adjustment_sha256: digest(JSON.stringify(["loki.writer.adjustment/1", order_sha256, 301, 302])) };
          const repair = { ...pins, repair: { miss, reference: "fixture-paired-order-amount", local_adjustment: adjustment } };
          eq((await observe(repair, person)).status, 403, "a requester cannot authorize the repair");
          const otherReceipt = { ...receipt, assignment_sha256: digest("another assignment") };
          eq((await observe(repair)).status, 400, "the client cannot supply its own adjustment pins");
          eq([journal(primary), state()], [journalBeforeConsent, original], "denied repair leaves the order and journal unchanged");
          const timeline = () => journalRows().filter(row => row.data.boundary_sha256 === due.boundary_sha256);
          const correction = await enrollCorrection(program, target, environment, pins, miss, first.sha256,
            repair.repair.reference, adjustment, {
              read(token, record) {
                if (!orders?.query("select 1 from orders where identity=? and order_sha256=?").get(identity, order_sha256)) return "conflict";
                const row = state();
                if (row.amount === 301 && !row.adjustments) return "pending";
                return row.amount === 302 && row.adjustments === 1 && row.action_sha256 === token && row.repair === record
                  ? "applied" : "conflict";
              },
              write(token, record, current) {
                if (!current() || orders?.query(`update orders
                  set amount=302, adjustments=1, action_sha256=?, repair=?, applied_at=?
                  where identity=? and order_sha256=? and amount=301 and adjustments=0 and action_sha256 is null`)
                  .run(token, record, new Date().toISOString(), identity, order_sha256).changes !== 1)
                  throw new Error("Stale order or repair authorization");
              },
            }, plan);
          const clock = Date.now, filed = journal(primary);
          try {
            const late = Date.parse(missed!.measurement!.expires_at) - clock() + 1000;
            Date.now = () => clock() + late;
            const aged = (await plan()).body.observation;
            eq([aged?.observation, aged?.promotion_hold, aged?.correction, (await requestDetail())?.outcome_history?.state],
              ["missed", "missed", undefined, "missed"], "an expired miss stays missed for owner and requester and offers no correction");
            eq([(await correction.send("apply")).status, state(), correction.counts.attempts, journal(primary)],
              [409, original, 0, filed], "a direct apply request on an expired miss is refused");
          } finally { Date.now = clock; }
          const noWrite = async (why: string, extra: object = {}) => {
            const previous = journal(primary);
            const refused = await correction.send("apply", extra);
            eq([refused.status, state(), correction.counts.attempts, journal(primary)], [409, original, 0, previous], why);
          };
          await noWrite("another assignment cannot apply the order correction", { receipt: otherReceipt });
          const restoreConsent = queueProbe(db);
          try {
            eq(db.query("delete from actions where org_id=? and kind='goal.plan' and json_extract(detail,'$.item')=?")
              .run(org, item).changes, 1, "withdraw only the exact original approval");
            await noWrite("an offer cannot substitute for the original plan consent");
          } finally { restoreConsent(); }
          const restoreScope = queueProbe(db);
          try {
            db.query("delete from member_scopes where org_id=? and user_id='ada' and subject=?").run(org, peerRepo);
            await noWrite("withdrawn peer permission fences the already reviewed action");
          } finally { restoreScope(); }
          const pointer = join(primary, "rehearsal", target + ".preview.json");
          const savedPointer = readFileSync(pointer);
          try {
            writeFileSync(pointer, JSON.stringify({ ...JSON.parse(savedPointer.toString()), id: seed.id }));
            await noWrite("a changed installation cannot inherit repair consent");
          } finally { writeFileSync(pointer, savedPointer); }
          eq((await correction.send("apply")).status, 409, "an interrupted service reply stays unconfirmed");
          eq([correction.counts.attempts, correction.counts.writes], [1, 1], "the interrupted reply followed exactly one attempt and one write");
          const pending = (await plan()).body.observation?.measurement?.incident;
          if (!pending?.repair) throw new Error("Missing paired repair reference");
          const decision = pending.repair;
          eq([pending.state, decision.by, (await plan("staging")).body.ready],
            ["awaiting_observation", "owner", false], "lost reply cannot authorize staging");
          const [initial, hold, authorized] = timeline();
          if (!initial || !hold || !authorized || typeof hold.data.action_sha256 !== "string")
            throw new Error("Missing signed paired repair authorization");
          eq([initial.id, hold.data.act, hold.data.miss_record, authorized.id, authorized.data.promotion],
            [miss, "outcome_promotion", miss, decision.record, hold.id], "the original missed window binds the repair");
          const granted = await observationAuthority(program, target, receipt);
          if (!granted?.()) throw new Error("Missing current paired preview authority");
          await requireRepairAction(program, target, receipt, assignment, due.boundary_sha256, miss, decision.record, primary, granted);
          const after = state();
          eq([after.amount, after.action_sha256, after.repair, after.adjustments, correction.counts.writes],
            [302, hold.data.action_sha256, decision.record, 1, 1], "the service committed once before losing the reply");
          orders.close();
          hub.close(); hub = openOwner(); db = hub.db.$client;
          orders = new Database(orderPath, { readwrite: true });
          const observed = await correction.reopen(hold.data.action_sha256, hold.id);
          const effect = observed.record, reopenedOrder = state();
          eq(reopenedOrder, after, "a restarted owner reconciles one durable correction with no repeated write");
          const recordedEffect = timeline().find(row => row.trusted && row.id === effect && row.data.act === "outcome_repair_effect");
          if (!recordedEffect || recordedEffect.at !== observed.observed_at) throw new Error("Missing signed paired adjustment effect");
          const fresh = await measure(2, recordedEffect.at);
          eq(fresh.report.value, 0, "a fresh signed window reads the correction on the same pair");
          await correction.requireReadback(() => observe({ ...pins, report: fresh.report }));
          eq(timeline().length, 4, "no recovery journal entry without the original correction receipt");
          eq((await observe({ ...pins, report: fresh.report })).status, 200, "the owner admits the independent recovery");
          hub.close(); hub = openOwner(); db = hub.db.$client;
          const history = await plan(), recovered = history.body.observation, requester = await requestDetail();
          eq([recovered?.observation, recovered?.measurement?.sha256, recovered?.measurement?.incident?.miss,
            recovered?.measurement?.incident?.restored_by, recovered?.installation_sha256, requester?.rehearsal_delivery,
            requester?.outcome_history?.evidence_sha256, requester?.rehearsal_evidence?.incident?.miss_sha256],
            ["met", fresh.sha256, miss, recovered?.measurement?.record, due.installation_sha256, evidence, fresh.sha256, first.sha256],
            "restart retains the same request, preview, miss and recovery");
          eq((await plan("staging")).body.ready, true, "the recovered preview permits review of staging");
          eq(history.body.regression_example, { scope: "rehearsal", state: "available", evidence_sha256: fresh.sha256 },
            "a paired example requires owner consent");
          const consent = { target, environment, assignment_sha256: assignment, review_sha256: receipt.review_sha256,
            evidence_sha256: fresh.sha256 };
          const retain = () => call(hub, "POST", route + "/regression-example", { tok: "own", body: consent });
          const kept = await retain();
          eq([kept.status, kept.body.state, (await retain()).body,
            db.query("select count(*) n from actions where org_id=? and target=? and kind='learning.rehearsal_example'").get(org, item)],
            [200, "retained", kept.body, { n: 1 }], "exact consent keeps one example after replay");
          const windowKey = (n: number) => digest(JSON.stringify(["loki.request.observation/1", org, item, assignment, n]));
          const originalHistory = journal(primary);
          // Each listener reads through its own connection. Withhold one
          // owner decision on that connection, keeping both signed reports.
          for (const generation of [1, 2, "correction"] as const) {
            const withhold = (connection: typeof db) => eq(generation === "correction"
              ? connection.query("delete from actions where org_id=? and target=? and kind='goal.correction_observed'").run(org, item).changes
              : connection.query(`delete from actions where org_id=? and target=? and kind='goal.observation_reserved' and result=?`)
                .run(org, item, windowKey(generation)).changes, 1, "withhold only owner receipt " + generation);
            const restoreOwner = queueProbe(db);
            try {
              withhold(db);
              const damaged = await plan(), staging = await plan("staging");
              eq([damaged.status, damaged.body.receipt, damaged.body.observation, damaged.body.regression_example,
                staging.body.ready, staging.body.approval, (await retain()).status],
                [200, receipt, undefined, undefined, false, undefined, 409],
                "a missing owner receipt cannot support recovery, staging or a retained example");
            } finally { restoreOwner(); }
            const requesterDb = operatorApp.db.$client, restoreRequester = queueProbe(requesterDb);
            try {
              withhold(requesterDb);
              const damaged = await requestDetail();
              eq([damaged?.rehearsal_delivery, damaged?.outcome_history, damaged?.rehearsal_evidence],
                [evidence, undefined, undefined], "the requester retains installation history alone after losing a reservation");
            } finally { restoreRequester(); }
          }
          eq([(await plan()).body.regression_example, (await requestDetail())?.outcome_history, journal(primary), correction.counts.writes],
            [kept.body, requester?.outcome_history, originalHistory, 1], "the original reservations reopen the same recovery without another effect");
          eq(moves(), deployments, "recovery and learning never repeat any deployment");
          const withdrawal = await lostAccess();
          eq((await requestDetail())?.outcome_history, requester?.outcome_history, "the original grant reopens only its own result");
          const attributed = db.query(`select a.actor, r.actor role, r.kind from actions a left join actions r
            on cast(r.id as text)=a.result and r.org_id=a.org_id and r.target=a.target and r.ts=a.ts and r.kind=a.detail
            where a.org_id=? and a.target in (?,?) and a.kind='goal.owner_attribution' order by a.id`)
            .all(org, item, "program-" + program);
          eq(attributed, ["goal.start", "goal.plan", "goal.resume", "goal.rehearsal_reserved", "goal.rehearsal",
            "goal.observation_reserved", "goal.observation", "goal.correction_reserved", "goal.observation_repair",
            "goal.correction_armed", "goal.correction_observed", "goal.observation_reserved", "goal.observation",
            "learning.rehearsal_example"].map(kind => ({ actor: ownerLabel, role: "owner", kind })),
            "the named machine owner remains attributable on the exact role receipts through restart");
          if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") {
            const file = process.env.LOKI_ENTERPRISE_PAIRED_EVIDENCE;
            const example_sha256 = kept.body.example_sha256, recovery = recovered?.measurement?.record;
            if (!file || !isAbsolute(file) || realpathSync(dirname(file)) !== dirname(file) ||
                typeof example_sha256 !== "string" || !recovery || !requester) throw new Error("Missing scoped paired evidence destination or receipt");
            const operation = digest(JSON.stringify(["loki.writer.rehearsal/1", org, item, assignment, target, environment]));
            const owner_sql = db.transaction(() => {
              const actions = db.query(`select id,ts,actor,org_id,kind,target,result,detail from actions where org_id=? and target=?
                and kind in ('goal.rehearsal_reserved','goal.rehearsal','goal.observation_reserved','goal.observation',
                  'goal.observation_repair','learning.rehearsal_example') order by id limit 9`).all(org, item) as { kind: string }[];
              eq(actions.map(a => a.kind), ["goal.rehearsal_reserved","goal.rehearsal","goal.observation_reserved","goal.observation",
                "goal.observation_repair","goal.observation_reserved","goal.observation","learning.rehearsal_example"],
                "paired receipt retains exactly the original owner decisions");
              if (db.query("select 1 from queue_operation_keys where digest=?").get(windowKey(3)))
                throw new Error("Unexpected later paired observation.");
              return { org, intake: ownerIntake(program, result, true), reservation: readOwnerReservation(operation),
                review: readOwnerReservation(digest(JSON.stringify(["loki.writer.review/1", operation]))),
                actions, learning: readOwnerReservation(example_sha256), correction: correction.witness(),
                fence: readOwnerReservation(digest(JSON.stringify(["loki.writer.protected/1", org, item, assignment]))),
                head: readOwnerReservation(windowKey(0)),
                windows: [1, 2].map(n => readOwnerReservation(windowKey(n))),
                controls: { withdrawal, signature: sign(null, Buffer.from(JSON.stringify([
                  "loki.fixture.paired-withdrawal/1", withdrawal, due.boundary_sha256, recovery, example_sha256,
                ])), observerKey.privateKey).toString("hex") } };
            })();
            const ids = { scope: "offline_fixture", program, item_id: item, request_ref: request, assignment_sha256: assignment,
              goal_sha256: key, expectation_sha256: expectedOutcome, receiver_sha256: receiverPin, boundary_sha256: due.boundary_sha256,
              order_sha256, move_id: receipt.move_id, miss, repair: decision.record, effect, recovery, example_sha256 };
            const orderData = orders.serialize();
            const setups = [d, peerPath].map(dir => placeOf(dir).policy.targets.filter((t: { name: string }) => t.name === target));
            const bytes = JSON.stringify({ schema: "loki.fixture.paired-evidence/1", ...ids,
              writer_public_key: Buffer.from(signingKey.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex"),
              observer_public_key: observer.public_key, order_file_sha256: createHash("sha256").update(orderData).digest("hex"),
              journals: [primary, receiver].map((dir, i) => ({ repo: i ? peerRepo : repo, lines: readFileSync(join(dir, "ship.jsonl"), "utf8") })),
              receipt, output_text: result, composite_text: readFileSync(join(d, ".loki", "milestones", program + ".composite", "composite.json"), "utf8"),
              protected_text: readGit(bare, "cat-file", "blob", "refs/loki/rehearsal/merged"),
              archive_base64: installed.archive.toString("base64"),
              setups, configuration_sha256: digest(JSON.stringify(setups)), operator: agreement.owner,
              expected_amount: 302, recorded_at: new Date().toISOString(),
              order, before: original, after, reopened: reopenedOrder, windows, example: kept.body, requester, owner_sql }) + "\n";
            if (!orderData.length || orderData.length > 1024 * 1024 || Buffer.byteLength(bytes) > 512 * 1024 ||
                bytes.includes(T) || bytes.includes("PRIVATE KEY") || bytes.includes("lease_token"))
              throw new Error("Unexpected private fields or size in paired rehearsal evidence");
            writeFileSync(file + ".sqlite", orderData, { flag: "wx", mode: 0o600 });
            writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
            out.push("PAIRED_REHEARSAL " + JSON.stringify({ schema: "loki.fixture.paired-rehearsal/1", ...ids,
              evidence_sha256: digest(bytes) }));
          }
        }
        eq(unchanged(), before, "delivery never writes the peer, changes checkout refs or repeats lease, drive or finish");
      } finally { listener.stop(true); orders?.close(); }
    };
    const calls: string[] = [];
    let peerItem: string | undefined;
    let ownerPhase = "accept", finishCalls = 0, terminal: ReturnType<typeof snapshot> | undefined;
    let waiting: { revision: string; assignment: string } | undefined;
    let retainedApproval: { revision: string; assignment_sha256: string; outcome_id: string } | undefined;
    let interrupt = new AbortController(), pauseAfter = "", interruptedAt = "";
    let previousHandle: Record<string, unknown> | undefined;
    const stopAt = (point: string) => {
      if (point === pauseAfter) { interruptedAt = point; interrupt.abort(); }
    };
    let finishBody: Record<string, unknown> | undefined;
    const driveOwner = async () => {
      const inbox = await call(hub, "GET", "/v1/programs/assignments", { tok: "own" });
      const slot = (inbox.body.offers as Array<{ item_id: string; action: string; assignment_sha256: string; approved_revision?: string }> | undefined)
        ?.find(o => o.item_id === item);
      if (!slot || slot.action !== ownerPhase) return;
      if (ownerPhase === "review") {
        const shown = await call(hub, "GET", goalPath, { tok: "own" });
        // before the first Go the agreement shows as assigned; the second round's plan carries the one that Go confirmed (routes/programs.ts goal view)
        const later = twoRounds && resumes === 1;
        eq(shown.body.outcome_state, later ? "confirmed" : "absent", "only an exact Go confirms the agreement");
        const shownAgreement = (later ? shown.body.outcome : shown.body.assigned_outcome) as { id?: string } | undefined;
        ok(shown.body.waiting && shownAgreement?.id && shown.body.revision, "visible exact plan and original agreement");
        eq(shownAgreement?.id, expectedOutcome, "the original agreement is pinned with only the locally configured observer");
        if (observer) ok(!JSON.stringify(shownAgreement).includes(observer.public_key), "plan withholds the observer's raw key");
        if (twoRounds && resumes === 1) {
          stopAt("round-two");
          if (interruptedAt === "round-two" && pauseAfter === "round-two") return;
          const go = (revision: unknown) => call(hub, "POST", goalPath, { tok: "own", body: { go: true, revision, outcome_id: shownAgreement?.id } });
          ok(shown.body.revision !== firstRevision, "round two is a new exact plan");
          eq((await go(firstRevision)).status, 409, "the plan of round one cannot approve round two");
          eq(dispatches, 1, "nothing of round two ran before its own Go");
          eq((await go(shown.body.revision)).status, 200, "exact Go for round two");
          ownerPhase = "resume";
          return;
        }
        if (twoRounds) firstRevision = String(shown.body.revision);
        if (closePlanning) {
          waiting = { revision: String(shown.body.revision), assignment: slot.assignment_sha256 };
          stopAt("planning");
          return;
        }
        if ((writerPin || receiverPin) && peerPath && members) {
          eq((shown.body.workspace_approval as { members: unknown } | undefined)?.members, members, "Go shows the reviewed roster and exact starting commits");
          const go = (revision: unknown, tok = "own") => call(hub, "POST", goalPath, { tok, body: {
            go: true, revision, outcome_id: shownAgreement.id,
          } });
          eq((await go(digest("stale review"))).status, 409, "stale owner review cannot start the workspace");
          ok((await go(shown.body.revision, person)).status >= 400, "the operator cannot approve the machine owner's plan");
          await replaceWriter("review", async () => {
            eq((await go(shown.body.revision)).status, 409, "a moved peer checkout cannot inherit Go");
          });
          eq(dispatches, 0, "no write order ran before the exact owner approval");
        }
        await withCheckoutReplacement(d, fixture + "-replaced-metadata", async () => {
          const denied = await call(hub, "POST", goalPath, { tok: "own", body: { go: true,
            revision: shown.body.revision, outcome_id: shownAgreement?.id } });
          eq(denied.status, 409, "a replacement checkout cannot inherit the original owner decision");
        }, true, goalOrigin);
        const decision = { go: true, revision: shown.body.revision, outcome_id: shownAgreement?.id };
        const go = () => call(hub, "POST", goalPath, { tok: "own", body: decision });
        if (singleRehearsal) {
          const marker = { state: "pending_retention", item_id: item, operator: "ada", request_ref: "req-" + invocation,
            assignment_sha256: slot.assignment_sha256, revision: shown.body.revision, outcome_id: shownAgreement?.id };
          const retain = (body: object, tok = "own") => call(hub, "POST", goalPath, { tok, body: {
            repo: fixture, ...decision, retain_only: true, ...body,
          } });
          const fromInbox = (which: string, pin = slot.assignment_sha256, tail = "") =>
            call(hub, "GET", goalPath + "?repo=" + encodeURIComponent(which) + "&assignment=" + pin + tail, { tok: "own" });
          for (const selector of [repo, fixture]) {
            const matched = await fromInbox(selector);
            eq([matched.status, matched.body.assignment_work?.item_id, matched.body.revision],
              [200, item, shown.body.revision], "both the scoped repository and registered checkout identify the same approved assignment");
          }
          for (const res of [await fromInbox(repo, digest("unknown assignment")), await fromInbox("other/repo"),
              await fromInbox(repo, slot.assignment_sha256, "&repo=" + encodeURIComponent(fixture)),
              await fromInbox(repo, slot.assignment_sha256, "&assignment=" + slot.assignment_sha256)])
            eq([res.status, res.body.assignment_work], [404, undefined], "a conflicting selector cannot choose or disclose another assignment");
          eq((await retain({})).status, 409, "retention alone cannot create a plan approval");
          const restorePlan = queueProbe(db, "goal.plan");
          try {
            const interrupted = await go();
            eq([interrupted.status, interrupted.body.code, dispatches], [500,"write_failed",0],
              "Go reaches the checkout but the SQL approval reply cannot confirm it");
          } finally { restorePlan(); }
          const pending = (await call(hub, "GET", goalPath, { tok: "own" })).body;
          eq([pending.waiting, pending.revision, pending.decision_readback], [false,null,marker],
            "a fresh owner read confirms only the exact original approval and pending SQL receipt");
          const file = join(d, ".loki", "milestones", key.slice(0,16) + ".json"), recordedBytes = readFileSync(file, "utf8");
          eq((await retain({ revision: digest("unrelated approval") })).status, 409, "another revision cannot request retention");
          ok((await retain({}, person)).status >= 400, "the scoped operator cannot retain the owner decision");
          await withCheckoutReplacement(d, fixture + "-retain-replaced", async () => {
            eq((await retain({})).status, 409, "changed checkout cannot retain the original approval");
          }, true, goalOrigin);
          const confirmed = { ...marker, state: "retained" };
          for (const attempt of [await retain({}), await retain({})])
            eq([attempt.status, attempt.body.decision_readback], [200, confirmed], "one exact idempotent retention");
          eq([(await call(hub, "GET", goalPath, { tok: "own" })).body.decision_readback, readFileSync(file, "utf8"), dispatches],
            [confirmed,recordedBytes,0], "readback cannot write the plan again or dispatch work");
          retainedApproval = { revision: confirmed.revision, assignment_sha256: confirmed.assignment_sha256, outcome_id: confirmed.outcome_id };
          ok((db.query("select count(*) n from actions where kind='goal.plan' and result='ok' and json_extract(detail,'$.item')=?")
            .get(item) as { n: number }).n === 1, "exactly one owner consent action");
        } else eq((await go()).status, 200, "exact owner Go");
        ownerPhase = "resume";
        stopAt("approved");
      } else {
        const action = ownerPhase;
        if (writerPin && action === "accept") {
          eq((slot as { workspace?: unknown }).workspace, { workspace_sha256: writerPin, members }, "owner inbox shows the exact workspace from operator intake");
          eq(dispatches, 0, "worker offer does not authorize write orders");
        }
        if (receiverView) {
          eq(["receiver" in slot && slot.receiver, "workspace" in slot], [receiverView, false],
            "owner sees the original read-only receiver on accept and resume");
          eq(dispatches, 0, "the receiver offer grants no execution without consent");
        }
        if ((writerPin || receiverPin) && action === "resume") {
          const invalid = await call(hub, "POST", "/v1/programs/assignments/" + slot.assignment_sha256 + "/start", { tok: "own",
            body: { action, approved_revision: digest("obsolete workspace approval") } });
          ok(invalid.status >= 400 && !invalid.body.request_id, "resume cannot use a different approved workspace plan");
          eq(dispatches, 0, "stale continuation dispatches nothing");
        }
        eq((await call(hub, "POST", "/v1/programs/assignments/" + slot.assignment_sha256 + "/start", { tok: "own",
          body: { action, ...(slot.approved_revision ? { approved_revision: slot.approved_revision } : {}) } })).status, 200, "owner " + action);
        ownerPhase = action === "accept" || (twoRounds && ++resumes === 1) ? "review" : "finished";
      }
    };
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const route = new URL(url).pathname;
      calls.push(route);
      const headers = new Headers(init.headers);
      headers.set("host", "127.0.0.1");
      const response = await hub.app.fetch(new Request(url, { ...init, headers }), LOOP);
      if (response.status === 200 && (route === "/v1/queue/lease" || route === path + "/goal/continue")) {
        const value = await response.clone().json() as Record<string, unknown>;
        if (previousHandle) {
          const stale = await call(hub, "POST", path + "/heartbeat", { tok: worker, body: previousHandle });
          eq(stale.status, 409, "the previous process is fenced after the same worker rejoins");
          const repeat = await call(hub, "POST", path + "/goal/continue", { tok: worker, body: JSON.parse(String(init.body)) });
          eq(repeat.status, 409, "one readback authorizes at most one continuation");
        }
        previousHandle = { lease_token: value.lease_token, lease_epoch: value.lease_epoch };
        if (route === "/v1/queue/lease") {
          if (receiverPin) {
            const otherEpoch = await call(hub, "POST", path + "/heartbeat", { tok: worker,
              body: { ...previousHandle, lease_epoch: Number(value.lease_epoch) + 1 } });
            eq(otherEpoch.status, 409, "a different epoch cannot renew the receiver lease");
          }
          if (rivalItem) {
            const rival = await call(hub, "POST", "/v1/queue/lease", { tok: worker, body: {
              owner: "local-goal-worker", repo, kinds: ["goal"], goal: { item: rivalItem }, lease_seconds: 120,
              operation_id: digest(JSON.stringify(["loki.local-goal/1", "lease", repo, rivalItem])),
            } });
            ok(!rival.body.item && !rival.body.lease_token, "a second goal cannot reserve any checkout in the existing workspace");
            eq(db.query("select state,lease_epoch from queue_items where id=?").get(rivalItem), { state: "queued", lease_epoch: 0 }, "overlapping request stays queued");
            const independent = await call(operatorApp, "POST", "/v1/start", { tok: person, body: { target: peerRepo + "#27", repo: peerRepo } });
            eq([independent.status, independent.body.queued], [200, true], "ordinary peer work can queue during the workspace lease");
            peerItem = independent.body.item_id as string;
            const competing = await call(hub, "POST", "/v1/queue/lease", { tok: worker, body: {
              owner: "general-worker", repo: peerRepo, kinds: ["start"], lease_seconds: 120,
            } });
            ok(!competing.body.item && !competing.body.lease_token, "a generic worker cannot acquire a different writer in the workspace");
            eq(db.query("select state,lease_epoch from queue_items where id=?").get(peerItem), { state: "queued", lease_epoch: 0 }, "the unrelated peer item stays queued");
          }
          stopAt("issued");
        }
      }
      if (response.status === 200 && route === path + "/goal") {
        const value = await response.clone().json() as Record<string, unknown>;
        if (value.state === "waiting" && ownerPhase === "accept") stopAt("claimed");
        if (value.state === "output") stopAt("output");
      }
      if (route === path + "/complete") {
        eq([++finishCalls, response.status], [1, 200], "one real committed HTTP finish");
        finishBody = JSON.parse(String(init.body));
        terminal = snapshot();
        throw new Error("Finish reply lost after commit");
      }
      return response;
    }) as unknown as typeof fetch;
    const run = () => queueCmd.runQueue(["work-goal", "--item", item, "--repo", repo], {
      lokiDir: join(d, ".loki"), out: () => {}, err: s => { errors.push(s); }, control: {
        env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_CONTROL_TOKEN: worker },
        fetchImpl, cwd: d, sleep: async () => { await driveOwner(); await new Promise(r => setTimeout(r, 25)); },
        stop: AbortSignal.any([interrupt.signal, AbortSignal.timeout(45_000)]),
      },
    });
    const errors: string[] = [];
    if (twoRounds && (writerRoster || receiverCase)) {
      // Round two is planned and held. A receiver or writer goal takes a Go for its first start only, so nothing
      // records a wait for it, in the drive that returned or after a Hub restart.
      const orders = writerRoster ? 2 : 1;
      eq([await run(), finishCalls, dispatches, laterRounds], [1, 0, orders, 1], "round two is planned and the worker stops: " + errors.join(" "));
      ok(errors.join(" ").includes("The assignment needs reconciliation."), "the worker is told why: " + errors.join(" "));
      const { programRecordPath } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
      const held = JSON.parse(readFileSync(programRecordPath(d, goal), "utf8"));
      eq([held.waves.length, held.asks.findLast((q: { kind: string }) => q.kind === "plan").answered], [2, null], "round two waits for a Go");
      const kinds = () => (db.query(`select kind from actions where target=? and kind in
        ('goal.start','goal.drive','goal.plan_wait','goal.resume','goal.output') order by id`).all(item) as { kind: string }[]).map(r => r.kind);
      const expected = ["goal.start", "goal.drive", "goal.plan_wait", "goal.resume", "goal.drive"];
      eq(kinds(), expected, "no wait is recorded for round two");
      hub.close();
      hub = openOwner();
      db = hub.db.$client;
      const after = await call(hub, "POST", status, { tok: worker, body: {
        repo, lease_operation_id: digest(JSON.stringify(["loki.local-goal/1", "lease", repo, item])),
        finish_operation_id: digest(JSON.stringify(["loki.local-goal/1", "finish", repo, item])),
      } });
      eq([after.body.state, kinds(), dispatches], ["reconcile", expected, orders], "a restarted Hub keeps it at reconcile and dispatches nothing");
      return;
    }
    for (const point of twoRounds ? ["round-two", "output"] : closePlanning ? ["planning"] : ownerSettlement ? ["output"] : ["issued", "claimed", "approved", "output"]) {
      pauseAfter = point;
      const rc = await run();
      eq([rc, interruptedAt, finishCalls], [130, point, 0], "lost CLI and Hub before finish at " + point);
      hub.close();
      hub = openOwner();
      db = hub.db.$client;
      interrupt = new AbortController();
      if (point === "round-two") {
        // The Hub stopped between the round's hold and its wait record. Only the exact held plan writes it again.
        const waits = () => db.query("select id,detail from actions where target=? and kind='goal.plan_wait' order by id").all(item) as { id: number; detail: string }[];
        const ask = () => call(hub, "POST", status, { tok: worker, body: {
          repo, lease_operation_id: digest(JSON.stringify(["loki.local-goal/1", "lease", repo, item])),
          finish_operation_id: digest(JSON.stringify(["loki.local-goal/1", "finish", repo, item])),
        } });
        const written = waits();
        eq(written.length, 2, "one wait for each round");
        db.query("delete from actions where id=?").run(written[1]!.id);
        pastRemoved(db);
        const markdown = join(d, ".loki", "milestones", key.slice(0, 16) + ".plan.md"), shownPlan = readFileSync(markdown);
        writeFileSync(markdown, "Replaced plan\n");
        try { eq([(await ask()).body.state, waits().length], ["reconcile", 1], "a changed held plan writes no wait"); }
        finally { writeFileSync(markdown, shownPlan); }
        eq([(await ask()).body.phase, waits().at(-1)?.detail], ["planning", written[1]!.detail], "the exact held plan rebuilds the same wait");
        eq([(await ask()).body.phase, waits().length], ["planning", 2], "and writes it once");
      }
      const original = snapshot();
      const statusBody = {
        repo, lease_operation_id: digest(JSON.stringify(["loki.local-goal/1", "lease", repo, item])),
        finish_operation_id: digest(JSON.stringify(["loki.local-goal/1", "finish", repo, item])),
      };
      const check = await call(hub, "POST", status, { tok: worker, body: statusBody });
      eq([check.body.state, check.body.phase, check.body.lease_epoch, check.body.lease_token],
        ["active", point === "issued" ? "leased" : point === "round-two" ? "planning" : point, 1, undefined], "reopen exactly the prior phase after " + point);
      if (point === "approved") {
        // A later round is a newly reviewed revision with its own Go. One decision per assignment made this conflict.
        const { retainedGoalDecision } = await import(join(CP, "server/routes/programs.ts"));
        const { actorStore } = await import(join(CP, "server/actor.ts"));
        const first = db.query("select id,org_id,target,detail from actions where kind='goal.plan' and result='ok' and json_extract(detail,'$.item')=?")
          .get(item) as { id: number; org_id: string; target: string; detail: string };
        const prior = JSON.parse(first.detail), revision = digest("second round plan");
        const request = Q.retainedOwnerGoal(db, invocation).goal_request, outcome = prior.decision.outcome_id;
        // Rolled back, never deleted: on Postgres a Hub that has read a row and then finds it gone takes the database to have gone back, and stops.
        const undo_second_decision = queueProbe(db);
        db.query("insert into actions(ts,org_id,actor,kind,target,result,detail) values (?,?,'owner','goal.plan',?,'ok',?)")
          .run(new Date().toISOString(), first.org_id, first.target, JSON.stringify({ ...prior, decision: { ...prior.decision, revision } }));
        const second = (db.query("select max(id) id from actions").get() as { id: number }).id;
        eq([retainedGoalDecision(db, request, prior.decision.revision, outcome), retainedGoalDecision(db, request, revision, outcome),
          retainedGoalDecision(db, request, digest("never reviewed"), outcome)], [first.id, second, null],
          "each reviewed revision has its own decision and the earlier one stays readable");
        const progress = actorStore.run({ kind: "owner", label: "owner" }, () => Q.goalAssignmentProgress(db, item)) as
          { phase?: string; plan_revision?: string } | undefined;
        eq([progress?.phase, progress?.plan_revision], ["approved", revision], "the latest decision is the one in force");
        undo_second_decision();
        // Round one runs, the resumed drive records a wait for round two, and only a new Go moves it on. Read from rows alone, as after a restart.
        const undo_second_round = queueProbe(db);
        const saved = (kind: string) => db.query("select actor,detail from actions where target=? and kind=? order by id desc limit 1")
          .get(item, kind) as { actor: string; detail: string };
        // The id comes back from the insert itself: the Postgres store reports no lastInsertRowid.
        const write = (actor: string, kind: string, target: string, result: string, detail: object) => (db.query(
          "insert into actions(ts,org_id,actor,kind,target,result,detail) values (?,?,?,?,?,?,?) returning id")
          .get(new Date().toISOString(), first.org_id, actor, kind, target, result, JSON.stringify(detail)) as { id: number }).id;
        const read = () => actorStore.run({ kind: "owner", label: "owner" }, () => Q.goalAssignmentProgress(db, item)) as
          { phase?: string; plan_revision?: string } | undefined;
        const identity = JSON.parse(saved("goal.start").detail), watch = "rq-00000000000000-aaaaaaaa", service = saved("goal.drive").actor;
        const resumed = write("owner", "goal.resume", item, "ok", { ...identity, watch_id: watch, approval_action: first.id,
          plan_revision: prior.decision.revision, hub_plan_sha256: digest("first round pin") });
        write(service, "goal.drive", item, "ok", { accepted_action: resumed, watch_id: watch, assignment_sha256: identity.assignment_sha256 });
        eq(read()?.phase, "executing", "a resumed drive with no wait is a run");
        write(service, "goal.plan_wait", item, "held", { assignment_sha256: identity.assignment_sha256, accepted_action: resumed,
          watch_id: watch, round: 2, record_sha256: digest("round two record") });
        eq([read()?.phase, read()?.plan_revision], ["planning", undefined], "the round wait asks for its own Go; the first Go does not answer it");
        write("owner", "goal.plan", first.target, "ok", { ...prior, decision: { ...prior.decision, revision } });
        eq([read()?.phase, read()?.plan_revision], ["approved", revision], "the new Go binds the new revision");
        write("owner", "goal.plan", first.target, "ok", prior);
        eq(read()?.phase, "reconcile", "an earlier revision cannot be approved a second time");
        eq(retainedGoalDecision(db, request, prior.decision.revision, outcome), null, "two decisions for one revision answer for neither");
        undo_second_round();
      }
      if (twoRounds && point === "output") {
        // A third round, written as rows alone: the output is read from the last drive, however many rounds there were.
        const Q3 = await import(join(CP, "server/routes/queue.ts")), { actorStore } = await import(join(CP, "server/actor.ts"));
        const undo_third_round = queueProbe(db);
        try {
          const saved = (kind: string) => db.query("select id,org_id,actor,target,detail from actions where (target=? or target=?) and kind=? order by id desc limit 1")
            .get(item, "program-" + key.slice(0, 16), kind) as { id: number; org_id: string; actor: string; target: string; detail: string };
          const [start, drive, plan, resume, output] = ["goal.start", "goal.drive", "goal.plan", "goal.resume", "goal.output"].map(saved);
          db.query("delete from actions where id=?").run(output!.id);
          const write = (actor: string, kind: string, target: string, result: string, detail: object) => (db.query(
            "insert into actions(ts,org_id,actor,kind,target,result,detail) values (?,?,?,?,?,?,?) returning id")
            .get(new Date().toISOString(), start!.org_id, actor, kind, target, result, JSON.stringify(detail)) as { id: number }).id;
          const identity = JSON.parse(start!.detail), prior = JSON.parse(plan!.detail), watch = "rq-00000000000000-cccccccc";
          const revision = digest("third round plan"), pin = digest("third round pin");
          write(drive!.actor, "goal.plan_wait", item, "held", { assignment_sha256: identity.assignment_sha256, accepted_action: resume!.id,
            watch_id: JSON.parse(resume!.detail).watch_id, round: 3, record_sha256: digest("third round record") });
          const approval = write("owner", "goal.plan", plan!.target, "ok", { ...prior, decision: { ...prior.decision, revision } });
          const third_resume = write("owner", "goal.resume", item, "ok", { ...identity, watch_id: watch, approval_action: approval, plan_revision: revision, hub_plan_sha256: pin });
          write(drive!.actor, "goal.drive", item, "ok", { accepted_action: third_resume, watch_id: watch, assignment_sha256: identity.assignment_sha256 });
          const third = { ...JSON.parse(output!.detail), watch_id: watch, plan_revision: revision, hub_plan_sha256: pin };
          write(output!.actor, "goal.output", item, "recorded", third);
          const read = actorStore.run(ten.resolveToken(hub.db, worker)!, () =>
            Q3.reopenWorkerOutput(db, Q3.retainedOwnerGoal(db, invocation).goal_assignment)) as { phase?: string; output?: object } | null;
          eq([read?.phase, read?.output], ["executing", third], "the output of a three round goal is that of its last drive");
        } finally { undo_third_round(); }
      }
      if (receiverPin) eq(check.body.receiver_sha256, receiverPin, "restart reopens only the same receiver digest");
      if (receiverPin && point === "output") {
        const rejoin = (tok = worker) => call(hub, "POST", path + "/goal/continue",
          { tok, body: { ...statusBody, continuation: check.body.continuation } });
        for (const tok of [person, admin, "own"]) {
          const denied = await rejoin(tok);
          ok(denied.status >= 400 && !denied.body.lease_token, "the original worker alone may reopen this lease");
        }
        const undo_incomplete_receiver_drive = queueProbe(db);
        try {
          db.query("delete from actions where target=? and kind='goal.output'").run(item);
          const unknown = await call(hub, "POST", status, { tok: worker, body: statusBody });
          eq([unknown.body.state, unknown.body.continuation, unknown.body.output], ["reconcile", undefined, undefined],
            "a drive without retained output cannot be replayed");
          eq((await rejoin()).status, 409, "a prior continuation cannot skip over an unknown effect");
        } finally { undo_incomplete_receiver_drive(); }
      }
      eq(snapshot(), original, "status must not change any durable state");
    }
    pauseAfter = "";
    if (twoRounds) {
      eq([await run(), finishCalls, dispatches], [0, 1, 2], "the same assignment finishes after both rounds: " + errors.join(" "));
      const history = db.query(`select kind,detail from actions where target=? and kind in
        ('goal.start','goal.drive','goal.plan_wait','goal.resume','goal.output','queue.complete') order by id`).all(item) as { kind: string; detail: string }[];
      eq(history.map(row => row.kind), ["goal.start", "goal.drive", "goal.plan_wait", "goal.resume", "goal.drive", "goal.plan_wait",
        "goal.resume", "goal.drive", "goal.output", "queue.complete"], "each round waits, resumes and drives once");
      eq((db.query("select count(*) n from actions where kind='goal.plan' and json_extract(detail,'$.item')=?").get(item) as { n: number }).n,
        2, "one owner decision for each round");
      const lastDrive = JSON.parse(history.filter(row => row.kind === "goal.drive").at(-1)!.detail).watch_id;
      eq(JSON.parse(history.find(row => row.kind === "goal.output")!.detail).watch_id, lastDrive, "the output is that of the last drive");
      eq((db.query("select state from queue_items where id=?").get(item) as { state: string }).state, "done", "the item is done");
      return;
    }
    const inbox = "/v1/programs/assignments";
    const exactInbox = async () => {
      const r = await call(hub, "GET", inbox + "?item=" + item, { tok: "own" });
      eq([r.status, r.body.lookup_item, r.body.offers, r.body.recovery_more, r.body.recent_more],
        [200, item, [], false, false], "exact owner inbox contains no competing offers or unrelated pages");
      return r.body;
    };
    if (ownerSettlement) {
      const recovery = async () => {
        const response = await call(hub, "GET", inbox, { tok: "own" });
        eq(response.status, 200, "owner recovery inbox");
        return (response.body.recovery as Record<string, unknown>[]).find(entry => entry.item_id === item);
      };
      const recent = async () => {
        const response = await call(hub, "GET", inbox, { tok: "own" });
        eq(response.status, 200, "fresh owner tab reads decision history");
        const rows = (response.body.recent_decisions ?? []) as Record<string, unknown>[];
        return rows.find(row => row.item_id === item);
      };
      const rediscover = async (kind: "planning_closure" | "settlement", assignment: string, review: string, result?: string) => {
        const history = snapshot(), finished_at = (history.row as Record<string, unknown>).finished_at;
        const verified = { item_id: item, kind, confirmed: true, assignment_sha256: assignment, review_sha256: review,
          program_id: key.slice(0, 16), repo, finished_at, ...(result ? { result_sha256: result } : {}) };
        const unavailable = { item_id: item, kind, finished_at, confirmed: false };
        eq(await recent(), verified, "lost tab recovers the exact decision without a cached receipt or another write");
        const exact = await exactInbox();
        eq([exact.recent_decisions, exact.completed_assignment], [[verified], undefined],
          "an exact lookup reopens the owner decision without claiming worker completion");
        for (const tok of [person, admin, worker]) {
          const foreign = await call(hub, "GET", inbox, { tok });
          ok(foreign.status >= 400 && !foreign.body.recent_decisions, "no decision history for a tenant user or worker");
        }
        const undo_withdrawn_decision_scope = queueProbe(db);
        try {
          db.query("delete from member_scopes where org_id=? and user_id='ada'").run(org);
          eq(await recent(), unavailable, "withdrawn operator access withholds all decision details");
          eq((await exactInbox()).recent_decisions, [], "exact lookup cannot disclose the withdrawn decision");
        } finally { undo_withdrawn_decision_scope(); }
        const undo_replacement_decision_scope = queueProbe(db);
        try {
          db.query(`insert into actions(ts,org_id,actor,kind,target,result,detail)
            select ts,org_id,actor,kind,target,result,detail from actions where org_id=? and target='ada'
              and kind='member.scope' and result='ok' order by id desc limit 1`).run(org);
          eq(await recent(), unavailable, "new identical scope cannot recover an earlier decision as current");
        } finally { undo_replacement_decision_scope(); }
        if (peerPath) await replaceWriter("recent", async () => {
          eq(await recent(), unavailable, "a same-path peer clone cannot inherit decision confirmation");
        });
        eq(await recent(), verified, "the original evidence reopens after a temporary hold");
        eq(snapshot(), history, "the recent list never repeats the owner decision");
        return unavailable;
      };
      if (closePlanning) {
        if (!waiting || !peerPath || !peerItem) throw new Error("missing first owner review or reserved peer");
        const { assignment, revision } = waiting;
        const route = inbox + "/" + assignment;
        const checkpoint = db.query("select actor,detail from actions where target=? and kind='goal.plan_wait' and result='held'").all(item) as { actor: string; detail: string }[];
        eq([checkpoint.length, checkpoint[0]?.actor], [1, "service:first@" + org], "only the original planner returned to owner review");
        const watch = JSON.parse(checkpoint[0]!.detail).start_watch;
        eq((await recovery())?.planning_close, undefined, "a live lease never offers closure after restart");
        db.query("update queue_items set lease_expires_at=? where id=?").run(new Date().toISOString(), item);
        const expired = (await recovery())?.planning_close as { review_sha256: string };
        ok(expired?.review_sha256, "unswept expired planning is reviewable");
        const takePeer = () => call(hub, "POST", "/v1/queue/lease", { tok: worker, body: {
          owner: "general-worker", repo: peerRepo, kinds: ["start"], lease_seconds: 120,
        } });
        ok(!(await takePeer()).body.item, "expiry holds both writers until owner review");
        const pending = await recovery(), preview = pending?.planning_close as { review_sha256: string };
        const review = preview?.review_sha256;
        ok(/^[0-9a-f]{64}$/.test(review) && expired.review_sha256 !== review, "swept expiry needs a fresh review");
        eq([pending?.assignment_sha256, pending?.phase, pending?.settlement, preview], [assignment, "reconcile", undefined,
          { review_sha256: review, worker: "first", lease_epoch: 1, plan_revision: revision, start_watch: watch }],
          "review pins the original unanswered revision and exact start");
        const close = (suffix = "close-planning", tok = "own", pin = review, base = route) =>
          call(hub, "POST", base + "/" + suffix, { tok, body: { item_id: item, review_sha256: pin } });
        const denied = async (attempt: ReturnType<typeof close>, reason: string) => {
          const r = await attempt;
          ok([403, 409].includes(r.status) && !r.body.closed, reason);
        };
        await denied(close("planning-closure"), "readback cannot release a pending reservation");
        for (const token of [person, worker, admin]) await denied(close("close-planning", token), "only the original machine owner can close");
        await denied(close("close-planning", "own", expired.review_sha256), "stale pre-sweep review refused");
        await denied(close("close-planning", "own", review, inbox + "/" + digest("other")), "wrong assignment refused");
        const held = snapshot();
        for (const alter of [
          () => db.query("delete from actions where target=? and kind='goal.plan_wait'").run(item),
          () => db.query("delete from actions where target=? and kind='goal.drive'").run(item),
          () => db.query("delete from actions where target='ada' and kind='member.scope'").run(),
          () => db.query("update actions set detail='{}' where target=? and kind='queue.hold'").run(item),
          () => db.query(`insert into actions(ts,org_id,actor,kind,target,result,detail)
            select ts,org_id,actor,'goal.output',target,'recorded','{}' from actions where target=? and kind='goal.start'`).run(item),
          () => db.query(`insert into actions(ts,org_id,actor,kind,target,result,detail)
            select ts,org_id,actor,kind,target,result,detail from actions where target=? and kind='goal.drive'`).run(item),
          () => priorPlan(8, { item, request_ref: invocation, assignment_sha256: assignment }),
        ]) {
          const undo_incomplete_planning = queueProbe(db);
          try {
            alter();
            eq((await recovery())?.planning_close, undefined, "missing authority or later evidence cannot prove planning only");
            await denied(close(), "review cannot replace missing proof");
          } finally { undo_incomplete_planning(); }
        }
        await replaceWriter("planning", () => denied(close(), "same-path replacement cannot release the original checkout"));
        const markdown = join(d, ".loki", "milestones", key.slice(0, 16) + ".plan.md");
        const originalPlan = readFileSync(markdown);
        writeFileSync(markdown, "Replaced plan\n");
        try { await denied(close(), "a changed displayed plan invalidates the same owner review"); }
        finally { writeFileSync(markdown, originalPlan); }
        const unexpected = join(peerPath, receiverPin ? "unexpected.txt" : peerFile);
        writeFileSync(unexpected, "unexpected change\n", { flag: "wx" });
        try { await denied(close(), "unreviewed peer effects hold"); }
        finally { unlinkSync(unexpected); }
        eq(snapshot(), held, "refusals do not change the original planning evidence");
        await close(); // lose the response after commit
        hub.close(); hub = openOwner(); db = hub.db.$client;
        const unavailable = await rediscover("planning_closure", assignment, review);
        const receipt = await close("planning-closure");
        eq([receipt.status, receipt.body], [200, { closed: true, item_id: item, assignment_sha256: assignment, review_sha256: review }],
          "owner can reopen the exact cancellation after Hub and worker restart");
        await denied(close(), "a second write never repeats closure");
        await denied(close("planning-closure", worker), "worker cannot adopt the private owner receipt");
        await denied(close("planning-closure", "own", digest("other")), "readback requires the original review");
        const undo_absent_planning_audit = queueProbe(db);
        try {
          db.query("delete from actions where target=? and kind='queue.goal_planning_closed'").run(item);
          eq(await recent(), unavailable, "the terminal marker cannot confirm a missing owner audit");
          await denied(close("planning-closure"), "cancelled state alone cannot replace a missing owner decision");
        } finally { undo_absent_planning_audit(); }
        eq(await recovery(), undefined, "the closed item left recovery");
        eq(db.query("select state,lease_epoch,lease_token_sha256 from queue_items where id=?").get(item),
          { state: "cancelled", lease_epoch: 1, lease_token_sha256: null }, "cancelled without another lease or worker completion");
        eq(db.query(`select kind,actor from actions where (target=? and kind in
          ('goal.drive','goal.resume','goal.output','queue.complete','queue.goal_planning_closed')) or kind='queue.finish_receipt' order by id`).all(item),
          [{ kind: "goal.drive", actor: "service:first@" + org }, { kind: "queue.goal_planning_closed", actor: "owner" }],
          "one planning drive and one separately attributed closure");
        eq([dispatches, finishCalls], [0, 0], "neither implementation nor worker completion ran");
        eq(((await takePeer()).body.item as { id?: string })?.id, peerItem, "the independent peer request may now take its own lease");
        return;
      }
      const effects = () => db.query(`select id,kind,actor,result,detail from actions
        where (target=? and kind in ('goal.drive','goal.output','queue.complete','queue.cancel'))
        or kind='queue.finish_receipt' order by id`).all(item) as { kind: string; detail: string }[];
      const originalEffects = effects();
      eq(originalEffects.map(event => event.kind), ["goal.drive", "goal.drive", "goal.output"],
        "only the original planning and execution drives produced one result");
      const bytes = originalEffects[2]!.detail, output = JSON.parse(bytes);
      const route = inbox + "/" + output.assignment_sha256;
      eq((await recovery())?.settlement, undefined, "an active lease cannot be settled by the owner");
      let beforeSweep: string | undefined;
      if (receiverPin) {
        const foreign = "independent-pool";
        ten.createOrg(hub.db, { id: foreign });
        const observer = ten.createToken(hub.db, { orgId: foreign, name: "other-worker", role: "worker" });
        const triggerSweep = () => call(hub, "POST", "/v1/queue/lease", { tok: observer.token, body: {
          owner: "foreign-worker", kinds: ["proof"],
        } });
        // The CLI and Hub have already restarted. The seal on disk cannot
        // substitute for a live worker's missing authorization of the output.
        const beforeLoss = snapshot();
        const missingAfterExpiry = async (first: "poll" | "cancel") => {
          const undoMissing = queueProbe(db);
          try {
            db.query("delete from actions where org_id=? and target=? and kind='goal.output'").run(org, item);
            db.query("update queue_items set lease_expires_at=? where id=?").run(new Date().toISOString(), item);
            const missing = async () => {
              const prior = snapshot(), view = await exactInbox();
              const rows = view.recovery as Record<string, unknown>[], row = rows[0];
              eq([rows.length, row?.item_id, row?.phase, row?.assignment_sha256, row?.program_id, row?.output_hold],
                [1, item, "reconcile", output.assignment_sha256, key.slice(0, 16), {
                  reason: "missing_authorized_output", disposition: "reconcile_without_replay", worker: "first",
                  lease_epoch: 1, plan_revision: output.plan_revision, resume_watch: output.watch_id, receiver: receiverView,
                }], "the original owner can locate the exact uncertain drive and unchanged receiver");
              ok(row && !("settlement" in row) && !("planning_close" in row), "no decision is offered for an unknown effect");
              eq((await exactInbox()).recovery, rows, "repeat owner lookup preserves the unresolved output");
              const diagnostic = path + "?goal_evidence=" + output.assignment_sha256;
              const read = await call(hub, "GET", diagnostic, { tok: "own" });
              const localOnly = { state: "local_only", item_id: item, assignment_sha256: output.assignment_sha256,
                plan_revision: output.plan_revision, resume_watch: output.watch_id, receiver_sha256: output.receiver_sha256 };
              eq([read.status, read.body], [200, { goal_output_evidence: localOnly }],
                "the exact owner can corroborate the local seal without any admission or output disclosure");
              const denied = await call(hub, "GET", diagnostic, { tok: observer.token });
              ok(denied.status >= 400 && !denied.body.goal_output_evidence, "a foreign worker cannot inspect the local seal");
              const wrong = await call(hub, "GET", path + "?goal_evidence=" + "e".repeat(64), { tok: "own" });
              eq([wrong.status, wrong.body.goal_output_evidence], [404, undefined], "another assignment digest cannot inspect the seal");
              const statement = join(d, ".loki", "milestones", key.slice(0, 16) + ".composite", "composite.json");
              const original = readFileSync(statement);
              try {
                writeFileSync(statement, "{}\n");
                const unconfirmed = await call(hub, "GET", diagnostic, { tok: "own" });
                eq([unconfirmed.status, unconfirmed.body], [200, { goal_output_evidence: { ...localOnly, state: "unconfirmed" } }],
                  "changed local bytes remain unconfirmed without changing the missing-output hold");
              } finally { writeFileSync(statement, original); }
              for (const action of ["settle", "close-planning"]) {
                const refused = await call(hub, "POST", route + "/" + action, {
                  tok: "own", body: { item_id: item, review_sha256: digest(bytes) },
                });
                ok([403, 409].includes(refused.status), "the output digest alone cannot authorize " + action);
              }
              eq([snapshot(), effects(), dispatches, finishCalls], [prior, originalEffects.slice(0, 2), 1, 0],
                "lookup and refused decisions neither redispatch nor synthesize a result or terminal receipt");
            };
            await missing();
            if (first === "cancel") {
              const stop = { by: "reviewer", from: "cli" };
              const cancelled = await call(hub, "POST", path + "/cancel", { tok: "own", body: stop });
              eq([cancelled.status, cancelled.body.held], [200, true], "a stop request can be first to observe expiry");
              eq(db.query("select org_id,actor,result,detail from actions where target=? and kind='queue.cancel_requested'").all(item),
                [{ org_id: org, actor: "owner", result: "held", detail: JSON.stringify({ stop }) }],
                "preserve the attributed request without reporting a successful cancellation");
            }
            const swept = await triggerSweep();
            eq([swept.status, swept.body.item, (snapshot().row as Record<string, unknown>).held_cause],
              [200, null, "unknown_act"], "expiry holds the original drive without handing it to another worker");
            eq(db.query("select org_id,actor,result,detail from actions where target=? and kind='queue.hold'").all(item),
              [{ org_id: org, actor: "service:loki-hub", result: "held", detail: JSON.stringify({
                cause: "unknown_act", reason: ten.GOAL_REVIEW, transition: "expire",
                output_hold: { reason: "missing_authorized_output", disposition: "reconcile_without_replay" },
              }) }], "the original tenant retains exactly one explicit missing-output fence");
            await missing();
            db.query("insert into actions(ts,org_id,actor,kind,target,result,detail) values (?,?,?,'goal.output',?,'recorded',?)")
              .run(new Date().toISOString(), org, "service:first@" + org, item, bytes);
            const [late] = (await exactInbox()).recovery as Record<string, unknown>[];
            eq([late?.output_hold, late?.settlement, late?.planning_close, dispatches, finishCalls],
              [undefined, undefined, undefined, 1, 0], "even the original bytes arriving after expiry cannot authorize settlement");
          } finally { undoMissing(); }
          eq(snapshot(), beforeLoss, "the isolated loss probe restored the original lease and output");
        };
        await missingAfterExpiry("poll");
        await missingAfterExpiry("cancel");
        const undo_receiver_late_output = queueProbe(db);
        try {
          db.query("update queue_items set lease_expires_at=leased_at where id=?").run(item);
          const [lateOutput] = (await exactInbox()).recovery as Record<string, unknown>[];
          eq([lateOutput?.settlement, lateOutput?.output_hold], [undefined, undefined],
            "a late output cannot supply a settlement or a missing-output diagnosis");
          eq((await triggerSweep()).status, 200, "an expired receiver is fenced even if the output is late");
          const late = snapshot().row as Record<string, unknown>;
          eq([late.held_cause, !!late.last_error, (await recovery())?.settlement], ["unknown_act", true, undefined],
            "sweeping cannot discard the contradiction and revive a late output");
        } finally { undo_receiver_late_output(); }
        db.query("update queue_items set lease_expires_at=? where id=?").run(new Date().toISOString(), item);
        const preview = (await recovery())?.settlement as { review_sha256?: string; result_sha256?: string } | undefined;
        beforeSweep = preview?.review_sha256;
        ok(beforeSweep && preview?.result_sha256 === digest(bytes), "an expired lease can only offer its recorded output");
        const poll = await triggerSweep();
        eq([poll.status, poll.body.item, poll.body.lease_token], [200, null, undefined], "a different tenant can trigger expiry without taking this item");
        eq(db.query("select org_id,actor,result,detail from actions where target=? and kind='queue.hold'").all(item),
          [{ org_id: org, actor: "service:loki-hub", result: "held",
            detail: JSON.stringify({ cause: "unknown_act", reason: ten.GOAL_REVIEW, transition: "expire" }) }],
          "the Hub records exactly one expiry in the original tenant without the triggering worker's identity");
      } else {
        const stop = await call(hub, "POST", path + "/cancel", { tok: "own", body: {} });
        eq([stop.status, stop.body.held], [200, true], "cancellation after execution must hold the original work");
      }
      const held = snapshot(), row = held.row as Record<string, unknown>;
      eq([row.state, row.held_cause, row.result, row.lease_token_sha256, row.lease_expires_at, row.finished_at],
        ["queued", "unknown_act", null, null, null, null], "the hold fences execution without claiming nondispatch");
      const pending = await recovery(), preview = pending?.settlement as Record<string, unknown>;
      eq(pending?.planning_close, undefined, "a later execution drive cannot reuse the first planning checkpoint");
      eq([pending?.phase, pending?.assignment_sha256], ["reconcile", output.assignment_sha256], "review the original assignment");
      const review = preview?.review_sha256 as string;
      ok(typeof review === "string" && /^[a-f0-9]{64}$/.test(review), "owner review pin");
      const undo_older_owner_review = queueProbe(db);
      try {
        // A full inbox of newer disputes must not force resolving unrelated
        // work before the owner can reopen this exact review.
        const add = db.query(`insert into queue_items (id,kind,repo,ref,request,dedupe_key,state,created_at,updated_at,lease_epoch,org_id)
          values (?,'goal',?,?,'{}',?,'queued',?,?,1,?)`);
        const newer = new Date(Date.now() + 1000).toISOString();
        for (let i = 0; i < 50; i++) {
          const id = "q-00000000-0000-4000-8000-" + String(i).padStart(12, "0");
          add.run(id, repo, id, "newer-" + id, newer, newer, org);
        }
        const page = (await call(hub, "GET", inbox, { tok: "own" })).body;
        ok(page.recovery_more && !(page.recovery as { item_id: string }[]).some(r => r.item_id === item),
          "the retained settlement is outside the ordinary inbox page");
        eq((await exactInbox()).recovery, [pending], "the same review pin is available without clearing newer disputes");
      } finally { undo_older_owner_review(); }
      eq(preview, { review_sha256: review, result_sha256: digest(bytes), worker: "first", lease_epoch: 1, integrated_head: output.integrated_head,
        composite_sha256: output.composite_sha256, plan_revision: output.plan_revision,
        ...(receiverView ? { receiver: receiverView } : {}),
        ...(writerPin ? { workspace: { workspace_sha256: writerPin, members }, heads_sha256: output.heads_sha256 } : {}) },
        "preview identifies the original worker's retained output and reviewed workspace");
      const body = { item_id: item, review_sha256: review };
      const settle = (suffix = "settle", tok = "own", request = body, base = route) =>
        call(hub, "POST", base + "/" + suffix, { tok, body: request });
      const denied = async (reply: ReturnType<typeof settle>, why: string) => {
        const response = await reply;
        ok([403, 409].includes(response.status) && !response.body.settled && !response.body.result_sha256, why);
      };
      await denied(settle("settlement"), "readback cannot settle pending work");
      if (beforeSweep) {
        ok(beforeSweep !== review, "expiry changes the exact owner review");
        await denied(settle("settle", "own", { ...body, review_sha256: beforeSweep }), "the pre-sweep review cannot settle a later hold");
      }
      for (const tok of [person, admin, worker]) await denied(settle("settle", tok), "only the machine owner can settle");
      await denied(settle("settle", "own", { ...body, review_sha256: digest("stale") }), "stale review refused");
      await denied(settle("settle", "own", body, inbox + "/" + digest("other")), "wrong assignment refused");
      await withCheckoutReplacement(d, fixture + "-replacement", async () => {
        eq((await recovery())?.settlement, undefined, "a replaced checkout cannot offer the original settlement");
        eq((await exactInbox()).recovery, [], "a replaced checkout cannot locate the original assignment by item");
        await denied(settle(), "a reused checkout path does not authorize settlement");
      }, true);
      if (peerPath) await replaceWriter("settle", async () => {
        eq((await recovery())?.settlement, undefined, "a replacement peer cannot offer settlement");
        await denied(settle(), "a replacement peer cannot settle the original output");
      });
      const branch = "refs/heads/loki/prog-" + key.slice(0, 16);
      git(d, "update-ref", branch, "refs/heads/main", output.integrated_head);
      try {
        await denied(settle(), "a stale signed head cannot settle a different current branch tip");
      } finally { git(d, "update-ref", branch, output.integrated_head, "refs/heads/main"); }
      const dir = join(d, ".loki", "milestones", key.slice(0, 16) + ".composite");
      const statement = readFileSync(join(dir, "composite.json"), "utf8");
      eq(digest(statement), preview.composite_sha256, "the owner review identifies the exact signed bytes on disk");
      const signed = JSON.parse(statement);
      const step = signed.steps.find((s: { name: string }) => s.name === ".");
      eq([step.head, step.proofs.length], [preview.integrated_head, 1], "one sealed member at the reviewed head");
      if (receiverPin && peer && peerPath) {
        eq([output.receiver_sha256, signed.goal_context.receiver_sha256, signed.steps.length,
          output.workspace_sha256, output.heads_sha256, signed.workspace.pull_requests],
          [receiverPin, receiverPin, 1, undefined, undefined, false], "one actual writer and a signed receiver pin");
        eq(signed.workspace.members.map((m: {id:string; base:string; head:string}) => [m.id,m.base,m.head]),
          [[repo,primaryHead,step.head],[peerRepo,peer.start_sha,peer.start_sha]], "joint proof uses the unchanged authorized peer");
        eq(signed.workspace.observations.map((o: { phase: string; result: string; without?: string }) => [o.phase, o.result, o.without ?? null]),
          [["base","assertion",null],["final","pass",null],["without","assertion",repo]], "omitting the sole change fails the joint proof");
        eq([readGit(peerPath,"for-each-ref","--format=%(refname)","refs/heads/"),headOf(peerPath),
          readGit(peerPath,"status","--porcelain")], [peer.base_ref,peer.start_sha,""], "peer has no work branch, commit or edits");
        git(peerPath, "update-ref", branch, peer.start_sha, "0".repeat(40));
        try { await denied(settle(), "an unexpected peer program branch is ambiguous even at the original commit"); }
        finally { git(peerPath, "update-ref", "-d", branch, peer.start_sha); }
      }
      if (writerPin && peerPath && members) {
        const peerStep = signed.steps.find((s: { name: string }) => s.name === "fulfillment");
        eq(signed.steps.length, 2, "the signed result covers both writable members");
        eq([readGit(d, "show", step.head + ":" + file), readGit(peerPath, "show", peerStep.head + ":" + peerFile)],
          [paymentRule, shippingRule], "both current signed commits contain their actual changes");
        eq(signed.workspace.observations.map((o: { phase: string; result: string; without?: string }) => [o.phase, o.result, o.without ?? null]),
          [["base", "assertion", null], ["final", "pass", null], ["without", "assertion", repo],
           ["without", "assertion", peerRepo]], "independently run joint proof discriminates both changed inputs");
        const peerHead = signed.workspace.members.find((r: { id: string }) => r.id === peerRepo)?.head;
        eq(peerHead, peerStep.head, "observed peer head is the peer's signed step");
        const expectedHeads = digest(JSON.stringify(["loki.goal.writer-heads/1", [[members[0]!.alias, repo, step.head], [members[1]!.alias, peerRepo, peerHead]]]));
        eq([output.workspace_sha256, output.heads_sha256], [writerPin, expectedHeads], "worker output binds both ordered signed heads");
      }
      const proofPath = step.proofs[0].receipt;
      ok(/^receipts\/[a-zA-Z0-9_.-]+\.json$/.test(proofPath), "fixture proof is local to the composite");
      const child = join(dir, proofPath);
      const kept = readFileSync(child);
      try {
        writeFileSync(child, "{}");
        if (receiverPin) eq((await recovery())?.settlement, undefined, "missing signed bytes also withhold the owner preview");
        await denied(settle(), "a matching database result cannot substitute for the signed member bytes");
      } finally { writeFileSync(child, kept); }
      for (const damage of [
        () => db.query("delete from actions where target=? and kind='goal.output'").run(item),
        () => db.query("delete from actions where target=? and kind='goal.drive'").run(item),
        () => priorPlan(7, { item }),
        ...(receiverPin ? [
          () => db.query("update actions set actor='service:other-worker@independent-pool' where target=? and kind='queue.hold'").run(item),
          () => db.query(`insert into actions(ts,org_id,actor,kind,target,result,detail)
            select ts,org_id,actor,kind,target,result,detail from actions where target=? and kind='queue.hold'`).run(item),
          () => db.query(`insert into actions(ts,org_id,actor,kind,target,result,detail)
            select ts,org_id,actor,'queue.release',target,'requeued',detail from actions where target=? and kind='queue.hold'`).run(item),
          () => db.query("update queue_items set lease_epoch=2 where id=?").run(item),
          () => db.query("delete from member_scopes where org_id=? and user_id='ada' and subject=?").run(org, peerRepo),
          () => db.query("delete from queue_operation_keys where digest=?").run(digest(JSON.stringify(["loki.goal.receiver-grant/1", item]))),
          () => db.query(`insert into actions(ts,org_id,actor,kind,target,result,detail)
            select ts,org_id,actor,kind,target,result,detail from actions where org_id=? and target='ada'
              and kind='member.scope' and result='ok' order by id desc limit 1`).run(org),
        ] : []),
      ]) {
        const undo_disputed_goal = queueProbe(db);
        try {
          damage();
          const disputed = snapshot();
          const entry = await recovery();
          eq(entry?.settlement, undefined, "unconfirmed execution has no settlement action");
          if (receiverPin && !effects().some(row => row.kind === "goal.output")) {
            const [heldDrive] = (await exactInbox()).recovery as Record<string, unknown>[];
            eq([heldDrive?.output_hold, heldDrive?.planning_close], [undefined, undefined],
              "deleting a previously retained output cannot rewrite the sweep's original finding");
            await denied(settle("close-planning"), "a missing output cannot reopen planning closure");
          }
          await denied(settle(), "missing or conflicting evidence blocks settlement");
          eq(snapshot(), disputed, "failed settlement preserves disputed evidence");
        } finally { undo_disputed_goal(); }
      }
      eq(snapshot(), held, "no refused request changes the held work");
      eq((await recovery())?.settlement, preview, "restored original evidence reopens the original review");
      // Discard the response. Only the durable read route may establish the outcome after restart.
      await settle();
      hub.close();
      hub = openOwner();
      db = hub.db.$client;
      const committed = snapshot();
      await rediscover("settlement", output.assignment_sha256, review, digest(bytes));
      const receipt = await settle("settlement");
      eq([receipt.status, receipt.body], [200, { settled: true, item_id: item, assignment_sha256: output.assignment_sha256,
        review_sha256: review, result_sha256: digest(bytes) }], "lost response reopens the exact owner settlement");
      const closed = committed.row as Record<string, unknown>;
      eq([closed.state, closed.result, closed.lease_epoch, closed.attempts, closed.held_cause],
        ["done", bytes, 1, 0, null], "only the verified original output was settled");
      eq(db.query("select actor,result from actions where org_id=? and target=? and kind='queue.goal_settled'").all(org, item),
        [{ actor: "owner", result: "settled" }], "single separately attributed owner settlement");
      await denied(settle("settlement", worker), "worker cannot read the private owner acknowledgement");
      await denied(settle("settlement", "own", { ...body, review_sha256: digest("stale") }), "wrong review cannot reopen the receipt");
      eq((await settle("settlement")).body, receipt.body, "readback is stable");
      eq(snapshot(), committed, "readback does not write");
      eq(effects(), originalEffects, "no replay, fabricated cancellation, worker completion or worker finish receipt");
      eq([dispatches, finishCalls], [writerRoster ? 2 : 1, 0], "one dispatch per approved repository and no worker finish");
      if (receiverPin) {
        await receiverHistory(bytes, "settled");
        writeFileSync(child, "{}");
        try {
          await denied(settle("settlement"), "a stale owner acknowledgement cannot replace missing signed bytes");
          eq((await recent())?.confirmed, false, "lost receiver proof is visible as an unconfirmed decision only");
        } finally { writeFileSync(child, kept); }
        calls.length = 0;
        eq(await run(), 0, "the original worker can reopen a current owner settlement");
        eq(calls.splice(0), [status], "settlement confirmation never re-enters work");
        eq(snapshot(), committed, "readback leaves the owner decision unchanged");
        await receiverPreview(bytes);
      }
      if (writerPin) {
        const delivery = "/v1/programs/" + key.slice(0, 16) + "/plan-delivery";
        const review = await call(hub, "GET", delivery, { tok: "own" });
        eq([review.status, review.body.rehearsal, review.body.ready, review.body.approval],
          [200, true, false, undefined], "the confirmed writer composite alone cannot authorize a rehearsal without configured loopback targets");
        ok(review.body.held, "the rehearsal preview explains the hold");
        eq((await call(hub, "GET", delivery, { tok: person })).status, 403, "the operator cannot act as the owner in rehearsal review");
        // production is not a rehearsal: that address reads what was learned there, and offers nothing while no observer is enrolled
        const prod = await call(hub, "GET", delivery + "?environment=production", { tok: "own" });
        eq([prod.status, prod.body], [200, { program: key.slice(0, 16), environment: "production", held: "No production observer is enrolled in this goal's agreement.", saved_examples: [] }],
          "production is outside the rehearsal path");
        const forged = await call(hub, "POST", "/v1/programs/" + key.slice(0, 16) + "/rehearse", { tok: "own", body: {
          target: "orders", environment: "staging", review_sha256: digest("unoffered target"),
          assignment_sha256: output.assignment_sha256, workspace_sha256: output.workspace_sha256,
          heads_sha256: output.heads_sha256, composite_sha256: output.composite_sha256,
        } });
        ok([400, 409].includes(forged.status) && !forged.body.receipt, "the caller cannot invent a rehearsal approval");
        eq(snapshot(), committed, "held rehearsal cannot change the original writer result");
        if (rehearsal && peerPath) {
          if (!members || !observer || !observerKey || !observerPublic) throw new Error("writer rehearsal requires the approved members and independent fixture observer");
          const { placeOf } = await import(join(ROOT, "loki-ts/src/ship/environments.ts"));
          const { readInstalledWriterArchive } = await import(join(ROOT, "loki-ts/src/ship/providers.ts"));
          const { protectedWriterGroup } = await import(join(ROOT, "loki-ts/src/integrations/git_plain.ts"));
          const { execFileSync } = await import("node:child_process");
          const { readShip } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
          const program = key.slice(0, 16), target = "orders";
          const canonical = signed.composite_sha256 as string;
          const writerTerminal = digest(JSON.stringify(["loki.goal.writer-terminal/1", {
            assignment_sha256: output.assignment_sha256, workspace_sha256: writerPin, heads_sha256: output.heads_sha256,
            composite_sha256: output.composite_sha256,
          }, item, digest(bytes)]));
          const services = [
            { name: "api", alias: ".", repo, dir: d, file, head: step.head as string },
            { name: "fulfillment", alias: "fulfillment", repo: peerRepo, dir: peerPath, file: peerFile,
              head: signed.steps.find((s: { name: string }) => s.name === "fulfillment").head as string },
          ].map(service => ({ ...service, record: placeOf(service.dir).recordDir }));
          const groupRoot = join(services[0]!.record, "writer-groups"), bare = join(groupRoot, output.assignment_sha256 + ".git");
          const served_archives: { repo: string; deployment: string; archive_base64: string }[] = [];
          let protected_sha256 = "";
          // No checkout fallback. Stream one known regular file from the
          // installed archive, without extracting any paths or running code.
          const serving = (service: typeof services[number], environment: "preview" | "staging") => {
            const placed = readInstalledWriterArchive(service.record, target, environment);
            if (!placed || placed.commit !== service.head || placed.receipt_sha256 !== protected_sha256) return null;
            const body = execFileSync("tar", ["-xOf", "-", service.file], { input: placed.archive,
              env: { PATH: process.env.PATH }, timeout: 3000, maxBuffer: 4096 });
            const rule = writerContract(service.name === "api" ? "payment" : "fulfillment");
            return body.equals(Buffer.from(rule + "\n")) ? { ...placed, contract: body.toString("utf8").slice(0, -1) } : null;
          };
          let order: ReturnType<typeof writerOrder> | undefined;
          const order_sha256 = digest(JSON.stringify(["loki.fixture.writer-order/1", invocation, item]));
          const order_b_sha256 = digest(JSON.stringify(["loki.fixture.writer-order-b/1", invocation, item]));
          const orderPaths = ["/api/staging/orders", "/fulfillment/staging/orders"] as const;
          const orderRoles = ["payment", "fulfillment"] as const;
          const observations: { service: string; environment: string; commit: string | null; healthy: boolean }[] = [];
          const health = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
            const pathname = new URL(request.url).pathname;
            const dispatchPath = /^\/fulfillment\/staging\/orders\/([a-f0-9]{64})\/dispatch$/.exec(pathname);
            if (dispatchPath) {
              if (request.method !== "POST") return new Response("use POST", { status: 405 });
              const selected = dispatchPath[1]!;
              if (!order || (selected !== order_sha256 && selected !== order_b_sha256))
                return new Response("no staged order", { status: 404 });
              try {
                // Both active installations must still own the same order pair.
                // No service or order facts are taken from the request body.
                for (const [i, role] of orderRoles.entries()) {
                  const installed = serving(services[i]!, "staging");
                  const evidence = order.serviceRead(role);
                  if (!installed || request.headers.get("if-match") !== '"' + evidence.boundary_sha256 + '"' ||
                      installed.receipt_sha256 !== evidence.protected_sha256 || installed.commit !== evidence.artifact.head ||
                      installed.archive_sha256 !== evidence.artifact.archive_sha256 || installed.deployment !== evidence.artifact.deploy_id ||
                      installed.contract !== evidence.artifact.contract || evidence.artifact.repo !== services[i]!.repo)
                    return new Response("staged order boundary changed", { status: 412 });
                }
                const decision = order.dispatch(selected);
                return Response.json(decision, { status: decision.result === "refused" ? 409 : 200, headers: { "Cache-Control": "no-store" } });
              } catch (e) {
                // A held attempt is not evidence of a confirmed cancellation. The error says why it was held.
                return Response.json({ held: true, reason: "dispatch_unconfirmed", error: e instanceof Error ? e.message : String(e) },
                  { status: 409, headers: { "Cache-Control": "no-store" } });
              }
            }
            const orderIndex = orderPaths.findIndex(path => path === pathname);
            if (orderIndex >= 0) {
              if (request.method !== "GET") return new Response("read only", { status: 405 });
              if (!order) return new Response("no staged orders", { status: 404 });
              const service = services[orderIndex]!, installed = serving(service, "staging");
              if (!installed) return new Response("the original archive is unavailable", { status: 409 });
              const reading = order.serviceRead(orderRoles[orderIndex]!);
              if (reading.artifact.repo !== service.repo || reading.artifact.head !== installed.commit ||
                  reading.artifact.archive_sha256 !== installed.archive_sha256 || reading.artifact.deploy_id !== installed.deployment ||
                  reading.artifact.contract !== installed.contract)
                return new Response("the original service installation could not be confirmed", { status: 409 });
              return Response.json(reading, { headers: { "Cache-Control": "no-store" } });
            }
            const m = /^\/([^/]+)\/(preview|staging)\/health$/.exec(pathname);
            const service = services.find(s => s.name === m?.[1]), environment = m?.[2];
            if (!service || (environment !== "preview" && environment !== "staging")) return new Response("unknown fixture target", { status: 404 });
            const placed = serving(service, environment);
            const commit = placed?.commit ?? null, healthy = !!placed;
            observations.push({ service: service.repo, environment, commit, healthy });
            return new Response(healthy ? "ready" : "not installed", { status: healthy ? 200 : 503 });
          } });
          const stages: Record<string, unknown>[] = [];
          const readOwnerStage = (operation: string) => {
            const reservation = readOwnerReservation(operation);
            const review = readOwnerReservation(digest(JSON.stringify(["loki.writer.review/1", operation])));
            const actions = db.query(`select id,ts,actor,org_id,kind,target,result,detail from actions
                where org_id=? and target=? and result=? and kind in
                ('goal.rehearsal_reserved','goal.rehearsal_reconciled','goal.rehearsal') order by id limit 4`)
              .all(org, item, operation) as { id: number; ts: string; actor: string; org_id: string; kind: string;
                target: string; result: string; detail: string }[];
            return { reservation, review, actions };
          };
          const ownerStages: { environment: "preview" | "staging"; pending: ReturnType<typeof readOwnerStage>;
            committed: ReturnType<typeof readOwnerStage> }[] = [];
          const holds: { control: string; environment: string; status: number }[] = [];
          try {
            const environments = ["preview", "staging", "production"] as const;
            const configs = services.map(service => JSON.stringify({ production: { targets: [{
              name: target, provider: "rehearsal", environments, health_path: "/health",
              url: Object.fromEntries(environments.map(e => [e, `http://127.0.0.1:${health.port}/${service.name}/${e}`])),
            }] } }));
            const policyPaths = services.map(service => {
              mkdirSync(join(service.dir, ".loki"), { recursive: true });
              return join(service.dir, ".loki", "policies.json");
            });
            const getPlan = (environment: "preview" | "staging") => call(hub, "GET",
              delivery + "?target=" + target + "&environment=" + environment, { tok: "own" });
            const move = (approval: unknown, tok = "own") => call(hub, "POST", "/v1/programs/" + program + "/rehearse", { tok, body: approval });
            const journals = () => services.map(s => readShip(s.record));
            const before = journals();
            writeFileSync(policyPaths[0]!, configs[0]!);
            const absent = await call(hub, "GET", delivery, { tok: "own" });
            eq([absent.status, absent.body.ready, absent.body.approval], [200, false, undefined], "one configured writer cannot authorize either service");
            holds.push({ control: "target_missing", environment: "preview", status: absent.status });
            writeFileSync(policyPaths[1]!, configs[1]!);
            const setups = services.map(s => placeOf(s.dir).policy.targets.filter(t => t.name === target));
            const configuration_sha256 = digest(JSON.stringify(setups));
            const approval_sha256 = digest(JSON.stringify(["loki.writer.local-approval/1", org, item, program, target,
              output.assignment_sha256, writerPin, output.heads_sha256, canonical, writerTerminal, expectedOutcome, configuration_sha256]));
            const group = { assignment_sha256: output.assignment_sha256, workspace_sha256: writerPin, heads_sha256: output.heads_sha256,
              writer_terminal_sha256: writerTerminal, composite_sha256: canonical, approval_sha256,
              members: members.map((m, i) => ({ ...m, dir: services[i]!.dir, head: services[i]!.head })) };
            const inspect = protectedWriterGroup(groupRoot, group, "inspect", () => true);
            if (!inspect || inspect.current()) throw new Error("an uncommitted inspection must offer only a proposed writer group");
            protected_sha256 = inspect.receipt_sha256;
            const protected_members = inspect.receipt.members;
            const archives = protected_members.map(m => m.archive_sha256);
            eq(protectedWriterGroup(groupRoot, group, "advance", () => false), null, "no private ref can move without explicit authority");
            eq(protectedWriterGroup(groupRoot, { ...group, members: [...group.members].reverse() }, "inspect", () => true), null,
              "a reversed approved roster is not the verified group");
            const { planProgram } = await import(join(ROOT, "loki-ts/src/ship/program_deploy.ts"));
            const direct = await planProgram(d, { program, target, environment: "preview",
              composite_sha256: canonical, require_workspace_digest: true }, process.env);
            ok(!direct.ok, "direct deploy preflight without Hub terminal authority cannot approve the writer group");
            const early = await getPlan("staging");
            eq([early.status, early.body.ready, early.body.approval], [200, false, undefined], "staging needs this exact preview first");
            ok(early.body.held, "staging explains the missing preview");
            holds.push({ control: "preview_missing", environment: "staging", status: early.status });
            eq([journals(), observations.length], [before, 0], "held readbacks write nothing and issue no health probe");
            for (const environment of ["preview", "staging"] as const) {
              const review = await getPlan(environment), approval = review.body.approval;
              eq([review.status, review.body.ready, review.body.held], [200, true, null], "live authority offers the reviewed local " + environment);
              eq([review.body.protected_members, approval.protected_sha256], [protected_members, protected_sha256],
                "owner sees exact ordered bases, heads, trees and archive identities");
              eq(review.body.steps, signed.steps.map((s: { name: string; head: string }) => ({
                service: services.find(service => service.alias === s.name)?.repo, commit: s.head,
              })), "read-only plan shows both signed commits in order");
              eq([approval?.target, approval?.environment, approval?.assignment_sha256, approval?.workspace_sha256,
                approval?.heads_sha256, approval?.composite_sha256],
                [target, environment, output.assignment_sha256, writerPin, output.heads_sha256, canonical], "approval pins terminal identity and exact local stage");
              const untouched = journals(), probes = observations.length;
              const omitted = await move({ ...approval, protected_sha256: undefined });
              eq([omitted.status, omitted.body.move_id], [400, undefined], "an unpinned writer group cannot be approved");
              for (const key of ["review_sha256", "heads_sha256", "composite_sha256", "protected_sha256"]) {
                const stale = await move({ ...approval, [key]: digest("wrong " + key) });
                eq([stale.status, stale.body.move_id], [409, undefined], "a wrong " + key + " cannot authorize " + environment);
                holds.push({ control: key + "_stale", environment, status: stale.status });
              }
              const peerPolicy = policyPaths[1]!;
              writeFileSync(peerPolicy, JSON.stringify({ production: { targets: [] } }));
              try {
                const missing = await move(approval);
                eq([missing.status, missing.body.move_id], [409, undefined], "a removed member target invalidates the ready approval");
                holds.push({ control: "member_target_removed", environment, status: missing.status });
              } finally { writeFileSync(peerPolicy, configs[1]!); }
              const absentCheckout = join(T, fixture + "-absent-" + environment);
              renameSync(peerPath, absentCheckout);
              try {
                const missing = await move(approval);
                eq([missing.status, missing.body.move_id], [409, undefined], "a removed writer checkout invalidates the ready approval");
                holds.push({ control: "member_checkout_missing", environment, status: missing.status });
              } finally { renameSync(absentCheckout, peerPath); }
              eq([journals(), observations.length], [untouched, probes], "stale or partial review leaves no local effect");
              if (environment === "preview") ok(!existsSync(bare), "inspection and rejected decisions create no private forge");
              // Lose only the SQL completion, after the real signed move. The
              // reservation must survive and the original approval is spent.
              const operation = digest(JSON.stringify(["loki.writer.rehearsal/1", org, item, output.assignment_sha256, target, environment]));
              const audit = () => db.query(`select actor,kind,detail from actions where org_id=? and target=? and result=?
                and kind in ('goal.rehearsal_reserved','goal.rehearsal','goal.rehearsal_reconciled') order by kind`).all(org, item, operation);
              const reservation = () => db.query("select start_receipt from queue_operation_keys where digest=?").get(operation) as { start_receipt: string };
              const restoreCompletion = queueProbe(db, "goal.rehearsal");
              try {
                const interrupted = await move(approval);
                eq([interrupted.status, interrupted.body.move_id], [409, undefined], "the completion transaction did not commit");
              } finally { restoreCompletion(); }
              hub.close(); hub = openOwner(); db = hub.db.$client;
              const completed = journals(), checked = observations.length;
              const signedMove = completed[0]!.findLast(l => l.kind === "program" && l.environment === environment);
              if (!signedMove?.trusted || !signedMove.data["ok"]) throw new Error("missing signed writer move before reconciliation");
              const confirm = { ...approval, confirm_move: signedMove.id };
              const expectedReceipt = { ...approval, rehearsed: true, program, move_id: signedMove.id };
              const reserved = { actor: "owner", kind: "goal.rehearsal_reserved", detail: JSON.stringify(approval) };
              const pendingRow = reservation(), pendingBinding = JSON.parse(pendingRow.start_receipt);
              eq([audit(), pendingBinding.review_sha256, pendingBinding.move_id], [[reserved], approval.review_sha256, undefined],
                "the interrupted transaction leaves only the exact pending reservation");
              const pendingOwnerSql = readOwnerStage(operation);
              eq([pendingOwnerSql.reservation.start_receipt, pendingOwnerSql.actions.length, pendingOwnerSql.actions[0]?.detail],
                [pendingRow.start_receipt, 1, reserved.detail], "retain the exact original pending owner SQL");
              const pending = await getPlan(environment);
              eq([pending.status, pending.body.ready, pending.body.held, pending.body.review_only, pending.body.protected_members,
                pending.body.steps, pending.body.approval, pending.body.receipt, pending.body.observation],
                [200, false, null, confirm, protected_members, review.body.steps, undefined, undefined, undefined],
                "only the original signed move may be submitted for owner confirmation");
              const ownerOnly = await move(confirm, person), ordinary = await move(approval);
              const wrongMove = await move({ ...confirm, confirm_move: "ship-20000101T000000Z-aaaaaa" });
              const changed = { ...approval, review_sha256: digest("never reviewed") };
              const staleReview = await move({ ...changed, confirm_move: signedMove.id });
              // A matching SQL reservation and audit entry cannot replace the
              // approval actually signed into the parent deployment.
              const undo_stale_writer_review = queueProbe(db);
              try {
                db.query("update queue_operation_keys set start_receipt=? where digest=?")
                  .run(JSON.stringify({ ...pendingBinding, review_sha256: changed.review_sha256 }), operation);
                db.query("update actions set detail=? where org_id=? and target=? and result=? and kind='goal.rehearsal_reserved'")
                  .run(JSON.stringify(changed), org, item, operation);
                const stale = await getPlan(environment);
                ok([200, 409].includes(stale.status) && !stale.body.review_only && !stale.body.receipt && !stale.body.approval,
                  "the signed move must match the SQL review before it can be confirmed");
              } finally { undo_stale_writer_review(); }
              const peerRef = join(bare, "refs/heads/rehearsal/writer-1"), displacedRef = peerRef + ".hidden";
              renameSync(peerRef, displacedRef);
              let missingGroup;
              try {
                const missing = await getPlan(environment);
                ok([200, 409].includes(missing.status) && !missing.body.review_only && !missing.body.receipt && !missing.body.approval,
                  "an incomplete group cannot be offered for reconciliation");
                missingGroup = await move(confirm);
              } finally { renameSync(displacedRef, peerRef); }
              eq([ownerOnly.status, ordinary.status, wrongMove.status, staleReview.status, missingGroup.status],
                [403, 409, 409, 409, 409], "no implicit acceptance, role substitution, stale pin or missing writer");
              eq([audit(), reservation(), journals(), observations.length], [[reserved], pendingRow, completed, checked],
                "failed reconciliation does not reserve, move, redeploy or probe again");
              const reconciled = await move(confirm);
              eq([reconciled.status, reconciled.body], [200, expectedReceipt], "the owner acknowledges only the retained move");
              // A lost confirmation reply is recoverable from the committed SQL
              // receipt. Both request forms now reopen without another effect.
              hub.close(); hub = openOwner(); db = hub.db.$client;
              const replayed = await move(confirm);
              eq([replayed.status, replayed.body], [200, expectedReceipt], "the confirmed move reopens once after restart");
              const readback = await getPlan(environment), observed = readback.body.receipt;
              eq([readback.status, readback.body.ready, readback.body.approval, readback.body.review_only],
                [200, false, undefined, undefined], "a terminal stage reopens only as a receipt");
              ok(observed && typeof observed.move_id === "string", "there is one retained move to verify");
              eq(observed, { ...approval, rehearsed: true, program, move_id: observed.move_id }, "lost reply recovers only the original stage");
              const merged = protectedWriterGroup(groupRoot, group, "read", () => true);
              if (!merged?.current()) throw new Error("both protected writer refs must reopen after Hub restart");
              eq([merged.receipt_sha256, merged.receipt, readback.body.protected_members], [protected_sha256, inspect.receipt, protected_members],
                "identical approved private group on preview and staging");
              eq(readGit(bare, "remote"), "", "the private forge has no remote");
              eq(readGit(bare, "cat-file", "blob", "refs/loki/rehearsal/merged"), JSON.stringify(merged.receipt),
                "the native protected receipt binds every writer");
              const complete = journals();
              const parent = complete[0]!.findLast(row => row.id === observed.move_id && row.kind === "program");
              eq([parent?.trusted, parent?.by, parent?.environment, parent?.data["ok"], parent?.data["rehearsal"], parent?.data["writer_review_sha256"],
                parent?.data["writer_terminal_sha256"], parent?.data["composite_sha256"], parent?.data["writer_protected_sha256"]],
                [true, "owner", environment, true, true, approval.review_sha256, writerTerminal, canonical, protected_sha256],
                "signed parent binds the owner review, terminal and protected result");
              eq(parent?.data["writer_protected_members"], signed.steps.map((s: { name: string }) => {
                const member = protected_members.find(m => m.alias === s.name)!;
                return { step: s.name, tree: member.tree, archive_sha256: member.archive_sha256 };
              }), "the signed parent retains deployment order independently of the grant order");
              const children = services.map((service, n) => {
                const child = complete[n]!.findLast(row => row.kind === "deploy" && row.data["program_move"] === observed.move_id);
                eq([child?.trusted, child?.commit, child?.environment, child?.data["end"], child?.data["rehearsal"]],
                  [true, service.head, environment, "accepted", true], "signed child matches its installed local commit");
                const ref = "refs/heads/rehearsal/writer-" + n, member = protected_members[n]!;
                eq([readGit(bare, "rev-parse", ref), readGit(bare, "rev-parse", ref + "^{tree}"), readGit(service.dir, "rev-parse", member.base_ref)],
                  [service.head, member.tree, member.base_sha], "only the protected private ref advances to its signed descendant");
                const installed = serving(service, environment);
                if (!installed) throw new Error("no serving archive for " + service.repo);
                const { receipt_sha256, tree, archive_sha256, deployment, archive } = installed;
                eq([receipt_sha256, tree, archive_sha256, deployment, archive.equals(merged.archives[n])],
                  [protected_sha256, member.tree, member.archive_sha256, child!.id, true], "the provider serves the exact protected bytes");
                eq(child!.data["writer_protected"], { receipt_sha256, tree, archive_sha256 }, "child evidence names the protected installation");
                served_archives.push({ repo: service.repo, deployment, archive_base64: archive.toString("base64") });
                ok(observations.slice(probes).some(o => o.service === service.repo && o.environment === environment &&
                  o.commit === service.head && o.healthy), "this service answered health from its installed build");
                return { repo: service.repo, head: service.head, deploy_id: child!.id };
              });
              const reopened = await move(approval);
              eq([reopened.status, reopened.body], [200, observed], "an exact repeated request only reopens the receipt");
              eq(audit(), [
                { actor: "owner", kind: "goal.rehearsal", detail: JSON.stringify(expectedReceipt) },
                { actor: "owner", kind: "goal.rehearsal_reconciled", detail: JSON.stringify(confirm) }, reserved,
              ], "the original reservation has one owner confirmation and one completion");
              const confirmedBinding = JSON.stringify({ ...pendingBinding, move_id: signedMove.id, reconciled: true });
              eq(reservation().start_receipt, confirmedBinding, "the completed receipt requires the retained owner confirmation");
              for (const damage of ["audit", "flag"]) {
                const undo_lost_writer_confirmation = queueProbe(db);
                try {
                  if (damage === "audit") {
                    eq(db.query("delete from actions where org_id=? and target=? and result=? and kind='goal.rehearsal_reconciled'")
                      .run(org, item, operation).changes, 1, "remove only the owner confirmation");
                  } else {
                    eq(db.query("update queue_operation_keys set start_receipt=? where digest=? and start_receipt=?")
                      .run(JSON.stringify({ ...pendingBinding, move_id: signedMove.id }), operation, confirmedBinding).changes, 1,
                      "remove only the reconciliation flag");
                  }
                  const damaged = await getPlan(environment);
                  ok([200, 409].includes(damaged.status) && !damaged.body.receipt && !damaged.body.review_only &&
                    !damaged.body.approval && !damaged.body.observation, "a partial confirmation cannot become an ordinary completion");
                  eq([(await move(confirm)).status, (await move(approval)).status], [409, 409],
                    "neither replay can silently replace a missing confirmation " + damage);
                } finally { undo_lost_writer_confirmation(); }
              }
              eq([reservation().start_receipt, audit().length, journals(), observations.length], [confirmedBinding, 3, completed, checked],
                "confirmation and repeat readback do not deploy or probe again");
              const committedOwnerSql = readOwnerStage(operation);
              const confirmedActions = [
                reserved,
                { actor: "owner", kind: "goal.rehearsal_reconciled", detail: JSON.stringify(confirm) },
                { actor: "owner", kind: "goal.rehearsal", detail: JSON.stringify(expectedReceipt) },
              ];
              eq(committedOwnerSql.reservation.start_receipt, confirmedBinding, "retain the original completed reservation text");
              eq(committedOwnerSql.actions[0], pendingOwnerSql.actions[0], "the original owner reservation action survives reconciliation");
              eq(committedOwnerSql.actions.map(({ actor, kind, detail }) => ({ actor, kind, detail })), confirmedActions,
                "one original owner action, one scoped reconciliation, and one completed receipt");
              ok(committedOwnerSql.actions.every(({ id, ts, org_id, target, result }, i, rows) =>
                Number.isSafeInteger(id) && id > 0 && new Date(ts).toISOString() === ts &&
                org_id === org && target === item && result === operation &&
                (!i || (rows[i - 1]!.id < id && rows[i - 1]!.ts <= ts))), "the original owner SQL rows retain scope and chronology");
              ownerStages.push({ environment, pending: pendingOwnerSql, committed: committedOwnerSql });
              if (environment === "preview") {
                const peer = join(bare, "refs/heads/rehearsal/writer-1"), displaced = peer + ".absent";
                renameSync(peer, displaced);
                try {
                  ok(!merged.current(), "a missing protected writer invalidates the authority immediately");
                  eq(protectedWriterGroup(groupRoot, group, "read", () => true), null, "partial Git receipts cannot be reopened");
                  const uncertain = await move(approval);
                  eq([uncertain.status, uncertain.body.move_id, existsSync(peer)], [409, undefined, false],
                    "a repeated preview never repairs a partial group by advancing again");
                } finally { renameSync(displaced, peer); }
                ok(merged.current(), "the restored native receipt reopens both protected refs");
                const fence = digest(JSON.stringify(["loki.writer.protected/1", org, item, output.assignment_sha256]));
                const preview = digest(JSON.stringify(["loki.writer.rehearsal/1", org, item, output.assignment_sha256, target, environment]));
                const reservation = () => db.query("select start_receipt from queue_operation_keys where digest=?").get(fence);
                const expected = { start_receipt: JSON.stringify({ target, preview, protected_sha256 }) };
                eq(reservation(), expected, "one exact group reservation survives restart independently of target selection");
                for (const substitute of [null, { target: "elsewhere", preview, protected_sha256 },
                  { target, preview, protected_sha256: digest("unreviewed private group") }]) {
                  const undo_disputed_writer_group = queueProbe(db);
                  try {
                    if (substitute) db.query("update queue_operation_keys set start_receipt=? where digest=?").run(JSON.stringify(substitute), fence);
                    else db.query("delete from queue_operation_keys where digest=?").run(fence);
                    const lost = await getPlan("staging"), retry = await move(approval);
                    eq([lost.status, lost.body.approval, retry.status, retry.body.move_id], [409, undefined, 409, undefined],
                      "an absent or changed assignment reservation cannot authorize staging or replay preview");
                  } finally { undo_disputed_writer_group(); }
                  eq(reservation(), expected, "the original reservation is unchanged after restoring the control");
                }
              }
              eq(journals(), complete, "readback and exact replay add no deployment rows");
              stages.push({ environment, review_sha256: approval.review_sha256, move_id: observed.move_id, protected_sha256, children,
                reconciliation: { pending: pending.status, owner_only: ownerOnly.status, ordinary: ordinary.status,
                  wrong_move: wrongMove.status, stale_review: staleReview.status, missing_group: missingGroup.status,
                  reconciled: reconciled.status, replayed: replayed.status, no_redeploy: true } });
            }
            ok(journals().flat().every(row => row.environment !== "production"), "no production action or receipt exists");
            const staging = await getPlan("staging"), receipt = staging.body.receipt, due = staging.body.observation;
            eq([staging.status, receipt?.move_id, due?.observation, due?.next_generation, due?.goal_sha256,
              due?.expectation_sha256, due?.observer_sha256],
              [200, stages[1]?.move_id, "pending", 1, key, expectedOutcome, observerPublic.observer_sha256],
              "the configured independent observer opens the exact staged receipt");
            ok(typeof due?.boundary_sha256 === "string" && typeof due?.installation_sha256 === "string" &&
              typeof due?.release_sha256 === "string" && Number.isFinite(Date.parse(due?.deployed_at)), "the scoped installation boundary is available");
            ok(!JSON.stringify(staging.body).includes(observer.public_key), "the Hub exposes the observer digest only");
            eq(due.release_sha256, protected_sha256, "the goal window is bound to this exact approved release");
            const orderDir = join(realpathSync(T), fixture + "-order");
            mkdirSync(orderDir, { mode: 0o700 });
            const artifacts = orderRoles.map((role, i) => {
              const service = services[i]!, installed = serving(service, "staging");
              if (!installed || installed.archive_sha256 !== archives[i] || installed.deployment !== served_archives[i + 2]?.deployment)
                throw new Error("The staged order service archive could not be confirmed.");
              return { role, repo: service.repo, head: installed.commit, archive_sha256: installed.archive_sha256, deploy_id: installed.deployment, contract: installed.contract };
            });
            const identity = { order_sha256, order_b_sha256, protected_sha256, boundary_sha256: due.boundary_sha256,
              installation_sha256: due.installation_sha256, move_id: receipt.move_id, services: [artifacts[0]!, artifacts[1]!] as const };
            for (const contract of ["ready", shippingRule, paymentRule.replace('"maximum_refunds":1', '"maximum_refunds":2')]) {
              let refused = false;
              try {
                writerOrder(orderDir, { ...identity, services: [{ ...identity.services[0], contract }, identity.services[1]] }, { create: true }).close();
              } catch (e) { refused = e instanceof Error && e.message === "The staged order rules changed."; }
              ok(refused, "a readiness marker, an exchanged rule or a second refund cannot initialize the order service");
            }
            order = writerOrder(orderDir, identity, { create: true });
            const serviceLedger = () => {
              const read = order!.serviceEvidence();
              return [read.payment, read.fulfillment] as const;
            };
            const runOrderChild = (mode: "cancel" | "replay", exit: number) => {
              const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", join(ROOT, "tests/min/fixtures/writer-order.ts"), mode, orderDir], {
                timeout: 10_000, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LOKI_WRITER_FIXTURE_CHILD: "1" },
                stdin: Buffer.from(JSON.stringify(identity)), stdout: "pipe", stderr: "pipe",
              });
              eq(child.exitCode, exit, "the isolated order process records its expected exit");
              const result = JSON.parse(child.stdout.toString("utf8"));
              ok(result?.mode === mode && Number.isSafeInteger(result.pid) && result.pid > 0 && result.pid !== process.pid &&
                /^[a-f0-9]{64}$/.test(result.occurrence), "the new process reports the original occurrence");
              return { mode, pid: result.pid as number, exit: child.exitCode, occurrence: result.occurrence as string };
            };
            order.close();
            order = undefined;
            const cancelChild = runOrderChild("cancel", 73);
            order = writerOrder(orderDir, identity);
            const interrupted = serviceLedger();
            const captureLedgers = process.env.LOKI_ENTERPRISE_SIMULATION === "1";
            const interruptedLedgers = captureLedgers ? order.ledgerFiles() : null;
            const interruptedPayment = interrupted[0], interruptedFulfillment = interrupted[1];
            ok("cancellation" in interruptedPayment && interruptedPayment.cancellation?.id === cancelChild.occurrence &&
              interruptedPayment.cancellation.acknowledged === 0 && interruptedPayment.cancellation.attempts === 1,
              "the original cancellation remains in its durable outbox after the process interrupted");
            eq(interruptedFulfillment.rows.map(row => "shipments" in row && [row.status, row.shipments]),
              [["ready", 0], ["ready", 0]], "neither order was shipped during interruption");
            const origin = `http://127.0.0.1:${health.port}`;
            const tryShip = (which: string, pin = due.boundary_sha256) =>
              fetch(`${origin}${orderPaths[1]}/${which}/dispatch`, { method: "POST", headers: { "If-Match": '"' + pin + '"' },
                redirect: "error", signal: AbortSignal.timeout(5000) });
            const staleShipment = await tryShip(order_sha256, digest("replaced boundary"));
            eq(staleShipment.status, 412, "a different staging boundary cannot invoke fulfillment");
            await staleShipment.text();
            eq(serviceLedger(), interrupted, "the refused boundary cannot claim a dispatch attempt");
            const attemptPair = async () => {
              const requests = await Promise.all([tryShip(order_sha256), tryShip(order_b_sha256)]);
              const replies = await Promise.all(requests.map(async result => ({ status: result.status,
                decision: await result.json() as ReturnType<ReturnType<typeof writerOrder>["dispatch"]> })));
              eq(replies.map(({ status, decision: r }) => [status, r.order_sha256, r.result, r.reason, r.occurrence, r.acknowledged]), [
                [409, order_sha256, "refused", "pending_cancellation", cancelChild.occurrence, 0],
                [200, order_b_sha256, "shipped", "paid", null, null],
              ], "dispatch refuses A on the pending cancellation while it admits B");
              return replies;
            };
            const dispatch = await attemptPair();
            const pendingDispatch = serviceLedger();
            const pendingLedgers = captureLedgers ? order.ledgerFiles() : null;
            eq(pendingDispatch[0], interruptedPayment, "shipment attempts cannot acknowledge the refund");
            if (!("dispatches" in pendingDispatch[1])) throw new Error("No retained fulfillment attempts.");
            eq(pendingDispatch[1].dispatches, dispatch.map(r => r.decision), "the service recorded both exact dispatch decisions");
            eq(pendingDispatch[1].rows.map(row => "shipments" in row && [row.status, row.shipments]),
              [["ready", 0], ["shipped", 1]], "A was denied before cancellation delivery and B shipped exactly once");
            order.close();
            order = undefined;
            const replayChild = runOrderChild("replay", 0);
            const restart = { cancel: cancelChild, replay: replayChild };
            eq([replayChild.occurrence, replayChild.pid !== cancelChild.pid], [cancelChild.occurrence, true],
              "a distinct process reopens the same cancellation");
            order = writerOrder(orderDir, identity);
            const beforeServices = serviceLedger();
            const resumedDispatch = await attemptPair();
            eq(resumedDispatch, dispatch, "after cancellation replay both dispatch requests return the original decisions");
            eq(serviceLedger(), beforeServices, "reopening both decisions caused zero further shipments");
            const beforeLedgers = captureLedgers ? order.ledgerFiles() : null;
            const beforePayment = beforeServices[0], beforeFulfillment = beforeServices[1];
            ok("cancellation" in beforePayment && beforePayment.cancellation?.id === cancelChild.occurrence &&
              beforePayment.cancellation.acknowledged === 1 && beforePayment.cancellation.attempts === 2,
              "the original pending cancellation was acknowledged once after restart");
            eq(beforePayment.rows.map(row => "refunds" in row && [row.paid_minor, row.refunds, row.refunded_minor]),
              [[301, 1, 302], [700, 0, 0]], "one refund is durable while only the cancelled order still has a recorded mismatch");
            eq(beforeFulfillment.rows.map(row => "shipments" in row && [row.status, row.shipments]),
              [["cancelled", 0], ["shipped", 1]], "only B remains shipped after the original cancellation resumed");
            eq(order.replay(), cancelChild.occurrence, "another replay reads the same cancellation");
            eq(serviceLedger(), beforeServices, "another replay changes neither refund nor shipment ledger");
            const beforeEffect = order.evidence();
            eq([beforeEffect.state, beforeEffect.generation, beforeEffect.effect_sha256], ["held", 0, null], "one initially held order");
            const pins = { receipt, expectation_sha256: expectedOutcome, boundary_sha256: due.boundary_sha256 };
            const postObservation = (body: object, tok = "own") => call(hub, "POST", "/v1/programs/" + program + "/observation", { tok, body });
            const requestPath = "/v1/work/assigned-requests?" + new URLSearchParams({ item, request: "req-" + invocation });
            const requestHistory = async () => {
              const reading = await call(operatorApp, "GET", requestPath, { tok: person });
              const row = reading.body.requests?.[0];
              eq([reading.status, reading.body.requests?.length, row?.item_id, row?.phase, row?.agreement_sha256],
                [200, 1, item, "settled", expectedOutcome], "operator reopens the exact settled assignment independently of delivery");
              ok(!JSON.stringify(row).includes(observer.public_key) && !JSON.stringify(row).includes("worker_claim_sha256"),
                "operator history has no internal signing or worker identity");
              return row;
            };
            eq((await requestHistory()).outcome_history, undefined, "a healthy stage without a window carries no operator result");
            eq((await call(operatorApp, "GET", requestPath, { tok: admin })).status, 404, "a different requester cannot open this order");
            const deployed = () => journals().map(rows => rows.filter(row => row.kind === "program" || row.kind === "deploy"));
            const originalDeployments = deployed();
            type ServiceLedger = ReturnType<typeof serviceLedger>;
            const orderErrors = ([payment, fulfillment]: ServiceLedger) => {
              const [a, b] = payment.rows, [fulfillA, fulfillB] = fulfillment.rows;
              if (!a || !b || !fulfillA || !fulfillB || !("paid_minor" in a) || !("paid_minor" in b) ||
                  !("shipments" in fulfillA) || !("shipments" in fulfillB) || !("cancellation" in payment))
                throw new Error("Both independent service responses must name the original orders.");
              eq([a.order_sha256, b.order_sha256, fulfillA.order_sha256, fulfillB.order_sha256],
                [order_sha256, order_b_sha256, order_sha256, order_b_sha256], "both services identify both original orders");
              const cancellation = payment.cancellation;
              const cancelled = a.paid_minor === a.expected_minor && a.settled_minor === a.expected_minor &&
                a.refunds === 1 && a.refunded_minor === a.expected_minor && fulfillA.status === "cancelled" && fulfillA.shipments === 0 &&
                cancellation?.id === restart.cancel.occurrence && cancellation.order_sha256 === order_sha256 &&
                cancellation.amount_minor === a.expected_minor && cancellation.acknowledged === 1 && cancellation.attempts === 2;
              const normal = b.paid_minor === b.expected_minor && b.settled_minor === b.expected_minor &&
                b.refunds === 0 && b.refunded_minor === 0 && fulfillB.status === "shipped" && fulfillB.shipments === 1;
              return Number(!cancelled) + Number(!normal);
            };
            const observe = async (generation: number, notBefore: string) => {
              if (generation === 2 && Date.now() <= Date.parse(notBefore)) await Bun.sleep(2);
              const start = Date.now(), end = start + expectedAgreement!.window_seconds * 1000;
              ok(start >= Date.parse(notBefore) + Number(generation === 2), "the observation starts after the required boundary");
              const samples: { at: string; healthy: boolean; generation: number; effect_sha256: string | null; services: ServiceLedger }[] = [];
              for (let n = 0; n < observer.min_samples; n++) {
                await Bun.sleep(Math.max(0, start + Math.floor((end - start) * n / observer.min_samples) - Date.now()));
                const [payment, fulfillment, ...probes] = await Promise.all([...orderPaths.map(path => fetch(origin + path)),
                  ...services.map(service => fetch(`${origin}/${service.name}/staging/health`))]);
                if (!payment?.ok || !fulfillment?.ok) throw new Error("The original staged services did not answer independently.");
                const readings = [await payment.json(), await fulfillment.json()] as ServiceLedger;
                const actual = Date.now();
                eq(readings.map(row => [row.schema, row.order_sha256, row.order_b_sha256, row.protected_sha256,
                  row.boundary_sha256, row.installation_sha256, row.move_id, row.artifact]),
                  identity.services.map(artifact => ["loki.fixture.writer-service/1", identity.order_sha256, identity.order_b_sha256,
                    identity.protected_sha256, identity.boundary_sha256, identity.installation_sha256, identity.move_id, artifact]),
                  "the observer sees both orders on their exact original staged archives");
                const a = readings[0].rows[0];
                if (!a || !("adjustments" in a)) throw new Error("The retained amount adjustment could not be read.");
                eq([a.adjustments, a.repair_sha256], [generation - 1, order!.evidence().effect_sha256],
                  "the independently served payment revision agrees with the durable effect");
                ok(actual >= start && actual < end && probes.every(probe => probe.ok), "each sample sees both staged services healthy inside the window");
                for (const probe of probes) await probe.text();
                samples.push({ at: new Date(actual).toISOString(), healthy: true, generation: a.adjustments,
                  effect_sha256: a.repair_sha256, services: readings });
              }
              await Bun.sleep(Math.max(0, end - Date.now()));
              const observed = Date.now();
              ok(observed >= end, "the observer closes a complete elapsed window");
              const payload = { schema: "loki.outcome-window/1" as const, boundary_sha256: due.boundary_sha256, generation,
                started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString(), observed_at: new Date(observed).toISOString(),
                samples: samples.length, value: Math.max(...samples.map(sample => orderErrors(sample.services))), complete: true as const };
              // Repeated reads of the same two orders do not create further effects.
              const message = outcomeMessage(payload);
              const sha256 = digest(message);
              const samplesMessage = JSON.stringify(["loki.fixture.writer-samples/3", due.boundary_sha256, generation,
                order_sha256, order_b_sha256, services.map(service => service.head), archives, samples, sha256]);
              return { report: { ...payload, signature: sign(null, Buffer.from(message), observerKey.privateKey).toString("hex") },
                samples, sha256, samples_signature: sign(null, Buffer.from(samplesMessage), observerKey.privateKey).toString("hex") };
            };
            const beforeReport = await observe(1, due.deployed_at);
            eq([beforeReport.report.value, beforeReport.samples.every(sample => orderErrors(sample.services) === 1)], [1, true],
              "healthy services still expose the original cancelled order's wrong recorded amount");
            const attempt = { ...pins, report: beforeReport.report };
            const wrongBoundary = await postObservation({ ...attempt, boundary_sha256: digest("foreign installation") });
            const wrongReceipt = await postObservation({ ...attempt, receipt: { ...receipt, move_id: stages[0]?.move_id } });
            eq([wrongBoundary.status, wrongReceipt.status], [409, 409], "wrong boundary or receipt cannot record the signed report");
            eq((await getPlan("staging")).body.observation?.observation, "pending", "denials did not admit any observation");
            await postObservation(attempt);
            const missed = (await getPlan("staging")).body.observation;
            const issue = missed?.measurement?.incident;
            eq([missed?.observation, missed?.measurement?.value, missed?.measurement?.sha256, missed?.next_generation,
              issue?.state, issue?.miss], ["missed", 1, beforeReport.sha256, 2, "open", missed?.measurement?.record],
              "lost report reply reopens the independent miss");
            const replay = await postObservation(attempt);
            eq([replay.status, replay.body.observation?.measurement?.record], [200, issue.miss], "identical window reopens one record");
            eq(missed.promotion_hold, "missed", "the controller refuses promotion on a measured miss despite healthy services");
            const historyMiss = await requestHistory();
            eq([historyMiss.outcome_history?.state, historyMiss.outcome_history?.evidence_sha256,
              historyMiss.rehearsal_evidence?.installation_sha256, historyMiss.rehearsal_evidence?.incident],
              ["missed", beforeReport.sha256, due.installation_sha256, undefined], "the operator sees the exact local miss after retry");
            const intent = { subject_sha256: order_sha256, service_evidence_sha256: digest(JSON.stringify(beforeReport.samples)),
              adjustment_sha256: digest(JSON.stringify(["loki.writer.adjustment/1", order_sha256, 301, 302])) };
            const repairRequest = { ...pins, repair: { miss: issue.miss, reference: "fixture-reset-order-dispatch", local_adjustment: intent } };
            eq((await postObservation(repairRequest)).status, 400, "the operator cannot submit effect pins");
            const rowsForWindow = () => journals()[0]!.filter(r => r.data.boundary_sha256 === due.boundary_sha256);
            const serviceAuthority = (token: string, record: string) => {
              const line = rowsForWindow().find(row => row.trusted && row.id === record);
              if (line?.data.act !== "outcome_repair" || line.by !== "owner" || line.data.action_sha256 !== token ||
                  line.data.miss !== issue.miss || line.data.miss_sha256 !== beforeReport.sha256 ||
                  line.data.reference !== repairRequest.repair.reference) throw new Error("No signed owner correction");
              return { miss: issue.miss, miss_sha256: beforeReport.sha256, record, by: line.by,
                reference: repairRequest.repair.reference, reported_at: line.at };
            };
            const correction = await enrollCorrection(program, target, "staging", pins, issue.miss, beforeReport.sha256,
              repairRequest.repair.reference, intent, {
                read(token, record) {
                  const authority = serviceAuthority(token, record);
                  if (!order) return "conflict";
                  const row = order.evidence();
                  if (row.state === "held") return "pending";
                  return isDeepStrictEqual(row.effect?.authority, authority) ? "applied" : "conflict";
                },
                write(token, record, current) {
                  if (!order) throw new Error("Missing held order");
                  const groupProof = protectedWriterGroup(groupRoot, group, "read", () => true);
                  order.repair(serviceAuthority(token, record), () => current() && groupProof?.current() === true &&
                    services.every((s, i) => serving(s, "staging")?.deployment === served_archives[i + 2]!.deployment));
                },
              }, () => getPlan("staging"));
            eq((await correction.send("apply", { adjustment: { ...intent, subject_sha256: order_b_sha256 } })).status, 400,
              "the owner cannot change the subject to the normal order");
            const peerArchive = join(services[1]!.record, "rehearsal", "writer-" + served_archives[3]!.deployment + ".tar");
            const original = readFileSync(peerArchive);
            try {
              writeFileSync(peerArchive, Buffer.from(served_archives[2]!.archive_base64, "base64"));
              eq(serving(services[1]!, "staging"), null, "the correct Git pointer cannot substitute for its changed archive");
              const stale = await correction.send("apply");
              eq([stale.status, stale.body.observation], [409, undefined], "no repair credit after a staged archive swap");
              const replaced = await tryShip(order_b_sha256);
              eq(replaced.status, 412, "a swapped shipping archive cannot inherit an earlier dispatch receipt");
              await replaced.text();
            } finally { writeFileSync(peerArchive, original); }
            const grantKey = digest(JSON.stringify(["loki.goal.writer-grant/1", item]));
            const restoreGrant = queueProbe(db);
            try {
              eq(db.query("delete from queue_operation_keys where digest=?").run(grantKey).changes, 1, "withdraw the original grant");
              eq((await correction.send("apply")).status, 409, "a withdrawn grant fences the reviewed offer");
            } finally { restoreGrant(); }
            eq([order.evidence(), serviceLedger(), correction.counts.attempts], [beforeEffect, beforeServices, 0],
              "the refused corrections leave the original held order untouched");
            await correction.reserveOnly();
            eq([rowsForWindow().length, order.evidence(), serviceLedger()], [1, beforeEffect, beforeServices],
              "an interrupted owner reservation cannot change the original orders or authorize an effect");
            eq((await correction.send("resume")).status, 409, "a lost service reply must not confirm the intervention");
            const reference = await getPlan("staging");
            const recorded = reference.body.observation?.measurement?.incident;
            eq([reference.status, reference.body.observation?.observation, recorded?.state, recorded?.miss,
              recorded?.repair?.reference, recorded?.repair?.by], [200, "missed", "awaiting_observation", issue.miss,
              repairRequest.repair.reference, "owner"], "recording a reference does not claim a recovered application");
            const pendingHistory = await requestHistory();
            eq([pendingHistory.outcome_history?.state, pendingHistory.rehearsal_evidence?.incident?.state,
              pendingHistory.rehearsal_evidence?.incident?.miss_sha256, pendingHistory.rehearsal_evidence?.incident?.reported_at],
              ["missed", "awaiting_observation", beforeReport.sha256, recorded.repair.reported_at],
              "repair attribution cannot clear the requester's missed target");
            ok(!JSON.stringify(pendingHistory).includes(repairRequest.repair.reference), "repair reference remains private");
            const [initial, held, referenceRow] = rowsForWindow();
            if (!held || typeof held.data.action_sha256 !== "string") throw new Error("Missing staged hold");
            eq([initial?.id, held.data.act, held.data.reason, held.data.miss_record, referenceRow?.id, referenceRow?.data.promotion],
              [issue.miss, "outcome_promotion", "missed", issue.miss, recorded.repair.record, held.id], "owner approval binds the signed refusal");
            const beforeGrantChange = await observationAuthority(program, target, receipt);
            if (!beforeGrantChange?.()) throw new Error("Missing staged owner authority");
            await requireRepairAction(program, target, receipt, output.assignment_sha256, due.boundary_sha256,
              issue.miss, recorded.repair.record, services[0]!.record, beforeGrantChange);
            const withhold = queueProbe(db);
            try {
              eq(db.query("delete from queue_operation_keys where digest=?").run(grantKey).changes, 1, "remove grant after interrupted write");
              eq(beforeGrantChange(), false, "a previously bound terminal authority must recheck the live grant");
              eq((await correction.send("reconcile")).status, 409, "a changed grant cannot acknowledge the correction");
            } finally { withhold(); }
            const afterEffect = order.evidence(), afterServices = serviceLedger();
            eq([afterEffect.state, afterEffect.generation, correction.counts.writes], ["adjusted", 1, 1], "one local adjustment applied to the original order");
            order.close();
            order = undefined;
            hub.close(); hub = openOwner(); db = hub.db.$client;
            order = writerOrder(orderDir, identity);
            const reopenedCorrection = await correction.reopen(held.data.action_sha256, held.id);
            const effect = reopenedCorrection.record;
            order.replay();
            const reopenedEffect = order.evidence(), reopenedServices = serviceLedger();
            const repairedDispatch = await attemptPair();
            eq(repairedDispatch, dispatch, "the amount correction grants no second dispatch");
            eq(serviceLedger(), reopenedServices, "the final dispatch readback is effect-free");
            eq([reopenedEffect, reopenedServices], [afterEffect, afterServices], "restart preserves each order, refund, shipment and adjustment");
            eq(rowsForWindow().find(r => r.id === effect)?.at, reopenedCorrection.observed_at, "observed correction matches the signed effect");
            const afterReport = await observe(2, reopenedCorrection.observed_at);
            eq([afterReport.report.value, afterReport.samples.every(sample => orderErrors(sample.services) === 0)], [0, true],
              "both staged services retain the same orders with the corrected amount and original effects");
            // Simulate interruption after journal admission but before the
            // requester receipt commits. An older result must disappear.
            const repairWindow = { ...pins, report: afterReport.report };
            await correction.requireReadback(() => postObservation(repairWindow));
            eq(rowsForWindow().length, 4, "the missing service receipt prevents recovery admission");
            const restoreHistory = queueProbe(db, "goal.observation");
            try {
              eq((await postObservation(repairWindow)).status, 409, "the owner cannot confirm a partially retained observation");
              eq((await requestHistory()).outcome_history, undefined, "a pending newer observation conceals the previous result");
            } finally { restoreHistory(); }
            hub.close(); hub = openOwner(); db = hub.db.$client;
            const reopenedWindow = (await getPlan("staging")).body.observation?.measurement;
            eq([reopenedWindow?.sha256, (await requestHistory()).outcome_history],
              [afterReport.sha256, undefined], "owner journal survives restart and pending operator history remains withheld");
            const originalRead = await postObservation(repairWindow);
            eq([originalRead.status, originalRead.body.observation?.measurement?.record, originalRead.body.error], [200, reopenedWindow.record, undefined],
              "an identical retry restores only the original admitted window");
            hub.close(); hub = openOwner(); db = hub.db.$client;
            const learned = (await getPlan("staging")).body;
            const recovered = learned.observation;
            const learning = { writer_evidence: learned.writer_evidence, receipt: learned.receipt,
              protected_members: learned.protected_members, steps: learned.steps, observation: recovered };
            eq([learning.writer_evidence, learning.receipt, learning.protected_members, learning.steps],
              [{ repo, item_id: item, result_sha256: digest(bytes) }, receipt, protected_members, staging.body.steps],
              "owner learning reopens the identical settlement, both protected members and the staged receipt after restart");
            const incident = recovered?.measurement?.incident;
            eq([recovered?.observation, recovered?.measurement?.value, recovered?.measurement?.sha256, recovered?.next_generation,
              incident?.state, incident?.miss, incident?.restored_by], ["met", 0, afterReport.sha256, 3,
              "target_restored", issue.miss, recovered?.measurement?.record], "fresh signed recovery follows the retained owner reference and preserves the miss");
            for (const reading of [missed, recovered]) eq(
              [reading.boundary_sha256, reading.installation_sha256, reading.release_sha256, reading.measurement.move],
              [due.boundary_sha256, due.installation_sha256, due.release_sha256, receipt.move_id], "measurement stays on the original staged deployment");
            const timeline = (await requestHistory()).rehearsal_evidence;
            eq([timeline?.evidence_sha256, timeline?.release_sha256, timeline?.incident?.state, timeline?.incident?.miss_sha256,
              timeline?.incident?.repair_sha256, timeline?.incident?.restored_sha256],
              [afterReport.sha256, due.release_sha256, "target_restored", beforeReport.sha256,
                pendingHistory.rehearsal_evidence.incident.repair_sha256, afterReport.sha256], "the operator sees the same observed local recovery");
            const reader = operatorApp.db.$client;
            const newest = "select id from actions where org_id=? and target=? and kind='goal.observation' order by id desc limit 1";
            for (const [name, sql] of [
              ["missing correction", "delete from actions where org_id=? and target=? and kind='goal.correction_observed'"],
              ["missing", "delete from actions where id=(" + newest + ")"],
              ["duplicate", "insert into actions (ts,actor,kind,target,result,detail,org_id) select ts,actor,kind,target,result,detail,org_id from actions where id=(" + newest + ")"],
              ["future", "update actions set ts='2999-01-01T00:00:00.000Z' where id=(" + newest + ")"],
              ["missing payload", "delete from queue_operation_keys where digest=(select result from actions where id=(" + newest + "))"],
            ] as const) {
              const undo_withheld_request = queueProbe(reader);
              try {
                eq(reader.query(sql).run(org, item).changes, 1, "withhold one requester witness");
                const unclear = await requestHistory();
                eq([unclear.outcome_history, unclear.rehearsal_evidence], [undefined, undefined], name + " latest receipt cannot reveal a result");
              } finally { undo_withheld_request(); }
            }
            const old = await postObservation(attempt);
            eq(old.status, 409, "a delayed earlier window cannot replace the recovery");
            eq(deployed(), originalDeployments, "observation and repair add no deployment or rollback");
            eq(recovered.promotion_hold, undefined, "the fresh measurement clears only the local hold");
            eq(rowsForWindow().map(row => [row.id, row.data["act"], row.trusted]), [
              [issue.miss, "outcome_window", true], [held.id, "outcome_promotion", true],
              [recorded.repair.record, "outcome_repair", true], [effect, "outcome_repair_effect", true],
              [incident.restored_by, "outcome_window", true],
            ], "signed miss, refusal, owner adjustment, committed effect and independent recovery");
            let evidence_sha256: string | undefined;
            if (captureLedgers) {
              const path = process.env.LOKI_ENTERPRISE_WRITER_EVIDENCE;
              try {
                if (!path || !isAbsolute(path) || realpathSync(dirname(path)) !== dirname(path) || !interruptedLedgers || !pendingLedgers || !beforeLedgers)
                  throw new Error("unsafe destination");
                const files: Record<string, string> = {};
                const ledgers = { ...order.ledgerFiles(), interrupted_payment: interruptedLedgers.payment,
                  interrupted_fulfillment: interruptedLedgers.fulfillment, pending_payment: pendingLedgers.payment,
                  pending_fulfillment: pendingLedgers.fulfillment, before_payment: beforeLedgers.payment,
                  before_fulfillment: beforeLedgers.fulfillment };
                for (const [key, data] of Object.entries(ledgers)) {
                  if (data.byteLength === 0 || data.byteLength > 1024 * 1024) throw new Error("unsafe writer snapshot size");
                  writeFileSync(path + "." + key + ".sqlite", data, { flag: "wx", mode: 0o600 });
                  files[key] = createHash("sha256").update(data).digest("hex");
                }
                const attempts = { pending: dispatch, resumed: resumedDispatch, repaired: repairedDispatch };
                const ledgerMessage = JSON.stringify(["loki.fixture.writer-ledgers/3", due.boundary_sha256, order_sha256,
                  order_b_sha256, restart, attempts, interrupted, pendingDispatch, beforeServices, afterServices, reopenedServices, files]);
                const service_ledger = { restart, attempts, interrupted, pending: pendingDispatch, before: beforeServices, after: afterServices, reopened: reopenedServices,
                  files, signature: sign(null, Buffer.from(ledgerMessage), observerKey.privateKey).toString("hex") };
                const fence = readOwnerReservation(digest(JSON.stringify(["loki.writer.protected/1", org, item, output.assignment_sha256])));
                eq(ownerStages.map(s => s.environment), ["preview", "staging"], "retain only the exact scoped stage reservations");
                eq(fence.start_receipt, JSON.stringify({ target, preview: ownerStages[0]!.committed.reservation.digest, protected_sha256 }),
                  "reopen the original assignment fence");
                for (const stage of ownerStages)
                  eq(readOwnerStage(stage.committed.reservation.digest), stage.committed, "reopen the original committed stage after observation");
                const intake = db.transaction(() => ownerIntake(program, bytes, false))();
                const owner_sql = { schema: "loki.fixture.writer-owner-sql/1", org, intake, fence, stages: ownerStages,
                  correction: correction.witness() };
                ok(Buffer.byteLength(JSON.stringify(owner_sql)) <= 32 * 1024, "bounded owner SQL evidence");
                const evidence = JSON.stringify({ schema: "loki.fixture.writer-evidence/1", scope: "offline_fixture", service_ledger,
                  writer_public_key: Buffer.from(signingKey.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex"),
                  observer_public_key: observer.public_key, composite_text: statement, output_text: bytes,
                  protected_text: readGit(bare, "cat-file", "blob", "refs/loki/rehearsal/merged"),
                  served_archives, setups, configuration_sha256, learning, owner_sql,
                  order_effect: { before: beforeEffect, after: afterEffect, reopened: reopenedEffect },
                  journals: services.map(service => ({ repo: service.repo, lines: readFileSync(join(service.record, "ship.jsonl"), "utf8") })),
                  miss: beforeReport, recovery: afterReport }) + "\n";
                ok(Buffer.byteLength(evidence) <= 512 * 1024, "bounded writer evidence");
                writeFileSync(path, evidence, { flag: "wx", mode: 0o600 });
                evidence_sha256 = digest(evidence);
              } catch { throw new Error("The private enterprise writer evidence could not be retained."); }
            }
            out.push("WRITER_REHEARSAL " + JSON.stringify({ schema: "loki.fixture.writer-rehearsal/1", scope: "offline_fixture",
              program, item_id: item, request_ref: "req-" + invocation, assignment_sha256: output.assignment_sha256,
              goal_sha256: signed.goal_sha256, expectation_sha256: signed.expectation_sha256, trace_id: closed.trace_id,
              workspace_sha256: writerPin, heads_sha256: output.heads_sha256, composite_sha256: canonical, protected_sha256,
              terminal_result_sha256: digest(bytes), writer_terminal_sha256: writerTerminal, terminal: "owner_settled", members, output, target, stages,
              holds, ...(evidence_sha256 ? { evidence_sha256 } : {}), observation: { scope: "offline_fixture", metric: agreement.metric, window_seconds: agreement.window_seconds,
                target, environment: "staging", move_id: receipt.move_id, boundary_sha256: due.boundary_sha256,
                installation_sha256: due.installation_sha256, release_sha256: due.release_sha256, deployed_at: due.deployed_at,
                observer_sha256: observerPublic.observer_sha256, order_sha256, order_b_sha256, promotion: held.id, effect,
                miss: { sha256: beforeReport.sha256, record: issue.miss }, repair: recorded.repair,
                recovery: { sha256: afterReport.sha256, record: incident.restored_by },
                controls: { wrong_actor: correction.wrongActor.status, forged_actor: correction.authoredRepair.status, wrong_boundary: wrongBoundary.status,
                  wrong_receipt: wrongReceipt.status, duplicate_window: replay.status, delayed_window: old.status } },
            }));
          } finally { order?.close(); health.stop(true); }
        }
      }
      if (peerItem) {
        const next = await call(hub, "POST", "/v1/queue/lease", { tok: worker, body: {
          owner: "general-worker", repo: peerRepo, kinds: ["start"], lease_seconds: 120,
        } });
        eq([next.status, next.body.item?.id], [200, peerItem], "terminal reconciliation releases the separate peer reservation");
        eq((await settle("settlement")).body, receipt.body, "new peer work cannot rewrite its historical settled output");
      }
      return;
    }
    eq(await run(), 0, "same exact terminal output reconciles the interrupted finish " + errors.join(""));
    eq([calls.filter(c => c === "/v1/queue/lease").length, calls.filter(c => c === path + "/goal/continue").length],
      [1, 4], "one original lease, four continuations");
    eq([ownerPhase, dispatches, finishCalls], ["finished", 1, 1], "one real owner resume and worker finish");
    if (!receiverCase) eq(accountInterruptions, 1, "worker recovery used retained output despite losing the engine response");
    eq(calls.slice(-2), [path + "/complete", status], "the lost finish reply leads to a single readback");
    eq(snapshot(), terminal, "initial reconciliation did not write");
    const row = terminal?.row as { state: string; result: string; attempts: number; lease_epoch: number; finished_at: string };
    eq([row.state, row.attempts, row.lease_epoch], ["done", 0, 1], "the original terminal lease is retained");
    const actionCounts = db.query(`select kind, count(*) as count from actions
      where (target=? and kind in ('queue.complete','goal.output','goal.start','goal.resume'))
         or kind in ('queue.lease_receipt','queue.finish_receipt')
      group by kind order by kind`).all(item);
    eq(actionCounts, ["goal.output", "goal.resume", "goal.start", "queue.complete", "queue.finish_receipt", "queue.lease_receipt"]
      .map(kind => ({ kind, count: 1 })), "one original start, resume, durable output, lease and finish");
    hub.close();
    hub = openOwner();
    db = hub.db.$client;
    calls.length = 0;
    eq(await run(), 0, "a new Hub and CLI reopen the same committed output");
    eq(calls.splice(0), [status], "committed restart never acquires another lease");
    eq(snapshot(), terminal, "no restart writes");
    const workerFinish = { item_id: item, repo, program_id: key.slice(0, 16),
      assignment_sha256: JSON.parse(row.result).assignment_sha256, result_sha256: digest(row.result), finished_at: row.finished_at };
    const exactFinish = async () => {
      const exact = await exactInbox();
      eq([exact.recovery, exact.recent_decisions], [[], []], "worker output is distinct from pending or owner-settled work");
      return exact.completed_assignment;
    };
    eq(await exactFinish(), workerFinish, "the original owner can locate the exact worker completion after restart");
    eq((await call(hub, "GET", inbox, { tok: "own" })).body.completed_assignment, undefined,
      "a general inbox read never selects a completed item");
    for (const tok of [person, admin, worker]) {
      const other = await call(hub, "GET", inbox + "?item=" + item, { tok });
      ok(other.status >= 400 && !other.body.completed_assignment, "only the machine owner can reopen the worker completion");
    }
    for (const change of [
      () => ten.revokeToken(hub.db, { ref: enrollment.id, orgId: org }),
      () => db.query("update actions set actor='service:other@acme' where target=? and kind='queue.complete'").run(item),
      () => db.query("delete from member_scopes where org_id=? and user_id='ada'").run(org),
    ]) {
      const restore = queueProbe(db);
      try {
        change();
        eq(await exactFinish(), undefined, "a different actor or withdrawn authority cannot corroborate completion");
      } finally { restore(); }
    }
    eq(await exactFinish(), workerFinish, "repeat read confirms only the same terminal evidence");
    eq([snapshot(), dispatches, finishCalls], [terminal, 1, 1], "readback did not perform any work");
    if (receiverPin && peerPath && peer) {
      const output = JSON.parse(row.result);
      eq([output.receiver_sha256, output.workspace_sha256, output.heads_sha256, headOf(peerPath)],
        [receiverPin, undefined, undefined, peer.start_sha], "terminal worker retained only the read-only peer");
      await receiverHistory(row.result, "committed");
      const replay = () => call(hub, "POST", path + "/complete", { tok: worker, body: finishBody });
      const blocked = async (why: string) => {
        ok(await run() !== 0, why);
        eq(calls.splice(0), [status], "a disputed result never authorizes another lease or finish");
        eq(await exactFinish(), undefined, "the exact owner link also requires the original receiver and signed bytes");
      };
      await replaceWriter("restart", () => blocked("a replacement peer cannot confirm the original worker result"));
      const composite = join(d, ".loki", "milestones", key.slice(0, 16) + ".composite", "composite.json");
      const saved = readFileSync(composite);
      writeFileSync(composite, "{}");
      try {
        await blocked("an invalidated signed composite cannot reopen from the SQL result alone");
        eq((await replay()).status, 409, "even an exact worker finish replay needs the original receiver proof");
      }
      finally { writeFileSync(composite, saved); }
      const undo_receiver_scope_disputed = queueProbe(db);
      try {
        db.query("delete from member_scopes where org_id=? and user_id='ada' and subject=?").run(org, peerRepo);
        await blocked("withdrawn peer visibility prevents committed result confirmation");
      } finally { undo_receiver_scope_disputed(); }
      eq(await run(), 0, "restoring original receiver evidence reopens the committed result");
      eq((await replay()).body.replayed, true, "the original finish acknowledgement reopens only as a replay");
      eq([calls.splice(0),dispatches,finishCalls,snapshot()], [[status],1,1,terminal], "no replay across receiver holds");
      await receiverPreview(row.result);
      return;
    }
    if (!retainedApproval) throw new Error("the original owner approval was not confirmed");
    const { revision, assignment_sha256, outcome_id } = retainedApproval;
    const historyPath = goalPath + "?repo=" + encodeURIComponent(repo) + "&assignment=" + assignment_sha256;
    const readHistory = (tok = "own") => call(hub, "GET", historyPath, { tok });
    const historical = await readHistory();
    eq([historical.status, historical.body.waiting, historical.body.revision, historical.body.decision_readback,
      historical.body.assignment_work?.item_id, historical.body.assignment_work?.assignment_sha256,
      historical.body.assignment_work?.approval_history],
      [200, false, null, undefined, item, assignment_sha256, { state: "retained", revision, outcome_id }],
      "a restarted owner reopens the original approval as history without a live decision");
    const deniedHistory = await readHistory(person);
    ok(deniedHistory.status >= 400 && deniedHistory.body.assignment_work === undefined, "the operator cannot reopen owner approval history");
    const wrongHistory = await call(hub, "GET", historyPath.replace(assignment_sha256, digest("another assignment")), { tok: "own" });
    eq([wrongHistory.status, wrongHistory.body.assignment_work], [404, undefined], "another assignment cannot inherit approval history");
    eq((await call(hub, "POST", goalPath, { tok: "own", body: { repo: fixture, revision, outcome_id, go: true, retain_only: true } })).status,
      409, "history cannot authorize another decision write");
    { // the refused decision is itself recorded, as every plan action is: one refused row, and nothing else moves
      const now = snapshot(), added = now.actions.slice(terminal!.actions.length) as { id: number; kind: string }[];
      eq([now.row, now.actions.slice(0, terminal!.actions.length)], [terminal!.row, terminal!.actions], "the refusal changes nothing kept before it");
      eq(added.map((r) => [r.kind, (db.query("select result from actions where id=?").get(r.id) as { result: string }).result]), [["goal.plan", "refused"]], "the refusal is recorded once");
      terminal = now;
    }
    const originalDecision = db.query("select id from actions where org_id=? and kind='goal.plan' and result='ok' and json_extract(detail,'$.item')=?")
      .get(org, item) as { id: number };
    const undo_historical_approval = queueProbe(db);
    try {
      db.query("delete from actions where id=?").run(originalDecision.id);
      eq((await readHistory()).status, 404, "a checkout answer alone cannot reconstruct owner approval history");
    } finally { undo_historical_approval(); }
    const operations = { repo, lease_operation_id: digest(JSON.stringify(["loki.local-goal/1", "lease", repo, item])),
      finish_operation_id: digest(JSON.stringify(["loki.local-goal/1", "finish", repo, item])) };
    const committed = await call(hub, "POST", status, { tok: worker, body: operations });
    eq([committed.status, committed.body.state, committed.body.result_sha256, committed.body.output],
      [200, "committed", digest(row.result), JSON.parse(row.result)], "the server reopens the identical committed bytes");
    const leaseKey = db.query("select target from actions where kind='queue.lease_receipt' and json_extract(detail,'$.item_id')=?")
      .get(item) as { target: string };
    const checkoutKey = digest(JSON.stringify(["loki.goal.lease.checkout/1", leaseKey.target]));
    const kept = db.query("select start_receipt from queue_operation_keys where digest=?").get(checkoutKey) as { start_receipt: string };
    const pin = JSON.parse(kept.start_receipt);
    ok(/^[a-f0-9]{64}$/.test(pin.checkout_identity_sha256) && !kept.start_receipt.includes(d),
      "physical identity is retained only as a digest in the private lease lookup");
    const otherCheckout = realpathSync(checkout(fixture + "-terminal-same-origin", goalOrigin));
    eq(snapshot(), terminal, "the terminal receipt is unchanged before a Hub starts on another checkout");
    const alternate = createApp({ ...opts, repoDir: otherCheckout, loopbackOnly: true });
    try {
      eq(snapshot(), terminal, "starting a Hub on another checkout does not change the terminal receipt");
      const changed = await call(alternate, "POST", status, { tok: worker, body: operations });
      eq([changed.body.state, changed.body.output], ["reconcile", undefined], "another checkout cannot confirm committed output");
      eq(snapshot(), terminal, "a status read on another checkout does not change the terminal receipt");
      eq((await call(alternate, "POST", path + "/complete", { tok: worker, body: finishBody })).status, 403,
        "the original completion request cannot be replayed on another checkout");
      eq(snapshot(), terminal, "alternate checkout readback and finish do not change terminal receipt");
    } finally { alternate.close(); }
    await withCheckoutReplacement(d, fixture + "-replacement-terminal", async () => {
      eq((await readHistory()).status, 404, "a replacement checkout cannot inherit owner approval history");
      eq(await exactFinish(), undefined, "another physical checkout cannot inherit the completed assignment");
      const changed = await call(hub, "POST", status, { tok: worker, body: operations });
      eq([changed.body.state, changed.body.output], ["reconcile", undefined], "same-path replacement cannot recover terminal output");
      eq((await call(hub, "POST", path + "/complete", { tok: worker, body: finishBody })).status, 403,
        "same-path replacement cannot replay terminal finish");
      eq(snapshot(), terminal, "same-path replacement cannot change terminal data");
    }, false, goalOrigin);
    // Plant damaged evidence transactionally. Each negative reads the real
    // handler through a fresh CLI invocation and leaves it unchanged.
    for (const damage of [
      () => priorPlan(7, { item }),
      () => priorPlan(7, { request_ref: invocation }),
      () => priorPlan(7, { assignment_sha256: JSON.parse(row.result).assignment_sha256 }),
      () => db.query("delete from actions where target=? and kind='goal.output'").run(item),
      () => db.query("delete from queue_operation_keys where digest=?").run(checkoutKey),
      () => db.query("update queue_items set result=? where id=?").run(JSON.stringify({ ...JSON.parse(row.result), composite_sha256: "1".repeat(64) }), item),
    ]) {
      const undo_goal_restart_damage = queueProbe(db);
      try {
        damage();
        const damaged = snapshot();
        eq(await run(), 1, "damaged terminal evidence requires reconciliation");
        eq(await exactFinish(), undefined, "the exact lookup cannot corroborate a damaged assignment or output");
        eq(calls.splice(0), [status], "unconfirmed restart performs only status read");
        eq(snapshot(), damaged, "negative restart does not mutate the retained state");
      } finally { undo_goal_restart_damage(); }
    }
    eq(snapshot(), terminal, "the original terminal bytes remain unchanged");
    const receipt = db.query("select target,result from actions where org_id=? and kind='queue.finish_receipt'")
      .get(org) as { target: string; result: string };
    if (!singleRehearsal) ten.revokeToken(hub.db, { ref: enrollment.id, orgId: org });
    hub.close();
    hub = openOwner();
    db = hub.db.$client;
    const ownerRead = () => call(hub, "GET", path, { tok: "own" });
    const retired = await ownerRead();
    type Progress = { phase: string; plan_revision?: string; result_sha256?: string; terminal?: unknown };
    const progressOf = (response: typeof retired) => response.body.goal_assignment_progress as Progress | undefined;
    const progress = progressOf(retired);
    eq([retired.status, (retired.body.item as { id?: string } | undefined)?.id, progress?.phase, progress?.plan_revision, progress?.result_sha256, progress?.terminal],
      [200, item, "committed", revision, digest(row.result), { assignment_sha256, outcome_id,
        output_sha256: digest(row.result), receipt_target: receipt.target, receipt_digest: receipt.result }],
      "ordinary owner GET reopens the committed record without a worker credential");
    if (!singleRehearsal) {
      const deniedWorker = await call(hub, "GET", path, { tok: worker });
      eq([deniedWorker.status, deniedWorker.body.goal_assignment_progress], [401, undefined], "retired credential cannot read the owner receipt");
    }
    const unrelated = await call(hub, "GET", path, { tok: admin });
    eq(progressOf(unrelated)?.terminal, undefined, "another tenant member cannot read the owner receipt");
    const undo_owner_restart_missing_finish = queueProbe(db);
    try {
      eq(db.query("delete from actions where org_id=? and target=? and kind='queue.finish_receipt'").run(org, receipt.target).changes,
        1, "remove only the exact finish receipt in the control");
      const damaged = await ownerRead();
      eq(await exactFinish(), undefined, "a worker completion needs its own finish receipt");
      eq([damaged.status, progressOf(damaged)?.phase, progressOf(damaged)?.terminal],
        [200, "reconcile", undefined], "the terminal row alone cannot confirm the owner's readback");
    } finally { undo_owner_restart_missing_finish(); }
    eq((await ownerRead()).body.goal_assignment_progress, progress, "restored evidence reopens the same owner receipt");
    eq(snapshot(), terminal, "owner reads did not create a lease, dispatch, output or finish");
    if (!observedPart) throw new Error("The dispatched part did not carry its original assignment stamps.");
    const part = observedPart;
    const source = "00112233445566cc";
    const reportPart = (source_id: string, trace_id: string) => call(hub, "POST", "/v1/ingest", { tok: "own", body: {
      source: source_id, run_id: part.run_id, events: [{
        v: 1, seq: 0, ts: new Date().toISOString(), run: part.run_id, type: "run.started", stage: null,
        data: { ...part, trace_id, origin_repo: repo, provider: "claude" },
      }],
    } });
    eq((await reportPart(source, part.trace_id)).status, 200, "ingest the exact locally dispatched part");
    const readWork = (tok = "own") => call(hub, "GET", "/v1/work/" + encodeURIComponent(part.change_id), { tok });
    const attached = await readWork();
    eq([attached.status, attached.body.goal_assignment_link], [200, { program_id: key.slice(0, 16), checkout: fixture,
      repo, item_id: item, assignment_sha256, change_id: part.change_id, source_id: source, run_id: part.run_id }],
      "ordinary owner Work detail links only the durable assignment from the dispatched run");
    eq((await readWork(person)).body.goal_assignment_link, undefined, "operator Work detail cannot expose the owner assignment link");
    const undo_work_assignment_wrong_trace = queueProbe(db);
    try {
      db.query("update runs set trace_id=? where source_id=? and run_id=?").run("f".repeat(32), source, part.run_id);
      eq((await readWork()).body.goal_assignment_link, undefined, "same run, checkout and change without the original trace cannot link");
    } finally { undo_work_assignment_wrong_trace(); }
    const mine = "/v1/work/assigned-requests";
    const requestRef = "req-" + invocation;
    const original = mine + "?" + new URLSearchParams({ item, request: requestRef });
    const readRequest = (tok = person, url = original) => call(operatorApp, "GET", url, { tok });
    const publicRow = (r: Awaited<ReturnType<typeof readRequest>>) =>
      (r.body.requests as Record<string, unknown>[] | undefined)?.[0];
    const requested = await readRequest(), list = await readRequest(person, mine), ownRow = publicRow(requested);
    const { repo_key, ...listed } = ownRow ?? {};
    eq([requested.status, list.status, repo_key, listed], [200, 200, goalHost + "/" + repo, publicRow(list)],
      "ordinary operator can reopen the same request from a durable exact link or the Work list");
    ok(ownRow && ownRow.item_id === item && ownRow.request_ref === requestRef && ownRow.repo === repo &&
      ownRow.phase === "committed" && ownRow.agreement_sha256 === outcome_id &&
      !["terminal", "worker", "checkout", "authority"].some(field => Object.hasOwn(ownRow, field)),
      "requester receives the original outcome agreement and terminal status without owner-only evidence");
    eq([(await readRequest(admin)).status, (await readRequest(person, original.replace(requestRef, "req-" + randomUUID()))).status,
      (await readRequest(person, original + "&item=" + item)).status],
      [404, 404, 404], "same-org unrelated user and mismatched or duplicate selectors cannot discover a request");
    const undo_requester_missing_approval = queueProbe(db);
    try {
      db.query("delete from actions where id=?").run(originalDecision.id);
      const held = await call(hub, "GET", original, { tok: person });
      eq([held.status, publicRow(held)?.phase, publicRow(held)?.agreement_sha256], [200, "reconcile", outcome_id],
        "an accepted item without its retained plan decision cannot earn a completed requester status");
    } finally { undo_requester_missing_approval(); }
    eq(snapshot(), terminal, "requester history reads do not write queue or owner decisions");
    // Exercise the normal scoped intake path. Only the fixture's acceptance
    // timestamps are aligned to test the deterministic same-time seek.
    const requesterDb = operatorApp.db.$client;
    let revokedPage = "";
    const undo_requester_pagination = queueProbe(requesterDb);
    try {
      const ids: string[] = [];
      for (let n = 0; n < 26; n++) {
        const target = `Review pagination of the original order requests case ${n + 1}`;
        const request_id = randomUUID();
        const accepted = await submit({ ...intake, target, request_id, local_goal: {
          ...local, agreement: { ...agreement, goal_sha256: programKey(target), request_ref: "req-" + request_id },
        } });
        eq(accepted.status, 200, "ordinary operator submits a separate exact queue request");
        ok(typeof accepted.body.item_id === "string", "accepted pagination row has an item id");
        ids.push(accepted.body.item_id);
      }
      const tie = new Date().toISOString();
      ok(typeof ownRow?.created_at === "string" && ownRow.created_at < tie, "the original completed item precedes the tied scratch requests");
      for (const id of ids) requesterDb.query("update queue_items set created_at=? where id=?").run(tie, id);
      ids.sort();
      const pageIds = (page: Awaited<ReturnType<typeof readRequest>>) =>
        (page.body.requests as { item_id: string }[] | undefined)?.map(row => row.item_id);
      const first = await readRequest(person, mine);
      eq([first.status, pageIds(first), first.body.limited, first.body.total], [200, ids.slice(0, 25), true, undefined],
        "same-timestamp page follows item ids and reveals no total");
      const cursor = first.body.next_cursor;
      if (typeof cursor !== "string") throw new Error("The first requester page needs an exact opaque cursor");
      const older = mine + "?" + new URLSearchParams({ cursor });
      const second = await readRequest(person, older);
      eq([second.status, pageIds(second), second.body.limited, second.body.next_cursor],
        [200, [ids[25], item], false, null], "seek crosses the timestamp tie with no skipped or duplicate requests");
      eq(publicRow(await readRequest())?.item_id, item, "an older exact request link still opens directly");
      const changedByte = cursor[0] === "A" ? "B" : "A";
      const forged = mine + "?" + new URLSearchParams({ cursor: changedByte + cursor.slice(1) });
      eq([(await readRequest(person, forged)).status, (await readRequest(admin, older)).status,
        (await readRequest(person, older + "&cursor=" + cursor)).status,
        (await readRequest(person, original + "&cursor=" + cursor)).status], [404, 404, 404, 404],
        "tampered, foreign, repeated and mixed exact selectors cannot traverse a page");
      const disposable = ten.createToken(operatorApp.db, { orgId: org, name: "pagination-reader", userId: "ada" });
      eq(pageIds(await readRequest(disposable.token, older)), [ids[25], item], "same requester can read the exact current scope");
      ten.revokeToken(operatorApp.db, { ref: disposable.id, orgId: org });
      const denied = await readRequest(disposable.token, older);
      eq([denied.status, denied.body.requests], [401, undefined], "revocation leaves no previous page available");
      await scope([]);
      const changed = await readRequest(person, older);
      eq([changed.status, changed.body.requests], [404, undefined], "a changed current repository scope cannot reuse a prior cursor");
      revokedPage = older;
    } finally { undo_requester_pagination(); }
    eq(snapshot(), terminal, "pagination controls leave no queue or owner decision writes");
    if (singleRehearsal) {
      if (!observer || !observerKey || !observerPublic) throw new Error("The one-repository agreement requires its original observer.");
      const { placeOf } = await import(join(ROOT, "loki-ts/src/ship/environments.ts"));
      const { readInstalledWriterArchive } = await import(join(ROOT, "loki-ts/src/ship/providers.ts"));
      const { execFileSync } = await import("node:child_process");
      const program = key.slice(0, 16), route = "/v1/programs/" + program;
      const delivery = route + "/plan-delivery", target = observer.target;
      const output = JSON.parse(row.result);
      const recordDir = placeOf(d).recordDir;
      const correction = join(recordDir, "fixture-order-counter.txt");
      const policy = join(d, ".loki", "policies.json");
      const environmentNames = ["preview", "staging", "production"] as const;
      let protectedDigest = "";
      const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
        const path = new URL(request.url).pathname;
        const match = /^\/(preview|staging)\/(health|orders)$/.exec(path);
        if (!match || request.method !== "GET") return new Response(null, { status: 404 });
        const installed = readInstalledWriterArchive(recordDir, target, match[1] as Stage);
        if (!installed || installed.receipt_sha256 !== protectedDigest || installed.commit !== output.integrated_head)
          return new Response(null, { status: 503 });
        const artifact = execFileSync("tar", ["-xOf", "-", file], { input: installed.archive,
          env: { PATH: process.env.PATH }, timeout: 3000, maxBuffer: 4096 });
        if (!artifact.equals(Buffer.from(paymentRule + "\n"))) return new Response(null, { status: 503 });
        if (match[2] === "health") return new Response("ready");
        if (match[1] !== "staging") return new Response(null, { status: 404 });
        const amount = readFileSync(correction, "utf8");
        if (amount !== "301\n" && amount !== "302\n") return new Response(null, { status: 503 });
        return Response.json({ deployment: installed.deployment, head: installed.commit,
          archive_sha256: installed.archive_sha256, amount: Number(amount) });
      } });
      try {
        const origin = `http://127.0.0.1:${listener.port}`;
        const query = (environment: Stage) => "?" + new URLSearchParams({ target, environment, assignment: assignment_sha256 });
        const plan = async (environment: Stage, tok = "own") => {
          const result = await call(hub, "GET", delivery + query(environment), { tok });
          return { ...result, body: result.body as unknown as Review };
        };
        const effect = (suffix: string, body: unknown, tok = "own") => call(hub, "POST", route + suffix, { tok, body });
        const held = await call(hub, "GET", delivery + "?assignment=" + assignment_sha256, { tok: "own" });
        eq([held.status, held.body.ready, held.body.approval], [200, false, undefined], "a completed single worker needs an isolated local target");
        writeFileSync(policy, JSON.stringify({ production: { targets: [{ name: target, provider: "rehearsal",
          environments: environmentNames, health_path: "/health",
          url: Object.fromEntries(environmentNames.map(environment => [environment, `${origin}/${environment}`])),
        }] } }));
        let joint: DependencyRequest | undefined;
        const checkReader = async (confirmed: boolean, environment: Stage) => {
          if (!attestor || !joint) throw new Error("Independent reader approval missing");
          const owner = await plan(environment);
          eq([owner.status, owner.body.dependency], [200, { read_only: true, confirmed, request: joint }],
            "owner reopens the exact request against the current independent check");
          if (!confirmed) eq([owner.body.ready, owner.body.steps, owner.body.approval, owner.body.receipt],
            [false, [], undefined, undefined], "unconfirmed dependency withholds the stage and its authority");
          const requested = await readRequest();
          eq([requested.status, publicRow(requested)?.dependency],
            [200, { read_only: true, state: confirmed ? "confirmed" : "unconfirmed" }],
            "requester can see confirmation without the independent enrollment");
          const privateValues = [...attestor.privateFields, observer.public_key, d];
          ok(privateValues.every(s => !JSON.stringify(owner.body).includes(s)), "owner request omits reader names, paths and keys");
          ok([...privateValues, ...Object.values(attestor.pins).filter((v): v is string => typeof v === "string"),
            "reader_scope_action", assignment_sha256].every(s => !JSON.stringify(requested.body).includes(s)),
            "operator status omits owner and reader pins");
        };
        if (attestor) {
          const statement = readFileSync(join(d, ".loki", "milestones", program + ".composite", "composite.json"), "utf8");
          eq(digest(statement), output.composite_sha256, "reader request derives from the same original signed worker file");
          joint = { schema: "loki.receiver-request/1", ...attestor.pins, item, program, assignment_sha256,
            integrated_head: output.integrated_head, result_sha256: digest(row.result),
            composite_sha256: JSON.parse(statement).composite_sha256, finished_at: row.finished_at };
          eq(held.body.dependency, { read_only: true, confirmed: false, request: joint },
            "the completed primary releases only an exact independent check request");
          await checkReader(false, "preview");
          const pause = Date.parse(row.finished_at) - Date.now() + 1;
          if (pause > 0) await Bun.sleep(pause);
          attestor.proof(240, { ...joint, integrated_head: primaryHead });
          await checkReader(false, "preview");
          eq([snapshot(), dispatches, finishCalls], [terminal, 1, 1], "missing and wrong-head reports do not replay or authorize work");
          readerLog.observations.push({ stage: "preview", report: attestor.proof(240, joint) });
          await checkReader(true, "preview");
        }
        const early = await plan("staging");
        eq([early.status, early.body.ready, early.body.approval], [200, false, undefined], "staging cannot bypass the original preview");
        eq((await plan("preview", person)).status, 403, "requester cannot review owner targets");
        const prod = await call(hub, "GET", delivery + "?environment=production&assignment=" + assignment_sha256, { tok: "own" });
        eq([prod.status, prod.body], [200, { program: key.slice(0, 16), environment: "production", held: "No production observer is enrolled in this goal's agreement.", saved_examples: [] }],
          "production is outside the single-repository rehearsal path");
        const foreign = await call(hub, "GET", delivery + query("preview").replace(assignment_sha256, digest("another assignment")), { tok: "own" });
        eq([foreign.status, foreign.body.approval], [409, undefined], "only the original assignment can resolve the checkout");
        let receipt: Record<string, unknown> | undefined;
        let stagedApproval: object | undefined, dependencyEvidence: string | undefined;
        let archiveDigest: string | undefined;
        const stages: { environment: string; move: string; head: string; archive_sha256: string }[] = [];
        for (const environment of ["preview", "staging"] as const) {
          const reviewed = await plan(environment), approval = reviewed.body.approval;
          const members = reviewed.body.protected_members;
          eq([reviewed.status, reviewed.body.ready, members?.length, reviewed.body.steps?.length], [200, true, 1, 1], "one protected artifact is ready for " + environment);
          if (!approval || approval.scope_kind !== "single_repository" || !members?.[0]) throw new Error("Missing single-repository approval.");
          eq([reviewed.body.scope_kind, reviewed.body.single_sha256, reviewed.body.writer_evidence,
            reviewed.body.steps[0]?.service, reviewed.body.steps[0]?.commit, members[0]?.repo, members[0]?.base_sha, members[0]?.head],
          ["single_repository", approval.single_sha256, { repo, item_id: item, result_sha256: digest(row.result),
            scope_kind: "single_repository", single_sha256: approval.single_sha256 }, repo, output.integrated_head, repo, primaryHead,
            output.integrated_head], "the review binds the original worker, base and one changed repository");
          eq([approval.assignment_sha256, approval.workspace_sha256, approval.heads_sha256],
            [assignment_sha256, undefined, undefined], "single scope cannot inherit writer-roster authority");
          if (environment === "preview") {
            protectedDigest = approval.protected_sha256;
            archiveDigest = members[0]?.archive_sha256;
            ok(/^[a-f0-9]{64}$/.test(protectedDigest) && typeof archiveDigest === "string", "review includes precise protected archive identity");
          }
          eq([approval.protected_sha256, members[0]?.archive_sha256], [protectedDigest, archiveDigest], "both stages use the same protected archive");
          hub.close(); hub = openOwner(); db = hub.db.$client;
          eq((await plan(environment)).body.approval, approval, "a restarted owner reopens exactly the same stage approval");
          eq((await effect("/rehearse", { ...approval, single_sha256: digest("different single scope") })).status, 409,
            "changed single scope cannot act on the original stage");
          if (attestor && joint) {
            const before = snapshot();
            const request = { method: "POST", path: route + "/rehearse", body: approval };
            for (const label of ["missing_report", "wrong_head", "expired_report", "unrelated_receipt"] as const) {
              let attestation: string | null = null;
              if (label === "missing_report") unlinkSync(attestor.file(joint));
              else if (label === "wrong_head") attestation = attestor.proof(240, { ...joint, integrated_head: primaryHead });
              else if (label === "expired_report") {
                // Signed one millisecond ahead, so the report is well formed and then lapses.
                attestation = attestor.proof(0.001, joint);
                await Bun.sleep(5);
              } else attestation = attestor.proof(240, { ...joint, result_sha256: digest("another finish") });
              await checkReader(false, environment);
              const refused = await effect("/rehearse", approval);
              eq(refused.status, 409, label + " invalidates even a reviewed stage approval");
              eq([snapshot(), !!readInstalledWriterArchive(recordDir, target, environment), dispatches, finishCalls],
                [before, false, 1, 1], label + " installs nothing and creates no worker or delivery action");
              readerLog.refusals.push({ label, stage: environment, attestation, request, status: refused.status, body: refused.body });
              readerLog.observations.push({ stage: environment, report: attestor.proof(240, joint) });
              await checkReader(true, environment);
              eq((await plan(environment)).body.approval, approval, "fresh proof restores only the originally reviewed approval");
            }
          }
          const moved = await effect("/rehearse", approval);
          eq(moved.status, 200, "owner rehearse " + environment);
          ok(moved.body.rehearsed === true && moved.body.program === program && typeof moved.body.move_id === "string", "stage returns its own receipt");
          eq(moved.body, { ...approval, rehearsed: true, program, move_id: moved.body.move_id }, "stage receipt retains the exact approval pins");
          if (receipt) ok(receipt.move_id !== moved.body.move_id, "staging has a separate move");
          receipt = moved.body;
          stagedApproval = approval;
          if (independent) {
            const placed = readInstalledWriterArchive(recordDir, target, environment);
            if (!placed) throw new Error("Missing the installation behind the stage receipt.");
            readerLog.installations.push({ environment, commit: placed.commit, deployment: placed.deployment,
              receipt_sha256: placed.receipt_sha256, archive_sha256: placed.archive_sha256,
              archive_base64: placed.archive.toString("base64"), receipt: moved.body });
          }
          hub.close(); hub = openOwner(); db = hub.db.$client;
          eq((await plan(environment)).body.receipt, receipt, "completed stage readback survives restart");
          stages.push({ environment, move: moved.body.move_id, head: members[0].head, archive_sha256: members[0].archive_sha256 });
          const pendingRequest = publicRow(await readRequest());
          const deliveryEvidence = pendingRequest?.rehearsal_delivery as {
            scope: string; item_id: string; request_ref: string; agreement_sha256: string;
            stages: { environment: string; recorded_at: string; receipt_sha256: string }[];
          } | undefined;
          eq([deliveryEvidence?.scope, deliveryEvidence?.item_id, deliveryEvidence?.request_ref, deliveryEvidence?.agreement_sha256,
            deliveryEvidence?.stages.map(s => s.environment), deliveryEvidence?.stages.at(-1)?.receipt_sha256,
            pendingRequest?.outcome_history],
          ["rehearsal", item, requestRef, outcome_id, stages.map(s => s.environment), digest(JSON.stringify(receipt)), undefined],
          "requester sees the exact completed receipts before a signed outcome exists");
          const operation = digest(JSON.stringify(["loki.writer.rehearsal/1", org, item, assignment_sha256, target, environment]));
          const reviewKey = digest(JSON.stringify(["loki.writer.review/1", operation]));
          const readProof = (key: string) => {
            const row = requesterDb.query("select start_receipt from queue_operation_keys where digest=?").get(key) as { start_receipt: string };
            return JSON.parse(row.start_receipt);
          };
          const savedMove = readProof(operation), proof = readProof(reviewKey);
          eq([pendingRequest?.repo_key, members[0].host, proof.host, approval.review_sha256],
            [goalHost + "/" + repo, goalHost, goalHost, digest(JSON.stringify([
              "loki.writer.review/1", operation, savedMove.binding, goalHost, proof.steps_sha256,
            ]))], "the signed review retains the exact GHES port even though the journal key omits it");
          const otherEndpoint = "github.enterprise.test:9443";
          try {
            process.env.GH_HOST = otherEndpoint;
            eq((await readRequest()).status, 404, "another port cannot inherit the original intake");
          } finally { process.env.GH_HOST = goalHost; }
          for (const [key, value] of [
            [operation, { ...savedMove, binding: digest("different binding") }],
            [reviewKey, { ...proof, host: otherEndpoint }],
            [reviewKey, { ...proof, steps_sha256: digest("different original steps") }],
            [reviewKey, null],
          ] as const) {
            const restoreReview = queueProbe(requesterDb);
            try {
              const changed = value === null
                ? requesterDb.query("delete from queue_operation_keys where digest=?").run(key)
                : requesterDb.query("update queue_operation_keys set start_receipt=? where digest=?").run(JSON.stringify(value), key);
              eq(changed.changes, 1, "alter exactly one private review field or remove the proof");
              const held = publicRow(await readRequest());
              const prior = held?.rehearsal_delivery as { stages: { environment: string }[] } | undefined;
              eq([held?.item_id, prior?.stages.map(s => s.environment)], [item, environment === "preview" ? undefined : ["preview"]],
                "the requester sees only stages with their original binding, endpoint and review");
            } finally { restoreReview(); }
          }
          eq(publicRow(await readRequest())?.rehearsal_delivery, deliveryEvidence, "restoring the proof reopens the original stage");
        }
        const due = (await plan("staging")).body.observation;
        eq([due?.observation, due?.next_generation, due?.expectation_sha256, due?.release_sha256, due?.observer_sha256],
          ["pending", 1, outcome_id, protectedDigest, observerPublic.observer_sha256], "the independent report is due on the exact staging installation");
        if (!due || !receipt) throw new Error("Missing staged observer boundary.");
        eq(publicRow(await readRequest())?.outcome_history, undefined, "successful installation alone adds no operator outcome history");
        const pins = { receipt, expectation_sha256: outcome_id, boundary_sha256: due.boundary_sha256 };
        const measure = (generation: number, notBefore: string) =>
          orderWindow(due.boundary_sha256, generation, notBefore, async () => {
            const read = await fetch(origin + "/staging/orders", { redirect: "error", signal: AbortSignal.timeout(2_000) });
            eq(read.status, 200, "independent sample sees the exact staged order");
            const sample = await read.json() as { deployment: string; head: string; archive_sha256: string; amount: number };
            const installed = readInstalledWriterArchive(recordDir, target, "staging");
            eq([sample.deployment, sample.head, sample.archive_sha256], [installed?.deployment, output.integrated_head, archiveDigest], "the observer read the protected archive and current installation");
            return sample.amount;
          });
        writeFileSync(correction, "301\n");
        const first = await measure(1, due.deployed_at);
        eq(first.report.value, 1, "the served amount misses despite a successful stage");
        const signedMiss = { ...pins, report: first.report };
        eq((await effect("/observation", { ...signedMiss, boundary_sha256: digest("wrong installation") })).status, 409,
          "a genuine report cannot be attributed to a different boundary");
        eq((await effect("/observation", signedMiss, person)).status, 403, "the original requester cannot import observations");
        const interruptedHistory = async (kind: "window" | "repair", body: object) => {
          const sqlKind = kind === "repair" ? "goal.observation_repair" : "goal.observation";
          const restoreHistory = queueProbe(db, sqlKind);
          try {
            eq((await effect("/observation", body)).status, 409, "journal acceptance alone leaves requester history unconfirmed");
          } finally { restoreHistory(); }
          hub.close(); hub = openOwner(); db = hub.db.$client;
          const read = async () => (await plan("staging")).body.observation;
          const pending = await read(), history = pending?.request_history;
          if (history?.state !== "pending" || history.kind !== kind || !/^[0-9a-f]{64}$/.test(history.review_sha256))
            throw new Error("Missing owner review of the interrupted " + kind);
          const journal = () => digest(readFileSync(join(recordDir, "ship.jsonl"), "utf8"));
          const evidence = journal();
          const count = () => db.query("select count(*) n from actions where org_id=? and target=? and kind=?").get(org, item, sqlKind);
          const resume = { ...pins, reconcile_sha256: history.review_sha256 };
          eq((await effect("/observation", resume, person)).status, 403, "the requester cannot repair its own observation receipt");
          eq((await effect("/observation", { ...resume, reconcile_sha256: digest("stale") })).status, 409, "reconciliation requires the original review pin");
          eq((await effect("/observation", { ...resume, report: first.report })).status, 400, "reconciliation cannot introduce a new observation");
          if (kind === "window") {
            eq(publicRow(await readRequest())?.outcome_history, undefined, "unretained window stays private");
            eq((await effect("/observation", { ...pins, repair: { miss: pending?.measurement?.record, reference: "early" } })).status,
              409, "a new reference cannot skip a pending window");
          }
          eq([(await read())?.request_history, count(), journal()], [history, { n: 0 }, evidence], "reads and refusals never fill the gap");
          await effect("/observation", resume); // lose the acknowledgement after it commits
          hub.close(); hub = openOwner(); db = hub.db.$client;
          const replay = await effect("/observation", resume);
          const latest = await read();
          eq([replay.status, latest?.request_history, latest?.measurement, latest?.next_generation, count(), journal()],
            [200, { state: "confirmed" }, pending?.measurement, pending?.next_generation, { n: 1 }, evidence],
            "the same owner readback restores exactly one requester record without another journal entry");
          return resume;
        };
        const missResume = await interruptedHistory("window", signedMiss);
        const missed = (await plan("staging")).body.observation;
        const miss = missed?.measurement?.incident?.miss;
        eq([missed?.observation, missed?.measurement?.sha256, missed?.next_generation, miss],
          ["missed", first.sha256, 2, missed?.measurement?.record], "miss is tied to one original observation");
        eq((publicRow(await readRequest())?.outcome_history as { state?: string } | undefined)?.state, "missed", "requester can read the dated signed miss");
        const repair = { ...pins, repair: { miss, reference: "fixture-single-order-amount" } };
        eq((await effect("/observation", repair, person)).status, 403, "requester cannot record the owner's repair reference");
        const repairResume = await interruptedHistory("repair", repair);
        eq((await effect("/observation", missResume)).status, 409, "a confirmed reference supersedes the old window review");
        const repairRead = (await plan("staging")).body.observation;
        const incident = repairRead?.measurement?.incident;
        eq([repairRead?.observation, incident?.state, incident?.repair?.by],
          ["missed", "awaiting_observation", "owner"], "the owner reference leaves the measurement missed");
        if (!incident?.repair) throw new Error("The original repair reference did not survive its readback.");
        eq(readFileSync(correction, "utf8"), "301\n", "the reference itself cannot adjust the synthetic order");
        // Change this fixture's isolated amount as a separate operator action.
        writeFileSync(correction, "302\n");
        const fresh = await measure(2, incident.repair.reported_at);
        eq(fresh.report.value, 0, "an independent fresh window reads the corrected amount");
        // Simulate the separate crash point after reserving generation two
        // but before its journal append. There is no signed row to reconcile.
        const { newShipId } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
        const at = new Date();
        const keyFor = (generation: number) =>
          digest(JSON.stringify(["loki.request.observation/1", org, item, assignment_sha256, generation]));
        const reserved = JSON.stringify({ generation: 2, boundary_sha256: due.boundary_sha256, sha256: fresh.sha256,
          record: newShipId(at), admitted_at: at.toISOString() });
        db.transaction(() => {
          eq(db.query("update queue_operation_keys set start_receipt=? where digest=?").run(reserved, keyFor(0)).changes, 1,
            "the original observation pointer exists");
          db.query("insert into actions (ts,actor,kind,target,result,detail,org_id) values (?,'owner','goal.observation_reserved',?,?,?,?)")
            .run(at.toISOString(), item, keyFor(2), digest(reserved), org);
        }).immediate();
        hub.close(); hub = openOwner(); db = hub.db.$client;
        eq([(await plan("staging")).body.observation?.request_history, publicRow(await readRequest())?.outcome_history],
          [{ state: "awaiting_window" }, undefined], "a reserved window cannot promote an earlier reading");
        eq((await effect("/observation", repairResume)).status, 409, "an old reference cannot fill an unappended window");
        const changed = { ...fresh.report, value: 1 };
        changed.signature = sign(null, Buffer.from(outcomeMessage(changed)), observerKey.privateKey).toString("hex");
        eq((await effect("/observation", { ...pins, report: changed })).status, 409,
          "a different signed reading cannot replace the reserved window");
        eq((await effect("/observation", { ...pins, report: fresh.report })).status, 200, "owner admits the signed recovery");
        eq((await effect("/observation", repairResume)).status, 409, "history repair cannot overwrite a fresh observation");
        hub.close(); hub = openOwner(); db = hub.db.$client;
        const recovered = (await plan("staging")).body.observation;
        eq([recovered?.observation, recovered?.next_generation, recovered?.measurement?.sha256,
          recovered?.measurement?.incident?.miss, recovered?.measurement?.incident?.restored_by],
        ["met", 3, fresh.sha256, miss, recovered?.measurement?.record], "restarted owner sees the original miss and first valid recovery");
        const exampleRead = () => call(hub, "GET", delivery + query("staging"), { tok: "own" });
        const consent = { target, environment: "staging", assignment_sha256,
          review_sha256: receipt.review_sha256, evidence_sha256: fresh.sha256 };
        const pathForExample = "/regression-example";
        const countExamples = () => db.query("select count(*) n from actions where org_id=? and target=? and kind='learning.rehearsal_example'")
          .get(org, item);
        const journalBeforeExample = digest(readFileSync(join(recordDir, "ship.jsonl"), "utf8"));
        eq([(await exampleRead()).body.regression_example, countExamples()],
          [{ scope: "rehearsal", state: "available", evidence_sha256: fresh.sha256 }, { n: 0 }],
          "reading the signed recovery offers a local example without recording consent");
        eq((await effect(pathForExample, consent, person)).status, 403, "the requester cannot retain an owner's example");
        eq((await effect(pathForExample, { ...consent, evidence_sha256: first.sha256 })).status, 409,
          "an old signed miss cannot substitute for the reviewed recovery");
        eq((await effect(pathForExample, { ...consent, review_sha256: digest("another review") })).status, 409,
          "consent cannot attach to another review of the same target");
        eq(countExamples(), { n: 0 }, "denied requests retain no example");
        eq((await effect(pathForExample, consent)).status, 200, "the exact owner consent commits");
        hub.close(); hub = openOwner(); db = hub.db.$client;
        const retainedExample = (await exampleRead()).body.regression_example;
        const kept = retainedExample && typeof retainedExample === "object" ? retainedExample as Record<string, unknown> : undefined;
        ok(kept?.state === "retained" && kept.scope === "rehearsal" && kept.evidence_sha256 === fresh.sha256 &&
          typeof kept.example_sha256 === "string" && /^[0-9a-f]{64}$/.test(kept.example_sha256) &&
          typeof kept.recorded_at === "string" && Number.isFinite(Date.parse(kept.recorded_at)),
          "readback recovers the exact retained reference after an unobserved response");
        const sameExample = await effect(pathForExample, consent);
        eq([sameExample.status, sameExample.body, countExamples(), digest(readFileSync(join(recordDir, "ship.jsonl"), "utf8"))],
          [200, kept, { n: 1 }, journalBeforeExample], "a repeated consent cannot add a second example or change the observation journal");
        for (const kind of ["goal.observation_repair", "goal.rehearsal_reserved"]) {
          const undo_lost_single_authority = queueProbe(requesterDb);
          try {
            eq(requesterDb.query("delete from actions where id=(select max(id) from actions where org_id=? and target=? and kind=?)")
              .run(org, item, kind).changes, 1, "withhold the original " + kind);
            const missing = publicRow(await readRequest());
            eq([missing?.item_id, missing?.outcome_history, missing?.rehearsal_evidence], [item, undefined, undefined],
              "a missing " + kind + " cannot establish recovery for the requester");
            const keptDelivery = missing?.rehearsal_delivery as { stages?: { environment: string }[] } | undefined;
            eq(keptDelivery?.stages?.map(s => s.environment), kind === "goal.rehearsal_reserved" ? ["preview"] : ["preview", "staging"],
              "only the stage with complete signed and owner receipt evidence remains visible");
          } finally { undo_lost_single_authority(); }
        }
        const stageJournal = join(recordDir, "ship.jsonl");
        const stageMove = receipt.move_id;
        const journalBytes = readFileSync(stageJournal, "utf8");
        const filtered = journalBytes.trimEnd().split("\n").filter(line => {
          const entry = JSON.parse(line);
          return entry.id !== stageMove || entry.kind !== "program" || entry.data?.end === "started";
        }).join("\n") + "\n";
        ok(filtered !== journalBytes, "withhold the signed staging terminal while keeping observer and SQL records");
        try {
          writeFileSync(stageJournal, filtered);
          const held = publicRow(await readRequest());
          const evidence = held?.rehearsal_delivery as { stages?: { environment: string }[] } | undefined;
          eq([held?.item_id, evidence?.stages?.map(s => s.environment), held?.outcome_history, held?.rehearsal_evidence],
            [item, ["preview"], undefined, undefined], "the requester cannot see restoration without the exact signed staging parent");
        } finally { writeFileSync(stageJournal, journalBytes); }
        const reopenedOperator = createApp({ ...opts, loopbackOnly: false });
        try {
          const retained = await call(reopenedOperator, "GET", original, { tok: person });
          const retainedRow = publicRow(retained);
          eq([retained.status, retainedRow?.item_id, retainedRow?.request_ref, retainedRow?.agreement_sha256, retainedRow?.outcome_history],
            [200, item, requestRef, outcome_id, { scope: "rehearsal", environment: "staging", state: "met",
              value: 0, samples: observer.min_samples, generation: 2, observed_at: fresh.report.observed_at, expires_at: recovered?.measurement?.expires_at,
              evidence_sha256: fresh.sha256, prior_misses: 1, agreement_sha256: outcome_id }], "a new listener reads the exact signed operator history");
          const evidence = retainedRow?.rehearsal_evidence as { installation_sha256?: string; incident?: Record<string, string> } | undefined;
          eq([evidence?.installation_sha256, evidence?.incident?.state, evidence?.incident?.miss_sha256, evidence?.incident?.restored_sha256],
            [due.installation_sha256, "target_restored", first.sha256, fresh.sha256], "the same installation carries the original miss and recovery");
          // Branch only this synthetic store and journal. A later miss changes
          // the active measurement but must preserve the original example.
          const restoreHistory = queueProbe(db);
          try {
            writeFileSync(correction, "301\n");
            const later = await measure(3, fresh.report.ended_at);
            eq((await effect("/observation", { ...pins, report: later.report })).status, 200, "admit a later missed window");
            const latest = (await plan("staging")).body;
            eq([latest.observation?.observation, latest.observation?.measurement?.sha256, latest.regression_example],
              ["missed", later.sha256, kept], "a prior example cannot change the new missed reading");
            eq(db.query(`update actions set detail=? where id=(select max(id) from actions where org_id=? and target=?
              and kind='goal.observation_reserved' and result=?)`).run(digest("different recovery"), org, item, keyFor(2)).changes,
              1, "alter only the historical recovery reservation");
            const damaged = (await plan("staging")).body;
            eq([damaged.observation?.observation, damaged.regression_example, (await effect(pathForExample, consent)).status],
              ["missed", undefined, 409], "older unconfirmed recovery cannot supply an example for a later measurement");
          } finally {
            restoreHistory();
            writeFileSync(stageJournal, journalBytes);
            writeFileSync(correction, "302\n");
          }
          eq((await plan("staging")).body.regression_example, kept, "the isolated history control restores the original example");
          const subject = { scope: "offline_fixture", item_id: item, request_ref: requestRef,
            repo, host: goalHost, program, base: primaryHead, head: output.integrated_head, assignment_sha256, expectation_sha256: outcome_id,
            terminal_result_sha256: digest(row.result), protected_sha256: protectedDigest, stages,
            installation_sha256: due.installation_sha256, boundary_sha256: due.boundary_sha256,
            missed_sha256: first.sha256, recovered_sha256: fresh.sha256 };
          if (attestor) {
            await checkReader(true, "staging");
            const before = grantRows();
            const undoReader = queueProbe(db);
            try {
              const setReader = async (repos: string[]) => eq((await call(hub, "PUT", "/v1/org/members/" + reader + "/scope",
                { tok: admin, body: { repos, teams: [] } })).status, 200, "the admin changes the reader grant");
              const refuse = async (label: string) => {
                for (const request of [{ method: "GET", path: delivery + query("staging"), body: undefined },
                  { method: "POST", path: route + "/rehearse", body: stagedApproval }]) {
                  const refused = await call(hub, request.method, request.path, { tok: "own", body: request.body });
                  eq([refused.status, refused.body.receipt, refused.body.observation, refused.body.dependency],
                    [409, undefined, undefined, undefined], label + ": a current signature cannot override the reader grant");
                  readerLog.refusals.push({ label, stage: "staging", attestation: readFileSync(attestor!.file(joint!), "utf8"),
                    request, status: refused.status, body: refused.body });
                }
                eq([(await call(hub, "GET", original, { tok: person })).status, (await effect(pathForExample, consent)).status],
                  [404, 409], label + ": history and examples stay withheld");
              };
              attestor.proof(240, joint);
              // An empty list would give the reader the whole organisation; holding them to the primary takes the peer away.
              await setReader([repo]);
              const withdrawn = grantRows();
              await refuse("revoked_grant");
              await setReader([peerRepo]);
              const restored = grantRows();
              await refuse("stale_grant");
              eq([dispatches, finishCalls], [1, 1], "reader checks never redispatch the worker");
              if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") {
                const file = process.env.LOKI_ENTERPRISE_DEPENDENCY_EVIDENCE;
                if (!file || !isAbsolute(file) || realpathSync(dirname(file)) !== dirname(file))
                  throw new Error("Missing scoped dependency evidence destination");
                const stageKeys = (["preview", "staging"] as const).map(stage =>
                  digest(JSON.stringify(["loki.writer.rehearsal/1", org, item, assignment_sha256, target, stage])));
                const keys = [...stageKeys, ...stageKeys.map(op => digest(JSON.stringify(["loki.writer.review/1", op]))),
                  digest(JSON.stringify(["loki.writer.protected/1", org, item, assignment_sha256])),
                  keyFor(0), keyFor(1), keyFor(2), checkoutKey];
                const { Database } = await import("bun:sqlite");
                const copy = new Database(":memory:");
                const keep = (table: string, rows: unknown[]) => {
                  const columns = Object.keys((rows[0] ?? {}) as object);
                  if (!columns.length) throw new Error("Missing dependency evidence rows: " + table);
                  copy.exec(`create table ${table} (${columns.join(",")})`);
                  const insert = copy.query(`insert into ${table} values (${columns.map(() => "?").join(",")})`);
                  for (const r of rows as Record<string, string | number | null>[]) insert.run(...columns.map(c => r[c] ?? null));
                };
                keep("actions", db.query(`select id,ts,actor,org_id,kind,target,result,detail from actions where
                  (org_id=? and (target in (?,?,'ada',?,?,?) or kind='queue.finish_receipt'))
                  or (kind='repo.scope_changed' and target in (?,?)) order by id`)
                  .all(org, item, planTarget, reader, repo, peerRepo, repo, peerRepo));
                keep("queue_items", db.query(`select id,org_id,repo,kind,state,attempts,lease_epoch,request,result,created_at,finished_at
                  from queue_items where id=?`).all(item));
                keep("queue_operation_keys", keys.flatMap(k =>
                  db.query("select digest,start_receipt from queue_operation_keys where digest=?").all(k)));
                keep("member_scopes", db.query("select org_id,user_id,scope,subject,set_by,set_at from member_scopes where org_id=?").all(org));
                keep("memberships", db.query("select org_id,user_id,role from memberships where org_id=?").all(org));
                keep("project_repos", db.query("select org_id,project_id,repo from project_repos where org_id=?").all(org));
                const store = copy.serialize();
                copy.close();
                const signed = (window: typeof first) => ({ message: outcomeMessage(window.report), report: window.report });
                const bytes = JSON.stringify({ schema: "loki.fixture.dependency-evidence/1", ...subject,
                  writer_public_key: Buffer.from(signingKey.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex"),
                  observer_public_key: observer.public_key, reader_enrollment: attestor.enrollment,
                  reader_enrollment_sha256: attestor.pins.enrollment_sha256, reader_request: joint,
                  reservation: readerLog.reservation, grants: { before, withdrawn, restored },
                  observations: readerLog.observations, refusals: readerLog.refusals, installations: readerLog.installations,
                  boundary: due, miss: signed(first), correction: { miss, repair: incident.repair,
                    served_amount_file: readFileSync(correction, "utf8") }, recovery: signed(fresh),
                  restart: { dispatches, finish_calls: finishCalls,
                    readback: { request: { method: "POST", path: status, body: operations }, status: committed.status, body: committed.body } },
                  result_text: row.result, composite_text: readFileSync(join(d, ".loki", "milestones", program + ".composite", "composite.json"), "utf8"),
                  journal: readFileSync(stageJournal, "utf8"), receipt,
                  store_sha256: createHash("sha256").update(store).digest("hex"), recorded_at: new Date().toISOString() }) + "\n";
                if (store.length > 1024 * 1024 || Buffer.byteLength(bytes) > 512 * 1024 ||
                    bytes.includes(T) || bytes.includes("PRIVATE KEY") || bytes.includes("lease_token"))
                  throw new Error("Unexpected private fields or size in dependency evidence");
                writeFileSync(file + ".sqlite", store, { flag: "wx", mode: 0o600 });
                writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
                dependencyEvidence = digest(bytes);
              }
            } finally { undoReader(); }
          }
          ten.revokeToken(hub.db, { ref: enrollment.id, orgId: org });
          const deniedWorker = await call(hub, "GET", path, { tok: worker });
          eq([deniedWorker.status, deniedWorker.body.goal_assignment_progress], [401, undefined], "retired credential cannot read the owner receipt");
          const afterRevocation = await plan("staging");
          eq([afterRevocation.status, afterRevocation.body.receipt], [409, undefined], "revoked worker authority cannot qualify a current stage read");
          eq((await effect(pathForExample, consent)).status, 409, "a previously kept example cannot bypass revoked assignment authority");
          await scope([]);
          const withdrawn = await call(reopenedOperator, "GET", original, { tok: person });
          eq([withdrawn.status, withdrawn.body.requests], [404, undefined], "withdrawn repository scope cannot read retained history");
        } finally { reopenedOperator.close(); }
        eq([headOf(d), readGit(d, "rev-parse", "refs/heads/loki/prog-" + program)], [primaryHead, output.integrated_head],
          "rehearsal leaves the original base unchanged and the approved commit on its private program branch");
        if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") out.push((independent ? "DEPENDENCY_REHEARSAL " : "SINGLE_REHEARSAL ") + JSON.stringify({
          schema: independent ? "loki.fixture.dependency-rehearsal/1" : "loki.fixture.single-rehearsal/1",
          ...(independent ? { evidence_sha256: dependencyEvidence } : {}),
          scope: "offline_fixture", item_id: item, request_ref: requestRef,
          repo, host: goalHost, program, base: primaryHead, head: output.integrated_head, assignment_sha256, expectation_sha256: outcome_id,
          terminal_result_sha256: digest(row.result), protected_sha256: protectedDigest, stages,
          installation_sha256: due.installation_sha256, boundary_sha256: due.boundary_sha256,
          missed_sha256: first.sha256, recovered_sha256: fresh.sha256,
          recovery: "operator_correction", history_reopened: true, scope_withdrawn: true,
        }));
      } finally { listener.stop(true); }
    }
    await scope([]);
    const withdrawn = await readRequest();
    eq([withdrawn.status, withdrawn.body.requests], [404, undefined], "scope withdrawal removes access to the exact historical request");
    eq((await readRequest(person, revokedPage)).status, 404, "a retained cursor cannot restore changed scope");
  } finally {
    hub.close();
    operatorApp.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}, receiverCase ? "receiver" : writerRoster ? "writer" : "single");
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
  eq(await cli(a, checkout("c2-web", "git@github.com:acme/web.git"), {}).run(["add", "#9"]), 0, "add in another repository");
  c.outs.length = 0; eq(await c.run(["list", "--json"]), 0, "list"); eq(c.outs.join(""), '["acme/api#3","acme/api#4"]\n', "this repository only");
  c.outs.length = 0; await c.run(["remove", "3"]); ok(c.outs.join("").includes("removed: acme/api#3\n1 removed, 1 left"), c.outs.join(""));
  c.outs.length = 0; await c.run(["clear"]); ok(c.outs.join("").includes("1 removed, 0 left"), c.outs.join(""));
  const st = await call(a, "GET", "/v1/queue/stats"); eq((st.body.states as Record<string, number>), { queued: 1, leased: 0, done: 0, failed: 0, cancelled: 2 }, "acme/web#9 untouched");
  a.close();
});
await leg("C2 list prints the goal handed to this person; a Hub without that list adds no line; --json is unchanged", async () => {
  const a = mk({ queue: true }), d = checkout("c2-handed"), sq = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client, at = new Date().toISOString();
  ten.createOrg(a.db, { id: "acme", name: "Acme" }); ten.addProjectRepos(a.db, { orgId: "acme", repos: ["acme/api"] });
  ten.createUser(a.db, { id: "alice" }); ten.setMembership(a.db, { orgId: "acme", userId: "alice", role: "operator" });
  eq(await cli(a, d).run(["add", "#3"]), 0, "add");
  sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values ('g-h', 'goal', 'acme/api', 'g-h', ?, 'g-h', 'queued', ?, ?, 'acme')")
    .run(JSON.stringify({ by: "vic", local_goal: { agreement: { goal_sha256: "a".repeat(64) } } }), at, at);
  eq(Q.handOver(sq, "g-h", { to: "alice", reason: "on leave" }).status, 200, "handed over");
  let older = false, asked = 0; const outs: string[] = [];
  const fetchImpl = (async (u: string, init: RequestInit) => {
    const url = new URL(u);
    if (url.searchParams.get("handed_to") === "me") {
      asked++;
      // the answer the Hub gives alice's own token; an older Hub ignores the question and answers with its item list
      if (!older) return new Response(JSON.stringify(Q.handedTo(sq, { org: "acme" }, "alice").body));
      url.searchParams.delete("handed_to");
    }
    return a.app.fetch(new Request(url, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
  }) as unknown as typeof fetch;
  const run = async (args: string[]) => { outs.length = 0; eq(await queueCmd.runQueue(args, { lokiDir: join(d, ".loki"), out: (x: string) => outs.push(x), err: () => {}, control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9" }, fetchImpl, cwd: d } }), 0, args.join(" ")); return outs.join(""); };
  const now = await run(["list"]);
  ok(now.startsWith("Handed to you: acme/api (g-h), from vic by ") && now.includes(": on leave. Start it from the Hub and approve it again.\n"), now);
  older = true;
  const then = await run(["list"]);
  ok(asked === 2 && then.startsWith("ID") && !then.includes("Handed") && !then.includes("g-h"), then);
  eq([await run(["list", "--json"]), asked], ['["acme/api#3"]\n', 2], "--json");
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
await leg("list prints a handed goal's own words on one clean line", async () => {
  const d = checkout("handed"), outs: string[] = [];
  const fetchImpl = (async (u: string) => new Response(JSON.stringify(new URL(u).searchParams.get("handed_to") ? { handed_to: "me", items: [{ id: "q-1", repo: "acme/api", ref: "brief:0", request: { brief: "fix the\n\u001b[2Jcart total" }, handover: { from: "ada", by: "bo" } }] } : { items: [], states: { queued: 0, leased: 0, done: 0, failed: 0, cancelled: 0 } }), { status: 200 })) as unknown as typeof fetch;
  eq(await queueCmd.runQueue(["list"], { lokiDir: join(d, ".loki"), out: (x: string) => outs.push(x), err: () => {}, control: { env: { LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9" }, fetchImpl, cwd: d } }), 0, "list");
  ok(outs.join("").includes("Handed to you: acme/api (q-1), from ada by bo. Start it from the Hub and approve it again.\n  fix the ?[2Jcart total\n"), outs.join(""));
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
/** Waits up to 200 ms for a stopped process to be gone, and returns as soon as it is. */
const soonGone = async (pid: number) => { for (let i = 0; i < 20; i++) { try { process.kill(pid, 0); } catch { return; } await new Promise((r) => setTimeout(r, 10)); } };
await leg("C17 review S4: the default runner starts a worker's run in its own process group, and an abort stops what the run started too", async () => {
  const d = join(T, "c17"); mkdirSync(d, { recursive: true });
  const stub = join(d, "loki-stub"); writeFileSync(stub, `#!/usr/bin/env bash\nsleep 30 >/dev/null 2>&1 &\necho $! > "${d}/gc.pid"\nwait\n`, { mode: 0o755 });
  const ac = new AbortController();
  const p = queueCmd.makeDefaultRunner(join(d, ".loki"), stub)("acme/api#1", { pr: false, signal: ac.signal, env: { ...process.env } });
  const gc = await pidIn(join(d, "gc.pid"));
  ac.abort(); await p; await soonGone(gc);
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
const c18 = () => leg("C18 review S5: a worker whose heartbeats go unanswered stops its run before its lease runs out (10 s lease: within 11 s) and records nothing for it", async () => {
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
  await soonGone(gc);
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
  await soonGone(gc);
  const dead = gone(gc); if (!dead) try { process.kill(gc, "SIGKILL"); } catch { /* gone */ }
  ok(res !== "stuck" && dead, `returned ${res !== "stuck"}, grandchild ${gc} gone ${dead}`);
});
const c25 = () => leg("C25 review 2 item 3: once a run is being stopped the worker sends no more heartbeats", async () => {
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
const c7 = () => leg("C7 a lease lost while running (the item was cancelled) tells the run who stopped it at the next heartbeat and ends it once its step time is over (#958); the worker records nothing for it", async () => {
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
// Planted defect: db/tenancy.ts restampTenants: drop the hold of a leased item: C7z (the run is never stopped).
const c7z = () => leg("C7z a repository disconnected from its organisation while a worker runs its item: the next heartbeat stops the run and every process it started", async () => {
  const tok = "owner-token-c7z", a = mk({ queue: true, tenancy: true, token: tok }), d = checkout("c7z"), c = cli(a, d, { LOKI_QUEUE_LEASE_SEC: "10", LOKI_CONTROL_TOKEN: tok }), stop = new AbortController();
  ten.createOrg(a.db, { id: "beta" }); ten.addProjectRepos(a.db, { orgId: "beta", repos: ["acme/api"] });
  await c.run(["add", "#1"]);
  const stub = join(d, "loki-stub"); writeFileSync(stub, `#!/usr/bin/env bash\nsleep 40 >/dev/null 2>&1 &\necho $! > "${d}/gc.pid"\nwait\n`, { mode: 0o755 });
  const real = queueCmd.makeDefaultRunner(join(d, ".loki"), stub);
  const worker = c.run(["work", "--once"], { stop: stop.signal, runner: async (ref: string, o: Parameters<typeof real>[1]) => real(ref, o) });
  const gc = await pidIn(join(d, "gc.pid"));
  const gone = await call(a, "DELETE", "/v1/orgs/beta/repos?repo=acme%2Fapi", { tok, body: {} });
  eq(gone.status, 200, JSON.stringify(gone.body));
  // the next heartbeat is a third of the 10 s lease away, and the runner then gives the group its time to leave
  for (let i = 0; i < 1500; i++) { try { process.kill(gc, 0); } catch { break; } await new Promise((r) => setTimeout(r, 10)); }
  let alive = true; try { process.kill(gc, 0); } catch { alive = false; }
  // the worker says the lease is gone once the run has ended; it then waits for more work until told to stop
  for (let i = 0; i < 500 && !alive && !c.errs.join("").includes("its run was stopped"); i++) await new Promise((r) => setTimeout(r, 10));
  stop.abort();
  if (alive) try { process.kill(gc, "SIGKILL"); } catch { /* gone */ }
  await worker;
  ok(gc > 1 && !alive, `the run's own child ${gc} is ${alive ? "still running" : "gone"}`);
  ok(c.errs.join("").includes("was lost (cancelled, or expired and taken); its run was stopped"), c.errs.join(""));
  eq(((await call(a, "GET", "/v1/queue/items", { tok })).body.items as { state: string }[])[0]!.state, "queued", "held for a person, not completed");
  a.close();
});
// C18, C25 and C7 spend their time waiting on a heartbeat timer and share nothing (own app, store, checkout and worker): they wait side by side.
await Promise.all([c18(), c25(), c7(), c7z()]);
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
  writeFileSync(join(dir, "events.jsonl"), ev(0, "run.started", { started_by: `queue:${item.id}`, provider: "claude", model: "haiku" }) + ev(1, "session.started", { session_id: "s1" }) + ev(2, "cost", { session_id: "s1", usd: 0.25 }));
  work.writeHeld(join(d, ".loki"), { item, lease_token: l.body.lease_token });
  const held = join(d, ".loki", "runner", `${item.id}.held.json`), rec = JSON.parse(readFileSync(held, "utf8")); writeFileSync(held, JSON.stringify({ ...rec, start: "another process" }));
  await call(a, "POST", `/v1/queue/items/${item.id}/cancel`, { body: { by: "ada", from: "chat" } });
  const ends = () => readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x)).filter((e) => e.type === "run.completed");
  await c.run(["work", "--once"]); await c.run(["work", "--once"]);
  eq(ends().map((e) => [e.seq, e.data.outcome, e.data.stopped_by, e.data.stopped_from, e.data.not_proven, e.data.cost_usd]), [[3, "CANCELLED", "ada", "chat", ["run stopped by ada from team chat"], 0.25]], "one end, with who stopped it and what its priced session cost");
  eq([existsSync(held), c.calls.includes("POST /v1/ingest")], [false, true], "the item is let go and the end is sent");
  a.close();
});
// Planted defects (written, not run): commands/queue.ts restart shortcut: end by run.completed data.verdict again (C7c and C7d send /complete); drop the
// lease_taken_at argument of work.runOfItem (C7e sends the old run's failure and never calls the runner); util/runner_work.ts runOfItem: judge the lease by the first line again (C7f
// calls the runner). Restart shortcut: give outcomeOf the receipt's verdict again (C7g sends /complete).
const restarted = async (name: string, began: number, more: [string, Record<string, unknown>, number?][], timed = true, receipt?: Record<string, unknown>) => {
  const a = mk({ queue: true }), d = checkout(name), c = cli(a, d), work = await import(join(ROOT, "loki-ts/src/util/runner_work.ts")), id = "e10-20261230T000000Z-" + name, dir = join(d, ".loki", "runs", id);
  await c.run(["add", "#1"]);
  const l = await call(a, "POST", "/v1/queue/lease", { body: { owner: "cli-w", kinds: ["start"], repo: "acme/api" } }), item = l.body.item as { id: string };
  const taken = Date.now();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), [["run.started", { started_by: `queue:${item.id}`, provider: "claude", model: "haiku" }] as [string, Record<string, unknown>, number?], ...more]
    .map(([type, data, at], seq) => `${JSON.stringify({ v: 1, seq, ts: new Date(taken + (at ?? began) + seq).toISOString(), run: id, type, stage: null, data })}\n`).join(""));
  if (receipt) writeFileSync(join(dir, "receipt.json"), JSON.stringify(receipt));
  work.writeHeld(join(d, ".loki"), { item: { ...item, ...(timed ? { lease_taken_at: taken } : {}) }, lease_token: l.body.lease_token, lease_epoch: l.body.lease_epoch });
  const held = join(d, ".loki", "runner", `${item.id}.held.json`), rec = JSON.parse(readFileSync(held, "utf8")); writeFileSync(held, JSON.stringify({ ...rec, start: "another process" }));
  let ran = 0;
  await c.run(["work", "--once"], { runner: async () => { ran++; return { rc: 0, output: "", verdict: "VERIFIED" }; } });
  const ends = c.calls.filter((x: string) => /\/(complete|fail|release|hold)$/.test(x)).map((x: string) => x.split("/").pop());
  a.close();
  return [ran, ends];
};
await leg("C7c after a restart, a run whose lease cannot be told (a record from before this) is held for a person, never completed on its recorded verdict", async () => {
  eq(await restarted("c7c", 1, [["run.completed", { verdict: "VERIFIED" }]], false), [0, ["hold"]], "no lease time");
});
await leg("C7d after a restart, a run whose log was changed is failed, whatever run.completed recorded", async () => {
  eq(await restarted("c7d", 1, [["tamper.detected", {}], ["run.completed", { verdict: "VERIFIED" }]]), [0, ["fail"]], "tampered");
});
await leg("C7e after a restart, an earlier lease's run is not told as this one: the item runs", async () => {
  eq(await restarted("c7e", -60_000, [["run.completed", { verdict: "FAILED" }]]), [1, ["complete"]], "run again under this lease");
});
await leg("C7f after a restart, a run begun under an earlier lease and resumed under this one is told, not run again", async () => {
  eq(await restarted("c7f", -60_000, [["run.resumed", {}, 1], ["run.completed", { verdict: "FAILED" }, 1]]), [0, ["fail"]], "resumed under this lease");
});
await leg("C7g after a restart, the ending follows the verdict run.completed recorded, not a receipt that says more", async () => {
  eq(await restarted("c7g", 1, [["run.completed", { verdict: "NOT_PROVEN" }]], true, { verdict: "VERIFIED" }), [0, ["fail"]], "recorded verdict");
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
  D.exec("update changes set verdict = 'BLOCKED (unattested)' where request_ref = 'acme/api#2'");
  eq(K.campaignStatus(db, id).body.waiting_on_person.total, 1, "a blocked run that is not attested still waits on a person");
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

// ---------- B2 instruction campaigns are replaced by loki wide: a stored one is data, never run ----------
const USE_WIDE = "A change for many repositories is made with loki wide. Campaigns take issues.";
await leg("WD1 creating an instruction campaign is 400 use_wide over HTTP and at the store, and nothing is stored", async () => {
  const b = mk({ queue: true }), body = { name: "ui", kind: "instruction", instruction: "Fix it", spec_sha256: "0".repeat(64), items_expected: 1 };
  const r = await call(b, "POST", "/v1/campaigns", { body });
  eq([r.status, r.body.code, r.body.error], [400, "use_wide", USE_WIDE], "HTTP");
  const db = store();
  eq(K.createCampaign(db, body).body.code, "use_wide", "store");
  eq((db.query("select count(*) n from campaigns").get() as { n: number }).n, 0, "nothing stored");
  b.close();
});
await leg("WD2 a stored running instruction campaign: one pump stops it and cancels its queued items; a stored sealed one answers 409 use_wide to start and resume and is still readable", () => {
  const db = store(), id = camp(db, "old", refsOf(3), { concurrency: 2 });
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  db.query("update campaigns set kind = 'instruction', instruction = 'Fix it' where id = ?").run(id);
  eq(Q.lease(db, { owner: "w" }, { now: at(2), limits: KLIM }).body.item, null, "nothing is handed out");
  const c = db.query("select state, stop_reason from campaigns where id = ?").get(id) as { state: string; stop_reason: string };
  eq([c.state, c.stop_reason], ["stopped", "replaced by loki wide"], "stopped");
  eq((db.query("select count(*) n from queue_items where state in ('queued', 'leased')").get() as { n: number }).n, 0, "no item stays queued");
  eq((db.query("select count(*) n from campaign_items where campaign_id = ? and state = 'cancelled'").get(id) as { n: number }).n, 3, "rows kept, cancelled");
  const draft = camp(db, "older", refsOf(1, "acme/web"));
  db.query("update campaigns set kind = 'instruction', instruction = 'Fix it' where id = ?").run(draft);
  for (const how of ["start", "resume"] as const) {
    const r = K.transition(db, draft, how, {}, { now: at(3), limits: KLIM });
    eq([r.status, r.body.code], [409, "use_wide"], how);
  }
  eq((K.campaignStatus(db, draft).body.campaign as { instruction: string }).instruction, "Fix it", "still shown");
});
await leg("WD3 an issues campaign works as before, and a task item is never queued from outside or by the pump", () => {
  const db = store();
  const out = Q.enqueue(db, { kind: "task", ref: "task:cmp-00000000-0000-0000-0000-000000000000:0", repo: "acme/api", request: { path: "/tmp" } });
  eq(out.status, 400, "a task item is refused");
  const id = camp(db, "issues", refsOf(3));
  K.transition(db, id, "start", {}, { now: at(1), limits: KLIM });
  eq(drain(db), refsOf(3), "each issue runs once");
  eq((db.query("select count(*) n from queue_items where kind = 'task'").get() as { n: number }).n, 0, "no task item");
});
await leg("WD4 the command: create with an instruction campaign flag exits 2 and says to use loki wide, sending nothing; campaign work exits 2", async () => {
  const a = mk({ queue: true }), d = checkout("wd4"), c = cli(a, d);
  for (const flag of [`--instruction-${"file"}`, "--repos", "--map"]) {
    c.errs.length = 0;
    eq(await c.run(["campaign", "create", "x", flag, "f.txt"]), 2, flag);
    eq(c.errs.join(""), `${USE_WIDE}\n`, flag);
  }
  c.errs.length = 0;
  eq(await c.run(["campaign", "work"]), 2, "work");
  eq(c.errs.join(""), "Issues of a campaign are run by loki queue work.\n", "work sentence");
  eq(c.calls, [], "no request");
  a.close();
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
await leg("GP1r a delayed Hub brief retry reconciles completed work and refuses changed input or a retired identity", () => {
  const db = store();
  const retry = { id: "b24e4666-6cbc-44cb-b351-43031e9f8d84", fingerprint: "c".repeat(64), org: null };
  const ask = { brief: "Add a health check", repo: "acme/api", via: "retry", changeId: "original-change", retry };
  const submitted = Q.enqueueHubBrief(db, ask);
  eq(submitted.status, 201, "the queue commits, even if the caller loses the response");
  const id = submitted.body.item.id;
  const leased = Q.lease(db, { owner: "worker" });
  eq(leased.body.item.id, id, "the worker leases the original request");
  eq(Q.finish(db, id, "complete", { lease_token: leased.body.lease_token }).status, 200, "the work completed before the caller retried");
  const replay = Q.enqueueHubBrief(db, ask);
  eq([replay.status, replay.body.deduped, replay.body.item.id, replay.body.item.state], [200, true, id, "done"], "exact delayed replay");
  eq(Q.enqueueHubBrief(db, { ...ask, opts: { tries: 2 } }).body.code, "dedupe_conflict", "a changed request cannot inherit the replay");
  const fresh = Q.enqueueHubBrief(db, { ...ask, retry: { ...retry, id: "bbb46ae1-f9a5-4957-bf12-026dc456cbdf" } });
  eq(fresh.status, 201, "a new explicit retry can repeat the same task");
  ok(fresh.body.item.id !== id, "an intentional retry gets distinct work");
  db.query("delete from queue_items where id = ?").run(id);
  eq(Q.enqueueHubBrief(db, ask).body.code, "retry_reserved", "pruning the result does not allow another dispatch");
  const issueRetry = { ...retry, id: "3c4514e9-8171-4088-b653-230053b2329e" };
  const issue = { ref: "acme/web#5", via: "retry", from_run: "run-original", retry: issueRetry };
  const queuedIssue = Q.enqueueHubStart(db, issue);
  eq(queuedIssue.status, 201, "an issue retry reserves the same kind of request identity");
  eq(Q.enqueueHubStart(db, issue).body.item.id, queuedIssue.body.item.id, "an issue request joins its own item");
  eq(Q.reserveDirectHubRetry(db, null, issueRetry.id), false, "adding a local checkout cannot authorize a second launch");
  const directRetry = { ...retry, id: "42abd460-e38d-4c6c-9216-42969183df34" };
  eq(Q.reserveDirectHubRetry(db, null, directRetry.id), true, "reserve before launching a process");
  eq(Q.reserveDirectHubRetry(db, null, directRetry.id), false, "a lost direct response cannot lead to a second process");
  eq(Q.enqueueHubStart(db, { ...issue, retry: directRetry }).body.code, "retry_reserved", "changing to queue dispatch cannot repeat a direct launch");
});
// E4: a person's realistic instruction (long, double quotes, an apostrophe, a colon, parentheses, an ellipsis, a slash, two lines) is accepted as a
// brief start item. Red if briefTextOk gains a character allowlist
// (each text is stored as data and reaches loki start as one argv element), or refuses the newline.
await leg("E4 a realistic sentence is accepted as a queued brief, kept unchanged", async () => {
  const S = `Please keep the "Save" button where it is: it's what people click first (see docs/ui/settings.md)... and don't change the public API, because two other teams call it from their own services.\nSecond line: also check the mobile layout (iOS 26/27) and the "Cancel" link.`;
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
  // a Hub with an owner token answers the lease with a token of its own, good only while that lease is live (server/lease_credential.ts)
  const { leaseRunActor } = await import(join(CP, "server/lease_credential.ts"));
  for (const own of ["own", undefined]) {
    const a = mk({ queue: true, ...(own ? { token: own } : {}) }), d = checkout(`rt3-${own ?? "none"}`), db = (a.db as unknown as { $client: import("bun:sqlite").Database }).$client;
    ok([200, 201].includes(add(db, "acme/api#5").status), "queued");
    const seen: (string | undefined)[] = [], held: unknown[] = [], acts = (t: string) => leaseRunActor(t, ten.ownerTokenSha256(own), new Date(), db), c = cli(a, d, own ? { LOKI_CONTROL_TOKEN: own } : {});
    eq(await c.run(["work", "--once"], { runner: async (_r: string, o: { env?: Record<string, string | undefined> }) => { const t = o.env?.LOKI_CONTROL_TOKEN; seen.push(t); const who = own && t ? acts(t) : null; held.push(who && [who.item, who.scopes]); return { rc: 0, output: "" }; } }), 0, `ran (${own ?? "no token"}): ${c.errs.join("")}`);
    eq(seen.length, 1, "one run");
    if (own) {
      ok(!!seen[0] && seen[0] !== own && seen[0]!.startsWith("lkr_"), "a run token, not the worker's");
      eq(held, [[(db.query("select id from queue_items").get() as { id: string }).id, ["runs:ingest"]]], "it speaks for this item and only ships its run");
      eq(acts(seen[0]!), null, "it ends with the lease");
    }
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
await leg("L2d loki queue run: a start that was refused is NOT STARTED with its reason and stays queued; a run that failed leaves", async () => {
  const dir = join(T, "l2d", ".loki"); mkdirSync(dir, { recursive: true });
  let said = "";
  const base = { lokiDir: dir, governor: async () => ({ ok: true, hold: false, reason: "ok" }), now: () => new Date(), out: (s: string) => { said += s; }, err: () => {} };
  const runner = async (ref: string) => ref.endsWith("#1") ? { rc: 2, output: "loki: the model opus is not allowed for build on claude by loki.yaml\n" } : { rc: 1, output: "loki: the tests did not run\n" };
  eq(queueCmd.queueAdd(["acme/api#1", "acme/api#2"], { ...base, runner }), 0, "added");
  await queueCmd.queueRun(["--no-pr"], { ...base, runner });
  ok(/verdict: NOT STARTED/.test(said) && /note:\s+the model opus is not allowed.*\(still queued\)/.test(said), "the refusal is told");
  ok(/verdict: FAILED \(exit 1\)/.test(said) && /note:\s+the tests did not run/.test(said), "the failure says why");
  eq(queueCmd.readQueue(dir).map((q: { ref: string }) => q.ref), ["acme/api#1"], "only the one never started is still queued");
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

await leg("pinned autoscaling needs a distinct stats-only service enrolled with the current regional worker", async () => {
  const hub = mk({ queue: true, tenancy: true, token: "own" });
  try {
    const org = "fleet", db = hub.db.$client;
    ten.createOrg(hub.db, { id: org });
    ten.addProjectRepos(hub.db, { orgId: org, repos: ["fleet/orders", "fleet/store", "fleet/other"] });
    const service = (name: string, scopes?: string[]) => ten.createToken(hub.db, { orgId: org, name, role: "worker", scopes });
    const worker = service("east"), scaler = service("scale-east", ["queue:stats"]), west = service("west");
    const enroll = (ids: string[]) => call(hub, "POST", "/v1/queue/settings", { tok: "own", body: { org, regions: [
      { region: "east", workers: ids, repos: ["fleet/orders"] },
      { region: "west", workers: [west.id], repos: ["fleet/store"] },
    ] } });
    const url = `/v1/queue/stats?org=fleet&region=east&worker=${worker.id}`;
    const read = (path = url, tok = scaler.token) => call(hub, "GET", path, { tok });
    const reject = async (path: string, status: number, tok = scaler.token) => {
      const r = await read(path, tok);
      eq([r.status, "regional_workers_wanted" in r.body, "workers_wanted" in r.body], [status, false, false], "no fallback demand");
    };
    eq((await enroll([worker.id])).status, 200, "worker enrolled");
    for (const ref of ["fleet/orders#1", "fleet/store#2", "fleet/other#3"]) eq(add(db, ref).status, 201, "enqueue");
    await reject(url, 409);
    eq((await read("/v1/queue/stats")).body.workers_wanted, 1, "unenrolled default metric covers ordinary work only");
    eq((await enroll([worker.id, scaler.id])).status, 200, "owner also enrolls stats credential");
    eq(await read(), { status: 200, body: { regional_workers_wanted: 1 } }, "only the pinned regional metric");
    eq(Q.regionalCapacity(db, org, ["fleet/orders"], new Date())?.[0]?.authorized, 1, "the scaler is never a worker slot");
    await reject(url, 403, "own");
    await reject(url, 403, worker.token);
    await reject(url.replace(worker.id, west.id), 409);
    await reject(url.replace("fleet", "other"), 403);
    await reject(url.replace("east", "west"), 409);
    await reject(url + "&region=east", 400);
    await reject("/v1/queue/stats?region=east", 400);
    eq((await call(hub, "POST", "/v1/queue/lease", { tok: scaler.token, body: { owner: "scale" } })).status, 403, "enrollment grants no lease");
    const leased = await call(hub, "POST", "/v1/queue/lease", { tok: worker.token, body: { owner: "east" } });
    eq(leased.status, 200, "worker leases");
    eq(add(db, "fleet/orders#4").status, 201, "second local job");
    eq((await read()).body.regional_workers_wanted, 2, "running plus waiting");
    db.query("update queue_items set held_reason='review' where ref='fleet/orders#4'").run();
    eq((await read()).body.regional_workers_wanted, 1, "held job cannot wake workers");
    db.query("update queue_items set held_reason=null, lease_expires_at=? where ref='fleet/orders#4'").run("9999-01-01T00:00:00.000Z");
    eq((await read()).body.regional_workers_wanted, 1, "a deferred retry cannot wake workers early");
    db.query("update queue_items set lease_expires_at=null where ref='fleet/orders#4'").run();
    const undo_scaler_policy = queueProbe(db);
    try {
      db.query("update actions set detail='{}' where kind='hub.queue_settings' and target=?").run(org);
      await reject(url, 409);
    } finally { undo_scaler_policy(); }
    eq((await read()).body.regional_workers_wanted, 2, "the intact enrollment and eligible job are visible again");
    eq((await call(hub, "POST", "/v1/queue/settings", { tok: "own", body: { halt: true } })).status, 200, "halt");
    eq((await read()).body.regional_workers_wanted, 1, "halt preserves the existing lease only");
    eq((await enroll([scaler.id])).status, 200, "remove active worker enrollment");
    await reject(url, 409);
    eq((await enroll([worker.id, scaler.id])).status, 200, "restore enrollment");
    ten.revokeToken(hub.db, { ref: worker.id, orgId: org });
    await reject(url, 409);
    ten.revokeToken(hub.db, { ref: scaler.id, orgId: org });
    await reject(url, 401);
  } finally { hub.close(); }
});

// Team budgets reads these counts (routes/team_pools.ts). A count of unknown is covered in the placement leg below.
await leg("the team table counts a region's idle enrolled workers, and says 0 once each holds work", async () => {
  const a = mk({ queue: true, tenancy: true, token: "own" });
  try {
    const org = "acme", repos = ["acme/orders", "acme/store"];
    ten.createOrg(a.db, { id: org }); ten.addProjectRepos(a.db, { orgId: org, repos });
    ten.createTeam(a.db, { orgId: org, id: "orders" }); ten.addTeamRepos(a.db, { orgId: org, teamId: "orders", repos });
    const workers = ["one", "two"].map((name) => ten.createToken(a.db, { orgId: org, name, role: "worker" }));
    eq((await call(a, "POST", "/v1/queue/settings", { tok: "own", body: { org, regions: [{ region: "east", workers: workers.map((w) => w.id), repos }] } })).status, 200, "enrolled");
    ten.createUser(a.db, { id: "pool-admin" }); ten.setMembership(a.db, { orgId: org, userId: "pool-admin", role: "admin" });
    const admin = ten.createToken(a.db, { orgId: org, name: "pool-admin", userId: "pool-admin" }).token;
    const lease = async (i: number) => (await call(a, "POST", "/v1/queue/lease", { tok: workers[i]!.token, body: { owner: `w${i}`, region: "east" } })).body.item;
    const idle = async () => ((await call(a, "GET", "/v1/teams/pools", { tok: admin })).body.teams as { regional_capacity: { free_slots: number | null }[] }[])[0]!.regional_capacity[0]!.free_slots;
    eq([await lease(0), await lease(1), await idle()], [null, null, 2], "both asked and hold nothing");
    add(a.db.$client, "acme/orders#1"); add(a.db.$client, "acme/store#1");
    ok(await lease(0), "one takes work");
    eq(await idle(), 1, "one is left idle");
    ok(await lease(1), "the other takes work");
    eq(await idle(), 0, "all busy");
  } finally { a.close(); }
});

await leg("regional placement binds worker enrollment to authenticated tokens and keeps jobs waiting on pool loss", async () => {
  const dir = join(T, "regional-workers");
  mkdirSync(join(dir, "repo"), { recursive: true });
  const options = { dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"),
    loopbackOnly: true, queue: true, tenancy: true, token: "own" };
  const a = createApp(options), replica = createApp(options);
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
    ten.createTeam(a.db, { orgId: org, id: "orders" });
    ten.addTeamRepos(a.db, { orgId: org, teamId: "orders", repos: ["acme/orders"] });
    ten.createUser(a.db, { id: "regional-admin" });
    ten.setMembership(a.db, { orgId: org, userId: "regional-admin", role: "admin" });
    const admin = ten.createToken(a.db, { orgId: org, name: "regional-admin", userId: "regional-admin" }).token;
    const pool = async (hub = a) => (await call(hub, "GET", "/v1/teams/pools", { tok: admin })).body.teams[0].regional_capacity[0];
    const diagnostic = async (hub = a) => (await call(hub, "GET", "/v1/queue/items/" + item.id, { tok: "own" })).body.view.worker_wait;
    const identityPath = "/v1/queue/worker-identity";
    const pins = { token_id: east.id, org, region: "east" };
    const identity = (tok: string, suffix = "") => call(a, "GET", identityPath + suffix, { tok });
    const lastUsed = () => db.query("select last_used_at from api_tokens where id=?").get(east.id);
    const previouslyUsed = lastUsed();
    eq((await identity(east.token)).body, pins, "the identity answer contains only the token ID, org and enrolled region");
    eq(lastUsed(), previouslyUsed, "the identity probe leaves token use metadata unchanged");
    eq((await identity(west.token)).body, { token_id: west.id, org, region: "west" }, "scope is derived from this exact token");
    eq((await identity("own")).status, 403, "owner credential cannot masquerade as a worker");
    ok((await identity(admin)).status >= 400, "an org administrator cannot read worker identity");
    eq((await identity(east.token, "?region=west")).status, 400, "a caller cannot select identity fields");
    const pinnedLease = (tok: string, worker_identity: unknown) => call(a, "POST", "/v1/queue/lease-pinned", {
      tok, body: { owner: "bootstrap-fixture", worker_identity },
    });
    eq((await pinnedLease(east.token, { ...pins, region: "west" })).status, 409, "mismatched placement creates no lease");
    eq((await pinnedLease(peer.token, pins)).status, 409, "another token in the exact same org and region creates no lease");
    eq((await pinnedLease(east.token, { ...pins, org: "somewhere" })).status, 409, "another org creates no lease");
    eq((await pinnedLease(east.token, { ...pins, token_id: undefined })).status, 400, "an incomplete pin creates no lease");
    let calls = 0, output = "";
    const checkIdentity = (args: string[]) => queueCmd.runQueue(args, {
      out: s => { output += s; }, err: () => undefined,
      control: { env: { LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_CONTROL_TOKEN: east.token },
        fetchImpl: (async (url: string, init: RequestInit) => {
          calls++;
          eq([new URL(url).pathname, init.method, init.redirect], [identityPath,"GET","error"], "CLI identity uses one isolated read");
          const result = await identity(east.token);
          return new Response(JSON.stringify(result.body), { status: result.status });
        }) as typeof fetch },
    });
    eq(await checkIdentity(["work-pinned", "--help"]), 0, "help works without an identity request");
    ok(output.includes("--expect-token-id") && output.includes("--expect-org") && output.includes("--expect-region"), "help shows the complete pin set");
    output = "";
    eq(await checkIdentity(["work-pinned", "--expect-org", org]), 2, "partial pins refuse before the first HTTP request");
    eq(await checkIdentity(["worker-identity", "--expect-token-id", east.id, "--expect-org", org, "--expect-region", "east", "--json"]), 0, "CLI confirms all expected fields");
    eq([JSON.parse(output), calls], [pins,1], "CLI emits no credential or unrelated data");
    eq(await checkIdentity(["worker-identity", "--expect-region", "west"]), 1, "CLI fails a region mismatch");
    const pinnedCalls: string[] = [];
    try {
      const rc = await queueCmd.runQueue(["work-pinned", "--expect-token-id", east.id, "--expect-org", org, "--expect-region", "east", "--any-repo", "--once"], {
        lokiDir: join(T, "pinned-worker-bootstrap"), out: () => undefined, err: () => undefined,
        runner: async () => { throw new Error("an enrollment changed before leasing"); },
        governor: async () => ({ ok: true, hold: false, reason: "fixture" }),
        control: { cwd: T, env: { LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_CONTROL_TOKEN: east.token },
          fetchImpl: (async (url: string, init: RequestInit) => {
            const u = new URL(url), method = init.method ?? "GET";
            pinnedCalls.push(u.pathname);
            if (u.pathname === "/v1/queue/lease-pinned")
              eq((await settings([{ ...regions[0], workers: [peer.id] }, regions[1]])).status, 200, "move the enrollment after bootstrap");
            const r = await call(a, method, u.pathname + u.search, { tok: east.token,
              ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
            return new Response(JSON.stringify(r.body), { status: r.status });
          }) as typeof fetch },
      });
      eq([rc, pinnedCalls[0], pinnedCalls.filter(path => path.startsWith("/v1/queue/lease"))],
        [1, identityPath, ["/v1/queue/lease-pinned"]], "the lease checks the current pins and never falls back to the old route");
    } finally { await settings(regions); }
    eq(await pool(), { region: "east", repos: 1, authorized: 2, recently_polling: 0, free_slots: null }, "enrollment alone is not recent polling");
    eq(await diagnostic(), "The Hub store has no recent poll from an authorized worker in east under the current settings. Available capacity is unknown.", "freshness is explicit");
    const proofReady = (repo = "acme/orders") => Q.runnerTakesProof(db, org, repo);
    const proofPoll = async (tok: string, repo?: string) => {
      const poll = await call(a, "POST", "/v1/queue/lease", { tok, body: { owner: "observer", kinds: ["proof"], repo } });
      eq([poll.status, poll.body.item], [200, null], "a proof poll cannot take the queued start");
    };
    await proofPoll(west.token);
    eq([proofReady("acme/store"), proofReady(), proofReady(many[0])], [true, false, false], "an any-repo worker only covers its enrolled region");
    await proofPoll("own");
    eq([proofReady(many[0]), proofReady()], [true, false], "an unplaced proof runner cannot stand in for an enrolled worker");
    const separate = mk({ queue: true, tenancy: true, token: "own" });
    try {
      ten.createOrg(separate.db, { id: org });
      ten.addProjectRepos(separate.db, { orgId: org, repos: [many[0]] });
      eq(Q.runnerTakesProof(separate.db.$client, org, many[0]), false, "an isolated Hub cannot borrow a poll for the same tenant and repository");
    } finally { separate.close(); }
    await proofPoll(peer.token, "acme/store");
    eq(proofReady(), false, "a selector outside the worker's own region proves nothing for orders");
    const mismatched = await call(a, "POST", "/v1/queue/lease", { tok: peer.token, body: { owner: "peer", repo: "acme/store" } });
    eq(mismatched.body.item, null, "wrong repository selector");
    eq(await diagnostic(), "Recent workers in east did not request this repository and work type with the required capabilities.", "active worker does not match");
    eq(await diagnostic(replica), await diagnostic(), "the other server distinguishes a mismatched repository from a missing poll");
    const stats = async (tok: string) => (await call(a, "GET", "/v1/queue/stats", { tok })).body.workers_wanted;
    const lease = async (tok: string) => (await call(a, "POST", "/v1/queue/lease", { tok, body: { owner: "east", region: "east" } })).body;
    eq([await stats(east.token), await stats(west.token), await stats("own")], [1, 0, 0], "regional autoscaling");
    eq((await settings([{ ...regions[0], region: "north" }, regions[1]])).status, 409, "existing work prevents reassignment");
    eq((await settings([regions[1]])).status, 409, "queued work prevents policy deletion");
    eq((await lease(west.token)).item, null, "worker cannot choose a different region");
    eq((await lease("own")).item, null, "owner cannot bypass placement");
    const first = (await pinnedLease(east.token, pins)).body;
    eq(first.item.id, item.id, "approved worker");
    eq(proofReady(), false, "a start lease alone cannot offer an app check");
    await proofPoll(east.token);
    eq(proofReady(), true, "the current worker asked for proof work");
    const { createHash } = await import("node:crypto");
    const slot = (id: string) => createHash("sha256").update(JSON.stringify(["loki.regional-poll/1", org, id])).digest("hex");
    const observed = (id: string) => db.query("select start_receipt from queue_operation_keys where digest=?").get(slot(id))?.start_receipt;
    const latest = observed(east.id);
    ok(typeof latest === "string" && ![east.id, east.token, org, "acme/orders", "bootstrap-fixture"].some(name => latest.includes(name)),
      "a shared poll carries no raw identity, credential, repository or worker name");
    const replicaReady = () => Q.runnerTakesProof(replica.db.$client, org, "acme/orders");
    eq([await pool(replica), replicaReady(), observed(east.id)], [await pool(), true, latest], "the other server reads the same poll without refreshing it");
    try {
      db.query("update queue_operation_keys set start_receipt=? where digest=?").run(observed(west.id), slot(east.id));
      eq([replicaReady(), proofReady(), (await pool()).recently_polling], [false, false, 0], "a different credential's observation cannot be substituted");
      db.query("update queue_operation_keys set start_receipt='{' where digest=?").run(slot(east.id));
      eq([replicaReady(), proofReady()], [false, false], "a malformed shared record cannot fall back to local memory");
    } finally { db.query("update queue_operation_keys set start_receipt=? where digest=?").run(latest, slot(east.id)); }
    db.query("update queue_operation_keys set start_receipt=null where digest=?").run(slot(east.id));
    eq([replicaReady(), proofReady()], [false, false], "an empty observation is unknown on both servers");
    await proofPoll(east.token);
    eq([replicaReady(), proofReady()], [true, true], "a fresh authenticated poll replaces the empty observation");
    eq(Q.runnerTakesProof(db, org, "acme/orders", new Date(Date.now() + 181_000)), false, "regional proof readiness expires with the poll");
    eq((await pool()).recently_polling, 1, "count only the current worker polling for the team's repositories");
    eq(Q.regionalCapacity(db, org, ["acme/orders"], new Date(Date.now() + 181_000))?.[0]?.recently_polling, 0, "expired poll does not count as regional capacity");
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
    eq([observed(east.id), replicaReady()], [undefined, false], "enrollment changes discard prior shared observations");
    eq([(await identity(east.token)).status, (await pinnedLease(east.token, pins)).status], [409,409], "bootstrap and work both refuse after enrollment is removed");
    eq((await heartbeat(east.token)).status, 409, "revoked enrollment");
    db.query("update queue_items set lease_expires_at = ? where id = ?").run("2020-01-01", item.id);
    eq((await lease(west.token)).item, null, "no cross-region failover");
    db.query("update queue_items set request = ? where id = ?").run("{}", item.id);
    eq((await lease("own")).item, null, "no unpinned lease for owner");
    eq((await lease(peer.token)).item, null, "no unpinned lease for previously enrolled worker");
    db.query("update queue_items set request = ? where id = ?").run(JSON.stringify(item.request), item.id);
    eq([await stats(west.token), await stats(east.token)], [0, 0], "no eligible worker");
    eq(db.query("select state from queue_items where id = ?").get(item.id), { state: "queued" }, "waiting");
    eq(await diagnostic(), "No workers are currently authorized in east.", "removed enrollment takes effect");
    eq((await settings(regions)).status, 200, "restore approved pool");
    eq([(await pool()).recently_polling, proofReady()], [0, false], "restoring the same placement cannot revive old polls");
    db.query("insert into queue_operation_keys(digest,start_receipt) values (?,?)").run(slot(east.id), latest);
    eq([replicaReady(), (await pool(replica)).recently_polling], [false, 0], "restoring old bytes cannot revive a prior enrollment");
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
    await proofPoll(east.token);
    eq(proofReady(), true, "fresh polling after reenrollment restores readiness");
    const retained = observed(east.id);
    const undo_worker_revocation = queueProbe(db);
    try {
      ten.revokeToken(a.db, { orgId: org, ref: east.id });
      eq([observed(east.id), proofReady()], [undefined, false], "the scoped poll is removed in the revocation transaction");
    } finally { undo_worker_revocation(); }
    eq([observed(east.id), proofReady()], [retained, true], "an interrupted revocation leaves the original token and poll together");
    ten.revokeToken(a.db, { orgId: org, ref: east.id });
    eq(observed(east.id), undefined, "committed revocation discards just this credential's observation");
    db.query("insert into queue_operation_keys(digest,start_receipt) values (?,?)").run(slot(east.id), retained);
    eq([(await pool()).recently_polling, proofReady()], [0, false], "revocation removes the credential from both views immediately");
    eq([replicaReady(), (await pool(replica)).recently_polling], [false, 0], "a second server also reopens authorization");
    ten.revokeToken(a.db, { orgId: org, ref: east.id });
    eq(observed(east.id), undefined, "an idempotent revoke can discard restored stale bytes");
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
  } finally { replica.close(); a.close(); }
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

await leg("a queued issue batch reopens exact items without enqueuing a changed selection", async () => {
  const a = mk({ queue: true }), db = a.db.$client;
  const request_id = "ce5db205-878f-4a80-a797-cce1752b101a", path = `/v1/start-receipts/${request_id}`;
  const body = { repo: "acme/api", numbers: [24, 25], request_id };
  try {
    const sent = await call(a, "POST", "/v1/repos/start-issues", { body });
    const retained = await call(a, "GET", `${path}?issues=acme%2Fapi`);
    eq([sent.status, sent.body.client_request_id, retained.status, retained.body.mode, retained.body.state], [200, request_id, 200, "queued", "accepted"], "durable queue acceptance");
    const issueIds = (response: any) => response.map((i: any) => [i.number, i.status, i.item_id]);
    eq(issueIds(retained.body.issue_batch.issues), issueIds(sent.body.issues), "each original issue reopens its exact queue item");
    const changed = await call(a, "POST", "/v1/repos/start-issues", { body: { ...body, numbers: [26] } });
    const foreign = await call(a, "POST", "/v1/repos/start-issues", { body: { ...body, repo: "acme/other" } });
    eq([changed.status, changed.body.code, foreign.status, (await call(a, "GET", `${path}?issues=acme%2Fother`)).status],
      [409, "start_request_reserved", 409, 404], "changed issues and destinations cannot reuse the request");
    eq(db.query("select ref from queue_items where kind='start' order by rowid").values(), [["acme/api#24"], ["acme/api#25"]], "one enqueue per original issue");
  } finally { a.close(); }
});

await leg("FS1 free_slots and worker_wait follow polls and live leases: one idle worker is 1, a holder 0, busy plus silent is unknown, an expired lease is not busy", async () => {
  const a = mk({ queue: true, tenancy: true, token: "own" });
  try {
    const org = "slots", db = a.db.$client, repos = ["slots/orders", "slots/store"];
    ten.createOrg(a.db, { id: org }); ten.addProjectRepos(a.db, { orgId: org, repos });
    const one = ten.createToken(a.db, { orgId: org, name: "one", role: "worker" }), two = ten.createToken(a.db, { orgId: org, name: "two", role: "worker" });
    const enrol = async (...ids: string[]) => eq((await call(a, "POST", "/v1/queue/settings", { tok: "own", body: { org, regions: [{ region: "east", workers: ids, repos }] } })).status, 200, "enrol");
    const poll = async (tok: string, body: object = {}) => (await call(a, "POST", "/v1/queue/lease", { tok, body: { owner: "w", ...body } })).body;
    const report = async (tok: string) => eq(await poll(tok, { kinds: ["start", "idle"] }), { item: null, reason: "idle" }, "idle report");
    const free = () => Q.regionalCapacity(db, org, repos, new Date())?.[0]?.free_slots;
    await enrol(one.id);
    eq(free(), null, "no poll and no lease is unknown");
    await report(one.token);
    eq(free(), 1, "one idle reporting worker");
    add(db, "slots/orders#1"); add(db, "slots/store#1");
    const held = (await poll(one.token)).item as { id: string };
    ok(held, "one leases");
    eq(free(), 0, "the same worker holding a lease");
    await enrol(one.id, two.id);
    eq(free(), null, "one busy plus one silent is unknown");
    ok((await poll(two.token)).item, "two leases");
    const waiting = add(db, "slots/orders#2").body.item;
    eq((await call(a, "GET", "/v1/queue/items/" + waiting.id, { tok: "own" })).body.view.worker_wait,
      "Every authorized worker in east is working on something else. Free workers take waiting work in priority order, oldest first.", "every worker holds a lease");
    eq(free(), 0, "both busy");
    await report(one.token);
    db.query("update queue_items set lease_expires_at = ? where id = ?").run("2020-01-01T00:00:00.000Z", held.id);
    eq(free(), 1, "an expired lease does not count as busy");
  } finally { a.close(); }
});

await leg("FS2 an idle report leases, sweeps and ticks nothing; a Hub that does not know the word answers 400, leases nothing, and the worker keeps its kinds", async () => {
  const a = mk({ queue: true, tenancy: true, token: "own" });
  try {
    const db = a.db.$client;
    ten.createOrg(a.db, { id: "quiet" }); ten.addProjectRepos(a.db, { orgId: "quiet", repos: ["quiet/api", "quiet/lib", "quiet/web"] });
    const w = ten.createToken(a.db, { orgId: "quiet", name: "pool", role: "worker" });
    const lease = (body: object) => call(a, "POST", "/v1/queue/lease", { tok: w.token, body: { owner: "w", ...body } });
    add(db, "quiet/lib#1");
    const stale = (await lease({ repo: "quiet/lib" })).body.item as { id: string };
    db.query("update queue_items set lease_expires_at = ? where id = ?").run("2020-01-01T00:00:00.000Z", stale.id);
    const camp1 = camp(db, "idle-report", ["quiet/web#1", "quiet/web#2"], { concurrency: 1 });
    eq(K.transition(db, camp1, "start").status, 200, "campaign started");
    eq(ci(db as unknown as DB, camp1).map((r) => r.state), ["queued", "pending"], "one campaign item queued, one waiting for a tick");
    db.query("update queue_items set state = 'done', finished_at = ? where id = ?").run(new Date().toISOString(), ci(db as unknown as DB, camp1)[0]!.queue_item_id);
    const arrived = add(db, "quiet/api#1").body.item as { id: string };
    const state = () => (db.query("select state from queue_items where id = ?").get(arrived.id) as { state: string }).state;
    const snap = () => [db.query("select ref, state from queue_items order by ref").all(), ci(db as unknown as DB, camp1).map((r) => [r.seq, r.state])];
    const before = snap();
    eq((await lease({ kinds: ["start", "idle"] })).body, { item: null, reason: "idle" }, "idle report");
    eq(snap(), before, "nothing leased, swept or ticked");
    // The worker loop. The first list is answered empty, as if read before api#1 arrived (a role worker token is itself refused the list).
    // The idle call reaches the Hub with its word made unknown, which is what an older Hub sees.
    const d = checkout("idle-report", "https://github.com/quiet/api.git"), stop = new AbortController(), errs: string[] = [];
    const sent: { kinds: string[]; status: number; state: string }[] = [];
    let lists = 0;
    const fetchImpl = (async (u: string, init: RequestInit) => {
      const path = new URL(u).pathname;
      if (path === "/v1/queue/items" && !lists++) return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
      const body = path === "/v1/queue/lease" ? JSON.parse(String(init.body)) as { kinds: string[] } : null;
      const res = await a.app.fetch(new Request(u, { ...init, ...(body ? { body: JSON.stringify({ ...body, kinds: body.kinds.map((k) => k === "idle" ? "word-of-a-newer-worker" : k) }) } : {}),
        headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP);
      if (body) sent.push({ kinds: body.kinds, status: res.status, state: state() });
      return res;
    }) as unknown as typeof fetch;
    const give = setTimeout(() => stop.abort(), 5000);
    await queueCmd.runQueue(["work", "--no-pr"], { lokiDir: join(d, ".loki"), governor: stubGovernor, out: () => {}, err: (s: string) => errs.push(s),
      runner: async () => { stop.abort(); return { rc: 0, output: "" }; },
      control: { env: { PATH: process.env.PATH, HOME: T, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_CONTROL_TOKEN: w.token }, fetchImpl, cwd: d, stop: stop.signal,
        sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 20))) } });
    clearTimeout(give);
    ok(sent.length >= 2, `two lease calls: ${JSON.stringify(sent)} ${errs.join("")}`);
    eq([sent[0]!.kinds.includes("idle"), sent[0]!.status, sent[0]!.state], [true, 400, "queued"], "the idle call is refused and leases nothing");
    eq([sent[1]!.status, sent[1]!.kinds], [200, sent[0]!.kinds.filter((k) => k !== "idle")], "the next poll asks for every kind it asked for before");
    ok(!errs.join("").includes("lease failed"), errs.join(""));
  } finally { a.close(); }
});

for (const l of out) console.log(l);
// a leg that failed early may leave a timer or a worker loop behind; the legs are printed, so end here, non-zero when any leg failed (review S8)
if (part) console.log(`QUEUE_DONE ${known} ${selected}`);
else if (process.env.LOKI_TEST_PG) console.log("PG_FIXTURE_COMPLETE");
process.exit(failedLeg || out.some((l) => l.startsWith("FAIL ")) ? 1 : 0);
