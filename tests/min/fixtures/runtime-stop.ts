import "./home-guard.ts";
// Fixture for the stop lane of 13.4.0 "One stop for every runner": the stops table, stopNow, the three routes under /v1/stop, and the lease clause.
// Prints "ok <leg>" or "bad <leg>: <why>"; exit 1 on any bad. Written for the MERGED tree: it needs the stops table (store lane, migration 0031), the
// lease clause (hub lane), the scopes (hub lane) and box/sweep.ts (box lane), none of which exist in the stop lane's own worktree.
// New file: each lane of the train owns one runtime-<lane>.ts. In-process on a throwaway HOME and a SQLite file under it: no network, no Docker, no model.
// Usage: bun tests/min/fixtures/runtime-stop.ts <repo root>
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const ROOT = process.argv[2] ?? process.cwd();
const T = mkdtempSync(join(realpathSync(tmpdir()), "loki-runtime-stop."));
process.env["HOME"] = T;
process.env["LOKI_WORKSPACE_FILE"] = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { setStopDriver } = await import(join(CP, "server/routes/stop.ts"));
const { mintAgentToken } = await import(join(ROOT, "loki-ts/src/util/agent_identity.ts"));

let bad = 0;
const say = (good: boolean, leg: string, why = ""): void => { if (!good) bad++; process.stdout.write(`${good ? "ok" : "bad"} ${leg}${good ? "" : `: ${why}`}\n`); };
const OWNER = "owner-token-for-runtime-stop-fixture", SHA = createHash("sha256").update(OWNER).digest("hex");
const { app, db, close } = createApp({ dbPath: join(T, "hub.db"), token: OWNER, owner: "owner", repoDir: T, tenancy: true, queue: true, loopbackOnly: false });
const sqlite = db.$client;
ten.createOrg(db, { id: "acme" });
ten.createOrg(db, { id: "beta" });
// Each organisation holds its own repository: the queue hands an item only to the organisation its repository belongs to.
ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/api"] });
ten.addProjectRepos(db, { orgId: "beta", repos: ["beta/api"] });
const svcAcme = ten.createToken(db, { orgId: "acme", name: "svc", role: "admin" }).token;
const svcBeta = ten.createToken(db, { orgId: "beta", name: "svc", role: "admin" }).token;

interface Call { call: string; kind?: string; labels?: Record<string, string>; box?: string; stopsAtCall: number }
const calls: Call[] = [];
const fleet = [
  { id: "g1", kind: "box", labels: { "loki.role": "gate", "loki.org": "acme", "loki.run": "r1" } },
  { id: "b1", kind: "box", labels: { "loki.role": "box", "loki.org": "acme", "loki.run": "r1" } },
  { id: "b2", kind: "box", labels: { "loki.role": "box", "loki.org": "beta", "loki.run": "r2" } },
];
const stopsNow = (): number => (sqlite.query("select count(*) n from stops").get() as { n: number }).n;
const fake = {
  async list(kind: "box" | "disk", labels: Record<string, string>) {
    calls.push({ call: "list", kind, labels, stopsAtCall: stopsNow() });
    const want = Object.entries(labels).map(([k, v]) => [k.startsWith("loki.") ? k : `loki.${k}`, v] as const);
    return fleet.filter((b) => b.kind === kind && want.every(([k, v]) => b.labels[k as keyof typeof b.labels] === v)).map((b) => ({ ...b, key: null, state: "running", end_time: null, isolation: null }));
  },
  async stop(box: string) { calls.push({ call: "stop", box, stopsAtCall: stopsNow() }); },
  async delete(box: string) { calls.push({ call: "delete", box, stopsAtCall: stopsNow() }); },
};
let driver: typeof fake | null = fake;
setStopDriver(() => driver as never);

const req = (path: string, init: { method?: string; bearer?: string; body?: unknown } = {}): Promise<Response> =>
  Promise.resolve(app.request(path, { method: init.method ?? "GET", headers: { authorization: `Bearer ${init.bearer ?? OWNER}`, "content-type": "application/json", host: "localhost" }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
let n = 0;
const item = (org: string, state = "queued"): string => {
  const id = `qi_${++n}`, at = new Date(Date.UTC(2026, 11, 21, 10, 0, n)).toISOString();
  sqlite.query("insert into queue_items (id, kind, repo, ref, request, state, priority, attempts, max_attempts, created_at, updated_at, org_id) values (?, 'start', ?, ?, '{}', ?, 0, 0, 3, ?, ?, ?)").run(id, `${org}/api`, `${org}/api#${n}`, state, at, at, org);
  return id;
};
const stateOf = (id: string): string => (sqlite.query("select state s from queue_items where id = ?").get(id) as { s: string }).s;
const lease = async (bearer = OWNER) => (await (await req("/v1/queue/lease", { method: "POST", bearer, body: { owner: "w1" } })).json()) as { item: { id: string; org_id?: string } | null; reason?: string };

try {
  // a stop of one organisation: acme's item is cancelled, beta's is still leasable, a later acme item is not handed out
  const a1 = item("acme"), b1 = item("beta");
  const org = await req("/v1/stop", { method: "POST", body: { scope: "org", target: "acme", reason: "drill" } });
  const orgBody = await org.json() as { stop: { id: string; reached: { items: number; boxes: number; gates: number } } };
  say(org.status === 200, "a stop of one organisation answers 200", `status ${org.status}`);
  say(stateOf(a1) === "cancelled", "the organisation's queued item is cancelled", stateOf(a1));
  say(stateOf(b1) === "queued", "another organisation's item is left alone", stateOf(b1));
  say(orgBody.stop.reached.gates === 1 && orgBody.stop.reached.boxes === 1, "it reached acme's gate and box only", JSON.stringify(orgBody.stop.reached));
  const a2 = item("acme");
  sqlite.query("update queue_items set created_at = '2000-01-01T00:00:00.000Z' where id = ?").run(a2); // older than beta's: only the lease clause keeps it back
  const got = await lease();
  say(got.item?.id === b1, "a later lease skips the stopped organisation and gives the other one's item", JSON.stringify(got));
  say(stateOf(a2) === "queued", "the stopped organisation's new item is not handed out", stateOf(a2));
  const l0 = await req(`/v1/stop/${orgBody.stop.id}/lift`, { method: "POST" });
  say(l0.status === 200, "the owner lifts the organisation stop", `status ${l0.status}`);
  sqlite.query("update queue_items set state = 'cancelled' where id in (?, ?, ?)").run(a2, b1, a1);

  // a stop of scope all: the row is written before any driver call, gates go before boxes, a leased item is cancelled, a later lease gets nothing
  calls.length = 0;
  const before = stopsNow();
  const leased = item("acme");
  const first = await lease();
  say(first.item?.id === leased, "a worker holds a leased item", JSON.stringify(first));
  const all = await req("/v1/stop", { method: "POST", body: { scope: "all", reason: "everything" } });
  const allBody = await all.json() as { stop: { id: string; by: string; at: string; reached: { gates: number; boxes: number; items: number; not_reached: string[]; still_alive: string[] } } };
  say(all.status === 200, "a stop of scope all answers 200", `status ${all.status}`);
  say(calls.length > 0 && calls.every((c) => c.stopsAtCall === before + 1), "the stops row exists before every driver call", JSON.stringify(calls.map((c) => c.stopsAtCall)));
  const firstStop = calls.findIndex((c) => c.call === "stop"), gateStop = calls.findIndex((c) => c.call === "stop" && c.box === "g1"), boxStop = calls.findIndex((c) => c.call === "stop" && c.box === "b1");
  say(firstStop >= 0 && gateStop >= 0 && boxStop >= 0 && gateStop < boxStop, "gates are stopped before boxes", `gate at ${gateStop}, box at ${boxStop}`);
  say(stateOf(leased) === "cancelled", "a leased item is cancelled", stateOf(leased));
  say(allBody.stop.reached.items >= 1 && allBody.stop.reached.gates === 1 && allBody.stop.reached.boxes === 2, "reached counts the items, gates and boxes", JSON.stringify(allBody.stop.reached));
  say(allBody.stop.reached.still_alive.some((s) => s.includes("GitHub App installation token")) && allBody.stop.reached.still_alive.some((s) => s.includes("static model key")), "still_alive names the two things that outlive a stop", JSON.stringify(allBody.stop.reached.still_alive));
  const waiting = item("acme");
  const none = await lease();
  say(none.item === null, "a later lease gets nothing while everything is stopped", JSON.stringify(none));
  say(stateOf(waiting) === "queued", "the queued item waits", stateOf(waiting));
  const audit = sqlite.query("select count(*) n from actions where kind = 'stop.now'").get() as { n: number };
  say(audit.n >= 1, "the stop is audited", String(audit.n));

  // GET shows who, when, reached and still_alive
  const shown = await (await req("/v1/stop")).json() as { stops: { id: string; by: string; at: string; lifted_at: string | null; reached: { still_alive: string[] } }[] };
  const mine = shown.stops.find((s) => s.id === allBody.stop.id);
  say(!!mine && mine.by === "owner" && typeof mine.at === "string" && mine.lifted_at === null && Array.isArray(mine.reached.still_alive), "GET /v1/stop shows who, when, reached and still_alive", JSON.stringify(mine));

  // who cannot lift: an agent credential and a service token; and who cannot stop all
  const agent = mintAgentToken(SHA, { v: 1, run: "r1", session: "it1", role: "builder", for: "ann", exp: Math.floor(Date.now() / 1000) + 600 });
  const byAgent = await req(`/v1/stop/${allBody.stop.id}/lift`, { method: "POST", bearer: agent });
  say(byAgent.status === 401, "a stop of everything ends an agent's credential, so it cannot lift", `status ${byAgent.status}`); // since 13.83.0 (agent_actor.ts agentRevoked); before, it was read and refused with 403
  const stopByAgent = await req("/v1/stop", { method: "POST", bearer: agent, body: { scope: "all" } });
  say(stopByAgent.status === 401, "nor stop while it is ended", `status ${stopByAgent.status}`);
  const bySvc = await req(`/v1/stop/${allBody.stop.id}/lift`, { method: "POST", bearer: svcAcme });
  const svcJson = await bySvc.json() as { code?: string };
  say(bySvc.status === 403 && svcJson.code === "person_only", "a service token cannot lift", `status ${bySvc.status} ${JSON.stringify(svcJson)}`);
  const svcAll = await req("/v1/stop", { method: "POST", bearer: svcAcme, body: { scope: "all" } });
  say(svcAll.status === 403, "a token of one organisation cannot stop everything", `status ${svcAll.status}`);
  const svcOther = await req("/v1/stop", { method: "POST", bearer: svcBeta, body: { scope: "org", target: "acme" } });
  say(svcOther.status === 403, "a token of one organisation cannot stop another", `status ${svcOther.status}`);
  const still = (sqlite.query("select lifted_at l from stops where id = ?").get(allBody.stop.id) as { l: string | null }).l;
  say(still === null, "the refused lifts left the stop in force", String(still));

  // the owner lifts; leasing works again; the lift is audited
  const lift = await req(`/v1/stop/${allBody.stop.id}/lift`, { method: "POST" });
  const liftBody = await lift.json() as { stop: { lifted_at: string | null; lifted_by: string | null } };
  say(lift.status === 200 && !!liftBody.stop.lifted_at && !!liftBody.stop.lifted_by, "the owner lifts and it records who and when", `status ${lift.status} ${JSON.stringify(liftBody)}`);
  const agentAfter = [await req(`/v1/stop/${allBody.stop.id}/lift`, { method: "POST", bearer: agent }), await req("/v1/stop", { method: "POST", bearer: agent, body: { scope: "all" } })].map((r) => r.status);
  say(agentAfter.join() === "403,403", "with no stop in force an agent's credential is read again and still may neither lift nor stop", agentAfter.join());
  const again = await lease();
  say(again.item?.id === waiting, "leasing works again after the lift", JSON.stringify(again));
  const lifts = sqlite.query("select count(*) n from actions where kind = 'stop.lift'").get() as { n: number };
  say(lifts.n >= 1, "the lift is audited", String(lifts.n));

  // a goal has no label of its own: its stop reaches only the boxes of the runs its open parts started, and its next part is not handed out
  sqlite.query("update queue_items set state = 'cancelled' where state in ('queued', 'leased')").run();
  const goalId = "a".repeat(16), part = item("beta"), addRun = (run: string, org: string, by: string | null): void => {
    const src = `src-${org}`, at = "2026-12-21T10:00:00.000Z";
    sqlite.query("insert or ignore into sources (id, first_seen, last_seen) values (?, ?, ?)").run(src, at, at);
    sqlite.query("insert into runs (source_id, run_id, org_id, started_by, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values (?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0)").run(src, run, org, by);
  };
  sqlite.query("update queue_items set ref = ? where id = ?").run(`part:${goalId}:p1:a1`, part);
  addRun("r2", "beta", `queue:${part}`);
  calls.length = 0;
  const goal = await (await req("/v1/stop", { method: "POST", body: { scope: "goal", target: goalId } })).json() as { stop: { id: string; reached: { boxes: number; items: number } } };
  const hit = calls.filter((c) => c.call === "stop").map((c) => c.box);
  say(goal.stop.reached.items === 1 && hit.length === 1 && hit[0] === "b2", "a goal's stop reaches its own run's box and no other", JSON.stringify({ hit, reached: goal.stop.reached }));
  const nextPart = item("beta");
  sqlite.query("update queue_items set ref = ? where id = ?").run(`part:${goalId}:p2:a1`, nextPart);
  const held = await lease();
  say(held.item === null, "the stopped goal's next part is not handed out", JSON.stringify(held));
  await req(`/v1/stop/${goal.stop.id}/lift`, { method: "POST" });

  // two organisations with one run id: a caller held to one of them cancels only its own item and reaches no box
  addRun("r1", "acme", null);
  const theirs = item("acme"), ours = item("beta");
  sqlite.query("update queue_items set ref = 'run:r1' where id in (?, ?)").run(theirs, ours);
  addRun("r1", "beta", null);
  calls.length = 0;
  const shared = await (await req("/v1/stop", { method: "POST", bearer: svcBeta, body: { scope: "run", target: "r1" } })).json() as { stop: { id: string; reached: { not_reached: string[] } } };
  say(stateOf(theirs) === "queued" && stateOf(ours) === "cancelled" && !calls.some((c) => c.call === "stop"), "a run id two organisations share cancels only the caller's item and stops no box", JSON.stringify({ theirs: stateOf(theirs), ours: stateOf(ours), shared }));
  const { stoppedFor } = await import(join(CP, "server/stopper.ts"));
  say(!stoppedFor(sqlite, { run: "r1", org: "acme" }) && stoppedFor(sqlite, { run: "r1", org: "beta" })?.id === shared.stop.id, "a run stop follows only the matching organisation");
  const ambiguous = await req("/v1/stop", { method: "POST", body: { scope: "run", target: "r1" } });
  say(ambiguous.status === 409 && stateOf(theirs) === "queued", "an ambiguous run ID needs a specific organisation");
  const retry = { scope: "run", target: "r1", retry_id: shared.stop.id };
  const retryOther = await req("/v1/stop", { method: "POST", bearer: svcAcme, body: retry });
  const retryOwner = await req("/v1/stop", { method: "POST", body: retry });
  say(retryOther.status === 409 && retryOwner.status === 200 && stateOf(theirs) === "queued" && !calls.some(c => c.call === "stop"),
    "even the owner's retry keeps the original organisation", JSON.stringify([retryOther.status, retryOwner.status, stateOf(theirs)]));
  await req(`/v1/stop/${shared.stop.id}/lift`, { method: "POST" });

  const { openDb } = await import(join(CP, "db/migrate.ts"));
  const second = openDb(join(T, "hub.db")).sqlite;
  const moved = item("beta"), stays = item("beta");
  try {
    let changed = false;
    calls.length = 0;
    driver = { ...fake, list: async (kind, labels) => {
      if (!changed) {
        changed = true;
        second.query("update runs set org_id = 'acme' where run_id = 'r2'").run();
        second.query("update queue_items set org_id = 'acme' where id = ?").run(moved);
      }
      return fake.list(kind, labels);
    } };
    const press = await req("/v1/stop", { method: "POST", body: { scope: "org", target: "beta" } });
    const result = await press.json() as { stop: { id: string; reached: { not_reached: string[] } } };
    say(!calls.some(c => c.box === "b2") && result.stop.reached.not_reached.length > 0, "a box with a stale organisation label is left alone and reported");
    say(changed && press.status === 200 && stateOf(moved) === "queued" && stateOf(stays) === "cancelled",
      "a queue transfer during gate shutdown removes the job from the old organisation's stop", JSON.stringify([press.status, stateOf(moved), stateOf(stays)]));
    await req(`/v1/stop/${result.stop.id}/lift`, { method: "POST" });
  } finally { driver = fake; second.close(); }
  sqlite.query("update queue_items set state = 'cancelled' where state in ('queued', 'leased')").run();

  // with no driver, not_reached names the boxes, and the row and the cancelled items still stand
  driver = null;
  const queued = item("beta");
  const nodrv = await req("/v1/stop", { method: "POST", body: { scope: "org", target: "beta" } });
  const nb = await nodrv.json() as { stop: { reached: { not_reached: string[]; items: number } } };
  say(nodrv.status === 200 && nb.stop.reached.not_reached.some((s) => s.startsWith("boxes:")), "with no driver not_reached names the boxes", JSON.stringify(nb));
  say(stateOf(queued) === "cancelled" && nb.stop.reached.items >= 1, "with no driver the items are still cancelled", stateOf(queued));

  // a token that only has fleet:stop: it stops inside its organisation, once per target, and does nothing else
  const only = ten.createToken(db, { orgId: "acme", name: "monitor", role: "operator", scopes: ["fleet:stop"] }).token;
  const onlyFirst = await req("/v1/stop", { method: "POST", bearer: only, body: { scope: "org" } });
  const fb = await onlyFirst.json() as { stop: { id: string } };
  say(onlyFirst.status === 200, "a stop-only token stops its organisation", `status ${onlyFirst.status}`);
  const list = await req("/v1/stop", { bearer: only }), lifted = await req(`/v1/stop/${fb.stop.id}/lift`, { method: "POST", bearer: only });
  say(list.status === 403 && lifted.status === 403, "a stop-only token neither lists nor lifts", `list ${list.status}, lift ${lifted.status}`);
  const every = await req("/v1/stop", { method: "POST", bearer: only, body: { scope: "all" } }), other = await req("/v1/stop", { method: "POST", bearer: only, body: { scope: "org", target: "beta" } });
  say(every.status === 403 && other.status === 403, "a stop-only token stops nothing outside its organisation", `all ${every.status}, other ${other.status}`);
  const rows = stopsNow();
  const repeat = await (await req("/v1/stop", { method: "POST", bearer: only, body: { scope: "org" } })).json() as { already?: boolean; stop: { id: string } };
  say(repeat.already === true && repeat.stop.id === fb.stop.id && stopsNow() === rows, "the same stop posted twice gives one row", JSON.stringify(repeat));
  // a Hub that ended after the row and before the rest: the second press reaches what is left. Plant: answering the open stop without reaching anything.
  const left = item("acme");
  await req("/v1/stop", { method: "POST", bearer: only, body: { scope: "org" } });
  say(stateOf(left) === "cancelled" && stopsNow() === rows, "a second press ends what the first did not reach, in the same row", stateOf(left));
  const gid = "b".repeat(16);
  const gs = await (await req("/v1/stop", { method: "POST", body: { scope: "goal", target: gid } })).json() as { stop: { id: string } };
  const src0 = "src-goal", when = "2026-12-21T10:00:00.000Z";
  sqlite.query("insert or ignore into sources (id, first_seen, last_seen) values (?, ?, ?)").run(src0, when, when);
  sqlite.query("insert into runs (source_id, run_id, org_id, goal_id, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values (?, 'rg', 'beta', ?, 0, 0, 0, 0, 0, 0, 0)").run(src0, gid);
  const found = stoppedFor(sqlite, { goal: gid })?.id === gs.stop.id && stoppedFor(sqlite, { run: "rg" })?.id === gs.stop.id; // a run of the goal is covered too
  await req(`/v1/stop/${gs.stop.id}/lift`, { method: "POST" });
  say(found && stoppedFor(sqlite, { goal: gid }) === null, "stoppedFor finds a goal stop until it is lifted");
} finally {
  setStopDriver(null);
  close();
  rmSync(T, { recursive: true, force: true });
}
if (process.env.LOKI_TEST_PG) console.log("PG_FIXTURE_COMPLETE");
process.exit(bad ? 1 : 0);
