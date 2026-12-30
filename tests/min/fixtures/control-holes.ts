// Driver for tests/min/workspace.sh (its last block): the Hub's known holes (packages/control-plane/src/server/routes/holes.ts). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// Its last legs hold the doors of 13.24.0 (tools, signals, other agents, chat) and the preview, numbers and events of 13.26.0 on the same two organisations. New file: no fixture drove the holes routes. Two made-up organisations (acme: acme/api, acme/web; beta: beta/app), scans made up here, no outside call.
// Usage: bun control-holes.ts <repo root> <temp dir>
//
// Plants (each alone, its leg red, then restored): holes.ts listing without the view (the other organisation's rows appear); the scan route without orgFor (a token sends a scan
// for another organisation's repository); the decide route without mayAct (a service token decides); startFixes without the go check (a breaking group starts); the report
// cell without the formula guard; queue.ts without the scan ref check; queue.ts DEFAULT_LEASE_KINDS gaining scan (an older worker takes a scan item).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!, CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const ten = await import(join(CP, "db/tenancy.ts")), company = await import(join(CP, "db/company.ts"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const OWNER = "holes-suite-owner";
process.env["LOKI_CONTROL_ALLOW_TMP"] = "1"; // the made checkouts live in the temp folder, which a Hub does not list

let n = 0;
const hub = (queue: boolean, gh?: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>) => {
  const dir = join(T, `hub-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true });
  const app = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: false, token: OWNER, tenancy: true, queue, owner: "owner", ...(gh ? { ghImpl: gh } : {}) });
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.app.fetch });
  ten.createOrg(app.db, { id: "acme" }); ten.addProjectRepos(app.db, { orgId: "acme", repos: ["acme/api", "acme/web"] });
  ten.createOrg(app.db, { id: "beta" }); ten.addProjectRepos(app.db, { orgId: "beta", repos: ["beta/app"] });
  return { ...app, url: `http://127.0.0.1:${s.port}`, stop: () => { s.stop(true); app.close(); } };
};
type Hub = ReturnType<typeof hub>;
const api = async (h: Hub, method: string, path: string, tok: string, body?: unknown) => {
  const r = await fetch(`${h.url}${path}`, { method, headers: { authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: r.status, json, text, headers: r.headers };
};
const svc = (h: Hub, org: string, name: string, role = "admin") => ten.createToken(h.db, { orgId: org, name, role }).token as string;
const person = (h: Hub, org: string, id: string, role: string, only?: string[]) => {
  ten.createUser(h.db, { id }); ten.setMembership(h.db, { orgId: org, userId: id, role });
  if (only) company.holdTo(h.db, { org, userId: id, teams: [], repos: only, by: "suite" });
  return ten.createToken(h.db, { orgId: org, name: `t-${id}`, userId: id }).token as string;
};

const FILE = "package-lock.json";
const scan = (repo: string, commit: string, o: { holes?: { group: string; name: string; version: string; fixed: string[] }[]; sha?: string } = {}) => {
  const holes = (o.holes ?? []).map((x) => ({ group: x.group, ids: [x.group, `GHSA-aaaa-bbbb-${x.group.slice(-4).toLowerCase().padStart(4, "0")}`].sort(), ecosystem: "npm", name: x.name, version: x.version, file: FILE, severity: "high", score: null, fixed: x.fixed, symbols: [], link: "", modified: "2026-12-01T00:00:00Z" }));
  const reads = [{ path: FILE, ecosystem: "npm", state: "read", why: "", packages: 1, withheld: 0 }];
  const versions: Record<string, unknown[]> = {};
  for (const x of o.holes ?? []) for (const f of x.fixed) versions[`npm|${x.name}|${f}`] = [];
  return {
    repo, commit, at: new Date().toISOString(), packages: (o.holes ?? []).map((x) => ({ ecosystem: "npm", name: x.name, version: x.version, file: FILE, direct: true, dev: false, via: [], origin: "public" })), reach: {}, exploited: {},
    answer: { scanner: "standin", scanner_version: "1", source: "made up", source_at: "2026-12-01T00:00:00Z", head: { reads, holes }, base: null, versions, asked: holes.length, withheld: 0, sha256: o.sha ?? createHash("sha256").update(commit + repo).digest("hex") },
  };
};
const ONE = { group: "CVE-2026-1001", name: "left-pad", version: "1.0.0", fixed: ["1.0.1"] };

// A folder of the repository with one delivered change that the first production build carried, registered on the Hub.
const incidentStandIn = async () => ({
  shipCauseStandIn: async (g: Hub, repo: string, ship: { newRecord: (a: any) => any; writeRecord: (d: string, r: any) => void; shipRecordDir: (d: string) => string }) => {
    const dir = join(T, `inc-${++n}`);
    mkdirSync(dir, { recursive: true });
    const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=s", "-c", "user.email=s@invalid", ...a], { cwd: dir, encoding: "utf8" }).stdout.trim();
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", `https://github.com/${repo}.git`);
    git("commit", "-q", "--allow-empty", "-m", "paging");
    const sha = git("rev-parse", "HEAD"), at = new Date(Date.now() - 600_000), ids = { goal: null, work: null, run: null, session: null };
    const records = ship.shipRecordDir(dir);
    const rec = ship.newRecord({ repo, change: "7", pr_url: `https://github.com/${repo}/pull/7`, branch: "loki/x", base: "main", title: "Paging", head: sha, run_id: null, ids, trace_id: null, targets: ["prod"], now: at });
    ship.writeRecord(records, { ...rec, state: "watching", merge_commit: sha });
    const { appendShip, newShipId } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
    appendShip(records, { id: newShipId(at), kind: "deploy", at: at.toISOString(), target: "prod", environment: "production", commit: sha, by: "suite", data: { end: "accepted", rehearsal: false, now: { commit: sha, state: "live", healthy: true, url: null } } });
    const schema = await import(join(CP, "db/schema.ts"));
    g.db.insert(schema.localRepos).values({ sourceId: "00000000000000a1", realpath: dir, name: "inc", discoveredAt: at.toISOString() }).run();
  },
});

const h = hub(false);
const A = svc(h, "acme", "a-admin"), B = svc(h, "beta", "b-admin");
await leg("a scan is stored and found; a second with the hole absent shows it gone; a third shows it came back", async () => {
  const r1 = await api(h, "PUT", "/v1/holes/scans", A, scan("acme/api", "aaaa111", { holes: [ONE] }));
  eq(r1.status, 200, "first scan"); eq(r1.json.found.length, 1, "one found");
  const r2 = await api(h, "PUT", "/v1/holes/scans", A, scan("acme/api", "aaaa222"));
  eq(r2.json.gone.length, 1, "gone when the file was read in full");
  const r3 = await api(h, "PUT", "/v1/holes/scans", A, scan("acme/api", "aaaa333", { holes: [ONE] }));
  eq(r3.json.back.length, 1, "came back");
  const l = await api(h, "GET", "/v1/holes", A);
  eq(l.json.holes[0].state, "came back", "state"); eq(l.json.counts.came_back, 1, "counted once");
});
await leg("a rule that asks for first scans queues one for each repository of its organisation that nobody scanned, once", async () => {
  const f = hub(true), { holesTick } = await import(join(CP, "server/routes/holes.ts")), sql = f.db.$client;
  try {
    const admin = person(f, "acme", "s-admin", "admin"), rule = (o: object) => api(f, "PUT", "/v1/holes/rule", admin, o);
    const asked = () => (sql.query("select repo from queue_items where kind = 'scan' order by repo").all() as { repo: string }[]).map((r) => r.repo);
    await rule({}); holesTick(sql); eq(asked(), [], "a rule without the field queues nothing");
    await rule({ scan_new: true });
    const { stopNow, liftStop } = await import(join(CP, "server/stopper.ts")), stop = await stopNow(sql, { kind: "org", target: "acme", org: "acme", reason: null, by: "suite", driver: null });
    holesTick(sql); eq(asked(), [], "a stop queues none"); liftStop(sql, (sql.query("select id from stops").get() as { id: string }).id, "suite"); ok(stop, "stopped");
    ten.setMembership(f.db, { orgId: "acme", userId: "s-admin", role: "viewer" }); holesTick(sql); eq(asked(), [], "a lost right queues none");
    ten.setMembership(f.db, { orgId: "acme", userId: "s-admin", role: "admin" }); holesTick(sql); eq(asked(), ["acme/api", "acme/web"], "one each, and none of the other organisation");
    const rows = (await api(f, "GET", "/v1/holes", admin)).json.repos;
    ok(rows.length === 2 && rows.every((r: any) => /^First scan asked by the rule .* set\.$/.test(r.rule_say)), "the row says who asked");
    sql.query("update queue_items set state = 'failed'").run(); holesTick(sql); eq(asked().length, 2, "no second first scan after one that failed");
  } finally { f.stop(); }
});
await leg("two organisations: a person of one never gets a row of the other", async () => {
  await api(h, "PUT", "/v1/holes/scans", B, scan("beta/app", "bbbb111", { holes: [{ ...ONE, group: "CVE-2026-2002" }] }));
  const la = await api(h, "GET", "/v1/holes", A), lb = await api(h, "GET", "/v1/holes", B);
  ok(la.json.holes.every((x: { repo: string }) => x.repo.startsWith("acme/")), "acme sees only acme");
  ok(lb.json.holes.length === 1 && lb.json.holes[0].repo === "beta/app", "beta sees only beta");
  eq((await api(h, "PUT", "/v1/holes/scans", B, scan("acme/api", "cccc111", { holes: [ONE] }))).status, 403, "a scan for another organisation's repository");
  eq((await api(h, "GET", "/v1/holes/report", B)).json.rows.every((r: { repo: string }) => r.repo === "beta/app"), true, "the report is held too");
});
await leg("a person held to one repository never gets another repository's rows", async () => {
  await api(h, "PUT", "/v1/holes/scans", A, scan("acme/web", "dddd111", { holes: [{ ...ONE, group: "CVE-2026-3003" }] }));
  const tok = person(h, "acme", "wes", "admin", ["acme/web"]);
  const l = await api(h, "GET", "/v1/holes", tok);
  ok(l.json.holes.length > 0 && l.json.holes.every((x: { repo: string }) => x.repo === "acme/web"), "only acme/web");
  ok(l.json.repos.every((r: { repo: string }) => r.repo === "acme/web"), "the repository list is held too");
  eq((await api(h, "PUT", "/v1/holes/scans", tok, scan("acme/api", "eeee111"))).status, 403, "and cannot send a scan for the other");
  for (const path of ["/v1/holes/groups", "/v1/holes/report"]) { const r = await api(h, "GET", path, tok); eq(r.status, 200, path); ok(!r.text.includes("acme/api"), `${path} is held too`); }
  const other = (await api(h, "GET", "/v1/holes?repo=acme/api", A)).json.holes[0].key as string;
  eq((await api(h, "POST", `/v1/holes/${encodeURIComponent(other)}/decide`, tok, { kind: "does_not_apply", reason: "x" })).status, 404, "nor decide on its hole");
});
await leg("a decision is a person's: a service token is refused, a person's is stored and counted", async () => {
  const key = (await api(h, "GET", "/v1/holes?repo=acme/web", A)).json.holes[0].key as string;
  eq((await api(h, "POST", `/v1/holes/${encodeURIComponent(key)}/decide`, A, { kind: "does_not_apply", reason: "not used" })).status, 403, "service refused");
  const p = person(h, "acme", "ann", "admin");
  eq((await api(h, "POST", `/v1/holes/${encodeURIComponent(key)}/decide`, p, { kind: "does_not_apply", reason: "not used" })).status, 200, "person ok");
  eq((await api(h, "GET", "/v1/holes?repo=acme/web", p)).json.holes[0].state, "does not apply", "state follows");
  eq((await api(h, "POST", `/v1/holes/${encodeURIComponent(key)}/decide`, p, { kind: "accept_until", until: "2020-01-01", reason: "x" })).status, 400, "a date in the past");
  const viewer = person(h, "acme", "vic", "viewer");
  eq((await api(h, "POST", `/v1/holes/${encodeURIComponent(key)}/decide`, viewer, { kind: "does_not_apply", reason: "x" })).status, 403, "a viewer may not");
  eq((await api(h, "POST", `/v1/holes/${encodeURIComponent(key)}/decide`, p, { kind: "withdraw" })).status, 200, "withdraw");
});
await leg("the rule: an admin sets it, a viewer reads it, a viewer cannot set it; the newest counts", async () => {
  const viewer = person(h, "acme", "rae", "viewer");
  eq((await api(h, "PUT", "/v1/holes/rule", viewer, { rule: { fix_by_days: { high: 7 } } })).status, 403, "viewer cannot set");
  eq((await api(h, "PUT", "/v1/holes/rule", A, { rule: { fix_by_days: { high: 7 } } })).status, 403, "a service token cannot set");
  const admin = person(h, "acme", "ada", "admin");
  eq((await api(h, "PUT", "/v1/holes/rule", admin, { rule: { fix_by_days: { high: 7 } } })).status, 200, "admin sets");
  eq((await api(h, "PUT", "/v1/holes/rule", admin, { rule: { fix_by_days: { high: "soon" } } })).status, 400, "a wrong type is refused");
  const g = await api(h, "GET", "/v1/holes/rule", viewer);
  eq([g.json.set, g.json.rule.fix_by_days], [true, { high: 7 }], "read back");
  eq((await api(h, "GET", "/v1/holes/rule", B)).json.set, false, "another organisation has none");
});
await leg("the report is JSON or CSV with its own sha256, and a cell never reads as a formula", async () => {
  const j = await api(h, "GET", "/v1/holes/report", A), c = await api(h, "GET", "/v1/holes/report?format=csv", A);
  ok(/^[0-9a-f]{64}$/.test(j.json.sha256), "json sha");
  eq(c.headers.get("x-report-sha256"), createHash("sha256").update(c.text).digest("hex"), "csv sha");
  ok(c.text.split("\n")[0]!.includes("state"), "header");
});
await leg("with the queue off a fix cannot start, and the answer says so", async () => {
  const g = (await api(h, "GET", "/v1/holes/groups", A)).json.groups[0];
  const r = await api(h, "POST", "/v1/holes/fix", person(h, "acme", "fay", "admin"), { groups: [g.key] });
  eq(r.json.started.length, 0, "nothing started"); ok(/queue/i.test(r.json.refused[0].why), "why");
});
await leg("Needs you holds a card for a hole that came back, only for those who may see its repository", async () => {
  const a = await api(h, "GET", "/v1/needs", A), b = await api(h, "GET", "/v1/needs", B);
  ok(JSON.stringify(a.json).includes("hole:"), "acme has the card"); ok(!JSON.stringify(b.json).includes("hole:acme"), "beta has none of acme's");
});
h.stop();

const q = hub(true), QA = svc(q, "acme", "q-admin");
await leg("the rule starts safe fixes by itself: none without the number, the number a day, never a breaking one, never the same twice", async () => {
  const f = hub(true), { holesTick } = await import(join(CP, "server/routes/holes.ts"));
  const tok = svc(f, "acme", "f-admin"), boss = person(f, "acme", "asha", "admin");
  const hole = (i: number, fixed: string) => ({ group: `CVE-2026-400${i}`, name: `pkg-${i}`, version: "1.0.0", fixed: [fixed] });
  // the safe steps of one repository are one group, so three safe groups are three repositories; the fourth is a breaking step
  ten.addProjectRepos(f.db, { orgId: "acme", repos: ["acme/three", "acme/four"] });
  for (const [i, repo, fixed] of [[1, "acme/api", "1.0.1"], [2, "acme/web", "1.0.1"], [3, "acme/three", "1.0.1"], [4, "acme/four", "2.0.0"]] as const) await api(f, "PUT", "/v1/holes/scans", tok, scan(repo, `ffff11${i}`, { holes: [hole(i, fixed)] }));
  const items = () => (f.db.$client.query("select id from queue_items where kind = 'start'").all() as unknown[]).length;
  const done = () => f.db.$client.query("update queue_items set state = 'done' where kind = 'start'").run();
  const day = (d: number) => new Date(Date.now() + d * 86_400_000);
  const set = (rule: unknown) => api(f, "PUT", "/v1/holes/rule", boss, { rule });
  await set({}); holesTick(f.db.$client, day(0)); eq(items(), 0, "a rule without the field starts nothing");
  await set({ fix_safe_a_day: 2, open_at_once: 1 }); holesTick(f.db.$client, day(0)); eq(items(), 1, "open_at_once still refuses");
  await set({ fix_safe_a_day: 2 }); holesTick(f.db.$client, day(0)); eq(items(), 2, "two a day");
  done(); holesTick(f.db.$client, day(1)); eq(items(), 3, "the third the next day, and no breaking one");
  done(); holesTick(f.db.$client, day(2)); eq(items(), 3, "nothing is started twice");
  const rows = (await api(f, "GET", "/v1/holes", tok)).json.holes as { name: string; say: string }[];
  eq(rows.filter((r) => r.say.startsWith("Waits for you: the fix Loki started did not clear it.")).length, 3, "the waiting sentence");
  // a refused start keeps what the rule tried before, and a repository that left the organisation is not started
  const { setQueueSettings } = await import(join(CP, "server/routes/queue.ts")), sql = f.db.$client;
  await api(f, "PUT", "/v1/holes/scans", tok, scan("acme/api", "ffff115", { holes: [hole(1, "1.0.1"), hole(5, "1.0.1")] }));
  setQueueSettings(sql, { max_open: 0 }); holesTick(sql, day(3)); setQueueSettings(sql, { max_open: null });
  eq([items(), (sql.query("select count(*) n from hole_findings where group_key like '{%'").get() as { n: number }).n], [3, 3], "refused by the queue"); // plant: clear every claim on a refusal
  const own = (org: string) => sql.query("update project_repos set org_id = ? where repo = 'acme/api'").run(org);
  own("beta"); holesTick(sql, day(4)); eq(items(), 3, "another organisation's repository now"); // plant: no check of the organisation
  own("acme"); holesTick(sql, day(4)); eq(items(), 4, "the new hole is tried once it may be");
  // the change a fix became: its open pull request is what the row says, and it keeps the next fix of the same files waiting
  const last = (sql.query("select item_id i from hole_findings where name = 'pkg-5'").get() as { i: string }).i, url = "https://github.com/acme/api/pull/5";
  sql.query("insert into changes (change_id, repo, status, pr_url, run_count, tampered, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, decision_count, approval_count, org_id) values ('chg-5', 'acme/api', 'done', ?, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'acme')").run(url);
  sql.query("insert into pr_state (pr_url, state, checked_at) values (?, 'open', ?)").run(url, day(4).toISOString());
  sql.query("update hole_findings set change_id = 'chg-5' where item_id = ?").run(last); done();
  const say5 = async () => ((await api(f, "GET", "/v1/holes", tok)).json.holes as { name: string; say: string }[]).find((r) => r.name === "pkg-5")!.say;
  ok(/^A pull request with the fix is open/.test(await say5()), "the open pull request, not a card for a person"); // plant: no link to the change
  // merged, and a later scan still lists it: the fix did not clear it, and a hole a person set aside keeps no other package waiting
  sql.query("update pr_state set state = 'merged', merged_at = '2020-01-01T00:00:00Z' where pr_url = ?").run(url);
  ok((await say5()).startsWith("Waits for you: the fix Loki started did not clear it."), "merged and still listed");
  await api(f, "PUT", "/v1/holes/scans", tok, scan("acme/api", "ffff116", { holes: [hole(1, "1.0.1"), hole(5, "1.0.1"), hole(6, "1.0.1")] }));
  holesTick(sql, day(5)); eq(items(), 5, "the package never tried goes alone");
  f.stop();
});
await leg("a scan on request is a queue item of kind scan that the default lease does not take; a second click finds the open one", async () => {
  eq((await api(q, "POST", "/v1/holes/scan", QA, { repo: "acme/api" })).status, 403, "a service token starts nothing");
  const QP = person(q, "acme", "sol", "admin");
  const r = await api(q, "POST", "/v1/holes/scan", QP, { repo: "acme/api" });
  eq([r.status, r.json.queued], [200, true], "queued");
  eq((await api(q, "POST", "/v1/holes/scan", QP, { repo: "acme/api" })).json.item_id, r.json.item_id, "the open one");
  eq((await api(q, "POST", "/v1/holes/scan", QP, { repo: "beta/app" })).status, 403, "another organisation's repository");
  const lease = await api(q, "POST", "/v1/queue/lease", OWNER, { owner: "w1" });
  ok(!JSON.stringify(lease.json).includes("scan:acme/api"), "an older worker never receives it");
});
await leg("a breaking group does not start without a person's go; with it, a brief start item is queued", async () => {
  await api(q, "PUT", "/v1/holes/scans", QA, scan("acme/api", "ffff111", { holes: [{ group: "CVE-2026-4004", name: "big-lib", version: "1.4.0", fixed: ["2.0.0"] }] }));
  const g = (await api(q, "GET", "/v1/holes/groups", QA)).json.groups.find((x: { kind: string }) => x.kind === "breaking");
  if (!g) throw new Error("no breaking group planned");
  const r1 = await api(q, "POST", "/v1/holes/fix", person(q, "acme", "kit", "admin"), { groups: [g.key] });
  ok(/go/.test(r1.json.refused[0].why), "refused for the go");
  const p = person(q, "acme", "gus", "admin");
  eq((await api(q, "POST", `/v1/holes/${encodeURIComponent(g.key)}/decide`, p, { kind: "go_breaking" })).status, 200, "go");
  const r2 = await api(q, "POST", "/v1/holes/fix", p, { groups: [g.key] });
  eq(r2.json.started.length, 1, "started");
});
// Work that starts without a person (routes/a2a.ts, org_ready.ts, stop.ts). Plants: spentBy without the leased check (the second yes passes); a2a.ts without opts.budget;
// the PUT of org_ready.ts closing every organisation's scans; stop.ts without stopScans.
await leg("a named service stays inside its limit: its run gets the rest as its budget, and work that ran and ended with no cost on record still counts", async () => {
  const sql = q.db.$client, p = person(q, "acme", "lim", "admin"), rpc = async (id: string, text: string, taskId?: string) =>
    (await api(q, "POST", "/v1/a2a", QA, { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: id, role: "ROLE_USER", parts: [{ text }], ...(taskId ? { taskId } : {}) }, metadata: { repo: "acme/web" } } })).json;
  eq((await api(q, "PUT", "/v1/switches/a2a", p, { on: true })).status, 200, "on");
  sql.query("insert into assessments (org_id, repo, commit_sha, body, by, at) values ('acme', 'acme/web', 'c1', ?, 'suite', '2026-12-01T00:00:00Z')").run(JSON.stringify({ parts: [{ files: 40, lines: 4000 }] }));
  const one = (await rpc("s1", "add a page on shipping")).result.task.id, two = (await rpc("s2", "add a page on returned")).result.task.id;
  const caller = (sql.query("select caller from a2a_tasks where id = ?").get(one) as { caller: string }).caller;
  ok((await rpc("s3", "yes", one)).error, "a service nobody named starts nothing");
  const top = (await api(q, "GET", "/v1/expected?repo=acme/web&text=add%20a%20page%20on%20shipping", p)).json.expected.usd[1] as number, limit = (top * 1.5 + 0.02).toFixed(2);
  eq((await api(q, "PUT", "/v1/a2a/callers", p, { caller, limit_usd: limit })).status, 200, "named");
  ok((await rpc("s4", "yes", one)).result, "inside the limit");
  const item = sql.query("select q.id id, q.request request, q.trace_id = t.trace_id same from a2a_tasks t join queue_items q on q.id = t.item_id where t.id = ?").get(one) as { id: string; request: string; same: number };
  eq([Number(JSON.parse(item.request).budget), item.same], [Number(limit), 1], "the budget of the run, and one trace");
  sql.query("update queue_items set state = 'cancelled', leased_at = ?, finished_at = ? where id = ?").run("2026-12-02T00:00:00Z", "2026-12-02T00:01:00Z", item.id);
  ok(/not reported yet/.test((await rpc("s5", "yes", two)).error?.message ?? ""), "started and cancelled does not free the limit");
  eq((sql.query("select state from a2a_tasks where id = ?").get(two) as { state: string }).state, "TASK_STATE_INPUT_REQUIRED", "and the second still waits");
});
await leg("the end of one organisation's scan closes no other's, and Stop everything ends a scan on this machine", async () => {
  const sql = q.db.$client, put = (id: string, org: string, repo: string, pid: number | null) => sql.query("insert into org_scans (id, org_id, owner, repo, state, step, pid, started_at) values (?, ?, 'shared', ?, 'running', 'build', ?, '2026-12-01T00:00:00Z')").run(id, org, repo, pid);
  const state = (id: string) => (sql.query("select state from org_scans where id = ?").get(id) as { state: string }).state;
  put("sc-a", "acme", "shared/a", null); put("sc-b", "beta", "shared/b", null);
  eq((await api(q, "PUT", "/v1/org/ready", QA, { owner: "shared", rows: [], partial: true, done: true })).status, 200, "done");
  eq([state("sc-a"), state("sc-b")], ["closed", "running"], "only its own");
  const { stopScans } = await import(join(CP, "server/routes/org_ready.ts")), kid = Bun.spawn(["bash", "-c", "exec -a onboard sleep 60"]);
  await Bun.sleep(200);
  put("sc-c", "beta", "shared/c", kid.pid);
  eq(stopScans(sql, null).length, 1, "the one on another machine is named"); await kid.exited;
  eq([state("sc-c"), kid.signalCode], ["stopped", "SIGTERM"], "ended");
});
// The doors of 13.24.0 (routes/switches.ts, tools.ts, signals.ts, a2a.ts, chat.ts) on the same two organisations. Plants: tools.ts without hubOwner; signals.ts without
// the seen check, and app.ts without the /v1/signals exemption; holes.ts without on conflict; a2a.ts without the via check; chat.ts without mayStart, and without the thread check on a yes.
const door = async (tok: string, name: string) => eq((await api(q, "PUT", `/v1/switches/${name}`, tok, { on: true })).status, 200, `${name} on`);
await leg("a door is off until an admin who is a person turns it on", async () => {
  eq((await api(q, "GET", "/v1/tools", QA)).json.code, "off", "off by default");
  eq((await api(q, "PUT", "/v1/switches/tools", QA, { on: true })).status, 403, "a service token turns nothing on");
});
await leg("an admin of an organisation cannot send a secret of the Hub to a tool server, nor point one at the Hub's own machine", async () => {
  const p = person(q, "acme", "tia", "admin"); await door(p, "tools");
  eq((await api(q, "PUT", "/v1/tools", p, { name: "far", address: "https://tools.invalid/mcp", key_ref: "HUB_MODEL_API_KEY", yes: true })).json.code, "owner_only", "a secret");
  eq((await api(q, "PUT", "/v1/tools", p, { name: "near", address: "http://127.0.0.1:9/" })).json.code, "owner_only", "this machine");
  eq((await api(q, "PUT", "/v1/tools", p, { name: "plain", address: "https://tools.invalid/mcp", yes: true })).status, 200, "a server with no key");
});
await leg("a consented payment report creates one redacted example linked to its signed release", async () => {
  const g = hub(true), repo = "acme/payments", org = "acme", reviewer = person(g, org, "carol", "admin"), intake = svc(g, org, "desk", "intake");
  const old = process.env.LOKI_RECEIPT_SIGNING_KEY;
  try {
    const { generateKeyPairSync } = await import("node:crypto");
    process.env.LOKI_RECEIPT_SIGNING_KEY = String(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
    const ledger = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
    const { paymentFinding, paymentIncidents } = await import(join(ROOT, "loki-ts/src/ship/after_ship.ts"));
    const { repoId } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
    const dir = join(T, "feedback-project");
    mkdirSync(dir, { recursive: true });
    spawnSync("git", ["init", "-q", dir]);
    spawnSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/payments.git"]);
    const now = new Date(), release = "a".repeat(40), boundary = "b".repeat(64), record = ledger.shipRecordDir(dir);
    ledger.appendShip(record, { id: ledger.newShipId(now), kind: "journey", target: "payments", environment: "staging", commit: release,
      at: now.toISOString(), by: null, data: { act: "reported", observed_at: now.toISOString(), sha256: "c".repeat(64),
        boundary_sha256: boundary, payment_failure: paymentFinding(boundary, "billing", ["d".repeat(64)]) } });
    const incident = paymentIncidents(record, repoId(dir).key)[0]!.id;
    ten.addProjectRepos(g.db, { orgId: org, repos: [repo] });
    const sql = g.db.$client;
    sql.query("insert into local_repos (source_id, realpath, name, discovered_at) values ('feedback', ?, 'payments', ?)").run(dir, now.toISOString());
    eq((await api(g, "PUT", "/v1/switches/signals", reviewer, { on: true })).status, 200, "signals enabled");
    const input = { consent: true, kind: "customer_feedback", repo, incident, release, example: "wrong_amount",
      report_id: "private-reference", text: "customer name and private number" };
    const submit = (change: object) => api(g, "POST", "/v1/signals", intake, { ...input, ...change });
    eq((await submit({ consent: false })).status, 400, "consent");
    eq((await submit({ consent: undefined })).status, 400, "missing consent");
    eq((await api(g, "POST", "/v1/signals", intake, [input])).status, 400, "no fallthrough to raw signal intake");
    const raw = (type: string, body: string) => fetch(g.url + "/v1/signals", { method: "POST",
      headers: { authorization: `Bearer ${intake}`, "content-type": type }, body });
    const disguised = { ...input, id: "generic", source: "desk", consent: false };
    eq((await raw("text/plain", JSON.stringify([disguised]))).status, 400, "wrong type cannot bypass consent");
    eq((await raw("text/csv", `id,source,kind,text\n1,desk,customer_feedback,${input.text}`)).status, 400, "no raw feedback in CSV");
    const duplicateKind = JSON.stringify([disguised]).replace('"kind":"customer_feedback"', '"kind":"customer_feedback","kind":"complaint"');
    eq((await raw("application/json", duplicateKind)).status, 400, "a second kind cannot hide feedback in an array");
    eq((await raw("text/csv", `id,source,kind, KIND ,text\n1,desk,customer_feedback,complaint,${input.text}`)).status, 400, "duplicate CSV headers cannot hide feedback");
    const ambiguous = JSON.stringify(input).replace('"consent":true', '"consent":false,"consent":true');
    eq((await raw("application/json", ambiguous)).status, 400, "ambiguous consent");
    const { signalsCmd } = await import(join(ROOT, "loki-ts/src/commands/signals.ts"));
    const file = join(T, "feedback.json");
    writeFileSync(file, ambiguous, { mode: 0o600 });
    eq(await signalsCmd(["feedback", file], { LOKI_CONTROL_TOKEN: intake }, { url: g.url }), 2, "the CLI rejects ambiguous consent before redaction");
    eq(sql.query("select count(*) n from signals").get().n, 0, "no customer text in the generic store");
    eq((await submit({ repo: "beta/app" })).status, 403, "intake cannot cross tenants");
    eq((await submit({ release: "e".repeat(40) })).status, 409, "wrong release");
    const [first, copy] = await Promise.all([submit({}), submit({})]);
    eq([first.json.added + copy.json.added, first.json.repeated + copy.json.repeated, first.json.id === copy.json.id], [1, 1, true], "duplicate");
    const list = await api(g, "GET", "/v1/proposals", reviewer);
    eq(list.json.proposals.length, 1, "one proposal");
    ok(!list.text.includes(input.text) && !list.text.includes(input.report_id), "redaction");
    const decide = (id: string, args: object) => api(g, "POST", `/v1/proposals/${id}/decide`, reviewer, args);
    const queued = () => sql.query("select count(*) n from queue_items").get().n;
    const restricted = person(g, org, "other-reviewer", "admin", ["acme/web"]);
    const hidden = await api(g, "GET", "/v1/proposals", restricted);
    eq([hidden.status, hidden.json.proposals], [403, undefined], "hidden outside the repository");
    const reject = (actor: string) => api(g, "POST", `/v1/proposals/${first.json.id}/decide`, actor, { act: "reject" });
    eq([(await reject(restricted)).status, (await reject(intake)).status], [403, 403], "only a scoped person may decide");
    eq((await reject(reviewer)).status, 200, "human rejection");
    eq([queued(), sql.query("select count(*) n from runs").get().n], [0, 0], "no queue item or run");
    eq((await submit({})).json.repeated, 1, "original decision retained");
    const rejected = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals[0];
    eq([rejected.state, rejected.feedback.first_decision.state, rejected.work, rejected.work_run], ["rejected", "rejected", null, null], "replay cannot reopen a rejection");
    const next = (await submit({ report_id: "another" })).json.id;
    const preview = (await decide(next, { act: "accept", repo })).json;
    ok(preview.brief.includes(incident) && preview.brief.includes(release) && !preview.brief.includes(input.text), "signed example");
    eq((await decide(next, { act: "accept", repo: "acme/web", yes: true, seen: preview.seen })).status, 409, "the review is repository-bound");
    eq((await decide(next, { act: "accept", repo, yes: true, seen: "wrong" })).status, 409, "explicit review");
    const other = (await submit({ report_id: "separate-report" })).json.id;
    eq((await decide(other, { act: "accept", repo, yes: true, seen: preview.seen })).status, 409, "identical text cannot authorize another report");
    eq((await submit({ report_id: "another", example: "missing_payment" })).status, 409, "a report cannot replace the reviewed example");
    eq(queued(), 0, "review alone starts nothing");
    const approve = () => decide(next, { act: "accept", repo, yes: true, seen: preview.seen });
    const results = await Promise.all([approve(), approve()]);
    eq([results.map(r => r.status).sort(), queued()], [[200, 409], 1], "only one approved example");
    const accepted = results.find(r => r.status === 200)!;
    const acceptedRow = accepted.json.proposals.find((x: { id: string }) => x.id === next);
    eq([acceptedRow.state, acceptedRow.feedback.incident, acceptedRow.feedback.release, acceptedRow.feedback.team,
      acceptedRow.feedback.first_decision.work], ["accepted", incident, release, "billing", acceptedRow.work], "signed incident and first approval");
    const item = sql.query("select id, org_id, repo, request from queue_items").get();
    const request = JSON.parse(item.request);
    eq([item.id, item.org_id, item.repo, request.via, request.brief], [acceptedRow.work, org, repo, `signal:${next}`, preview.brief], "approved item carries the exact reviewed example");
    const stored = JSON.stringify(["signals", "proposals", "actions", "queue_items"].map(table => sql.query(`select * from ${table}`).all()));
    ok(!stored.includes(input.text) && !stored.includes(input.report_id), "raw customer text and identifiers never persist");
    const run = sql.query(`insert into runs (source_id,run_id,org_id,origin_repo,started_at,started_by,partial_usd,measured_sessions,
      total_sessions,input_tokens,output_tokens,last_seq,tampered) values ('worker',?,?,?,?,?,0,0,0,0,0,0,0)`);
    run.run("approved", org, repo, now.toISOString(), `queue:${item.id}`);
    run.run("other-item", org, repo, "2030-01-01", "queue:other-item");
    run.run("other-repo", org, "acme/web", "2030-01-01", `queue:${item.id}`);
    run.run("other-tenant", "beta", repo, "2030-01-01", `queue:${item.id}`);
    run.run("conflicting", org, repo, "2030-01-02", `queue:${item.id}`);
    sql.query("update runs set conflict = 1 where run_id = 'conflicting'").run();
    sql.query("update runs set change_id = 'unrelated', ended_at = '2030-01-03', verdict = 'VERIFIED' where run_id = 'other-repo'").run();
    sql.query("update queue_items set change_id = 'unrelated' where id = ?").run(item.id);
    const linked = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((x: { id: string }) => x.id === next);
    eq([linked.work_source, linked.work_run, linked.end], ["worker", "approved", null], "only the original item and authorised repository link back");
    eq((await decide(next, { act: "withdraw" })).status, 409, "observed work cannot be withdrawn as unstarted");
  } finally {
    g.stop();
    if (old === undefined) delete process.env.LOKI_RECEIPT_SIGNING_KEY;
    else process.env.LOKI_RECEIPT_SIGNING_KEY = old;
  }
});
await leg("a proposal starts only with the text the person was shown", async () => {
  const p = person(q, "acme", "sam", "admin"), I = svc(q, "acme", "a-intake", "intake"); await door(p, "signals");
  const say = "word ".repeat(100), sig = (id: string, tail: string) => [{ id, source: "desk", customer: "c1", text: `${say}${tail}`, count: 1, at: "2026-12-01T00:00:00Z" }];
  eq((await api(q, "POST", "/v1/signals", I, sig("1", "first"))).json?.added, 1, "a JSON list is taken");
  const id = (await api(q, "GET", "/v1/proposals", p)).json.proposals[0].id, at = `/v1/proposals/${id}/decide`;
  const shown = (await api(q, "POST", at, p, { act: "accept", repo: "acme/api" })).json;
  ok(shown.brief.includes("first") && shown.proposals[0].state === "proposed", "the text is shown and nothing started");
  await api(q, "POST", "/v1/signals", I, sig("2", "second"));
  eq((await api(q, "POST", at, p, { act: "accept", repo: "acme/api", yes: true, seen: shown.seen })).json.code, "changed", "text that came in later");
  const again = (await api(q, "POST", at, p, { act: "accept", repo: "acme/api" })).json;
  eq((await api(q, "POST", at, p, { act: "accept", repo: "acme/api", yes: true, seen: again.seen })).json.proposals[0].state, "accepted", "accepted");
  eq((await api(q, "GET", "/v1/proposals", p)).json.proposals[0].end, null, "work that has not ended says no end");
});
// Plant: signals.ts placer without the service branch; toSignal dropping repo.
await leg("a signal lands on the repository it names or its service is named after, and says so when it cannot", async () => {
  const p = person(q, "acme", "pia", "admin"), I = svc(q, "acme", "b-intake", "intake");
  let k = 0;
  const send = async (text: string, more: Record<string, unknown>) => (await api(q, "POST", "/v1/signals", I, [{ id: `pl-${++k}`, source: "desk", text, kind: "error", at: "2026-12-01T00:00:00Z", ...more }])).json;
  const row = async (title: string) => (await api(q, "GET", "/v1/proposals", p)).json.proposals.find((x: { title: string }) => x.title === title);
  eq((await send("invoice totals wrong", { service: "API" })).unplaced, 0, "placed by the service");
  eq([(await row("invoice totals wrong")).repo, (await row("invoice totals wrong")).place], ["acme/api", null], "lower case match");
  await send("login loops forever", { repo: "ACME/Web" });
  eq((await row("login loops forever")).repo, "acme/web", "the stored spelling");
  const lost = await send("search returns nothing", { service: "app" });
  const none = await row("search returns nothing");
  eq([none.repo, lost.unplaced], [null, 1], "another organisation's repository");
  ok(lost.say.includes("names no repository Loki knows") && none.place.startsWith("No repository is named"), "both say it");
  eq((await send("colors look odd", { kind: "complaint" })).unplaced, 0, "a complaint is not counted");
  const sql = q.db.$client, query = sql.query;
  let lists = 0;
  sql.query = ((text: string) => { if (text.startsWith("select distinct repo from project_repos")) lists++; return query.call(sql, text); }) as typeof query;
  try { await api(q, "POST", "/v1/signals", I, [1, 2, 3].map((i) => ({ id: `many-${i}`, source: "desk", text: "rows of a repository nobody connected", repo: `none/r${i}` }))); } finally { sql.query = query; }
  eq(lists, 1, "the repositories are listed once for a delivery");
  await send("invoice totals wrong", { service: "web" });
  const split = await row("invoice totals wrong");
  eq([split.repo, !!split.place], [null, true], "two signals disagree");
  ten.addProjectRepos(q.db, { orgId: "acme", repos: ["other/api"] });
  const two = await send("export times out", { service: "api" });
  q.db.$client.query("delete from project_repos where repo = 'other/api'").run();
  eq([(await row("export times out")).repo, two.unplaced], [null, 1], "two repositories of one name place nothing");
});
await leg("every open sender passes its own check, and a rule is words, never a pattern", async () => {
  const S = await import(join(ROOT, "loki-ts/src/integrations/signal.ts"));
  for (const k of ["plain", "otlp", "rule"]) eq((await S.conformance(S.SOURCES[k])).filter((c: { result: string }) => c.result !== "pass"), [], k);
  const h = new Headers({ authorization: "Bearer s" });
  eq(S.takePost(S.SOURCES.rule, h, "payment failed for order 7\nall fine", "s", "text/plain", ".* (a+)+$").error, "no line holds every word of the rule", "a pattern is only words");
  eq(S.takePost(S.SOURCES.rule, h, "Payment FAILED for order 7\npayment failed for order 9", "s", "text/plain", "payment failed")[0].count, 2, "same line, digits folded");
  const at = "2026-01-01T00:00:00.000Z";
  eq(S.readSignals(JSON.stringify([{ id: "1", source: "d", text: "t", at, kind: "nonsense", state: "resolved", measure_name: "p95", measure_value: "x" }]), "application/json"), [{ id: "1", source: "d", customer: null, text: "t", count: 1, at, state: "resolved" }], "a bad value is dropped, the row stays");
  const placed = [S.readSignals(JSON.stringify([{ id: "1", source: "d", text: "t", repo: "a/b", service: "b" }]), "application/json")[0], S.readSignals("id,source,text,repo\n1,d,t,a/b", "text/csv")[0]];
  eq([placed[0].repo, placed[0].service, placed[1].repo], ["a/b", "b", "a/b"], "repo and service are kept");
  eq(S.SOURCES.otlp.read(S.SOURCES.otlp.sample("s").body, "application/json")[0].service, "stand-in-service", "the service of a log");
});
// Plant: signals.ts decide starting a one-change incident through startBrief with via signal: (the second press then starts a second repair).
await leg("signals of one cause are one incident with one start", async () => {
  const { newRecord, writeRecord } = await import(join(ROOT, "loki-ts/src/ship/deliver.ts")), { shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts")), schema = await import(join(CP, "db/schema.ts"));
  const { shipCauseStandIn } = await incidentStandIn();
  const g = hub(true), repo = "acme/inc", sql = g.db.$client;
  const { deliveryIo } = await import(join(CP, "server/routes/ship.ts")), run = deliveryIo.run;
  deliveryIo.run = async () => ({ exit: 0, stdout: "", stderr: "" }); // the incident line runs no real command here
  try {
    const p = OWNER;
    eq((await api(g, "PUT", "/v1/switches/signals", p, { on: true })).status, 200, "on");
    await shipCauseStandIn(g, repo, { newRecord, writeRecord, shipRecordDir });
    // a source's own address names the repository; these errors arrive as OpenTelemetry logs
    const secret = "made-up-for-this-suite";
    const src = (await api(g, "PUT", "/v1/signals/sources", p, { kind: "otlp", name: "desk", repo, secret })).json.sources[0];
    const send = async (text: string, service?: string) => api(g, "POST", new URL(src.address).pathname, secret, { resourceLogs: [{ resource: { attributes: service ? [{ key: "service.name", value: { stringValue: service } }] : [] }, scopeLogs: [{ logRecords: [{ timeUnixNano: `${Date.now()}000000`, severityNumber: 17, body: { stringValue: text } }] }] }] });
    await send("paging breaks");
    await send("the list is empty");
    await send("token refused", "ghp_" + "0123456789".repeat(3) + "012345");
    const read = async () => (await api(g, "GET", "/v1/proposals", p)).json.proposals;
    const one = await read();
    eq([one.length, !!one[0].incident], [1, true], "one incident");
    ok(!String((sql.query("select group_concat(key) k from signals").get() as { k: string }).k).includes("ghp_0123"), "the key is masked");
    eq(one[0].incident.cause.changes.length, 1, "the cause is read from the checkout, not from the record folder");
    const at = `/v1/proposals/${one[0].id}/decide`;
    await api(g, "POST", at, p, { act: "reject" });
    const reopened = (await api(g, "POST", at, p, { act: "withdraw" })).json.proposals[0];
    eq([reopened.state, reopened.repo, reopened.incident.choices.find((x: { id: string }) => x.id === "repair")?.instead], ["proposed", repo, null], "a reopened incident keeps its repository and its one repair");
    const shown = (await api(g, "POST", at, p, { act: "accept", repo })).json;
    eq((await api(g, "POST", at, p, { act: "accept", repo, yes: true, seen: shown.seen })).status, 200, "accepted");
    const change = one[0].incident.cause.changes[0].change;
    ok((await api(g, "POST", "/v1/ship/delivery/repair", p, { repo, change })).status === 409, "the second start is refused");
    const via = (v: string) => (sql.query("select count(*) n from queue_items where json_extract(request, '$.via') like ?").get(v) as { n: number }).n;
    eq([via(`repair:${repo}#${change}`), via("signal:%")], [1, 0], "one repair, no signal start");
    const items = via("%");
    const resolved = (sql.query("select text, key from signals order by text").all() as { text: string; key: string }[]).map((s, i) => ({ id: `r${i}`, source: "desk", text: s.text, state: "resolved", ...(s.key.startsWith("key:") ? { key: s.key.slice(4) } : {}) }));
    eq((await api(g, "POST", "/v1/signals", p, resolved.slice(0, 1))).status, 200, "one resolved");
    eq((await read())[0].incident.well.state, "not yet", "one of three resolved is not well");
    eq((await api(g, "POST", "/v1/signals", p, resolved.slice(1))).status, 200, "resolved taken");
    eq([(await read())[0].incident.well.state, via("%")], ["well", items], "well, nothing started");
    // Complete the queued start and derive the closed item from the stopped run as a cold Hub does.
    const w = sql.query("select id, change_id c, org_id o from queue_items").get() as { id: string; c: string; o: string }, ended = new Date().toISOString();
    sql.query("update queue_items set state = 'done', finished_at = ?, updated_at = ? where id = ?").run(ended, ended, w.id);
    g.db.insert(schema.runs).values({ sourceId: "00000000000000a1", runId: "e10-paging", orgId: w.o, changeId: w.c, startedBy: `queue:${w.id}`, endedAt: ended, verdict: "STOPPED", partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 }).run();
    const { rebuildWork } = await import(join(CP, "server/work_index.ts"));
    rebuildWork(g.db);
    eq(sql.query("select state, bucket from work_index where change_id = ?").get(w.c), { state: "closed", bucket: "history" }, "the repair ended before the new signal");
    await Bun.sleep(5); // the next signal is of a later moment
    await send("paging breaks");
    const back = (await read())[0];
    eq([back.state, back.incident.again], ["proposed", true], "came back");
    ok(back.incident.choices.find((x: { id: string }) => x.id === "repair").instead, "no second repair is offered");
    const joined = (await api(g, "POST", "/v1/signals", p, [{ id: "j1", source: "desk", text: "paging breaks", kind: "error" }])).json;
    eq([joined.added, joined.proposals, joined.unplaced], [1, 0, 0], "a signal that joined the incident is not said to be lost");
  } finally { deliveryIo.run = run; g.stop(); }
});
// Plants: signals.ts take() dropping a repeated id without last_at (the second post then reads as well again); decide sending live: true for a change that is not live.
await leg("a line sent again after the take back is not well, and the choices follow the record as it is now", async () => {
  const D = await import(join(ROOT, "loki-ts/src/ship/deliver.ts")), { shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const { shipCauseStandIn } = await incidentStandIn();
  const g = hub(true), repo = "acme/inc2", p = OWNER, secret = "made-up-for-this-suite";
  let records = "";
  try {
    eq((await api(g, "PUT", "/v1/switches/signals", p, { on: true })).status, 200, "on");
    await shipCauseStandIn(g, repo, { newRecord: D.newRecord, writeRecord: (d: string, r: unknown) => { records = d; D.writeRecord(d, r); }, shipRecordDir });
    const src = (await api(g, "PUT", "/v1/signals/sources", p, { kind: "rule", name: "lines", repo, secret, rule: "payment failed" })).json.sources[0];
    const post = async () => (await fetch(`${g.url}${new URL(src.address).pathname}`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "text/plain" }, body: "payment failed for order 7" })).json() as Promise<{ added: number; repeated: number }>;
    eq((await post()).added, 1, "taken");
    await Bun.sleep(5);
    D.writeRecord(records, { ...D.readRecords(records)[0], state: "taken_back", ended_at: new Date().toISOString() });
    await Bun.sleep(5);
    eq((await post()).repeated, 1, "counted once");
    const one = (await api(g, "GET", "/v1/proposals", p)).json.proposals[0];
    eq([one.incident.well.state, one.incident.choices.map((x: { id: string }) => x.id)], ["not yet", ["repair"]], "not well, and nothing left to take back");
    const brief = (await api(g, "POST", `/v1/proposals/${one.id}/decide`, p, { act: "accept", repo })).json.brief as string;
    ok(brief.includes("was taken back"), "the brief says the change is not live");
  } finally { g.stop(); }
  const { repairBrief } = await import(join(CP, "server/follow.ts"));
  const long = repairBrief(repo, "7", "Paging", "live", true, "> words\n".repeat(4000)) as string;
  ok(long.length <= 8000 && long.endsWith("</untrusted-signals>"), "many signals still make a brief the queue takes");
});
await leg("imported findings follow a repository that moves to another organisation", async () => {
  const sarif = { version: "2.1.0", runs: [{ tool: { driver: { name: "lint" } }, results: [{ ruleId: "r1", message: { text: "a finding" }, locations: [{ physicalLocation: { artifactLocation: { uri: "a.js" }, region: { startLine: 1 } } }] }] }] };
  eq((await api(q, "PUT", "/v1/holes/imports", OWNER, { repo: "gone/lib", sarif })).status, 200, "first");
  ten.createOrg(q.db, { id: "beta2" }); ten.addProjectRepos(q.db, { orgId: "beta2", repos: ["gone/lib"] });
  eq((await api(q, "PUT", "/v1/holes/imports", OWNER, { repo: "gone/lib", sarif })).status, 200, "after the move");
  eq((await api(q, "GET", "/v1/holes/imported", svc(q, "beta2", "b2-admin"))).json.rows.length, 1, "beta2 has it");
});
await leg("cancelling an agent's task does not stop the same work somebody else started", async () => {
  const p1 = person(q, "acme", "ann", "admin"), p2 = person(q, "acme", "bob", "admin"); await door(p1, "a2a");
  const rpc = async (tok: string, method: string, params: unknown) => (await api(q, "POST", "/v1/a2a", tok, { jsonrpc: "2.0", id: 1, method, params })).json;
  const msg = (id: string, text: string, more = {}) => ({ message: { messageId: id, role: "ROLE_USER", parts: [{ text }], ...more }, metadata: { repo: "acme/web" } });
  const ids: string[] = [];
  for (const p of [p1, p2]) {
    const t = (await rpc(p, "SendMessage", msg("m1", "add a page about shipping"))).result.task;
    eq(t.status.state, "TASK_STATE_INPUT_REQUIRED", "waits for a yes");
    await rpc(p, "SendMessage", msg("m2", "yes", { taskId: t.id })); ids.push(t.id);
  }
  ok((await rpc(p2, "CancelTask", { id: ids[1] })).error, "the second task does not stop the first's work");
  eq((await rpc(p1, "GetTask", { id: ids[0] })).result.status.state, "TASK_STATE_SUBMITTED", "still queued");
});
await leg("chat answers and starts only for a matched person with the right to, and leaves other people's yes alone", async () => {
  const env = process.env, { startStandInChat } = await import(join(ROOT, "loki-ts/src/integrations/chat_stand_in.ts"));
  env.LOKI_CHAT_ADAPTER = "stand-in"; env.LOKI_CHAT_SLACK_SIGNING_SECRET = "made-up-for-this-suite";
  const chat = startStandInChat(env); env.LOKI_CHAT_STAND_IN_URL = chat.url;
  const said = async (n: number) => { for (let i = 0; i < 100 && chat.posts.length < n; i++) await Bun.sleep(20); eq(chat.posts.length, n, "posts"); return chat.posts[n - 1]?.text ?? ""; };
  try {
    await door(OWNER, "chat"); person(q, "main", "mem", "member");
    eq((await api(q, "PUT", "/v1/chat/people", OWNER, { chat_user: "U1", person: "nobody here" })).json.code, "no_person", "a name of nobody");
    eq((await api(q, "PUT", "/v1/chat/people", OWNER, { chat_user: "U1", person: "mem" })).status, 200, "matched");
    await chat.mention(q.url, { user: "U1", text: "yes", thread: "9.9" });
    await chat.mention(q.url, { user: "U2", text: "what is running", thread: "1.1" }); ok(/not matched/.test(await said(1)), "a stranger is not answered");
    await chat.mention(q.url, { user: "U1", text: "start some/repo fix the page", thread: "2.2" }); ok(/may not start/.test(await said(2)), "a member may not start work");
    eq((await chat.mention(q.url, { user: "U1", text: "yes", wrongSignature: true })).status, 401, "a wrong signature");
  } finally { chat.stop(); }
});
// An ordinary Hub: on this machine only, its queue off. Plants: the claim without "item_id is null" (two starts); why() without stoppedFor (a stopped Hub starts); prior() answering
// false always (a line left by a stopped Hub starts a second time); sayEnds in chat.ts without its "not exists" (the end is said twice); newestOf reading only kind 'start', or
// without "at <= ?" (a yes starts a plan it was not said to).
// Plants, each alone: startFixes or holesPass asking ctx.queue alone; heldHere not read in holesFixPass.
await leg("with the queue off a fix and a scan run on this machine, one repository's run at a time", async () => {
  const dir = join(T, "fix-here"), repo = join(dir, "repo"); mkdirSync(repo, { recursive: true });
  for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/main/fix.git"]]) Bun.spawnSync(["git", "-C", repo, ...a]);
  const begun: { argv: string[]; env: Record<string, string> }[] = [];
  const app = createApp({ dbPath: join(dir, "control.db"), repoDir: repo, answerDir: join(dir, "a"), loopbackOnly: true, token: OWNER, tenancy: true, queue: false, owner: "owner",
    spawnImpl: (async (argv: string[], _cwd: string, _onExit: unknown, e: Record<string, string> = {}) => { begun.push({ argv, env: e }); return { pid: 4_000_000 + begun.length }; }) as never });
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.app.fetch }), l = { ...app, url: `http://127.0.0.1:${s.port}`, stop: () => { s.stop(true); app.close(); } };
  const { holesTick } = await import(join(CP, "server/routes/holes.ts")), sql = l.db.$client, later = (h: number) => new Date(Date.now() + h * 3_600_000);
  try {
    eq((await api(l, "PUT", "/v1/holes/scans", OWNER, scan("main/fix", "bbbb111", { holes: [ONE] }))).status, 200, "a scan");
    const g = (await api(l, "GET", "/v1/holes/groups", OWNER)).json.groups[0];
    eq(g.actions.length, 1, "Fix is offered");
    const r = (await api(l, "POST", "/v1/holes/fix", OWNER, { groups: [g.key] })).json;
    const item = sql.query("select id from queue_items").get() as { id: string };
    eq([r.started.length, begun.length, begun[0]?.env.LOKI_STARTED_BY], [1, 1, `queue:${item.id}`], "started here");
    eq((await api(l, "GET", "/v1/holes/groups", OWNER)).json.groups[0].running, true, "and shown as running");
    holesTick(sql, later(24 * 30)); await Bun.sleep(100);
    holesTick(sql, later(24 * 30)); await Bun.sleep(100);
    eq(begun.slice(1).map((b) => b.argv.slice(1).join(" ")), ["control holes scan main/fix"], "one rescan by this machine's own command, once in its time");
  } finally { l.stop(); }
});
await leg("with the queue off a yes in chat or in Talk starts the work on this machine once, under the person who said it, and the thread hears the end", async () => {
  const env = process.env, home = env.HOME, dir = join(T, "local"), repo = join(dir, "repo"); mkdirSync(repo, { recursive: true }); env.HOME = dir;
  for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/main/site.git"]]) Bun.spawnSync(["git", "-C", repo, ...a]);
  const begun: { cwd: string; env: Record<string, string>; exit: (code: number) => void }[] = [];
  const app = createApp({ dbPath: join(dir, "control.db"), repoDir: repo, answerDir: join(dir, "a"), loopbackOnly: true, token: OWNER, tenancy: true, queue: false, owner: "owner",
    spawnImpl: (async (_argv: string[], cwd: string, onExit: (code: number) => void, e: Record<string, string>) => { begun.push({ cwd, env: e, exit: onExit }); return { pid: 4_000_000 + begun.length }; }) as never });
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.app.fetch }), l = { ...app, url: `http://127.0.0.1:${s.port}`, stop: () => { s.stop(true); app.close(); } };
  const { startStandInChat } = await import(join(ROOT, "loki-ts/src/integrations/chat_stand_in.ts"));
  env.LOKI_CHAT_ADAPTER = "stand-in"; env.LOKI_CHAT_SLACK_SIGNING_SECRET = "made-up-for-this-suite";
  const chat = startStandInChat(env); env.LOKI_CHAT_STAND_IN_URL = chat.url;
  const said = async (like: RegExp, n = 1): Promise<string> => { for (let i = 0; i < 500; i++) { const got = chat.posts.filter((p: { text: string }) => like.test(p.text)); if (got.length >= n) return got[n - 1]!.text; await Bun.sleep(20); } throw new Error(`the thread never heard ${like}: ${JSON.stringify(chat.posts)}`); };
  const sqlite = l.db.$client, org = (sqlite.query("select id from orgs where owner = 1").get() as { id: string }).id;
  try {
    eq((await api(l, "PUT", "/v1/switches/chat", OWNER, { on: true })).status, 200, "chat on");
    person(l, org, "ann", "admin"); person(l, org, "bob", "admin");
    for (const [u, p] of [["U1", "ann"], ["U2", "bob"]]) eq((await api(l, "PUT", "/v1/chat/people", OWNER, { chat_user: u, person: p })).status, 200, "matched");
    await chat.mention(l.url, { user: "U1", text: "start main/other fix the page", thread: "1.1" });
    ok(/^Nothing was started\. main\/other has no folder .* add it under Repositories/.test(await said(/main\/other/)), "no folder: said with the next step");
    await chat.mention(l.url, { user: "U1", text: "start main/site fix the page", thread: "2.2" }); await said(/^Plan: start work on main\/site/);
    eq(begun.length, 0, "nothing before the yes");
    await chat.mention(l.url, { user: "U2", text: "yes", thread: "2.2" }); await said(/Nothing of yours waits/);
    eq(begun.length, 0, "another person's yes starts nothing");
    await Promise.all([chat.mention(l.url, { user: "U1", text: "yes", thread: "2.2" }), chat.mention(l.url, { user: "U1", text: "Yes!", thread: "2.2" })]);
    ok(/^Started: [^\n]*It runs on the computer that runs this Hub: here-/.test(await said(/^Started/)), "started, with the id of the work"); await Bun.sleep(100);
    eq([begun.length, begun[0]!.cwd.endsWith("/local/repo"), begun[0]!.env.LOKI_ACTOR], [1, true, "ann"], "two yeses, one start, as the person");
    const work = begun[0]!.env.LOKI_CHANGE_ID!;
    ok((await api(l, "GET", `/v1/chat/thread?work=${encodeURIComponent(work)}`, OWNER)).json.lines.length >= 4, "the page of the work shows the thread");
    begun[0]!.exit(1);
    ok(/^No run began: .* Send your start line again/.test(await said(/^No run began/)), "the end reaches the thread"); await Bun.sleep(5500);
    eq(chat.posts.filter((p: { text: string }) => /^No run began/.test(p.text)).length, 1, "said once");
    // a Hub that stopped between the yes and the start: the line is not stuck, and nothing starts by itself
    sqlite.query("insert into chat_lines(id, org_id, adapter, channel, thread, chat_user, person, kind, text, work, item_id, trace_id, at) values('chl_left', ?, 'stand-in', 'C0PUBLIC', '3.3', 'U1', 'ann', 'start', 'start main/site fix it', 'here-chl_left', 'here-chl_left', 't', ?)").run(org, new Date().toISOString());
    await said(/^No run began, because this Hub was stopped/); eq(begun.length, 1, "not started a second time");
    // Talk, by the same road
    const plan = (await api(l, "POST", "/v1/talk", OWNER, { text: "start main/site make it blue" })).json, line = plan.lines.find((x: { waits: unknown }) => x.waits);
    const yes = () => api(l, "POST", "/v1/talk", OWNER, { thread: plan.thread, yes: true, shown: line.waits.shown }), two = await Promise.all([yes(), yes()]);
    eq([begun.length, two.some((r) => /Started/.test(r.json.say))], [2, true], "Talk starts once");
    ok((await api(l, "GET", `/v1/chat/thread?work=${encodeURIComponent(begun[1]!.env.LOKI_CHANGE_ID!)}`, OWNER)).json.lines.length >= 3, "and its work shows the lines");
    begun[1]!.exit(1); await Bun.sleep(50);
    const read = async () => (await api(l, "GET", `/v1/talk?thread=${plan.thread}`, OWNER)).json.lines.filter((x: { text: string }) => /^No run began/.test(x.text)).length;
    eq([await read(), await read()], [1, 1], "Talk hears the end once");
    // 13.41.0: a start without the repository asks which when there are several, and an issue named with no words waits as the issue. Plant: planUnnamed taking repos[0]
    ten.addProjectRepos(l.db, { orgId: org, repos: ["main/site", "main/other"] });
    const which = (await api(l, "POST", "/v1/talk", OWNER, { text: "start paint it red" })).json;
    eq([which.lines.some((x: { waits: unknown }) => x.waits), which.pick?.goal, which.pick?.repos.includes("main/site"), which.pick?.repos.includes("main/other")], [false, "paint it red", true, true], "both are offered and nothing waits");
    eq((await api(l, "POST", "/v1/talk", OWNER, { thread: which.thread, yes: true, shown: "x" })).json.code, "nothing_waits", "a yes starts nothing");
    eq((await api(l, "POST", "/v1/talk", OWNER, { text: "start main/site#4" })).json.lines.find((x: { waits: unknown }) => x.waits)?.waits.issue, "main/site#4", "the issue itself waits");
    const { startLine } = await import(join(CP, "server/routes/chat.ts"));
    eq(["#4", "#4 and the footer", "#4th try", "paint"].map((w) => startLine("a/b", w)), ["start a/b#4", "start a/b#4 and the footer", "start a/b #4th try", "start a/b paint"], "an issue number with no repository is the issue of the one that is used");
    await chat.mention(l.url, { user: "U1", text: "start paint it red", thread: "7.7" }); await said(/^Which repository\? .*main\/other, main\/site/);
    // a yes is for the newest line only: a refused merge leaves nothing to say yes to, and a yes written before a line says nothing about it
    await chat.mention(l.url, { user: "U1", text: "start main/site older plan", thread: "5.5" }); await said(/^Plan: start work on main\/site: older plan/); await Bun.sleep(1100);
    await chat.mention(l.url, { user: "U1", text: "merge main/site#7", thread: "5.5" }); await said(/^The Hub knows no pull request of this change/);
    await chat.mention(l.url, { user: "U1", text: "yes", thread: "5.5" }); await said(/^Nothing of yours waits/, 2);
    sqlite.query("insert into chat_lines(id, org_id, adapter, channel, thread, chat_user, person, kind, text, work, item_id, trace_id, at) values('chl_later', ?, 'stand-in', 'C0PUBLIC', '6.6', 'U1', 'ann', 'start', 'start main/site written after the yes', null, null, 't', ?)").run(org, new Date(Date.now() + 3_600_000).toISOString());
    await chat.mention(l.url, { user: "U1", text: "yes", thread: "6.6" }); await said(/^Nothing of yours waits/, 3); eq(begun.length, 2, "neither yes started or merged anything");
    // Stop everything, between the plan and the yes
    await chat.mention(l.url, { user: "U1", text: "start main/site one more", thread: "4.4" }); await said(/^Plan: start work on main\/site: one more/);
    const { stopNow } = await import(join(CP, "server/stopper.ts")); await stopNow(sqlite, { kind: "all", target: "all", org: null, reason: null, by: "suite", driver: null });
    await chat.mention(l.url, { user: "U1", text: "yes", thread: "4.4" }); const refusal = await said(/^Nothing was started: .*stopped/);
    eq(begun.length, 2, "a stopped Hub starts nothing");
    // The stand-in receives the post before the Hub records its reply. Close only after that write.
    const recorded = () => sqlite.query("select 1 from chat_lines where org_id = ? and thread = '4.4' and chat_user = 'loki' and kind = 'refused' and text = ?").get(org, refusal);
    for (let i = 0; i < 500 && !recorded(); i++) await Bun.sleep(20);
    ok(recorded(), "the Hub recorded the stop reply in the right thread");
  } finally { chat.stop(); l.stop(); env.HOME = home; }
});
await leg("a question from chat asks the model for a short answer with no table, and no answer names a page that is not there", async () => {
  const { buildPrompt, fromChat } = await import(join(CP, "ask/prompt.ts")), o = { history: [], question: "what is waiting" };
  const plain = buildPrompt(o), chat = fromChat.run(true, () => buildPrompt(o));
  ok(!/team chat, so/.test(plain) && /about ten short lines/.test(chat) && /never a table/.test(chat) && /Leave run ids out/.test(chat), "only for chat");
  ok(!/Compose page/.test(plain) && /start owner\/name and then the goal/.test(plain), "how work is started");
});
// The parts of 13.26.0 (routes/preview.ts, numbers.ts, events.ts). Plants: preview.ts without the text check, and WAITS without its second half; numbers.ts and events.ts
// without hubOwner; numbers.ts without the not live check; events.ts reading from cursor_at alone.
const mainOrg = () => (q.db.$client.query("select id from orgs where owner = 1").get() as { id: string }).id;
await leg("a change pointed at in a preview starts once, for a person, with the text and the repository shown", async () => {
  await door(OWNER, "preview");
  const S = svc(q, mainOrg(), "m-agent"), work = "w-point", sql = q.db.$client;
  const id = (await api(q, "PUT", "/v1/preview", S, { state: "up", repo: "main/site", address: "http://127.0.0.1:4100", work })).json.id;
  const pt = (await api(q, "PUT", "/v1/preview/points", S, { preview_id: id, route: "/", element: "h1", text: "make it shorter" })).json.id, at = `/v1/preview/points/${pt}/decide`;
  const point = async () => (await api(q, "GET", `/v1/preview?work=${work}`, OWNER)).json.points[0];
  const p = await point();
  eq([p.repo, p.state], ["main/site", "said"], "the repository is shown");
  eq((await api(q, "POST", at, S, { yes: true, shown: p.seen })).json.code, "person_only", "an agent says no yes");
  eq((await api(q, "POST", at, OWNER, { yes: true, shown: "0".repeat(64) })).json.code, "text_changed", "another text");
  sql.query("update preview_points set state = 'started' where id = ?").run(pt);
  eq((await point()).state, "said", "a yes the Hub stopped on still waits");
  const item = (await api(q, "POST", at, OWNER, { yes: true, shown: p.seen })).json.item_id;
  ok(item, "started");
  eq((await api(q, "POST", at, OWNER, { yes: true, shown: p.seen })).json.code, "decided", "once");
});
await leg("an admin who does not own the Hub sends none of its secrets to a number source or an events address", async () => {
  const p = person(q, mainOrg(), "adm", "admin");
  for (const near of [{ address: "https://192.0.2.1/", key_ref: "HUB_MODEL_API_KEY" }, { address: "http://127.0.0.1:9/" }])
    eq((await api(q, "PUT", "/v1/numbers/sources", p, { name: "m", ...near })).json.code, "owner_only", `a source: ${near.address}`);
  eq((await api(q, "PUT", "/v1/events/out", p, { address: "http://127.0.0.1:9/" })).json.code, "owner_only", "events to this machine");
  eq((await api(q, "PUT", "/v1/events/out", p, { address: "http://127.0.0.1:9/", secret_ref: "HUB_MODEL_API_KEY" })).json.code, "owner_only", "a secret for events");
});
await leg("a number is not read for a change that is not live yet", async () => {
  await door(OWNER, "numbers");
  const source = (await api(q, "PUT", "/v1/numbers/sources", OWNER, { name: "near", address: "http://127.0.0.1:9/" })).json.sources[0].id;
  const id = (await api(q, "PUT", "/v1/numbers", OWNER, { source, repo: "main/site", query: "up", window_min: 5, live_at: "2999-01-01T00:00:00Z" })).json.watched[0].id;
  eq((await api(q, "POST", `/v1/numbers/${id}/read`, OWNER, {})).json.code, "not_live", "refused");
});
await leg("a watched number reads itself once, a window after delivery put its change live, and never with the switch off", async () => {
  const { numbersTick, noteLive } = await import(join(CP, "server/routes/numbers.ts")), sql = q.db.$client;
  let asked = 0, up = true;
  const src = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (asked++, up ? Response.json({ status: "success", data: { resultType: "scalar", result: [0, "4"] } }) : new Response("no", { status: 500 })) });
  try {
    await door(OWNER, "numbers");
    const source = (await api(q, "PUT", "/v1/numbers/sources", OWNER, { name: "own", address: `http://127.0.0.1:${src.port}/` })).json.sources.find((s: { name: string }) => s.name === "own").id;
    const watch = async (query: string): Promise<string> => { await api(q, "PUT", "/v1/numbers", OWNER, { source, repo: "main/itself", query, window_min: 5 }); return (sql.query("select id from watched_numbers where query = ?").get(query) as { id: string }).id; };
    const row = (id: string) => sql.query("select state, live_at from watched_numbers where id = ?").get(id) as { state: string; live_at: string | null };
    const one = await watch("first"), ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    await numbersTick(sql); eq([asked, row(one).state], [0, "watching"], "not live yet");
    noteLive(sql, mainOrg(), "main/other", ago(9)); eq(row(one).live_at, null, "another repository");
    const live = ago(6); noteLive(sql, mainOrg(), "main/itself", live); noteLive(sql, mainOrg(), "main/itself", ago(1)); eq(row(one).live_at, live, "the first time stands");
    const set = (state: string) => sql.query("update org_switches set state = ? where org_id = ? and name = 'numbers'").run(state, mainOrg());
    set("off"); await numbersTick(sql); eq(asked, 0, "the switch is off");
    set("on"); await numbersTick(sql); eq([asked, row(one).state], [2, "read"], "before and after");
    await numbersTick(sql); eq(asked, 2, "once");
    up = false; const two = await watch("second"); noteLive(sql, mainOrg(), "main/itself", ago(6));
    await numbersTick(sql); const after = asked; eq(row(two).state, "failed", "a source that fails");
    await numbersTick(sql); eq(asked, after, "a failed read is a person's");
  } finally { src.stop(true); }
});
await leg("a number watched for every change gets one new row for each later live time, until a person stops it", async () => {
  const { numbersTick, noteLive } = await import(join(CP, "server/routes/numbers.ts")), sql = q.db.$client, org = mainOrg();
  let asked = 0;
  const src = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (asked++, Response.json({ status: "success", data: { resultType: "scalar", result: [0, "4"] } })) });
  try {
    await door(OWNER, "numbers");
    const source = (await api(q, "PUT", "/v1/numbers/sources", OWNER, { name: "each", address: `http://127.0.0.1:${src.port}/` })).json.sources.find((s: { name: string }) => s.name === "each").id;
    const rows = (query: string) => sql.query("select id, state, live_at, every_change from watched_numbers where query = ? order by rowid").all(query) as { id: string; state: string; live_at: string | null; every_change: number }[];
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString(), live = (at: string) => noteLive(sql, org, "main/each", at);
    await api(q, "PUT", "/v1/numbers", OWNER, { source, repo: "main/each", query: "plain_once", window_min: 5 });
    await api(q, "PUT", "/v1/numbers", OWNER, { source, repo: "main/each", query: "each_time", window_min: 5, every_change: true });
    const first = ago(30), second = ago(20), third = ago(10);
    live(first); live(second);
    eq([rows("plain_once").length, rows("each_time").map((r) => [r.live_at, r.every_change])], [1, [[first, 0], [second, 1]]], "a second change while the first still waits");
    live(second); live(first); eq(rows("each_time").length, 2, "the same time and an earlier one make none");
    const set = (state: string) => sql.query("update org_switches set state = ? where org_id = ? and name = 'numbers'").run(state, org);
    set("off"); await numbersTick(sql); eq(asked, 0, "the switch is off");
    set("on"); for (let i = 0; i < 4; i++) await numbersTick(sql);
    eq([rows("each_time").map((r) => r.state), asked], [["read", "read"], 6], "each row is read once");
    const last = rows("each_time")[1]!.id, at = `/v1/numbers/${last}/every`;
    eq((await api(q, "POST", at, svc(q, org, "m-every"), { on: false })).status, 403, "a service");
    eq((await api(q, "POST", at, OWNER, { on: false })).status, 200, "a person stops it");
    live(third); eq(rows("each_time").length, 2, "the chain ended");
  } finally { src.stop(true); }
});
// A Hub that others reach has every address of a Hub on one computer, but for those that touch the computer itself: files, folders, processes, its sign-in. Plant: events.ts put on ctx.act.
await leg("what only writes in the Hub's own store can be set on a Hub that others reach too", () => {
  const HERE = /^(POST \/v1\/(import|start\/check|repos\/(add|remote)|checkpoints(\/:id\/rollback)?|focus|knowledge\/sync|control\/:action|service\/(restart|stop)|sessions|share\/link|backup)|PUT \/v1\/(config|workspace|repo\/instructions|share)|DELETE \/v1\/focus|(PUT|DELETE) \/v1\/knowledge\/folder\/file|DELETE \/v1\/runs\/:source\/:run|POST \/v1\/runs\/:source\/:run\/(resume|publish|ready|stop-after-step|undo)|POST \/v1\/(ship|contract|programs)(\/.*)?)$/;
  const routes = (loopbackOnly: boolean): string[] => { const dir = join(T, `routes-${loopbackOnly}`); mkdirSync(join(dir, "repo"), { recursive: true }); const a = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly, token: OWNER, tenancy: true, queue: true, owner: "owner" }); try { return a.app.routes.map((r) => `${r.method} ${r.path}`).filter((r) => !/^(ALL|GET) /.test(r)); } finally { a.close(); } };
  const far = new Set(routes(false)), near = routes(true);
  ok(near.length > 100, `only ${near.length} changing routes read`);
  eq([...new Set(near.filter((r) => !far.has(r) && !HERE.test(r)))], [], "answers 404 on a Hub that others reach");
});
await leg("what happened while events out was off is not sent when it comes on", async () => {
  const got: { type: string; subject: string }[] = [], to = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (r) => { got.push(await r.json() as never); return new Response(null, { status: 204 }); } });
  const { recordAction } = await import(join(CP, "server/audit.ts")), act = (target: string) => recordAction(q.db.$client, { actor: "suite", kind: "suite.act", target, result: "ok", org: mainOrg() });
  try {
    eq((await api(q, "PUT", "/v1/events/out", OWNER, { address: `http://127.0.0.1:${to.port}/` })).status, 200, "set");
    act("while-off"); await Bun.sleep(20); await door(OWNER, "events_out"); await Bun.sleep(20); act("while-on");
    for (let i = 0; i < 150 && !got.some((e) => e.subject === "while-on"); i++) await Bun.sleep(100);
    eq([got.some((e) => e.subject === "while-on"), got.some((e) => e.subject === "while-off")], [true, false], "only what came after");
  } finally { to.stop(true); }
});
await leg("Decide the same takes an earlier decision over, under the presser's name, and never for an agent", async () => {
  const d = hub(false), agent = svc(d, "acme", "d-admin"), first = person(d, "acme", "d-first", "admin"), second = person(d, "acme", "d-second", "admin");
  try {
    await api(d, "PUT", "/v1/holes/scans", agent, scan("acme/api", "dddd111", { holes: [ONE] }));
    await api(d, "PUT", "/v1/holes/scans", agent, scan("acme/web", "dddd222", { holes: [ONE] }));
    const rows = async (tok: string) => (await api(d, "GET", "/v1/holes", tok)).json.holes;
    const api_ = (await rows(first)).find((r: any) => r.repo === "acme/api");
    eq((await api(d, "POST", `/v1/holes/${encodeURIComponent(api_.key)}/decide`, first, { kind: "does_not_apply", reason: "not used" })).status, 200, "first decision");
    const web = (await rows(second)).find((r: any) => r.repo === "acme/web"), same = web.actions.find((a: any) => a.id === "decide_same");
    eq([same?.label, same?.body], ["Decide the same", { kind: "does_not_apply", reason: "Same as in acme/api: not used" }], "the button");
    eq((await api(d, "POST", same.path, agent, same.body)).status, 403, "an agent is refused");
    eq((await api(d, "POST", same.path, second, same.body)).status, 200, "a person");
    const rowsNow = d.db.$client.query("select by from hole_decisions where finding_key = ?").all(web.key) as { by: string }[];
    eq(rowsNow.length, 1, "one decision row");
    ok(rowsNow[0]!.by.includes("d-second"), `under the presser's name: ${rowsNow[0]!.by}`);
    ok(!(await rows(second)).find((r: any) => r.repo === "acme/web").actions.some((a: any) => a.id === "decide_same"), "gone once decided");
  } finally { d.stop(); }
});
// Plants, not yet planted: a2a.ts without the way back to waiting after a start that never began; the claim without "state = 'TASK_STATE_INPUT_REQUIRED'" (two yeses, two starts).
await leg("with the queue off a yes to another agent's task starts it on this machine once, and a start that never began leaves the task waiting for a yes", async () => {
  const dir = join(T, "a2a-here"), repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/main/shop.git"]]) Bun.spawnSync(["git", "-C", repo, ...a]);
  let refuse = true, begun = 0;
  const app = createApp({ dbPath: join(dir, "control.db"), repoDir: repo, answerDir: join(dir, "a"), loopbackOnly: true, token: OWNER, tenancy: true, queue: false, owner: "owner",
    spawnImpl: (async () => { if (refuse) return { error: "could not start loki" }; begun++; return { pid: 4_000_000 + begun }; }) as never });
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.app.fetch }), l = { ...app, url: `http://127.0.0.1:${s.port}`, stop: () => { s.stop(true); app.close(); } };
  const sql = l.db.$client, org = (sql.query("select id from orgs where owner = 1").get() as { id: string }).id;
  try {
    eq((await api(l, "PUT", "/v1/switches/a2a", OWNER, { on: true })).status, 200, "on");
    const ann = person(l, org, "ann", "admin");
    const rpc = async (method: string, params: unknown) => (await api(l, "POST", "/v1/a2a", ann, { jsonrpc: "2.0", id: 1, method, params })).json;
    const msg = (id: string, text: string, more = {}) => ({ message: { messageId: id, role: "ROLE_USER", parts: [{ text }], ...more }, metadata: { repo: "main/shop" } });
    const task = (await rpc("SendMessage", msg("m1", "add a page about shipping"))).result.task;
    const state = async (): Promise<string> => (await rpc("GetTask", { id: task.id })).result.status.state;
    const items = () => sql.query("select state, lease_owner o from queue_items").all();
    await rpc("SendMessage", msg("m2", "yes", { taskId: task.id }));
    eq([await state(), items(), begun], ["TASK_STATE_INPUT_REQUIRED", [], 0], "a start that never began");
    refuse = false;
    await rpc("SendMessage", msg("m3", "yes", { taskId: task.id }));
    await rpc("SendMessage", msg("m4", "yes", { taskId: task.id }));
    eq([items(), begun], [[{ state: "leased", o: "this-computer" }], 1], "two yeses, one start on this computer");
    ok((await rpc("CancelTask", { id: task.id })).error, "a cancel before the run is known says so");
    eq(items().length, 1, "and ends nothing");
    const cut = (await rpc("SendMessage", msg("m5", "add a page about returns"))).result.task;
    sql.query("update a2a_tasks set state = 'TASK_STATE_SUBMITTED' where id = ?").run(cut.id);
    const said = (await rpc("SendMessage", msg("m6", "yes", { taskId: cut.id }))).result.task;
    ok(said.status.message.parts[0].text.startsWith("The start of this work was cut off."), "a claim a crash left behind does not ask for a yes");
    eq([items().length, begun, (await rpc("CancelTask", { id: cut.id })).result.status.state], [1, 1, "TASK_STATE_CANCELED"], "it starts nothing and can be cancelled");
  } finally { l.stop(); }
});
await leg("one press opens a change once: not with the switch off, for a token or under a stop, and the preview ends with its work", async () => {
  const pr = "https://github.com/main/site/pull/41";
  const h = hub(true, async () => ({ code: 0, stdout: JSON.stringify([{ number: 41, headRefName: "loki/issue-3", body: "Closes #3", url: pr, isDraft: false, headRepositoryOwner: { login: "main" } }]), stderr: "" }));
  try {
    const sql = h.db.$client, org = (sql.query("select id from orgs where owner = 1").get() as { id: string }).id, S = svc(h, org, "s-agent");
    const { syncWork } = await import(join(CP, "server/work_index.ts"));
    sql.query("insert into runs (source_id, run_id, pr_url, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values ('s', 'r', ?, 0, 0, 0, 0, 0, 0, 0)").run(pr);
    syncWork(h.db);
    sql.query("insert or replace into work_index (id, org_id, origin_repo, state, bucket, proof_label, title, latest_source, latest_run, updated_at, state_since) values ('w-open', ?, 'main/site', 'ready', 'needs', 'not_checked', 't', 's', 'r', ?, ?)").run(org, new Date().toISOString(), new Date().toISOString());
    const rows = () => sql.query("select state, why from previews order by rowid").all() as { state: string; why: string | null }[];
    const wanted = (tok: string) => api(h, "PUT", "/v1/preview", tok, { state: "wanted", work: "w-open" });
    eq((await wanted(OWNER)).json.code, "off", "the switch is off");
    eq((await api(h, "PUT", "/v1/switches/preview", OWNER, { on: true })).status, 200, "on");
    eq((await wanted(S)).json.code, "person_only", "a service token");
    const no = await wanted(OWNER);
    eq([no.status, /has no copy of main\/site/.test(no.json.error), rows().length], [409, true, 0], "no copy here starts nothing");
    sql.query("insert into previews (id, org_id, work, repo, address, state, by, at) values ('prv-s', ?, 'w-open', 'main/site', '', 'starting', 'owner', ?)").run(org, new Date().toISOString());
    eq([(await wanted(OWNER)).json.id, rows().length], ["prv-s", 1], "a second press meets the row");
    await api(h, "PUT", "/v1/preview", OWNER, { state: "up", id: "prv-s", repo: "main/site", address: "http://127.0.0.1:4100" });
    eq(rows().map((r) => r.state), ["up"], "one row");
    // Plants: the insert without its pid; the condition LIVE dropped from the end of a preview.
    const gone = spawnSync("true").pid;
    sql.query("insert into previews (id, org_id, work, repo, address, state, by, at, pid) values ('prv-half', ?, 'w-half', 'main/site', '', 'starting', 'owner', ?, ?)").run(org, new Date().toISOString(), gone);
    await api(h, "GET", "/v1/preview", OWNER);
    const half = () => sql.query("select state, why from previews where id = 'prv-half'").get();
    eq(half(), { state: "down", why: "The preview ended by itself." }, "a Hub that stopped before the command ran leaves no start for ever");
    await api(h, "PUT", "/v1/preview", OWNER, { state: "down", id: "prv-half" });
    eq(half(), { state: "down", why: "The preview ended by itself." }, "a second end keeps the first reason");
    sql.query("delete from previews where id = 'prv-half'").run();
    const kept = await api(h, "PUT", "/v1/preview/points", OWNER, { work: "w-open", route: "/", text: "make it shorter" });
    const point = (await api(h, "GET", "/v1/preview?work=w-open", OWNER)).json.points[0];
    const yes = await api(h, "POST", `/v1/preview/points/${kept.json.id}/decide`, OWNER, { yes: true, shown: point.seen });
    eq([yes.status, /only for what is open on it/.test(yes.json.error)], [409, true], "a ready pull request gets no second one");
    eq([(sql.query("select count(*) n from queue_items").get() as { n: number }).n, (await api(h, "GET", "/v1/preview?work=w-open", OWNER)).json.points[0].state], [0, "said"], "nothing started, the point waits");
    eq((await api(h, "PUT", "/v1/preview/points", svc(h, "beta", "b-agent"), { work: "w-open", route: "/", text: "x" })).status, 404, "another organisation");
    sql.query("update work_index set bucket = 'delivered', change_id = 'c-open' where id = 'w-open'").run();
    await api(h, "GET", "/v1/preview?work=w-open", OWNER);
    eq(rows()[0], { state: "down", why: "It ended with the work." }, "over");
    const { stopNow } = await import(join(CP, "server/stopper.ts")); await stopNow(sql, { kind: "all", target: "all", org: null, reason: null, by: "suite", driver: null });
    eq([(await wanted(OWNER)).status, rows().filter((r) => r.state === "starting").length], [409, 0], "a stop starts nothing");
  } finally { h.stop(); }
});
await leg("a preview is the commit itself: no secret, a loopback address, no database on another host, and nothing left after its stop", async () => {
  const { conformance, localHost } = await import(join(ROOT, "loki-ts/src/ship/preview_host.ts"));
  const rows = (await conformance(localHost(async () => ({ ok: true, say: "" })))) as { id: number; name: string; result: string; why: string }[];
  eq([rows.map((r) => r.id).sort(), rows.filter((r) => r.result !== "pass").map((r) => `${r.name}: ${r.why}`)], [[1, 2, 3, 4, 5, 6, 7], []], "every check");
});
q.stop();
console.log(out.join("\n"));
process.exit(0);
