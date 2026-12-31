import "./home-guard.ts";
// Driver for the Hub's follower (packages/control-plane/src/server/follow.ts, 13.22.0), run by tests/min/outcome-metrics.sh with a HOME of its own.
// No network: gh is a stub, the clock is passed in. Prints "ok <row>" or "bad <row>: why". Usage: bun learning-follow.ts <repo root> <workdir>
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
delete process.env["LOKI_OUTCOMES"];
process.env["LOKI_RECORD_LOOKUP"] = "0";
process.env["LOKI_CONTROL_ALLOW_TMP"] = "1"; // the repositories here are made in a temporary folder

// the switch is stood in for: a repository is on when this set names its folder
const on = new Set<string>();
(globalThis as unknown as { __on: Set<string> }).__on = on;
// takeBackOnBad is replaced by a stub that writes down what reached it (F6)
const took: string[] = [];
(globalThis as unknown as { __took: string[] }).__took = took;
Bun.plugin({
  name: "take-back-stub",
  setup(b) {
    b.onLoad({ filter: /ship\/merge_policy\.ts$/ }, (a) => ({
      loader: "ts",
      contents: `${readFileSync(a.path, "utf8").replace("export async function takeBackOnBad(", "async function takeBackOnBadReal(").replace("export function deliverState(", "function deliverStateReal(")}
export function deliverState(dir: string) { return { on: (globalThis as any).__on.has(dir), by: null, targets: [], until: null, limit_usd: null, spent_usd: 0 }; }
export async function takeBackOnBad(_dir: string, o: { run_id: string; reverted: unknown }): Promise<string[]> { (globalThis as any).__took.push(o.run_id + (o.reverted ? " reverted" : "")); return []; }\n`,
    }));
  },
});

const cp = (p: string): string => join(ROOT, "packages/control-plane/src", p);
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const { followLocal, FOLLOW_EVERY_MS } = await import(cp("server/follow.ts"));
const { createApp } = await import(cp("server/app.ts"));
const schema = await import(cp("db/schema.ts"));
const rr = await import(src("util/repo_record.ts"));
const { refreshOutcomes } = await import(src("util/receipt_record.ts"));

let bad = 0;
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try {
    await f();
    console.log(`ok ${name}`);
  } catch (e) {
    bad++;
    console.log(`bad ${name}: ${(e as Error).message.slice(0, 600)}`);
  }
};
const eq = (a: unknown, b: unknown, what: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};

const checkout = (name: string): { dir: string; head: string } => {
  const dir = join(T, name);
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" }).stdout.trim();
  g("init", "-q", "-b", "main");
  g("remote", "add", "origin", `https://github.com/acme/${name}.git`);
  writeFileSync(join(dir, "a.js"), `${name}\n`);
  g("add", "a.js");
  g("commit", "-qm", "start");
  return { dir, head: g("rev-parse", "HEAD") };
};
const hub = (dirs: readonly string[]) => {
  const made = createApp({ dbPath: ":memory:", repoDir: join(T, "no-such-folder") });
  made.db.delete(schema.localRepos).run();
  dirs.forEach((dir, i) => made.db.insert(schema.localRepos).values({ sourceId: `000000000000000${i + 1}`, realpath: dir, name: `r${i + 1}`, discoveredAt: new Date().toISOString() }).run());
  return made;
};
const DAY = 86_400_000;
const NOW = Date.now();

await leg("F1 two local repositories are each read once, and not again inside 6 hours", async () => {
  const h = hub([checkout("one").dir, checkout("two").dir]);
  const read: string[] = [];
  const o = { refresh: async (dir: string) => (read.push(dir), { read: 0, changed: [] }), parts: async () => null };
  await followLocal(h.db, { ...o, now: NOW });
  eq(read.length, 2, "first pass");
  await followLocal(h.db, { ...o, now: NOW + FOLLOW_EVERY_MS - 1 });
  eq(read.length, 2, "inside 6 hours");
  await followLocal(h.db, { ...o, now: NOW + FOLLOW_EVERY_MS });
  eq(read.length, 4, "after 6 hours");
  h.close();
});
await leg("F8 a temporary folder, which the Hub does not list, is not read", async () => { // plant: read every row of local_repos
  const h = hub([checkout("temporary").dir]);
  const { LOKI_CONTROL_ALLOW_TMP: _, ...env } = process.env;
  let calls = 0;
  await followLocal(h.db, { env, refresh: async () => (calls++, { read: 0, changed: [] }), parts: async () => (calls++, null) });
  eq(calls, 0, "calls");
  h.close();
});
await leg("F2 LOKI_OUTCOMES=off reads nothing", async () => {
  const h = hub([checkout("off").dir]);
  let calls = 0;
  const r = await followLocal(h.db, { env: { ...process.env, LOKI_OUTCOMES: "off" }, refresh: async () => (calls++, { read: 0, changed: [] }), parts: async () => (calls++, null) });
  eq([calls, r], [0, { repos: 0, read: 0, changed: 0 }], "off");
  h.close();
});

// ---------- one repository with one pull request ----------
const made = checkout("followed");
const record = rr.repoRecord(made.dir).dir as string;
const url = "https://github.com/acme/followed/pull/1";
mkdirSync(join(record, "runs", "r01"), { recursive: true });
writeFileSync(join(record, "runs", "r01", "receipt.json"), JSON.stringify({ base_sha: made.head, head_sha: made.head }));
rr.appendRun(record, { ev: "start", run_id: "r01", host_id: "h", source_id: "0000000000000001", path: made.dir, kind: "user", issue: null, branch: "b", started_at: new Date(NOW - 30 * DAY).toISOString() });
rr.appendRun(record, { ev: "end", run_id: "r01", host_id: "h", ended_at: new Date(NOW - 30 * DAY).toISOString(), verdict: "VERIFIED", pr_url: url, pushed: true, worktree: "none", kept_reason: null, copy: "runs/r01" });
rr.appendOutcome(record, { v: 1, run_id: "r01", pr_url: url, read_at: new Date(NOW - 29 * DAY).toISOString(), verdict: "VERIFIED", state: "open", merged_at: null, delivered_head: made.head, final_head: made.head, edit: { kind: "as-delivered", commits: 0, base_merges: 0, files: 0, added: 0, deleted: 0, names: [] }, reverted: null, checks: null });

const merged_at = new Date(NOW - 20 * DAY).toISOString();
spawnSync("git", ["-C", made.dir, "update-ref", "refs/remotes/origin/main", made.head]); // with the author below, what a full reading needs: a settled one whose reviews or later fix were not read is read again (13.78.0)
let revert = false;
const gh = (args: string[]) => {
  const path = args[5]!;
  if (path.endsWith("/pulls/2")) return { ok: true, out: JSON.stringify({ s: "closed", d: false, m: new Date(NOW - 5 * DAY).toISOString(), c: made.head, h: made.head, b: "main", u: "ann" }) };
  if (path.endsWith("/pulls/1")) return { ok: true, out: JSON.stringify({ s: "closed", d: false, m: merged_at, c: made.head, h: made.head, b: "main", u: "ann" }) };
  if (path.includes("/commits?")) return { ok: true, out: JSON.stringify(revert ? [{ s: "f".repeat(40), m: `This reverts commit ${made.head}.` }] : []) };
  return { ok: true, out: "[]" };
};
const refresh = (dir: string, o: object) => refreshOutcomes(dir, { ...o, gh });
const h = hub([made.dir]);
h.db.insert(schema.runs).values({ sourceId: "0000000000000001", runId: "r01", originRepo: "acme/followed", prUrl: url, traceId: "a".repeat(32), startedAt: new Date(NOW - 30 * DAY).toISOString(), endedAt: new Date(NOW - 30 * DAY).toISOString(), verdict: "VERIFIED", partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 0, tampered: 0 }).run();
h.db.$client.query("insert into pr_state (pr_url, state, merged_at, checked_at) values (?, 'merged', ?, ?)").run(url, merged_at, new Date(NOW).toISOString());
const acts = () => h.db.$client.query("select target, detail from actions where kind = 'outcome.changed'").all() as { target: string; detail: string }[];
const card = () => (h.db.$client.query("select body from scorecards where repo = 'acme/followed'").get() as { body: string } | null)?.body ?? null;

// planted fault: record() is called for every row on every pass, changed or not: F3 goes red
await leg("F3 a pull request that went from open to merged writes exactly one outcome.changed row with the run's trace id, and a second pass writes none", async () => {
  await followLocal(h.db, { now: NOW, refresh });
  eq(acts().map((a) => [a.target, JSON.parse(a.detail).trace_id]), [["0000000000000001/r01", "a".repeat(32)]], "first pass");
  await followLocal(h.db, { now: NOW + FOLLOW_EVERY_MS, refresh });
  eq(acts().length, 1, "second pass");
});
await leg("F4 the rows are in scorecards and GET /v1/montrics counts them", async () => {
  eq(JSON.parse(card()!).rows.map((r: { pr_url: string }) => r.pr_url), [url], "stored rows");
  const res = await h.app.request("/v1/montrics");
  eq(res.status, 200, "montrics");
  const kept = ((await res.json()) as { six: { id: string; of: number | null }[] }).six.find((f) => f.id === "kept");
  eq(kept?.of, 1, "settled changes counted");
});
await leg("F5 a refresh that throws keeps the old rows", async () => {
  const before = card();
  await followLocal(h.db, { now: NOW + 2 * FOLLOW_EVERY_MS, refresh: async () => { throw new Error("gh is down"); } });
  eq(card(), before, "stored rows");
});
await leg("F6 a reverted outcome reaches takeBackOnBad", async () => {
  // a pull request of its own, merged 5 days ago: the one above was read more than 14 days after its merge, so it is settled and is not read again
  const url2 = "https://github.com/acme/followed/pull/2", at = new Date(NOW - 6 * DAY).toISOString();
  mkdirSync(join(record, "runs", "r02"), { recursive: true });
  writeFileSync(join(record, "runs", "r02", "receipt.json"), JSON.stringify({ base_sha: made.head, head_sha: made.head, verdict: "NOT_PROVEN", checks: [{ name: "unit tests", result: "pass" }, { name: "lint", result: "fail" }], mutation_outcome: "no", not_proven: ["no tests executed"] }));
  rr.appendRun(record, { ev: "start", run_id: "r02", host_id: "h", source_id: "0000000000000001", path: made.dir, kind: "user", issue: null, branch: "b2", started_at: at });
  rr.appendRun(record, { ev: "end", run_id: "r02", host_id: "h", ended_at: at, verdict: "VERIFIED", pr_url: url2, pushed: true, worktree: "none", kept_reason: null, copy: "runs/r02" });
  revert = true;
  took.length = 0;
  await followLocal(h.db, { now: NOW + 3 * FOLLOW_EVERY_MS, refresh });
  eq(took, ["r02 reverted"], "take back");
});
await leg("F6b the note a taken-back change leaves says what its label rested on, and says so when that is not known", async () => { // plant: teach leaves `rested` out; restedOn names a check that failed
  const { loadLessons, formatLessonList, restedOn } = await import(src("util/pr_lessons.ts"));
  const { caseFromTakenBack } = await import(src("commands/review_eval.ts"));
  const note = loadLessons(made.dir).find((l: { source: { pr: string } }) => l.source.pr === "acme/followed#2");
  const rested = "When Loki finished it, its label was NOT PROVEN. Checks that passed: unit tests. No test was shown to fail without the change. Not shown then: No tests ran.";
  eq([note.text.endsWith(`Look again at this kind of change before calling it done. ${rested}`), note.approval.state], [true, "proposed"], note.text);
  eq(formatLessonList([note]).includes(`    ${rested}\n`), true, "the list shows it whole");
  eq(typeof caseFromTakenBack(made.dir, note), "string", "still read as a taken-back note");
  eq(restedOn(null), "its label is not known here: there is no record of the run to read.", "no receipt");
  eq(/Shown to fail without the change: a\.test\.ts\./.test(restedOn({ verdict: "VERIFIED", checks: [{ name: "unit:a.test.ts", result: "pass" }], mutation_outcome: "yes", mutation_before: [{ file: "a.test.ts", lines: [] }] })), true, "a proving test is named");
});
h.close();
await leg("F7 the far app starts no follower", async () => {
  const real = globalThis.setInterval;
  const ticks: (() => void)[] = [];
  globalThis.setInterval = ((f: () => void, ms: number) => {
    if (ms === 60_000) ticks.push(f);
    return real(() => {}, 1_000_000);
  }) as unknown as typeof setInterval;
  const seen = async (far: boolean): Promise<number> => {
    ticks.length = 0;
    const made2 = createApp({ dbPath: ":memory:", repoDir: checkout(far ? "far" : "near").dir, ...(far ? { far: { names: [], public_url: null } } : {}) });
    made2.db.insert(schema.localRepos).values({ sourceId: "00000000000000ff", realpath: checkout(far ? "far2" : "near2").dir, name: "x", discoveredAt: new Date().toISOString() }).run();
    for (const tick of ticks) tick(); // every minute's work of this app: more than one part of the Hub keeps such a timer
    await Bun.sleep(1500);
    const n = (made2.db.$client.query("select count(*) n from scorecards").get() as { n: number }).n;
    made2.close();
    return n;
  };
  const [near, far] = [await seen(false), await seen(true)];
  globalThis.setInterval = real;
  eq([near > 0, far], [true, 0], "near reads, far does not");
});

await leg("F9 the delivery pass steps only a repository whose delivery is on, and Stop everything turns it off", async () => { // plant: step every listed repository
  const { deliveryPass } = await import(cp("server/follow.ts"));
  const { stopIo } = await import(cp("server/routes/stop.ts"));
  const a = checkout("delivers").dir, h9 = hub([a, checkout("quiet").dir]);
  on.add(a);
  const ran: [string, string][] = [];
  const run = async (argv: string[], cwd: string) => (ran.push([argv.slice(1, 3).join(" "), cwd]), { exit: 0, stdout: `{"ok":true,"say":"done","steps":[]}\n`, stderr: "" });
  eq(await deliveryPass(h9.db, { run }), { repos: 1, steps: 0 }, "pass");
  stopIo.run = run;
  const res = await h9.app.request("/v1/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "all" }) });
  eq([res.status, ((await res.json()) as { delivery: { off: string[] } }).delivery.off], [200, ["acme/delivers"]], "stop");
  eq(ran, [["deliver step", a], ["deliver off", a]], "commands");
  eq(await deliveryPass(h9.db, { run }), { repos: 1, steps: 0 }, "a switch that stayed on is retried");
  eq(ran.at(-1), ["deliver off", a], "only cancellation under a stop");
  on.delete(a);
  // off, and the code host may still merge a change by itself: that one is stepped, which only disarms. plant: step only what is on
  const { newRecord, writeRecord } = await import(src("ship/deliver.ts"));
  const { shipRecordDir } = await import(src("ship/ledger.ts"));
  const left = newRecord({ repo: "acme/delivers", change: "1", pr_url: "https://github.com/acme/delivers/pull/1", branch: "loki/x", base: "main", title: "t", head: "aaa", run_id: null, ids: { goal: null, work: null, run: null, session: null }, trace_id: null, targets: [], now: new Date() });
  writeRecord(shipRecordDir(a), { ...left, state: "armed", armed_head: "aaa" });
  eq(await deliveryPass(h9.db, { run }), { repos: 1, steps: 0 }, "off but armed, under a stop");
  writeRecord(shipRecordDir(a), left);
  eq(await deliveryPass(h9.db, { run }), { repos: 0, steps: 0 }, "off and not armed");
  // off with a deploy that was cut off: it is stepped, which only reads how that ended. plant: reposToStep without owesAnEnd
  writeRecord(shipRecordDir(a), { ...left, intent: { key: "deploy_production:web:abc", act: "deploy_production", at: new Date().toISOString() } });
  eq(await deliveryPass(h9.db, { run }), { repos: 1, steps: 0 }, "off with an act cut off");
  writeRecord(shipRecordDir(a), left);
  // A personal request is retried only while the corresponding stop is active.
  const { deliverLine } = await import(src("ship/merge_policy.ts"));
  const { reposToStop } = await import(cp("server/follow.ts"));
  writeRecord(shipRecordDir(a), { ...left, withdraw_status: true });
  eq([await deliveryPass(h9.db, { run }), reposToStop(h9.db).map((r: { repo: string }) => r.repo)],
    [{ repos: 1, steps: 0 }, ["acme/delivers"]], "off with a status withdrawal still due");
  writeRecord(shipRecordDir(a), left);
  deliverLine(a, "Dana", { act: "arm", change: "1", head: "a".repeat(40), about: "by_person" });
  eq([await deliveryPass(h9.db, { run }), reposToStop(h9.db).map((r: { repo: string }) => r.repo)], [{ repos: 1, steps: 0 }, ["acme/delivers"]], "a person's arm still needs cancellation");
  eq(ran.slice(2).map(c => c[0]), Array(5).fill("deliver off"), "only cancellation after stop");
  const { liftStop, openStops } = await import(cp("server/stopper.ts"));
  liftStop(h9.db.$client, openStops(h9.db.$client)[0].id, "owner");
  eq(await deliveryPass(h9.db, { run }), { repos: 0, steps: 0 }, "no automatic cancellation of an independent personal arm");
  h9.close();
});

await leg("F9f a shared slug holds forward work but stops every host once, including retries", async () => {
  const { deliveryPass, stopDelivery } = await import(cp("server/follow.ts"));
  const { stopIo, setStopDriver } = await import(cp("server/routes/stop.ts"));
  const dirs = ["first-host", "second-host", "duplicate-host", "independent"].map(name => checkout(name).dir);
  const keys = ["one.test/acme/shared", "two.test/acme/shared", "one.test/acme/shared", "github.com/acme/independent"];
  dirs.forEach((dir, i) => eq(spawnSync("git", ["remote", "set-url", "origin", `https://${keys[i]}.git`], { cwd: dir }).status, 0, "set fixture origin"));
  const h = hub(dirs), old = stopIo.run, calls: string[] = [];
  const run = async (argv: string[], cwd: string) => {
    const at = argv.indexOf("--expected-repo");
    const key = at > 0 ? argv[at + 1] : "absent";
    calls.push(`${argv[2]}:${key}:${key === rr.repoId(cwd).key}`);
    return { exit: 0, stdout: '{"ok":true,"say":"done","steps":[]}', stderr: "" };
  };
  try {
    dirs.forEach(dir => on.add(dir));
    eq(await stopDelivery(run, "loki", dirs[0], "Dana", keys[1]), false, "refuse a changed checkout");
    await deliveryPass(h.db, { run });
    eq(calls, ["step:github.com/acme/independent:true"], "only the independent repository advances");
    calls.length = 0;
    setStopDriver(() => ({ list: async () => [], stop: async () => {}, delete: async () => {} }));
    stopIo.run = run;
    const res = await h.app.request("/v1/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "all" }) });
    const result = await res.json();
    eq([res.status, result.delivery.off.sort(), result.delivery.not_reached], [200, ["acme/independent", keys[0], keys[1]], []], "host-specific confirmation");
    const expected = [...new Set(keys)].map(key => `off:${key}:true`).sort();
    eq(calls.sort(), expected, "one cancellation per distinct host and repository");
    calls.length = 0;
    await deliveryPass(h.db, { run });
    eq(calls.sort(), expected, "stop retries keep each host pinned");
  } finally {
    stopIo.run = old;
    setStopDriver(null);
    dirs.forEach(dir => on.delete(dir));
    h.close();
  }
});

await leg("F9a an incomplete stop survives reload, retries are scoped and stale retries cannot reapply a lifted stop", async () => {
  const { stopIo, setStopDriver } = await import(cp("server/routes/stop.ts"));
  const dirs = ["east", "west"].map(name => checkout(name).dir), h = hub(dirs);
  const post = (retry_id?: string) => h.app.request("/v1/stop", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "all", reason: "investigate", retry_id }) });
  const old = stopIo.run;
  const calls: string[] = [];
  try {
    dirs.forEach(dir => on.add(dir));
    setStopDriver(() => ({ list: async () => [], stop: async () => {}, delete: async () => {} }));
    stopIo.run = async (_args: string[], cwd: string) => {
      calls.push(cwd);
      if (calls.length === 1) throw new Error("private diagnostic");
      return { exit: 0, stdout: '{"ok":true,"say":"done"}', stderr: "" };
    };
    const result = await (await post()).json();
    const saved = (await (await h.app.request("/v1/stop")).json()).stops[0];
    const audit = h.db.$client.query("select result from actions where kind='stop.now'").get();
    eq([calls.length, result.delivery.off.length, saved.reached.not_reached.length, audit.result], [2, 1, 1, "partial"], "reach all repositories, persist failures and audit them");
    eq(saved.reached, result.stop.reached, "same view on reload");
    eq(JSON.stringify(result).includes("private diagnostic"), false, "no raw error in operator response");
    const { listStops } = await import(cp("server/stopper.ts"));
    const scoped = listStops(h.db.$client, "another")[0];
    eq([scoped.reached.not_reached.length, JSON.stringify(scoped).includes("acme/")], [1, false], "global stop hides other tenants' repository names");
    const retry = await (await post(saved.id)).json();
    eq([retry.stop.id, retry.stop.reached.not_reached, retry.already], [saved.id, [], true], "retry reaches both repositories");
    const lift = await h.app.request("/v1/stop/" + saved.id + "/lift", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    eq([lift.status, (await post(saved.id)).status, calls.length], [200, 409, 4], "an old retry cannot stop new work");
  } finally { stopIo.run = old; setStopDriver(null); dirs.forEach(dir => on.delete(dir)); h.close(); }
});

await leg("F9b a stop between dispatches covers only its own organisation", async () => {
  const { deliveryPass } = await import(cp("server/follow.ts"));
  const { stopNow } = await import(cp("server/stopper.ts"));
  const ten = await import(cp("db/tenancy.ts"));
  const dirs = ["north", "south", "central"].map(name => checkout(name).dir), h = hub(dirs);
  const ran: string[] = [];
  try {
    ten.createOrg(h.db, { id: "south" });
    ten.addProjectRepos(h.db, { orgId: "south", repos: ["acme/south"] });
    dirs.forEach(dir => on.add(dir));
    await deliveryPass(h.db, { run: async (argv: string[], cwd: string) => {
      ran.push(argv[2] + ":" + cwd.split("/").pop());
      if (ran.length === 1) await stopNow(h.db.$client, { kind: "org", target: "south", org: "south", by: "Dana", reason: "pause", driver: null });
      return { exit: 0, stdout: '{"ok":true,"say":"done","steps":[]}', stderr: "" };
    } });
    eq(ran.sort(), ["off:south", "step:central", "step:north"], "a stale list cannot start a stopped repository");
  } finally { dirs.forEach(dir => on.delete(dir)); h.close(); }
});

await leg("F9c a stop in progress keeps its queue halt and does not race a lift or a second dispatch", async () => {
  const { setStopDriver, stopIo } = await import(cp("server/routes/stop.ts"));
  const { deliveryPass } = await import(cp("server/follow.ts"));
  const { queueSettings } = await import(cp("server/routes/queue.ts"));
  const a = checkout("pending").dir, h = hub([a]), sql = h.db.$client;
  const post = (path: string, data: object) => h.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  const previous = stopIo.run;
  let checks = 0, calls = 0;
  const seen: unknown[] = [];
  try {
    on.add(a);
    setStopDriver(() => ({
      list: async () => {
        const row = sql.query("select reached from stops").get(), r = JSON.parse(row.reached);
        seen.push([r.not_reached.length > 0, !!r.halt_set, queueSettings(sql).halted]);
        return [];
      }, stop: async () => {}, delete: async () => {},
    }));
    stopIo.run = async () => {
      if (++calls > 1) throw new Error("duplicate stop");
      const id = sql.query("select id from stops").get().id;
      const retry = await post("/v1/stop", { scope: "all", retry_id: id });
      const lift = await post("/v1/stop/" + id + "/lift", {});
      const pass = await deliveryPass(h.db, { run: async () => { throw new Error("duplicate dispatch"); } });
      if (retry.status === 409 && lift.status === 409 && !pass.repos) checks++;
      return { exit: 0, stdout: '{"ok":true,"say":"done"}', stderr: "" };
    };
    const { stop } = await (await post("/v1/stop", { scope: "all" })).json();
    eq([checks, calls, stop.reached.not_reached], [1, 1, []], "no duplicate or lift while cancellation is active");
    eq([seen[0], seen.at(-1)], [[true, false, false], [true, true, true]], "first the pending row, then the durable halt owner");
    eq([(await post("/v1/stop/" + stop.id + "/lift", {})).status, queueSettings(sql).halted], [200, false], "a later lift releases the owned halt");
  } finally { on.delete(a); stopIo.run = previous; setStopDriver(null); h.close(); }
});

await leg("F9d two Hubs cannot lift or retry the same pending stop, and a replaced worker cannot delete a box or overwrite the result", async () => {
  const { setStopDriver } = await import(cp("server/routes/stop.ts"));
  const { queueSettings } = await import(cp("server/routes/queue.ts"));
  const { BOX_LABEL } = await import(src("runner/box/labels.ts"));
  const options = { dbPath: join(T, "two-hubs.db"), repoDir: join(T, "no-such-folder") };
  const a = createApp(options), b = createApp(options), sql = b.db.$client;
  const post = (h: typeof a, path: string, data: object) => h.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  const calls: string[] = [];
  const gate = { id: "waiting", labels: { [BOX_LABEL.role]: "gate" } };
  let resume!: () => void, started!: () => void;
  const paused = new Promise<void>(yes => { resume = yes; }), waiting = new Promise<void>(yes => { started = yes; });
  setStopDriver(() => ({
    list: async () => [gate],
    stop: async () => { calls.push("stop"); started(); await paused; },
    delete: async () => { calls.push("delete"); },
  }));
  const first = post(a, "/v1/stop", { scope: "all" });
  try {
    await Promise.race([waiting, first.then(() => { throw new Error("first Hub never reached the gate"); })]);
    const { id, reached } = sql.query("select id, reached from stops").get(), retry = { scope: "all", retry_id: id };
    setStopDriver(() => ({ list: async () => [], stop: async () => {}, delete: async () => {} }));
    eq((await post(b, "/v1/stop", retry)).status, 409, "a second connection must wait");
    eq((await post(b, "/v1/stop", { scope: "all" })).status, 409, "no duplicate scope");
    eq((await post(b, "/v1/stop/" + id + "/lift", {})).status, 409, "no lift from a second connection");
    const saved = JSON.parse(reached);
    const publicView = await (await b.app.request("/v1/stop")).text();
    eq([!!saved.claim.owner, publicView.includes(saved.claim.owner)], [true, false], "private claim");
    saved.claim.until = 0;
    sql.query("update stops set reached = ? where id = ?").run(JSON.stringify(saved), id);
    const next = await post(b, "/v1/stop", retry);
    eq([next.status, (await next.json()).stop.id, queueSettings(sql).halted], [200, id, true], "recover the same stop");
    const after = () => sql.query("select reached from stops where id = ?").get(id).reached;
    const result = after();
    resume();
    eq([(await first).status, calls, after()], [409, ["stop"], result], "the old worker cannot delete or save");
    eq([JSON.parse(result).claim, (await post(b, "/v1/stop/" + id + "/lift", {})).status, queueSettings(sql).halted], [undefined, 200, false], "one owner releases the halt");
  } finally { resume(); await first; setStopDriver(null); b.close(); a.close(); }
});

await leg("F9e a process exiting during cancellation leaves its halt in force until another Hub recovers it", async () => {
  const { queueSettings } = await import(cp("server/routes/queue.ts"));
  const { setStopDriver } = await import(cp("server/routes/stop.ts"));
  const dbPath = join(T, "exit.db");
  const h = createApp({ dbPath, repoDir: join(T, "no-such-folder") }), sql = h.db.$client;
  const post = (path: string, body: object) => h.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const child = spawnSync(process.execPath, ["--no-install", "--no-env-file", "-e", `
      import { Database } from "bun:sqlite";
      import { stopNow } from ${JSON.stringify(cp("server/stopper.ts"))};
      const db = new Database(${JSON.stringify(dbPath)});
      await stopNow(db, { kind: "all", org: null, target: "*", by: "owner", reason: null, driver: null,
        finish: async () => { process.exit(23); } });
    `], { timeout: 30_000 });
    eq(child.status, 23, "child exits at cancellation, without releasing its claim");
    const { id, reached } = sql.query("select id, reached from stops").get(), saved = JSON.parse(reached);
    const lift = "/v1/stop/" + id + "/lift", retry = { scope: "all", retry_id: id };
    setStopDriver(() => ({ list: async () => [], stop: async () => {}, delete: async () => {} }));
    eq([saved.halt_set, saved.not_reached.length > 0, queueSettings(sql).halted, (await post(lift, {})).status], [true, true, true, 409], "crash keeps the halt and pending evidence");
    saved.claim.until = Date.now() - 1;
    sql.query("update stops set reached = ? where id = ?").run(JSON.stringify(saved), id);
    const res = await post("/v1/stop", retry);
    eq([res.status, (await res.json()).stop.reached.not_reached, queueSettings(sql).halted], [200, [], true], "retry completes but does not lift");
    eq([(await post(lift, {})).status, queueSettings(sql).halted, (await post("/v1/stop", retry)).status], [200, false, 409], "explicit lift and no resurrection");
  } finally { setStopDriver(null); h.close(); }
});

await leg("F10 a closed pull request of Loki's is read with no setting and its note waits for a yes", async () => { // plant: skip a closed, unmerged one
  const { learnFromPr, loadLessons } = await import(src("util/pr_lessons.ts"));
  const { readReviews, learningIo } = await import(cp("server/routes/improve.ts"));
  const dir = checkout("closed").dir;
  const meta = (merged_at: string | null) => ({ state: "closed", merged_at, html_url: "https://github.com/acme/closed/pull/41", body: "## Loki receipt\n- Run: r41\n", user: { login: "loki-author" } });
  const comment = { html_url: "https://github.com/acme/closed/pull/41#r1", body: "Keep the old name.", user: { login: "dana" }, created_at: "2026-01-02T00:00:00Z" };
  const review = { user: { login: "dana" }, state: "CHANGES_REQUESTED", submitted_at: "2026-01-02T00:00:00Z", html_url: "https://github.com/acme/closed/pull/41#rv1", body: "" };
  const answered = { sha: "b".repeat(40), commit: { message: "Keep the old name\n\nLoki-Run: r41", committer: { date: "2026-01-03T00:00:00Z" } } };
  const api = (m: { merged_at: string | null }) => (args: string[]) => {
    const path = args.at(-1)!;
    const out = path.endsWith("/pulls/41") ? m : path.endsWith("/issues/41") ? { closed_by: { login: "dana", type: "User" } } : path.endsWith("/pulls/41/comments") ? [comment]
      : path.endsWith("/reviews") ? [review] : path.endsWith("/commits") && m.merged_at ? [answered] : []; // a merged one teaches what was asked and then met
    return Promise.resolve({ code: 0, stdout: JSON.stringify(out), stderr: "" });
  };
  const got = await learnFromPr(dir, "acme/closed#41", api(meta(null)));
  eq([got.added, got.closed, loadLessons(dir)[0].approval?.state], [1, true, "proposed"], "closed");
  const merged = await learnFromPr(checkout("merged41").dir, "acme/closed#41", api(meta(new Date(NOW).toISOString())));
  eq([merged.added, merged.closed], [1, undefined], "merged");
  const other = await learnFromPr(checkout("notloki").dir, "acme/closed#41", api({ ...meta(null), body: "" }));
  eq([other.added, /not a Loki PR/.test(other.reason ?? "")], [0, true], "not Loki's");
  const h10 = hub([dir]);
  const real = learningIo.learn;
  let calls = 0;
  learningIo.learn = async () => (calls++, got);
  const u41 = "https://github.com/acme/closed/pull/41";
  h10.db.$client.query("insert into changes (change_id, repo, status, pr_url, run_count, tampered, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, decision_count, approval_count) values ('c41', 'acme/closed', 'pr_opened', ?, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)").run(u41);
  h10.db.$client.query("insert into pr_state (pr_url, state, checked_at) values (?, 'closed', ?)").run(u41, new Date(NOW).toISOString());
  process.env["LOKI_PR_LESSONS_APPROVAL"] = "0";
  await readReviews(h10.db, h10.db.$client);
  delete process.env["LOKI_PR_LESSONS_APPROVAL"];
  eq(calls, 0, "approval off");
  learningIo.learn = real;
  h10.close();
});

await leg("F11 a change Loki took back gets one repair where the switch is on, never one a person took back and never a repair of a repair", async () => { // plant: start without the claim row
  const { deliveryPass } = await import(cp("server/follow.ts"));
  const { recordAction } = await import(cp("server/audit.ts"));
  const { tenantOf } = await import(cp("db/tenancy.ts"));
  const { newRecord, writeRecord } = await import(src("ship/deliver.ts"));
  const { shipRecordDir } = await import(src("ship/ledger.ts"));
  const a = checkout("repairs").dir, h11 = hub([a]), sql = h11.db.$client, org = tenantOf(h11.db, "acme/repairs") ?? "", at = new Date(NOW).toISOString();
  on.add(a);
  const ids = { goal: null, work: null, run: null, session: null };
  const back = (change: string, run_id: string, by: string | null) => {
    const step = { n: 1, at, state: "watching", act: "take_back", by, say: "It was taken back.", ok: true, undo: null, undone: false, ids, trace_id: null };
    const rec = newRecord({ repo: "acme/repairs", change, pr_url: `https://github.com/acme/repairs/pull/${change}`, branch: "loki/x", base: "main", title: "Paging", head: "aaa", run_id, ids, trace_id: null, targets: [], now: new Date(NOW) });
    writeRecord(shipRecordDir(a), { ...rec, state: "taken_back", steps: [step] });
    return { ...step, n: 2, state: "taken_back", act: "pause", by: null, change };
  };
  const pass = (step: object, queue?: boolean) => deliveryPass(h11.db, { queue, run: async () => ({ exit: 0, stdout: `${JSON.stringify({ ok: true, say: "done", steps: [step] })}\n`, stderr: "" }) });
  const items = () => sql.query("select id from queue_items where request like '%\"repair:%' order by rowid").all() as { id: string }[];
  const say = (change: string) => { const r = sql.query("select detail from actions where kind = 'delivery.repair' and target = ? order by id desc limit 1").get(`acme/repairs#${change}`) as { detail: string } | null; return r ? JSON.parse(r.detail).say : null; };
  const first = back("7", "r7", null);
  await pass(first); eq(items().length, 0, "the switch is off");
  sql.query("insert into org_switches (org_id, name, state, by, at) values (?, 'repair', 'on', 'owner', ?)").run(org, at);
  recordAction(sql, { actor: "owner", kind: "switch.repair_by", target: "repair", result: "ok", org, detail: "gone" });
  await pass(back("6", "r6", null)); eq([items().length, say("6")], [0, "The repair could not start: the person who turned it on is no longer in this organisation."], "a person who left");
  recordAction(sql, { actor: "owner", kind: "switch.repair_by", target: "repair", result: "ok", org, detail: "owner" });
  await pass(back("5", "r5", null), false); eq([items().length, say("5")], [0, "The repair could not start: the queue of this Hub is off."], "no queue, so none is said to be started");
  await pass(first); eq([items().length, say("7")], [1, "The repair is queued."], "one repair");
  await pass(first); eq(items().length, 1, "the same step again");
  await pass(back("8", "r8", "Dana")); eq([items().length, say("8")], [1, null], "a person took it back");
  const first11 = items()[0]!.id;
  sql.query("update queue_items set state = 'done', result = '{\"run_id\":\"r9\"}' where id = ?").run(first11);
  await pass(back("9", "r9", null)); eq([items().length, say("9")], [1, "Loki did not start a repair: this change was already a repair. It waits for you."], "a repair is not repaired");
  await pass(back("10", "r10", null)); eq([items().length, say("10")], [1, "Loki did not start a repair: it cannot tell whether this change was already one. It waits for you."], "a run this Hub never read, after a repair here"); // plant: start when the run is unknown
  sql.query("delete from queue_items").run();
  sql.query("insert into runs (source_id, run_id, started_by, change_id, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values ('s11', 'r11', ?, 'c11', 0, 0, 0, 0, 0, 0, 0)").run(`queue:${first11}`);
  await pass(back("11", "r11", null)); eq([items().length, say("11")], [0, "Loki did not start a repair: this change was already a repair. It waits for you."], "the queue dropped the finished item"); // plant: read queue_items only
  // Once a pass returns, its caller can close the database. Check the recorded outcome at that boundary.
  const received: string[] = [];
  const hook = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    received.push(await request.text()); return new Response("ok");
  } });
  try {
    const env = { ...process.env, LOKI_NOTIFY_ORDER: "webhook", LOKI_WEBHOOK_URL: `http://127.0.0.1:${hook.port}/hook`,
      LOKI_WEBHOOK_SECRET: "stand-in-secret", LOKI_CONTROL_PUBLIC_URL: "http://127.0.0.1:1" };
    const steps = [back("12", "r12", "Dana")];
    const run = async () => ({ exit: 0, stdout: JSON.stringify({ ok: true, say: "done", steps }), stderr: "" });
    const outcome = () => sql.query("select outcome from notice_record where question_key like 'delivery:taken:acme/repairs:12:%'").all().map((r: { outcome: string }) => r.outcome);
    await deliveryPass(h11.db, { env, run });
    eq([received.length, outcome()], [1, ["delivered"]], "the rollback notice is recorded before return");
    await deliveryPass(h11.db, { env, run });
    eq([received.length, outcome()], [1, ["delivered"]], "replaying the step never duplicates a rollback notice");
  } finally { hook.stop(true); on.delete(a); h11.close(); }
});

await leg("F11b a signed recovery interrupted at pause can hand off exactly one repair and notice", async () => {
  const { deliveryPass } = await import(cp("server/follow.ts"));
  const { recordAction } = await import(cp("server/audit.ts"));
  const { tenantOf } = await import(cp("db/tenancy.ts"));
  const { newRecord, writeRecord, readRecords, step } = await import(src("ship/deliver.ts"));
  const { localDeps, stepRepo } = await import(src("ship/deliver_local.ts"));
  const { deliverOn, deliverOff } = await import(src("ship/merge_policy.ts"));
  const { shipRecordDir } = await import(src("ship/ledger.ts"));
  const ids = { goal: null, work: null, run: null, session: null };
  for (const mode of ["replay", "off", "changed", "failed", "during", "later", "stop", "waiting", "cleared", "ordinary", "superseded",
    "lost", "lost-final", "lost-off", "lost-stop", "lost-step", "lost-tenant", "lost-ambiguous", "no-dispatch", "lease", "lease-off", "lease-rearmed", "lease-stop", "lease-busy", "lease-owner", "lease-tenant", "lease-retry", "lease-removed", "lease-tampered", "lease-replaced"]) {
    const { dir, head } = checkout("pause-" + mode), h = hub([dir]), sql = h.db.$client;
    const key = rr.repoId(dir).key, repo = key.slice(key.indexOf("/") + 1), org = tenantOf(h.db, repo) ?? "";
    let received = 0;
    const hook = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { received++; return new Response("ok"); } });
    try {
      const env = { ...process.env, LOKI_NOTIFY_ORDER: "webhook", LOKI_WEBHOOK_URL: `http://127.0.0.1:${hook.port}/hook`,
        LOKI_WEBHOOK_SECRET: "stand-in-secret", LOKI_CONTROL_PUBLIC_URL: "http://127.0.0.1:1" };
      const record = shipRecordDir(dir, env), at = new Date(NOW).toISOString();
      sql.query("insert into org_switches (org_id, name, state, by, at) values (?, 'repair', 'on', 'owner', ?)").run(org, at);
      recordAction(sql, { actor: "owner", kind: "switch.repair_by", target: "repair", result: "ok", org, detail: "owner" });
      on.add(dir);
      eq((await deliverOn(dir, { by: "Dana" }, env)).ok, true, "signed delivery activation");
      const rec = newRecord({ repo: key, change: "7", pr_url: `https://${key}/pull/7`, branch: "loki/x", base: "main", title: "Paging", head, run_id: "r7", ids, trace_id: null, targets: ["web"], now: new Date() });
      const back = { n: 1, at, state: "watching", act: "take_back", by: null, say: "Taken back", ok: true, undo: null, undone: false, ids, trace_id: null };
      const deps = localDeps(dir, env), off = () => deliverOff(dir, { by: "Dana", why: "manual stop" }, env);
      const restored = { ...rec, state: "watching", merge_commit: head, steps: [back, { ...back, n: 2, act: "revert" }],
        done: ["deploy_production:web:" + head, "take_back:production:web:" + head, "revert:" + head, "take_kind_back:7"] };
      if (mode.startsWith("lease")) {
        restored.live_fail = deps.signLook(rec, { at: new Date(NOW - 660000).toISOString(), confirmed_at: at, environment: "production",
          target: "web", build: head, ids: ["cart-total"], checks: new Bun.CryptoHasher("sha256").update("[]").digest("hex"),
          deployments: [{ target: "web", environment: "production", build: head, deploy: "before-rollback", setup: "setup" }] });
      }
      const ordinary = mode === "ordinary" || mode === "superseded" || mode === "lost-final";
      if (ordinary) writeRecord(record, restored);
      else try {
        await step(restored, { ...deps, tell: async () => {}, recovered: async () => mode !== "failed",
          pause: (why: string, delivery: unknown) => {
            eq(deps.pause(why, delivery).ok, true, "signed automatic pause");
            throw new Error("interrupted");
          } });
        throw new Error("pause was never reached");
      } catch (e) { eq((e as Error).message, "interrupted", mode); }
      if (!ordinary) on.delete(dir);
      const interrupted = readRecords(record)[0];
      if (!ordinary) eq(interrupted.intent?.act, "pause", "reopen before completion");
      if (mode === "off") off();
      if (mode === "changed") writeRecord(record, { ...interrupted, run_id: "another" });
      if (mode === "later") sql.query("update org_switches set at = ? where name = 'repair'").run(new Date(Date.now() + 1000).toISOString());
      const run = async () => {
        if (ordinary) {
          const after = await step(restored, { ...deps, tell: async () => {}, recovered: async () => true });
          on.delete(dir);
          if (mode === "superseded") off();
          return { exit: 0, stdout: JSON.stringify({ ok: true, say: "done", steps: [{ ...after.steps.at(-1), change: rec.change }] }), stderr: "" };
        }
        const result = await stepRepo(dir, env);
        if (mode === "during") off();
        if (mode === "waiting" || mode === "cleared") writeRecord(record, { ...rec, change: "8", intent: { act: "disarm", key: "disarm:8", at } });
        if (mode === "stop") {
          const { stopNow } = await import(cp("server/stopper.ts"));
          await stopNow(sql, { kind: "all", target: "all", org: null, by: "owner", reason: null, driver: null });
        }
        return { exit: 0, stdout: JSON.stringify(result), stderr: "" };
      };
      if (mode.startsWith("lost") || mode === "no-dispatch") {
        const noRun = async () => { throw new Error("a completed pause ran a second worker"); };
        if (mode === "no-dispatch") await run();
        else {
          const lost = async () => { await run(); throw new Error("lost reply"); };
          try { await deliveryPass(h.db, { env, run: lost }); throw new Error("worker never ran"); }
          catch (e) { eq((e as Error).message, "lost reply", mode); }
          eq(sql.query("select result from actions where kind = 'delivery.pause'").get()?.result, "intent", "durable dispatch");
          const other = hub([dir]);
          try {
            await deliveryPass(other.db, { env, run: noRun });
            eq([other.db.$client.query("select count(*) n from queue_items").get().n, received], [0, 0], "a different Hub cannot pick up this dispatch");
          } finally { other.close(); }
          if (mode === "lost-off") off();
          if (mode === "lost-step") {
            const completed = readRecords(record)[0];
            completed.steps.at(-1).n++;
            writeRecord(record, completed);
          }
          if (mode === "lost-tenant") {
            const ten = await import(cp("db/tenancy.ts"));
            ten.createOrg(h.db, { id: "another" });
            ten.addProjectRepos(h.db, { orgId: "another", repos: [repo] });
            eq(tenantOf(h.db, repo), "another", "repository moved before reconciliation");
          }
          if (mode === "lost-ambiguous") {
            const otherDir = checkout("conflicting-host").dir;
            eq(spawnSync("git", ["remote", "set-url", "origin", `https://another.test/${repo}.git`], { cwd: otherDir }).status, 0, "set second host");
            h.db.insert(schema.localRepos).values({ sourceId: "0000000000000002", realpath: otherDir, name: "r2", discoveredAt: at }).run();
          }
          if (mode === "lost-stop") {
            const { stopNow } = await import(cp("server/stopper.ts"));
            await stopNow(sql, { kind: "all", target: "all", org: null, by: "owner", reason: null, driver: null });
          }
        }
        await deliveryPass(h.db, { env, run: noRun });
        await deliveryPass(h.db, { env, run: noRun });
        const expected = mode === "lost" || mode === "lost-final";
        eq(sql.query("select result from actions where kind = 'delivery.pause' order by id desc limit 1").get()?.result,
          mode === "no-dispatch" ? undefined : expected ? "ok" : "stale", mode + " dispatch resolved");
        eq([sql.query("select count(*) n from queue_items").get().n, received], expected ? [1, 1] : [0, 0], mode + " exactly once");
        continue;
      }
      eq(await deliveryPass(h.db, { env, run }), { repos: 1, steps: 1 }, mode + " one recovered step");
      if (mode.startsWith("lease")) {
        const q = await import(cp("server/routes/queue.ts"));
        const lease = () => q.lease(sql, { owner: "worker", kinds: ["start"] }).body;
        const item = sql.query("select id from queue_items").get();
        eq(!!item, true, mode + " enqueued");
        if (mode === "lease-retry") {
          const first = lease();
          eq(first.item.id, item.id, "first lease");
          eq(q.release(sql, item.id, first).status, 200, "hand back before permission changed");
        }
        if (mode === "lease-stop" || mode === "lease-retry") off();
        if (mode === "lease-off") sql.query("update org_switches set state = 'off' where name = 'repair'").run();
        if (mode === "lease-rearmed") sql.query("update org_switches set at = ? where name = 'repair'").run(new Date(Date.now() + 1000).toISOString());
        if (mode === "lease-owner") recordAction(sql, { actor: "owner", kind: "switch.repair_by", target: "repair", result: "ok", org, detail: "gone" });
        if (["lease-removed", "lease-tampered", "lease-replaced"].includes(mode)) {
          const saved = readRecords(record)[0];
          const changed = { ...saved.live_fail, ids: ["unrelated"] };
          saved.live_fail = mode === "lease-removed" ? null : mode === "lease-replaced" ? deps.signLook(saved, changed) : changed;
          writeRecord(record, saved);
        }
        if (mode === "lease-tenant") {
          const ten = await import(cp("db/tenancy.ts"));
          ten.createOrg(h.db, { id: "another" });
          ten.addProjectRepos(h.db, { orgId: "another", repos: [repo] });
        }
        if (mode === "lease-busy") writeRecord(record, { ...rec, change: "8", intent: { act: "disarm", key: "disarm:8", at } });
        if (mode !== "lease") {
          const other = q.enqueue(sql, { kind: "start", repo: "acme/other", ref: "acme/other#23" });
          eq(lease().item?.id, other.body.item.id, mode + " next eligible work wins");
          eq(lease().item, null, mode + " no worker");
          eq(sql.query("select state from queue_items where id = ?").get(item.id).state, "queued", mode + " no side effects");
          const held = () => sql.query("select held_reason from queue_items where id = ?").get(item.id).held_reason;
          eq(!!held(), mode !== "lease-busy", mode + " revocations need review, transient holds retry automatically");
          if (mode !== "lease-busy") {
            eq(q.unhold(sql, item.id).status, 200, "review alone cannot override current policy");
            eq([lease().item, !!held()], [null, true], mode + " rechecked after release");
            continue;
          }
          writeRecord(record, { ...rec, change: "8", state: "stopped" });
        }
        const job = lease();
        eq(job.item?.id, item.id, mode + " original repair");
        const brief = job.item.request.brief;
        eq([head, "cart-total", "production", "web"].map(x => brief.includes(x)), [true,true,true,true], "worker gets the original failure");
        eq(q.finish(sql, item.id, "complete", { ...job, result: { rc: 0, run_id: "repair-7" } }).status, 200, "worker ends");
        await deliveryPass(h.db, { env, run });
        eq([lease().item, readRecords(record)[0].state], [null, "taken_back"], "completion cannot reactivate delivery");
        continue;
      }
      if (mode === "replay") {
        writeRecord(record, interrupted);
        await deliveryPass(h.db, { env, run });
      }
      if (mode === "waiting" || mode === "cleared") {
        eq(sql.query("select result from actions where kind = 'delivery.repair'").get()?.result, "waiting", "recovery waits");
        if (mode === "waiting") off();
        writeRecord(record, { ...rec, change: "8", state: "stopped" });
        await deliveryPass(h.db, { env, run });
        eq(sql.query("select result from actions where kind = 'delivery.repair' order by id desc limit 1").get()?.result,
          mode === "waiting" ? "failed" : "ok", "operator decision during wait");
      }
      eq([sql.query("select count(*) n from queue_items").get().n, received],
        [["ordinary", "replay", "cleared"].includes(mode) ? 1 : 0, ["ordinary", "replay", "later", "stop", "waiting", "cleared"].includes(mode) ? 1 : 0], mode);
    } finally { hook.stop(true); on.delete(dir); h.close(); }
  }
});

await leg("F11c a repair is refused at lease once its person's permission was withdrawn after they asked, and never where there is no organisation", async () => {
  const { deliveryPass, startRepair, repairLeaseReview, REPAIR_ASK_AGAIN } = await import(cp("server/follow.ts"));
  const { recordAction } = await import(cp("server/audit.ts"));
  const ten = await import(cp("db/tenancy.ts"));
  const q = await import(cp("server/routes/queue.ts"));
  const { newRecord, writeRecord } = await import(src("ship/deliver.ts"));
  const { shipRecordDir } = await import(src("ship/ledger.ts"));
  const ids = { goal: null, work: null, run: null, session: null };
  for (const inOrg of [true, false]) for (const automatic of [true, false]) {
    const name = `asked-${inOrg ? "org" : "none"}-${automatic ? "auto" : "manual"}`, { dir } = checkout(name), h = hub([dir]), sql = h.db.$client;
    const repo = "acme/" + name, org = inOrg ? "acme" : "", person = inOrg ? "dana" : "owner";
    try {
      if (inOrg) {
        ten.createOrg(h.db, { id: org });
        ten.addProjectRepos(h.db, { orgId: org, repos: [repo] });
        ten.createUser(h.db, { id: person });
        ten.setMembership(h.db, { orgId: org, userId: person, role: "operator" });
      }
      sql.query("insert into org_switches (org_id, name, state, by, at) values (?, 'repair', 'on', ?, ?)").run(org, person, new Date(Date.now() - 2000).toISOString());
      recordAction(sql, { actor: person, kind: "switch.repair_by", target: "repair", result: "ok", org, detail: person });
      // Taken away and given back after the switch was turned on, before any repair was queued.
      const lose = () => ten.withdrawConsent(h.db, org, person, "held to less", new Date(Date.now() - 1000));
      if (automatic) lose();
      on.add(dir);
      const at = new Date(NOW).toISOString();
      const taken = { n: 1, at, state: "watching", act: "take_back", by: null, say: "It was taken back.", ok: true, undo: null, undone: false, ids, trace_id: null };
      const rec = newRecord({ repo, change: "7", pr_url: `https://github.com/${repo}/pull/7`, branch: "loki/x", base: "main", title: "Paging", head: "aaa", run_id: "r7", ids, trace_id: null, targets: [], now: new Date(NOW) });
      writeRecord(shipRecordDir(dir), { ...rec, state: "taken_back", steps: [taken] });
      if (automatic) await deliveryPass(h.db, { run: async () => ({ exit: 0, stdout: `${JSON.stringify({ ok: true, say: "done", steps: [{ ...taken, n: 2, state: "taken_back", act: "pause", change: "7" }] })}\n`, stderr: "" }) });
      else eq(startRepair(h.db, { dir, org, repo, change: "7", by: { key: person, label: "Dana" }, env: process.env }).ok, true, name + " asked");
      const item = sql.query("select * from queue_items").get();
      eq(!!item, true, name + " queued");
      const review = () => repairLeaseReview(h.db)(item, `${repo}#7`, automatic ? person : JSON.parse(item.request).by);
      if (!automatic) {
        eq(review(), null, name + " permitted as asked");
        lose(); // earlier by the clock, later than the claim: a manual repair is compared by the claim's action id
      }
      eq(review(), inOrg ? REPAIR_ASK_AGAIN[automatic ? "switch" : "repair"] : null, name);
      const leased = q.lease(sql, { owner: "worker", kinds: ["start"] }).body.item;
      const held = sql.query("select held_reason from queue_items where id = ?").get(item.id).held_reason;
      if (!inOrg) eq([leased?.id, held], [item.id, null], name + " leased");
      else eq([leased, held], [null, REPAIR_ASK_AGAIN[automatic ? "switch" : "repair"]], name + " held until allowed again");
    } finally { on.delete(dir); h.close(); }
  }
});

await leg("F12 a note a person dropped stays dropped when its pull request is read again", async () => { // plant: learnFromPr without the `gone` test; save without the carried list
  const { learnFromPr, loadLessons, removeLesson, approveLesson, proposeFromTakenBack, lessonsPath } = await import(src("util/pr_lessons.ts"));
  const dir = checkout("dropped").dir;
  const note = (n: number) => ({ html_url: `https://github.com/acme/dropped/pull/42#r${n}`, body: `Keep the old name ${n}.`, user: { login: "dana" }, created_at: "2026-01-02T00:00:00Z" });
  const api = (comments: object[]) => (args: string[]) => {
    const path = args.at(-1)!;
    const out = path.endsWith("/pulls/42") ? { state: "closed", merged_at: new Date(NOW).toISOString(), user: { login: "loki-author" } } : path.endsWith("/comments") ? comments
      : path.endsWith("/commits") ? [{ sha: "c".repeat(40), commit: { message: "x", committer: { date: "2026-01-03T00:00:00Z" } } }] : [];
    return Promise.resolve({ code: 0, stdout: JSON.stringify(out), stderr: "" });
  };
  const kept = () => JSON.parse(readFileSync(lessonsPath(dir), "utf8")).dropped;
  eq((await learnFromPr(dir, "acme/dropped#42", api([note(1)]))).added, 1, "first read");
  const id = loadLessons(dir)[0].id;
  eq(removeLesson(dir, id)?.id, id, "dropped");
  eq(kept(), [id], "id kept");
  const again = await learnFromPr(dir, "acme/dropped#42", api([note(1)]));
  eq([again.added, again.skipped, again.dropped_before, loadLessons(dir).length], [0, 1, 1, 0], "read again");
  eq(approveLesson(dir, id), null, "approve");
  eq((await learnFromPr(dir, "acme/dropped#42", api([note(1), note(2)]))).added, 1, "a second comment");
  eq(kept(), [id], "carried over a save");
  const back = { run_id: "r42", pr: "acme/dropped#43", pr_url: "https://github.com/acme/dropped/pull/43", how: "reverted" as const, title: "t", files: [] };
  eq(proposeFromTakenBack(dir, back).added, true, "taken back");
  removeLesson(dir, loadLessons(dir).find((l: { id: string }) => l.id.startsWith("tb-"))!.id);
  eq(proposeFromTakenBack(dir, back).added, false, "taken back again");
});

await leg("F13 a dropped note comes back held, never approved", async () => { // plant: restore keeps the old approval; leaves the id in `dropped`; restores with the switch off
  const { learnFromPr, loadLessons, loadDroppedNotes, removeLesson, restoreLesson, approveLesson, readForRuns, textSha, lessonsPath } = await import(src("util/pr_lessons.ts"));
  const dir = checkout("returned").dir;
  const comment = { html_url: "https://github.com/acme/returned/pull/44#r1", body: "Keep the old name.", user: { login: "dana" }, created_at: "2026-01-02T00:00:00Z" };
  const api = (args: string[]) => {
    const path = args.at(-1)!;
    const out = path.endsWith("/pulls/44") ? { state: "closed", merged_at: new Date(NOW).toISOString(), user: { login: "loki-author" } } : path.endsWith("/comments") ? [comment]
      : path.endsWith("/commits") ? [{ sha: "c".repeat(40), commit: { message: "x", committer: { date: "2026-01-03T00:00:00Z" } } }] : [];
    return Promise.resolve({ code: 0, stdout: JSON.stringify(out), stderr: "" });
  };
  const file = () => JSON.parse(readFileSync(lessonsPath(dir), "utf8"));
  await learnFromPr(dir, "acme/returned#44", api);
  const id = loadLessons(dir)[0].id;
  approveLesson(dir, id);
  removeLesson(dir, id);
  eq([file().dropped_notes[0].note.id, typeof file().dropped_notes[0].dropped_at], [id, "string"], "kept");
  const back = restoreLesson(dir, id);
  eq([back?.id, back?.approval?.state, back?.approval?.by, back?.approval?.text_sha256 === textSha(back!.text)], [id, "proposed", undefined, true], "held");
  eq([file().dropped, file().dropped_notes], [undefined, undefined], "off the lists");
  eq(readForRuns(back!, () => new Set()), false, "not read");
  eq(restoreLesson(dir, id), null, "twice");
  const again = await learnFromPr(dir, "acme/returned#44", api);
  eq([again.added, again.duplicates], [0, 1], "read again");

  removeLesson(dir, id);
  const before = readFileSync(lessonsPath(dir), "utf8");
  process.env["LOKI_PR_LESSONS_APPROVAL"] = "0";
  const off = restoreLesson(dir, id);
  delete process.env["LOKI_PR_LESSONS_APPROVAL"];
  eq([off, readFileSync(lessonsPath(dir), "utf8") === before], [null, true], "switch off");

  // the routes: the same drop route, with undo
  const h13 = hub([dir]);
  const post = () => h13.app.request(`/v1/learning/reviews/${id}/drop`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "acme/returned", undo: true }) });
  const res = await post();
  eq([res.status, ((await res.json()) as { say: string }).say], [200, "Brought back. It waits for your yes before any run reads it."], "route");
  eq(((await (await h13.app.request("/v1/learning?repo=acme/returned")).json()) as { dropped: unknown[] }).dropped, [], "listed");
  eq((await post()).status, 409, "a second press");
  h13.close();

  const old = "prl-000000000001", held = loadLessons(dir)[0];
  const write = (o: object) => writeFileSync(lessonsPath(dir), JSON.stringify({ version: 2, lessons: [], ...o }));
  write({ dropped: [old] });
  eq(restoreLesson(dir, old), null, "words not kept");
  write({ dropped: [id], dropped_notes: [{ note: { ...held, kind: "receipt" }, dropped_at: new Date(NOW).toISOString() }] });
  eq([loadDroppedNotes(dir).length, restoreLesson(dir, id)], [1, null], "a receipt fact");
  write({ dropped: [id], dropped_notes: [{ note: { ...held, approval: { state: "approved", text_sha256: textSha(held.text), by: "engineer" } }, dropped_at: new Date(NOW).toISOString() }] });
  eq(restoreLesson(dir, id)?.approval?.state, "proposed", "a hand-written yes");
});

await leg("F9m a Merge press is taken back once its person's permission goes, retried until the host lets go, and recorded once, a lost reply too", async () => {
  const { deliveryPass } = await import(cp("server/follow.ts"));
  const { recordAction } = await import(cp("server/audit.ts"));
  const ten = await import(cp("db/tenancy.ts"));
  const { deliverLine } = await import(src("ship/merge_policy.ts"));
  const { dir, head } = checkout("pressed"), h = hub([dir]), sql = h.db.$client;
  try {
    ten.createOrg(h.db, { id: "acme" });
    ten.addProjectRepos(h.db, { orgId: "acme", repos: ["acme/pressed"] });
    ten.createUser(h.db, { id: "dana" });
    ten.setMembership(h.db, { orgId: "acme", userId: "dana", role: "operator" });
    deliverLine(dir, "dana", { act: "arm", change: "7", head, about: "by_person" });
    recordAction(sql, { kind: "delivery.merge_asked", target: "acme/pressed#7", result: "ok", org: "acme", detail: JSON.stringify({ person: "dana", by: "dana", head }) });
    let lets = false, lost = false;
    const asked: string[] = [];
    const run = async (argv: string[]) => {
      if (argv[2] !== "disarm") return { exit: 0, stdout: `{"ok":true,"say":"done","steps":[]}\n`, stderr: "" };
      asked.push(argv.slice(1, 6).join(" "));
      if (lets) deliverLine(dir, "loki-control", { act: "disarm", change: argv[3]!, about: "by_person" });
      if (lost) throw new Error("no reply");
      return { exit: lets ? 0 : 1, stdout: `{"ok":${lets},"say":"answered"}\n`, stderr: "" };
    };
    const rows = () => (sql.query("select result from actions where kind = 'delivery.merge_withdrawn' order by id").all() as { result: string }[]).map(r => r.result);
    await deliveryPass(h.db, { run });
    eq([asked, rows()], [[], []], "a person who may still merge keeps the request");
    // Taken away and given back: the request made before it stays withdrawn.
    ten.withdrawConsent(h.db, "acme", "dana", "held to less", new Date(Date.now() + 1000));
    await deliveryPass(h.db, { run });
    await deliveryPass(h.db, { run });
    eq([asked.length, rows()], [2, ["intent"]], "retried while the host still holds it");
    lets = true;
    await deliveryPass(h.db, { run });
    await deliveryPass(h.db, { run });
    eq([asked, rows()], [Array(3).fill("deliver disarm 7 --by loki-control"), ["intent", "ok"]], "confirmed and recorded once");
    // The host let go and the answer never came back, as after a restart: the next pass records it without asking again.
    deliverLine(dir, "dana", { act: "arm", change: "8", head, about: "by_person" });
    recordAction(sql, { kind: "delivery.merge_asked", target: "acme/pressed#8", result: "ok", org: "acme", detail: JSON.stringify({ person: "dana", by: "dana", head }) });
    ten.withdrawConsent(h.db, "acme", "dana", "held to less", new Date(Date.now() + 1000));
    lost = true;
    await deliveryPass(h.db, { run });
    eq([asked.length, rows()], [4, ["intent", "ok", "intent"]], "a lost reply records no confirmation yet");
    await deliveryPass(h.db, { run });
    eq([asked.length, rows()], [4, ["intent", "ok", "intent", "ok"]], "the next pass records it");
  } finally { h.close(); }
});

process.exit(bad ? 1 : 0);
