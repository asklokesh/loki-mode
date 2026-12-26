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
  eq(await deliveryPass(h9.db, { run }), { repos: 0, steps: 0 }, "a stop covers it");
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
  // a merge a person armed is no delivery of Loki's: no pass steps it, and Stop everything reaches it. plant: stop only the repositories that deliver
  const { deliverLine } = await import(src("ship/merge_policy.ts"));
  const { reposToStop } = await import(cp("server/follow.ts"));
  deliverLine(a, "Dana", { act: "arm", change: "1", head: "a".repeat(40), about: "by_person" });
  eq([await deliveryPass(h9.db, { run }), reposToStop(h9.db).map((r: { repo: string }) => r.repo)], [{ repos: 0, steps: 0 }, ["acme/delivers"]], "a person's arm");
  h9.close();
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
  await pass(first); eq([items().length, say("7")], [1, "Loki started a repair for this change."], "one repair");
  await pass(first); eq(items().length, 1, "the same step again");
  await pass(back("8", "r8", "Dana")); eq([items().length, say("8")], [1, null], "a person took it back");
  const first11 = items()[0]!.id;
  sql.query("update queue_items set state = 'done', result = '{\"run_id\":\"r9\"}' where id = ?").run(first11);
  await pass(back("9", "r9", null)); eq([items().length, say("9")], [1, "Loki did not start a repair: this change was already a repair. It waits for you."], "a repair is not repaired");
  await pass(back("10", "r10", null)); eq([items().length, say("10")], [1, "Loki did not start a repair: it cannot tell whether this change was already one. It waits for you."], "a run this Hub never read, after a repair here"); // plant: start when the run is unknown
  sql.query("delete from queue_items").run();
  sql.query("insert into runs (source_id, run_id, started_by, change_id, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values ('s11', 'r11', ?, 'c11', 0, 0, 0, 0, 0, 0, 0)").run(`queue:${first11}`);
  await pass(back("11", "r11", null)); eq([items().length, say("11")], [0, "Loki did not start a repair: this change was already a repair. It waits for you."], "the queue dropped the finished item"); // plant: read queue_items only
  on.delete(a);
  h11.close();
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

process.exit(bad ? 1 : 0);
