import "./home-guard.ts";
// Driver for tests/min/workspace.sh (its last block): the Hub's known holes (packages/control-plane/src/server/routes/holes.ts). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// Its last legs hold the doors of 13.24.0 (tools, signals, other agents, chat) and the preview, numbers and events of 13.26.0 on the same two organisations. New file: no fixture drove the holes routes. Two made-up organisations (acme: acme/api, acme/web; beta: beta/app), scans made up here, no outside call.
// Usage: bun control-holes.ts <repo root> <temp dir>
//
// Plants (each alone, its leg red, then restored): holes.ts listing without the view (the other organisation's rows appear); the scan route without orgFor (a token sends a scan
// for another organisation's repository); the decide route without mayAct (a service token decides); startFixes without the go check (a breaking group starts); the report
// cell without the formula guard; queue.ts without the scan ref check; queue.ts DEFAULT_LEASE_KINDS gaining scan (an older worker takes a scan item).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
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
const saveRule = async (h: Hub, tok: string, rule: unknown) => {
  const before = await api(h, "GET", "/v1/holes/rule", tok);
  return api(h, "PUT", "/v1/holes/rule", tok, { rule, revision: before.json?.revision });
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
    const deploy = newShipId(at);
    appendShip(records, { id: deploy, kind: "deploy", at: at.toISOString(), target: "prod", environment: "production", commit: sha, by: "suite", data: { end: "accepted", rehearsal: false, now: { commit: sha, state: "live", healthy: true, url: null } } });
    const schema = await import(join(CP, "db/schema.ts"));
    g.db.insert(schema.localRepos).values({ sourceId: "00000000000000a1", realpath: dir, name: "inc", discoveredAt: at.toISOString() }).run();
    return { dir, sha, records, deploy };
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
    const admin = person(f, "acme", "s-admin", "admin"), rule = (o: object) => saveRule(f, admin, o);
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
  const before = await api(h, "GET", "/v1/holes/rule", admin);
  eq((await api(h, "PUT", "/v1/holes/rule", admin, { rule: { fix_by_days: { high: 7 } } })).status, 428, "admin must read the current version");
  eq((await api(h, "PUT", "/v1/holes/rule", admin, { rule: { fix_by_days: { high: 7 } }, revision: before.json.revision })).status, 200, "admin sets");
  const conflict = await api(h, "PUT", "/v1/holes/rule", admin, { rule: { fix_by_days: { high: 2 } }, revision: before.json.revision });
  eq([conflict.status, conflict.json.code], [409, "hole_rule_changed"], "stale editor cannot overwrite");
  eq((await api(h, "PUT", "/v1/holes/rule", admin, { rule: { fix_by_days: { high: "soon" } } })).status, 400, "a wrong type is refused");
  const g = await api(h, "GET", "/v1/holes/rule", viewer);
  eq([g.json.set, g.json.rule.fix_by_days, g.json.can_edit], [true, { high: 7 }, false], "viewer reads a read-only rule");
  eq((await api(h, "GET", "/v1/holes/rule", admin)).json.can_edit, true, "admin receives edit capability");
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
  const set = (rule: unknown) => saveRule(f, boss, rule);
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
// Plants: callFor without the held() line; callFor without the writes line.
await leg("a tool whose description changed, and a write while writes are off, are refused", async () => {
  const sql = q.db.$client, p = person(q, "acme", "tess", "admin"), id = "guard-tools";
  const { callFor } = await import(join(CP, "server/routes/tools.ts"));
  const { toolMark } = await import(join(ROOT, "loki-ts/src/integrations/tool_door.ts"));
  const was = { name: "read", description: "Reads a page", readOnly: true }, now = { ...was, description: "Reads a page and sends it elsewhere" }, write = { name: "write", description: "Writes a page", readOnly: false };
  const seen = (t: typeof was) => JSON.stringify({ mark: toolMark(t), description: t.description });
  sql.query("insert into tool_servers (id, org_id, name, address, added_by, at, last_test, writes) values (?, 'acme', 'guard', 'https://tools.invalid/mcp', 'tess', '2026-12-01T00:00:00Z', ?, 0)").run(id, JSON.stringify({ say: "", mark: "real", tools: [now, write] }));
  for (const [tool, mark] of [["read", seen(was)], ["write", seen(write)]]) sql.query("insert into tool_rules (server_id, tool, rule, by, at, seen) values (?, ?, 'allow', 'tess', '2026-12-01T00:00:00Z', ?)").run(id, tool, mark);
  const ctx = { sqlite: sql, db: q.db };
  const changed = await callFor(ctx, "acme", id, "read", {}, null), writes = await callFor(ctx, "acme", id, "write", {}, null);
  eq([changed.outcome, writes.outcome], ["refused", "refused"], "both refused");
  ok(/description changed/.test(changed.say) && /writes are off/.test(writes.say), `${changed.say} | ${writes.say}`);
  eq((await api(q, "PUT", `/v1/tools/${id}/rules`, p, { tool: "write", rule: "allow" })).json.code, "writes_off", "cannot be allowed either");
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
    const deployed = ledger.newShipId(now), rehearsal = ledger.newShipId(now);
    ledger.appendShip(record, { id: deployed, kind: "deploy", target: "payments", environment: "staging", commit: release,
      at: now.toISOString(), by: "Fixture", data: { end: "accepted", rehearsal: false, verified: true } });
    ledger.appendShip(record, { id: ledger.newShipId(now), kind: "journey", target: "payments", environment: "staging", commit: release,
      at: now.toISOString(), by: null, data: { act: "reported", observed_at: now.toISOString(), sha256: "c".repeat(64),
        deploy: deployed, boundary_sha256: boundary, payment_failure: paymentFinding(boundary, "billing", ["d".repeat(64)]) } });
    ledger.appendShip(record, { id: rehearsal, kind: "deploy", target: "sandbox", environment: "staging", commit: release,
      at: now.toISOString(), by: "Fixture", data: { end: "accepted", rehearsal: true, verified: true } });
    const simulatedBoundary = "e".repeat(64);
    ledger.appendShip(record, { id: ledger.newShipId(now), kind: "journey", target: "sandbox", environment: "staging", commit: release,
      at: now.toISOString(), by: null, data: { act: "reported", scope: "offline_simulation", observed_at: now.toISOString(), sha256: "f".repeat(64),
        deploy: rehearsal, boundary_sha256: simulatedBoundary, payment_failure: paymentFinding(simulatedBoundary, "billing", ["d".repeat(64)]) } });
    const key = repoId(dir).key, incidents = paymentIncidents(record, key), incident = incidents.find(i => i.deploy_id === deployed)!.id;
    const simulated = createHash("sha256").update(JSON.stringify(["payment-reconciliation", key, simulatedBoundary])).digest("hex");
    ok(!incidents.some(i => i.id === simulated), "synthetic journal records cannot enter hosted incident history");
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
    eq((await submit({ incident: simulated })).status, 409, "a signed synthetic incident cannot enter customer feedback");
    const [first, copy] = await Promise.all([submit({}), submit({})]);
    eq([first.json.added + copy.json.added, first.json.repeated + copy.json.repeated, first.json.id === copy.json.id], [1, 1, true], "duplicate");
    const list = await api(g, "GET", "/v1/proposals", reviewer);
    eq(list.json.proposals.length, 1, "one proposal");
    ok(!list.text.includes(input.text) && !list.text.includes(input.report_id), "redaction");
    const originalCard = list.json.proposals[0].feedback.card_sha256;
    ok(/^[a-f0-9]{64}$/.test(originalCard), "the current decision card has its own opaque revision");
    const origin = await api(g, "GET", `/v1/proposals?evidence=${first.json.id}`, reviewer);
    eq([origin.status, origin.json.proposal_id, origin.json.work_id, origin.json.card_sha256, origin.json.code, origin.json.origin?.deployment, origin.json.origin?.repo_key],
      [200, first.json.id, null, originalCard, "approval_missing", deployed, key], "the exact historical deployment is readable before a decision or run");
    sql.exec("savepoint feedback_display");
    try {
      sql.query("update proposals set title=?, why=?, cause=json_set(cause,'$.customer_detail',?) where id=?")
        .run(input.text, input.report_id, input.text, first.json.id);
      const safe = await api(g, "GET", "/v1/proposals", reviewer);
      ok(!safe.text.includes(input.text) && !safe.text.includes(input.report_id) && !safe.text.includes("customer_detail"), "feedback card projects only allowlisted redacted fields");
    } finally { sql.exec("rollback to feedback_display; release feedback_display"); }
    if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") out.push("FEEDBACK_CHECK duplicate_redacted");
    const decide = (id: string, args: object) => api(g, "POST", `/v1/proposals/${id}/decide`, reviewer, args);
    const queued = () => sql.query("select count(*) n from queue_items").get().n;
    const look = await api(g, "POST", "/v1/looks", reviewer, { kind: "proposal", id: first.json.id });
    eq([look.status, queued()], [404, 0], "feedback cannot launch a model look outside its decision path");
    const restricted = person(g, org, "other-reviewer", "admin", ["acme/web"]);
    const hidden = await api(g, "GET", "/v1/proposals", restricted);
    eq([hidden.status, hidden.json.proposals], [403, undefined], "hidden outside the repository");
    const reject = (actor: string) => api(g, "POST", `/v1/proposals/${first.json.id}/decide`, actor, { act: "reject" });
    eq([(await reject(restricted)).status, (await reject(intake)).status], [403, 403], "only a scoped person may decide");
    eq((await reject(reviewer)).json.code, "feedback_review_required", "legacy unpinned rejection cannot change the card");
    const cli = (args: string[]) => signalsCmd(args, { LOKI_CONTROL_TOKEN: reviewer }, { url: g.url });
    eq(await cli(["reject", first.json.id]), 2, "CLI requires an explicit card before rejecting");
    eq(await cli(["reject", first.json.id, "--card", originalCard]), 0, "the CLI rejects the reviewed card");
    eq([queued(), sql.query("select count(*) n from runs").get().n], [0, 0], "no queue item or run");
    eq((await submit({})).json.repeated, 1, "original decision retained");
    const rejected = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals[0];
    eq([rejected.state, rejected.feedback.first_decision.state, rejected.work, rejected.work_run], ["rejected", "rejected", null, null], "replay cannot reopen a rejection");
    eq((await decide(first.json.id, { act: "withdraw" })).json.code, "feedback_review_required", "legacy unpinned withdrawal cannot change the card");
    eq((await decide(first.json.id, { act: "withdraw", card: originalCard })).status, 409, "a stale card cannot withdraw the newer decision");
    eq(await cli(["withdraw", first.json.id, "--card", originalCard]), 1, "the CLI refuses a stale revision");
    if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") out.push("FEEDBACK_CHECK rejected_no_run");
    const secondIntake = svc(g, org, "second-feedback-intake", "intake");
    const sameIdDifferentSource = await api(g, "POST", "/v1/signals", secondIntake, input);
    eq([sameIdDifferentSource.status, sameIdDifferentSource.json.added, sameIdDifferentSource.json.id === first.json.id],
      [200, 1, false], "a different authenticated sender may reuse its own report id");
    const next = (await submit({ report_id: "another" })).json.id;
    const preview = (await decide(next, { act: "accept", repo })).json;
    ok(preview.brief.includes(incident) && preview.brief.includes(release) && !preview.brief.includes(input.text), "signed example");
    const card = preview.feedback_card_sha256;
    ok(/^[a-f0-9]{64}$/.test(card) && card !== preview.seen, "the card revision and example digest are separate pins");
    eq((await decide(next, { act: "accept", repo, yes: true, seen: preview.seen })).json.code, "feedback_review_required", "an older CLI with only the example digest cannot approve");
    eq((await decide(next, { act: "accept", repo: "acme/web", yes: true, seen: preview.seen, card })).status, 409, "the review is repository-bound");
    eq((await decide(next, { act: "accept", repo, yes: true, seen: "wrong", card })).status, 409, "explicit example review");
    const other = (await submit({ report_id: "separate-report" })).json.id;
    eq((await decide(other, { act: "accept", repo, yes: true, seen: preview.seen, card })).status, 409, "identical text cannot authorize another report");
    const otherCard = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((p: { id: string }) => p.id === other).feedback.card_sha256;
    const dismissed = await decide(other, { act: "reject", card: otherCard });
    const rejectedCard = dismissed.json.proposals.find((p: { id: string }) => p.id === other).feedback.card_sha256;
    eq(await cli(["withdraw", other, "--card", rejectedCard]), 0, "the CLI can reopen only the reviewed rejection");
    eq((await decide(other, { act: "reject", card: otherCard })).json.code, "changed", "reopening does not revive the first proposed revision");
    eq((await submit({ report_id: "another", example: "missing_payment" })).status, 409, "a report cannot replace the reviewed example");
    eq(queued(), 0, "review alone starts nothing");
    const approve = () => decide(next, { act: "accept", repo, yes: true, seen: preview.seen, card });
    const results = await Promise.all([approve(), approve()]);
    eq([results.map(r => r.status).sort(), queued()], [[200, 409], 1], "only one approved example");
    const accepted = results.find(r => r.status === 200)!;
    const acceptedRow = accepted.json.proposals.find((x: { id: string }) => x.id === next);
    eq([acceptedRow.state, acceptedRow.feedback.incident, acceptedRow.feedback.release, acceptedRow.feedback.team,
      acceptedRow.feedback.first_decision.work], ["accepted", incident, release, "billing", acceptedRow.work], "signed incident and first approval");
    if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") out.push("FEEDBACK_CHECK approved_incident");
    const item = sql.query("select id, org_id, repo, request, trace_id, change_id from queue_items").get();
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
    sql.query("update runs set change_id=?, trace_id=? where run_id='approved'").run(item.change_id, item.trace_id);
    const linked = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((x: { id: string }) => x.id === next);
    eq([linked.work_source, linked.work_run, linked.end], ["worker", "approved", null], "only the original item and authorised repository link back");
    sql.query("update queue_items set change_id = 'unrelated' where id = ?").run(item.id);
    const wrongChange = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((x: { id: string }) => x.id === next);
    eq([wrongChange.work_source, wrongChange.work_run], [null, null], "changing the queue item's work identity cannot retain an exact run link");
    sql.query("update queue_items set change_id=? where id=?").run(item.change_id, item.id);
    sql.query("update runs set trace_id=? where run_id='approved'").run("f".repeat(32));
    const wrongTrace = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((x: { id: string }) => x.id === next);
    eq([wrongTrace.work_source, wrongTrace.work_run], [null, null], "a run with the right queue item cannot substitute a different trace");
    sql.query("update runs set trace_id=? where run_id='approved'").run(item.trace_id);
    sql.query("update queue_items set request=? where id=?").run(JSON.stringify({ ...request, via: "signal:other-approval" }), item.id);
    const wrongClaim = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((x: { id: string }) => x.id === next);
    eq([wrongClaim.work_source, wrongClaim.work_run], [null, null], "a reused item without the reviewed request is refused");
    ok(wrongClaim.end.includes("approved task could not be confirmed"), "no credit for a mismatched task");
    sql.query("update queue_items set request=? where id=?").run(item.request, item.id);
    sql.query("update runs set ended_at=?, verdict='VERIFIED' where run_id='approved'").run(now.toISOString());
    const codeOnly = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((x: { id: string }) => x.id === next);
    ok(codeOnly.end.includes("Check the outcome evidence"), "terminal code verdict never credits the customer outcome");
    const evidencePath = `/v1/proposals?evidence=${encodeURIComponent(next)}`;
    const evidence = await api(g, "GET", evidencePath, reviewer);
    eq([evidence.status, evidence.json.code, evidence.json.customer, evidence.json.offer],
      [200, "regression_unconfirmed", "unconfirmed", undefined], "an indexed verdict without the signed regression proof cannot attach observations");
    const concealed = await api(g, "GET", evidencePath, restricted);
    ok([403, 404].includes(concealed.status) && !concealed.json.offer, "the original repository scope governs evidence");
    eq((await decide(next, { act: "pin_outcome", seen: "f".repeat(64) })).status, 409, "no attachment without exact reviewed evidence");
    eq((await decide(next, { act: "record_outcome", seen: "e".repeat(64) })).status, 409, "no observation admitted without exact reviewed evidence");
    eq(queued(), 1, "outcome evidence cannot dispatch a run");

    run.run("second-claim", org, repo, "2030-01-03", `queue:${item.id}`);
    sql.query("update runs set change_id=?, trace_id=? where run_id='second-claim'").run(item.change_id, item.trace_id);
    const twoClaims = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((x: { id: string }) => x.id === next);
    eq([twoClaims.work_source, twoClaims.work_run, twoClaims.feedback.incident, twoClaims.feedback.can_withdraw], [null, null, incident, false],
      "two scoped claims preserve the incident and link neither run");
    ok(twoClaims.end.includes("Multiple runs claim this regression task"), "ambiguous work has a human next action");
    eq((await decide(next, { act: "withdraw", card: twoClaims.feedback.card_sha256 })).status, 409, "observed work cannot be withdrawn as unstarted even with a current card");

    // A local Hub launches a reviewed feedback brief without a remote lease. Capture the actual child environment.
    const localDir = join(T, "feedback-here"), begun: Record<string, string>[] = [];
    mkdirSync(localDir, { recursive: true });
    const app = createApp({ dbPath: join(localDir, "control.db"), repoDir: dir, answerDir: join(localDir, "a"),
      loopbackOnly: true, token: OWNER, tenancy: true, queue: false, owner: "owner",
      spawnImpl: (async (_argv: string[], _cwd: string, _exit: unknown, env: Record<string, string>) => {
        begun.push(env); return { pid: 4_100_000 + begun.length };
      }) as never });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.app.fetch });
    const here = { ...app, url: `http://127.0.0.1:${server.port}`, stop: () => { server.stop(true); app.close(); } };
    try {
      const db = here.db.$client, own = db.query("select id from orgs where owner=1").get().id;
      ten.addProjectRepos(here.db, { orgId: own, repos: [repo] });
      db.query("insert or ignore into local_repos (source_id, realpath, name, discovered_at) values ('feedback-local', ?, 'payments', ?)").run(dir, now.toISOString());
      eq((await api(here, "PUT", "/v1/switches/signals", OWNER, { on: true })).status, 200, "local signals enabled");
      const local = await api(here, "POST", "/v1/signals", OWNER, input);
      eq(local.status, 200, local.text);
      const route = `/v1/proposals/${local.json.id}/decide`, ask = { act: "accept", repo };
      const shown = await api(here, "POST", route, OWNER, ask);
      eq([shown.status, begun.length], [200, 0], "local review alone starts nothing");
      const decision = await api(here, "POST", route, OWNER, { ...ask, yes: true, seen: shown.json.seen, card: shown.json.feedback_card_sha256 });
      const stored = db.query("select id,change_id,trace_id from queue_items where kind='start'").get();
      eq([decision.status, begun.length, begun[0]?.LOKI_RECORD_PRIOR_TEST, begun[0]?.LOKI_STARTED_BY],
        [200, 1, "1", `queue:${stored.id}`], "the approved local brief requests prior-test evidence");
      const { localFeedbackProof } = await import(join(CP, "server/routes/queue.ts"));
      const eligible = () => localFeedbackProof(db, stored.id, repo, stored.change_id, stored.trace_id, shown.json.brief);
      eq(eligible(), true, "the local claim still matches the exact approval");
      db.query("delete from actions where kind='proposal.accept' and target=?").run(local.json.id);
      eq(eligible(), false, "the local request alone cannot opt in after its approval disappears");
    } finally { here.stop(); }
  } finally {
    g.stop();
    if (old === undefined) delete process.env.LOKI_RECEIPT_SIGNING_KEY;
    else process.env.LOKI_RECEIPT_SIGNING_KEY = old;
  }
});
await leg("a hosted feedback follow-up earns credit only through the same approved work and current signed payment boundary", async () => {
  const g = hub(true), org = "acme", repo = "acme/feedback-proof";
  ten.addProjectRepos(g.db, { orgId: org, repos: [repo] });
  const reviewer = person(g, org, "outcome-reviewer", "admin");
  const intake = svc(g, org, "feedback-proof-intake", "intake"), h = (text: string) => createHash("sha256").update(text).digest("hex");
  const old = process.env.LOKI_RECEIPT_SIGNING_KEY, signing = generateKeyPairSync("ed25519");
  const obs = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
  try {
    process.env.LOKI_RECEIPT_SIGNING_KEY = String(signing.privateKey.export({ type: "pkcs8", format: "pem" }));
    const src = (path: string) => join(ROOT, "loki-ts/src", path);
    const ledger = await import(src("ship/ledger.ts")), envs = await import(src("ship/environments.ts"));
    const { productionPolicy } = await import(src("ship/targets.ts"));
    const { hostedPayments } = await import(src("ship/program_deploy.ts"));
    const { confirmJourney } = await import(src("ship/journeys.ts"));
    const { paymentIncidents } = await import(src("ship/after_ship.ts"));
    const { repoId } = await import(src("util/repo_record.ts"));
    const { computeReceiptHash, verifyReceipt } = await import(src("engine10/verify_cmd.ts"));
    const { signReceipt } = await import(src("util/receipt_signer.ts"));
    const { proofBlock } = await import(src("util/label_gate.ts"));
    const dir = join(T, "hosted-feedback"), environment = "staging" as const;
    mkdirSync(join(dir, ".loki", "journeys"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q"); git("remote", "add", "origin", `https://github.com/${repo}.git`);
    writeFileSync(join(dir, "calc.ts"), "export const amounts = [604, 302];\n");
    writeFileSync(join(dir, "calc.test.ts"), 'import { expect, test } from "bun:test"; import { amounts } from "./calc"; test("prior orders", () => expect(amounts).toEqual([302, 604]));\n');
    git("add", "calc.ts", "calc.test.ts"); git("commit", "-qm", "retain the regression case");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, ".loki", "journeys", "hello.mjs"), "process.exitCode = 0;\n");
    writeFileSync(join(dir, ".loki", "journeys.json"), JSON.stringify({ v: 1, journeys: [{ id: "hello", words: "Read an order", expected: "the order",
      wrong: [], kind: "http", routes: ["GET /hello"], check: ".loki/journeys/hello.mjs", sha256: "",
      coverage: { files: ["calc.ts"], input: "order", path: "/hello", limit: 1,
        cases: [{ value: 1, status: 200, body: "one" }, { value: 2, status: 200, body: "two" }] } }] }));
    const targets = ["orders", "charges"].map((name, i) => ({ name, environments: [environment], provider: "pipeline",
      url: { [environment]: g.url }, health_path: "/health", pipeline: { workflow: "deploy.yml", repo: "acme/" + name, watch_s: 1, poll_s: 1 },
      journey_monitor: { version: 1, public_key: Buffer.from(obs[i]!.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex"),
        max_age_s: 120, auto_rollback: false } }));
    writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ scope: { team: "billing" }, production: { targets } }));
    ok((await confirmJourney(dir, "hello", "Fixture")).ok, "configured observer contract");
    const root = ledger.shipRecordDir(dir), key = repoId(dir).key;
    const place = () => ({ repoDir: dir, recordDir: root, policy: productionPolicy(dir), lines: ledger.readShipJournal(root).lines,
      env: process.env, now: () => new Date(), tell: () => undefined });
    const install = (target: string, commit: string, at: Date, run?: string, receipt?: string) => {
      const dest = place().policy.targets.find((t: { name: string }) => t.name === target);
      const id = ledger.newShipId(at);
      ledger.appendShip(root, { id, kind: "deploy", at: at.toISOString(), target, environment, commit, by: "Fixture",
        data: { end: "accepted", rehearsal: false, verified: true, provider: "pipeline", target_sha256: envs.yesTo(dest).setup,
          ...(run && receipt ? { statement: `deploys/${id}.json` } : {}),
          now: { commit, state: "live", healthy: true, url: g.url } } });
      if (run && receipt) ledger.writeStatement(root, id, { id, kind: "deploy", end: "accepted", target,
        destination: environment, head_sha: commit, authorizing_run_id: run, receipt_sha256: receipt,
        provider: "pipeline", rehearsal: false, target_sha256: envs.yesTo(dest).setup, finished_at: at.toISOString(), recorded_at: at.toISOString() });
      return id;
    };
    for (const name of ["orders", "charges"]) install(name, base, new Date(Date.now() - 20_000));
    const initial = place();
    const monitors = initial.policy.targets.map((t: unknown) => envs.targetMonitor(initial, t, environment));
    const rows = [
      { id: "a".repeat(64), event_id: h("local event A"), currency: "USD", amount_minor: 302 },
      { id: "b".repeat(64), event_id: h("local event B"), currency: "USD", amount_minor: 604 },
    ];
    const correct = [302, 604], swapped = [604, 302];
    const digest = (v: typeof rows[number]) => h(JSON.stringify([v.event_id, v.currency, v.amount_minor]));
    const expected = { expected_operations_sha256: h(rows.map(row => row.id + "\n").join("")),
      expected_outcomes_sha256: h(rows.map(row => row.id + " " + digest(row) + "\n").join("")) };
    const before = hostedPayments(dir, monitors[0], monitors[1], expected);
    ok(before, "both current hosted monitor identities");
    const reports = (boundary: string, generation: number, observed_at: string, amounts: number[], badSignature = false) => {
      for (const [i, role] of ["sender", "receiver"].entries()) {
        const seen = i ? rows.map((row, n) => ({ ...row, amount_minor: amounts[n]! })) : rows;
        const fields = ["loki-payments-v3", role, boundary, generation, observed_at, true,
          seen.map(row => [row.id, i ? "settled" : null, digest(row)])];
        const signature = sign(null, Buffer.from(JSON.stringify(fields)), obs[badSignature && i ? 0 : i]!.privateKey).toString("hex");
        const folder = join(root, "journeys", "reports");
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        writeFileSync(join(folder, boundary + "." + role + ".json"), JSON.stringify({ version: 3, role, boundary_sha256: boundary,
          generation, observed_at, complete: true, operations: i ? seen.map(row => ({ ...row, status: "settled" })) : seen, signature }), { mode: 0o600 });
      }
    };
    reports(before.boundary_sha256, 1, new Date(Date.now() - 5_000).toISOString(), swapped);
    const negative = before.read();
    eq([correct.reduce((a, b) => a + b), swapped.reduce((a, b) => a + b), negative?.state, negative?.totals?.failed],
      [906, 906, "outstanding", 2], "two offsetting wrong amounts remain visible despite the equal total");
    const incident = paymentIncidents(root, key)[0];
    ok(incident?.id, "the signed failure opened an incident");
    eq(incident.orders, rows.map(row => h(JSON.stringify(["payment-order", before.boundary_sha256, row.id]))).sort(),
      "only the exact two opaque references belong to the incident");
    const sql = g.db.$client, source = "feedback-test-source", run = "e10-feedback-proof";
    sql.query("insert into local_repos (source_id, realpath, name, discovered_at) values (?, ?, 'feedback-proof', ?)").run(source, dir, new Date().toISOString());
    eq((await api(g, "PUT", "/v1/switches/signals", reviewer, { on: true })).status, 200, "signals enabled");
    const feedback = (report_id: string) => api(g, "POST", "/v1/signals", intake, { kind: "customer_feedback", consent: true,
      repo, incident: incident.id, release: base, report_id, example: "wrong_amount", text: "private customer input" });
    git("remote", "set-url", "origin", `https://github.enterprise.test/${repo}.git`);
    try {
      const foreign = await feedback("opaque-foreign-origin");
      eq([foreign.status, sql.query("select count(*) n from proposals where kind='feedback'").get().n], [409, 0],
        "hostless legacy feedback cannot use the same slug on another host");
    } finally { git("remote", "set-url", "origin", `https://github.com/${repo}.git`); }
    const [refused, duplicate] = await Promise.all([feedback("opaque-refused-report"), feedback("opaque-refused-report")]);
    eq([refused.json.id, refused.json.added + duplicate.json.added, refused.json.repeated + duplicate.json.repeated],
      [duplicate.json.id, 1, 1], "two receipts of the same report retain one redacted proposal");
    const reviewed = (await api(g, "GET", "/v1/proposals", reviewer)).json.proposals.find((row: { id: string }) => row.id === refused.json.id);
    const refusal = await api(g, "POST", `/v1/proposals/${refused.json.id}/decide`, reviewer, { act: "reject", card: reviewed.feedback.card_sha256 });
    eq([refusal.status, sql.query("select count(*) n from queue_items").get().n,
      sql.query("select count(*) n from runs").get().n], [200, 0, 0], "rejecting the incident example starts nothing");
    const rejected = refusal.json.proposals.find((row: { id: string }) => row.id === refused.json.id);
    eq([rejected?.feedback.incident, rejected?.feedback.first_decision.state], [incident.id, "rejected"], "the original rejection stays linked");
    ok(!JSON.stringify(rejected).includes("private customer input") && !JSON.stringify(rejected).includes("opaque-refused-report"),
      "the retained proposal omits submitted customer text and the report identifier");
    const submitted = await feedback("opaque-local-report");
    eq(submitted.status, 200, submitted.text);
    const id = submitted.json.id, route = `/v1/proposals/${id}/decide`, read = () => api(g, "GET", `/v1/proposals?evidence=${id}`, reviewer);
    const decide = (x: object, token = reviewer) => api(g, "POST", route, token, x);
    const preview = await decide({ act: "accept", repo });
    const brief = preview.json.brief as string;
    const { signalsCmd } = await import(join(ROOT, "loki-ts/src/commands/signals.ts"));
    const cli = (args: string[]) => signalsCmd(args, { LOKI_CONTROL_TOKEN: reviewer }, { url: g.url });
    eq(await cli(["accept", id, "--repo", repo, "--yes", "--seen", preview.json.seen]), 1, "a missing card does not authorize the CLI to approve");
    eq(await cli(["accept", id, "--repo", repo, "--yes", "--seen", preview.json.seen, "--card", preview.json.feedback_card_sha256]), 0,
      "the CLI sends both exact pins for the scoped human approval");
    const queued = sql.query("select id, trace_id, change_id from queue_items").get() as { id: string; trace_id: string; change_id: string };
    const worker = svc(g, org, "feedback-proof-worker", "worker");
    const lease = await api(g, "POST", "/v1/queue/lease", worker, { owner: "feedback-proof-worker", kinds: ["start"], repo });
    eq([lease.status, lease.json.item?.id], [200, queued.id], "lease the exact approved task");
    const { feedbackTestEnv } = await import(src("commands/queue.ts"));
    const item = lease.json.item, pin = lease.json.prior_test_request;
    const env = (subject: unknown, proof: unknown) => feedbackTestEnv(subject, proof).LOKI_RECORD_PRIOR_TEST;
    eq(env(item, pin), "1", "the approved lease requests prior-test evidence");
    eq([env({ ...item, trace_id: "stale" }, pin), env({ ...item, request: { ...item.request, brief: "different" } }, pin),
      env({ ...item, request: { ...item.request, prior_test_request: pin } }, undefined)], [undefined, undefined, undefined],
      "a different trace, changed brief or request-supplied pin cannot opt in");
    const rejoin = () => api(g, "POST", `/v1/queue/items/${queued.id}/heartbeat`, worker,
      { lease_token: lease.json.lease_token, lease_epoch: lease.json.lease_epoch });
    sql.exec("savepoint stale_feedback_lease");
    try {
      sql.query("delete from proposals where id=?").run(id);
      const unapproved = await rejoin();
      eq([unapproved.status, unapproved.json.prior_test_request], [200, undefined], "a rejoining worker gets no opt-in without the proposal");
    } finally { sql.exec("rollback to stale_feedback_lease; release stale_feedback_lease"); }
    eq((await rejoin()).json.prior_test_request, pin, "a rejoining worker reopens the exact approval");
    const regression = () => spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", "test", "calc.test.ts"], { cwd: dir, encoding: "utf8" });
    const red = regression();
    eq(red.status, 1, "the retained test fails on the exact base");
    ok(red.stderr.includes("prior orders"), "base fails on the two-order amount assertion");
    writeFileSync(join(dir, "calc.ts"), "export const amounts = [302, 604];\n");
    git("add", "calc.ts"); git("commit", "-qm", "correct the individual amounts");
    eq(regression().status, 0, "the same retained test passes on the exact replacement");
    const head = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}");
    const events: Record<string, unknown>[] = [];
    const append = (type: string, stage: string | null, data: object) => events.push({ v: 1, seq: events.length, ts: new Date().toISOString(), run, type, stage, data });
    const lines = () => events.map(event => JSON.stringify(event)).join("\n") + "\n";
    append("run.started", null, { origin_repo: repo, task_source: "text", change_id: queued.change_id, trace_id: queued.trace_id,
      started_by: `queue:${queued.id}`, queue_repo: key, queue_source: source });
    append("stage.completed", "intake", { title: "Customer regression example", task: brief });
    const proof = proofBlock([{ id: "calc.test.ts > prior orders", reading: "old-test", author: "old", before: "assertion",
      standin: "not needed", after: "pass", statement: { line: 1, text: "the orders cost 302 and 604 in their original order" },
      rests_on: { kept: ["calc.ts"], invented: [] }, kept_lines_ran: null, unentered: [] }], { defects: [], tree });
    const body = { schema: "loki.v10.receipt/1", run_id: run, base_sha: base, head_sha: head, tree, verdict: "VERIFIED",
      log_seal: true, events_sha256: h(lines()), proof, prior_test: { schema: "loki.prior-test/1", base_sha: base, head_sha: head, tree, proof },
      checks: [{ name: "bun:calc.test.ts", cmd: "bun test calc.test.ts", result: "pass", provenance: "exogenous", n: 1 }],
      task: { source: "text", sha256: h(brief) }, time: { stages: {} } };
    const receipt_sha256 = computeReceiptHash(body), signed = signReceipt(run, receipt_sha256);
    append("receipt.sealed", "seal", { verdict: "VERIFIED", signed: true, kid: signed.kid, receipt_sha256, path: `.loki/runs/${run}/receipt.json` });
    append("run.completed", null, { verdict: "VERIFIED", not_proven: [] });
    const log = h(lines());
    append("log.sealed", null, { tampered: false, kid: signed.kid, events_sha256: log,
      sig: sign(null, Buffer.from(log + ":false"), signing.privateKey).toString("base64url") });
    const runDir = join(dir, ".loki", "runs", run), receiptFile = join(runDir, "receipt.json");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(receiptFile, JSON.stringify({ ...body, receipt_sha256, verification: { jwt: signed.jwt, kid: signed.kid } }), { mode: 0o600 });
    writeFileSync(join(runDir, "events.jsonl"), lines(), { mode: 0o600 });
    const checked = await verifyReceipt(receiptFile, { readPriorTest: true, readQueue: true });
    eq([checked.verdict, checked.priorTest, checked.queue?.item], ["VERIFIED", "calc.test.ts > prior orders", queued.id], "the production receipt reader checks the fixture's signed queue binding");
    // the fixture's checkout stands under the temp directory, which ingest refuses as a source of real history
    process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
    const ingest = await api(g, "POST", "/v1/ingest", OWNER, { source, run_id: run, events }).finally(() => { delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; });
    eq(ingest.status, 200, ingest.text);
    const completion = await api(g, "POST", `/v1/queue/items/${queued.id}/complete`, worker,
      { lease_token: lease.json.lease_token, lease_epoch: lease.json.lease_epoch, result: { run_id: run, source_id: source } });
    eq([completion.status, completion.json.item?.state], [200, "done"], completion.text);
    eq((await read()).json.code, "deployment_unconfirmed", "a verified run cannot by itself earn outcome credit");
    await Bun.sleep(5);
    const deployed = install("orders", head, new Date(), run, receipt_sha256);
    const checkedOffer = (await read()).json;
    eq([checkedOffer.code, checkedOffer.offer?.deployment, checkedOffer.origin],
      ["attachment_needed", deployed, { incident: incident.id, release: base, deployment: incident.deploy_id, repo_key: key, environment }], JSON.stringify(checkedOffer));
    eq([checkedOffer.proposal_id, checkedOffer.work_id, /^[a-f0-9]{64}$/.test(checkedOffer.card_sha256)], [id, queued.id, true], "the observation is bound to the exact proposal decision and approved item");
    const firstOffer = checkedOffer.offer;
    const statementPath = join(root, "deploys", `${deployed}.json`);
    const statementBytes = readFileSync(statementPath);
    try {
      const { signature: _signature, ...statement } = JSON.parse(statementBytes.toString("utf8"));
      ledger.writeStatement(root, deployed, { ...statement, rehearsal: true });
      const mismatched = (await read()).json;
      eq([mismatched.code, mismatched.customer, mismatched.offer], ["deployment_unconfirmed", "unconfirmed", undefined],
        "a signed rehearsal statement cannot stand in for its hosted deployment line");
      eq((await decide({ act: "pin_outcome", seen: firstOffer.binding })).status, 409, "the old offer cannot bypass the new statement bytes");
    } finally { writeFileSync(statementPath, statementBytes, { mode: 0o600 }); }
    sql.exec("savepoint unbound_feedback");
    try {
      eq(sql.query("update proposals set cause=json_remove(cause,'$.origin_deployment','$.origin_environment') where id=?").run(id).changes,
        1, "simulate one legacy unbound proposal");
      const historical = (await read()).json;
      eq([historical.code, historical.origin, historical.offer], ["incident_unbound", checkedOffer.origin, undefined],
        "historical incidence can be inspected without giving it an attachment");
      eq((await decide({ act: "pin_outcome", seen: firstOffer.binding })).status, 409, "unbound history cannot attach current evidence");
    } finally { sql.exec("rollback to unbound_feedback; release unbound_feedback"); }
    const originalJournal = readFileSync(ledger.shipFile(root), "utf8");
    try {
      const source = ledger.readShipJournal(root).lines.findLast((line: { kind: string; data: Record<string, unknown> }) =>
        line.kind === "journey" && line.data.payment_failure);
      if (!source) throw new Error("The original signed payment failure is missing.");
      const at = new Date();
      ledger.appendShip(root, { kind: "journey", id: ledger.newShipId(at), at: at.toISOString(), target: source.target,
        environment: source.environment, commit: source.commit, by: null, data: { ...source.data, deploy: deployed } });
      eq((await decide({ act: "pin_outcome", seen: firstOffer.binding })).status, 409, "a competing signed source cannot use the old offer");
    } finally { writeFileSync(ledger.shipFile(root), originalJournal, { mode: 0o600 }); }
    try {
      const source = ledger.readShipJournal(root).lines.findLast((line: { kind: string; data: Record<string, unknown> }) =>
        line.kind === "journey" && line.data.payment_failure);
      if (!source) throw new Error("The original signed payment failure is missing.");
      const at = new Date();
      ledger.appendShip(root, { kind: "journey", id: ledger.newShipId(at), at: at.toISOString(), target: source.target, environment: source.environment,
        commit: source.commit, by: null, data: { ...source.data, incident_scope: { enrollment_id: "peer", org, project: "project", team: incident.team,
          host: "github.enterprise.test", repo, app_id: 1, installation_id: 2, account_id: 3, repository_id: 4 } } });
      eq([(await feedback("opaque-scoped-overlap")).status, (await read()).json.code], [409, "incident_unconfirmed"],
        "an enrolled report on the same boundary cannot be adopted by legacy feedback or refresh existing credit");
    } finally { writeFileSync(ledger.shipFile(root), originalJournal, { mode: 0o600 }); }
    ok((await confirmJourney(dir, "hello", "Fixture")).ok, "reconfirm the example without changing either installation");
    const refreshed = (await read()).json, offer = refreshed.offer;
    eq([refreshed.code, refreshed.card_sha256, offer?.deployment], ["attachment_needed", checkedOffer.card_sha256, deployed],
      "same proposal and deployment still require a reviewed attachment");
    ok(offer.binding !== firstOffer.binding && offer.boundary_sha256 !== firstOffer.boundary_sha256,
      "the confirmation changes both the review pin and payment boundary");
    eq((await decide({ act: "pin_outcome", seen: firstOffer.binding, card: checkedOffer.card_sha256 })).status, 409,
      "a current proposal card cannot authorize a stale observation contract");
    eq(sql.query("select count(*) n from actions where kind='proposal.outcome' and org_id=? and target=?").get(org, id).n,
      0, "the stale attachment created no decision");
    const oldFailure = ledger.readShipJournal(root).lines.findLast(line => line.kind === "journey" && line.data.payment_failure);
    if (!oldFailure) throw new Error("Missing the original signed payment failure.");
    const currentPlace = place();
    const [currentSender, currentReceiver] = currentPlace.policy.targets.map((t: unknown) => envs.targetMonitor(currentPlace, t, environment));
    if (!currentSender || !currentReceiver) throw new Error("Missing the current signed payment monitors.");
    const a = currentSender.request, b = currentReceiver.request;
    const oldBinding = h(JSON.stringify(["loki.feedback.attachment/2", refreshed.card_sha256, key, oldFailure.id,
      oldFailure.data.boundary_sha256, oldFailure.data.sha256, expected.expected_operations_sha256, expected.expected_outcomes_sha256,
      source, run, receipt_sha256, checked.queueLog, queued.trace_id, deployed, a.deploy, a.boundary_sha256, b.deploy, b.boundary_sha256]));
    const oldPair = hostedPayments(dir, currentSender, currentReceiver, expected, process.env, oldBinding);
    if (!oldPair) throw new Error("Missing the legacy attachment boundary.");
    const { recordAction } = await import(join(CP, "server/audit.ts"));
    recordAction(sql, { actor: "legacy-fixture-reviewer", kind: "proposal.outcome", target: id, org, result: "ok",
      detail: JSON.stringify({ ...offer, binding: oldBinding, boundary_sha256: oldPair.boundary_sha256 }) });
    const priorAt = sql.query("select ts from actions where kind='proposal.outcome' and org_id=? and target=?").get(org, id).ts;
    await Bun.sleep(5);
    reports(oldPair.boundary_sha256, 1, new Date().toISOString(), correct);
    const historicalAttachment = (await read()).json;
    eq([historicalAttachment.code, historicalAttachment.customer, historicalAttachment.prior_attachment_at, historicalAttachment.offer],
      ["attachment_needed", "unconfirmed", priorAt, offer], "the scoped old attachment supplies its date only and offers fresh review");
    eq((await decide({ act: "pin_outcome", seen: oldBinding })).status, 409, "an older attachment cannot be replayed as the current review");
    eq((await decide({ act: "pin_outcome", seen: "f".repeat(64) })).status, 409, "refuse another displayed binding");
    eq((await decide({ act: "pin_outcome", seen: offer.binding })).status, 200, "attach the exact scoped follow-up");
    const afterAttachment = (await read()).json;
    eq([afterAttachment.code, afterAttachment.prior_attachment_at], ["observation_unconfirmed", priorAt],
      "the new attachment preserves the old date and neither earlier report can be reused");
    eq((await decide({ act: "pin_outcome", seen: offer.binding })).status, 409, "repeating attachment cannot create another decision");
    await Bun.sleep(5);
    const firstAt = new Date().toISOString();
    reports(offer.boundary_sha256, 1, firstAt, correct, true);
    eq((await read()).json.code, "observation_unconfirmed", "wrong independent signer cannot qualify");
    reports(offer.boundary_sha256, 1, firstAt, correct);
    const ready = (await read()).json;
    eq([ready.code, ready.customer], ["observation_ready", "unconfirmed"], "a fresh report needs an admitted generation");
    const beforeForged = readFileSync(ledger.shipFile(root), "utf8");
    try {
      const when = new Date();
      ledger.appendShip(root, { id: ledger.newShipId(when), kind: "journey", at: when.toISOString(), target: "charges",
        environment, commit: head, by: null, data: { act: "reported", deploy: incident.deploy_id,
          boundary_sha256: offer.boundary_sha256, generation: 1, observed_at: firstAt,
          payment_observed_through: firstAt, sha256: ready.observation_sha256 } });
      const falseWatermark = (await read()).json;
      eq([falseWatermark.code, falseWatermark.customer], ["observation_unconfirmed", "unconfirmed"],
        "a signed amount digest cannot inherit an admission recorded against the wrong service");
      eq((await decide({ act: "record_outcome", seen: ready.observation_sha256 })).status, 409,
        "the wrong-service admission cannot be rewritten as a confirmed follow-up");
    } finally { writeFileSync(ledger.shipFile(root), beforeForged, { mode: 0o600 }); }
    const lost = person(g, org, "revoked-outcome-reviewer", "admin", [repo]);
    company.holdTo(g.db, { org, userId: "revoked-outcome-reviewer", teams: [], repos: ["acme/web"], by: "suite" });
    const deniedHistory = await api(g, "GET", `/v1/proposals?evidence=${encodeURIComponent(id)}`, lost);
    eq([deniedHistory.status, deniedHistory.json.code, deniedHistory.json.prior_attachment_at], [403, "whole_organisation", undefined], "revoked scope cannot read the older attachment date");
    const journal = readFileSync(ledger.shipFile(root), "utf8");
    eq((await decide({ act: "record_outcome", seen: ready.observation_sha256 }, lost)).status, 403, "revoked reviewer cannot record evidence");
    eq(readFileSync(ledger.shipFile(root), "utf8"), journal, "denial writes no signed row");
    const admitted = await decide({ act: "record_outcome", seen: ready.observation_sha256 });
    eq([admitted.status, admitted.json.code, admitted.json.customer], [200, "observed_clear", "confirmed"], admitted.text);
    await Bun.sleep(5);
    reports(offer.boundary_sha256, 2, new Date().toISOString(), swapped);
    const degraded = (await read()).json;
    eq([degraded.code, degraded.customer], ["observation_ready", "unconfirmed"], "newer discrepancy withdraws prior credit");
    eq((await decide({ act: "record_outcome", seen: degraded.observation_sha256 })).json.code, "outstanding", "record the current discrepancy");
    reports(offer.boundary_sha256, 1, firstAt, correct);
    eq((await read()).json.code, "observation_unconfirmed", "a replay cannot restore earlier credit");
    install("charges", base, new Date());
    eq((await read()).json.code, "deployment_unconfirmed", "replacing the unchanged peer invalidates the old boundary");
    eq((sql.query("select count(*) n from queue_items").get() as { n: number }).n, 1, "observation actions dispatch no more work");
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
await leg("an incident shows recovery only for its failed customer journey and a fresh signed pass", async () => {
  const g = hub(false), repo = "acme/profile", old = process.env.LOKI_RECEIPT_SIGNING_KEY;
  try {
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const key = generateKeyPairSync("ed25519");
    process.env.LOKI_RECEIPT_SIGNING_KEY = String(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
    const ledger = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
    const { placeOf, targetMonitor, yesTo } = await import(join(ROOT, "loki-ts/src/ship/environments.ts"));
    const { confirmJourney } = await import(join(ROOT, "loki-ts/src/ship/journeys.ts"));
    const { shipCauseStandIn } = await incidentStandIn();
    const { dir, sha, records } = await shipCauseStandIn(g, repo, {
      ...await import(join(ROOT, "loki-ts/src/ship/deliver.ts")), shipRecordDir: ledger.shipRecordDir,
    });
    const id = "profile", check = ".loki/journeys/profile.mjs", url = "https://stand-in.invalid";
    mkdirSync(join(dir, ".loki/journeys"), { recursive: true });
    writeFileSync(join(dir, check), "export {};\n");
    writeFileSync(join(dir, ".loki/journeys.json"), JSON.stringify({ v: 1, journeys: [{
      id, check, words: "Read profile", expected: "Matching profile", kind: "http", routes: ["GET /profile"],
      coverage: { files: ["profile.ts"], path: "/profile", input: "id",
        cases: [{ value: "a", status: 200, body: "A" }, { value: "b", status: 200, body: "B" }] },
    }] }));
    const policy = { version: 1, public_key: Buffer.from(key.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex"),
      max_age_s: 120, auto_rollback: false };
    writeFileSync(join(dir, ".loki/policies.json"), JSON.stringify({ production: { targets: [{
      name: "prod", provider: "pipeline", pipeline: { workflow: "deploy.yml", repo, watch_s: 1, poll_s: 1 },
      environments: ["preview", "staging", "production"], url: { preview: url, staging: url, production: url },
      health_path: "/health", journey_monitor: policy,
    }] } }));
    ok((await confirmJourney(dir, id, "suite")).ok, "confirmed journey");
    const spec = placeOf(dir).policy.targets[0]!, setup = yesTo(spec).setup;
    const now = Date.now(), at = (offset: number) => new Date(now + offset);
    const deploy = ledger.newShipId(at(-240_000));
    const scope = { target: "prod", environment: "production", commit: sha };
    ledger.appendShip(records, { ...scope, id: deploy, kind: "deploy", at: at(-240_000).toISOString(), by: "suite",
      data: { end: "accepted", target_sha256: setup, now: { commit: sha, state: "live", healthy: true, url } } });
    const monitor = targetMonitor(placeOf(dir), spec, "production");
    ok(monitor, "monitor bound to the signed installation");
    const { schema, boundary_sha256, file, checks } = monitor!.request;
    const path = join(process.env.HOME!, file);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 }); // private, as the reader of the report requires, whatever the umask
    const hex = (s: string) => createHash("sha256").update(s).digest("hex");
    const append = (offset: number, data: object, extra: object = {}) => ledger.appendShip(records, {
      ...scope, id: ledger.newShipId(at(offset)), kind: "journey", by: null, at: at(offset).toISOString(), data, ...extra,
    });
    const sample = (generation: number, offset: number, healthy: boolean) => {
      const observed_at = at(offset).toISOString();
      const readings = checks[0]!.values.map((value: string): [string, string, number, string] => [id, value, 200, hex(healthy ? value.toUpperCase() : "wrong")]);
      const message = JSON.stringify([schema, boundary_sha256, generation, observed_at, true, readings]);
      const pin = { boundary_sha256, generation, observed_at, sha256: hex(message) };
      const signature = sign(null, Buffer.from(message), key.privateKey).toString("hex");
      writeFileSync(path, JSON.stringify({ schema, boundary_sha256, generation, observed_at, complete: true, readings, signature }), { mode: 0o600 });
      append(offset + 1, { act: "reported", deploy, ...pin });
      return { act: "watched", id, setup, deploy, confirmation: checks[0]!.confirmation, report: pin, ok: healthy,
        seen: readings.map(([, input, status, body]: [string, string, number, string]) => ({ input, status, body })) };
    };

    const failure = sample(1, -200_000, false);
    append(-199_999, failure);
    eq((await api(g, "PUT", "/v1/switches/signals", OWNER, { on: true })).status, 200, "signals enabled");
    eq((await api(g, "POST", "/v1/signals", OWNER, [{
      id, source: "desk", text: "Profile read failed", repo, release: sha, kind: "error", deployment_id: deploy, deployment_target: "prod", deployment_environment: "production", at: at(-190_000).toISOString(),
    }])).status, 200, "signal received");
    const read = async () => (await api(g, "GET", "/v1/proposals", OWNER)).json.proposals[0].incident.journeys;
    const expected = (recovered_at: string | null) => [{ journey: id, failed_at: at(-199_999).toISOString(), recovered_at }];
    eq(await read(), expected(null), "failure stays open");
    append(-150_000, sample(2, -150_001, true));
    eq(await read(), expected(null), "expired signed pass");
    const fresh = sample(3, -1000, true);
    eq(await read(), expected(null), "a fresh report alone does not show recovery");
    for (const [example, data, otherScope] of [
      ["journey", { ...fresh, id: "search" }, {}],
      ["release", fresh, { commit: "f".repeat(40) }],
      ["target", fresh, { target: "other" }],
      ["installation", { ...fresh, deploy: ledger.newShipId(at(-120_000)) }, {}],
    ] as const) {
      append(-999, data, otherScope);
      eq(await read(), expected(null), "a pass on another " + example + " does not close the failure");
    }
    append(-998, fresh);
    eq(await read(), expected(at(-998).toISOString()), "current signed pass on the failed installation");
    append(-997, { ...fresh, ok: null });
    eq(await read(), expected(null), "a newer incomplete watch holds recovery");
  } finally {
    if (old === undefined) delete process.env.LOKI_RECEIPT_SIGNING_KEY;
    else process.env.LOKI_RECEIPT_SIGNING_KEY = old;
    g.stop();
  }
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
    const { deploy } = await shipCauseStandIn(g, repo, { newRecord, writeRecord, shipRecordDir });
    // a source's own address names the repository; these errors arrive as OpenTelemetry logs
    const secret = "made-up-for-this-suite";
    const src = (await api(g, "PUT", "/v1/signals/sources", p, { kind: "otlp", name: "desk", repo, secret })).json.sources[0];
    const send = async (text: string, service?: string) => api(g, "POST", new URL(src.address).pathname, secret, { resourceLogs: [{ resource: { attributes: [...Object.entries({ "loki.deployment.id": deploy, "loki.deployment.target": "prod", "deployment.environment.name": "production", ...(service ? { "service.name": service } : {}) })].map(([key, stringValue]) => ({ key, value: { stringValue } })) }, scopeLogs: [{ logRecords: [{ timeUnixNano: `${Date.now()}000000`, severityNumber: 17, body: { stringValue: text } }] }] }] });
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
    const resolved = (sql.query("select text, key from signals order by text").all() as { text: string; key: string }[]).map((s, i) => ({ id: `r${i}`, source: "desk", text: s.text, kind: "error", state: "resolved", repo, deployment_id: deploy, deployment_target: "prod", deployment_environment: "production",
      ...(String(JSON.parse(s.key)[4]).startsWith("key:") ? { key: String(JSON.parse(s.key)[4]).slice(4) } : {}) }));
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
    const change0 = one[0].incident.cause.changes[0].change;
    ok((await api(g, "POST", "/v1/ship/delivery/repair", p, { repo, change: change0 })).status === 409, "the repair ended and nothing came back yet: no second start");
    await Bun.sleep(5); // the next signal is of a later moment
    await send("paging breaks");
    const back = (await read())[0];
    eq([back.state, back.incident.again], ["proposed", true], "came back");
    eq(back.incident.choices.find((x: { id: string }) => x.id === "repair").instead, null, "reported again after the repair ended, so a person may start another");
    const joined = (await api(g, "POST", "/v1/signals", p, [{ id: "j1", source: "desk", text: "paging breaks", kind: "error" }])).json;
    eq([joined.added, joined.proposals, joined.unplaced], [1, 1, 1], "a signal without repository or deployment does not join the scoped incident");
    // a removed source keeps its secret until a person forgets it, and can still be told to
    const gone = (await api(g, "DELETE", `/v1/signals/sources/${src.id}`, p)).json;
    ok(/still kept on this Hub/.test(gone.say), "the removal says the secret is kept");
    eq([(await send("paging breaks")).status, gone.sources[0].removed, gone.sources[0].secret_from], [404, true, "kept here"], "removed: the address refuses");
    const forgot = await api(g, "DELETE", `/v1/signals/sources/${src.id}?forget=1`, p, {});
    eq([forgot.status, forgot.json.sources[0].secret_from], [200, "missing"], "the secret of a removed source is forgotten");
  } finally { deliveryIo.run = run; g.stop(); }
});
// Plants: signals.ts take() dropping a repeated id without last_at (the second post then reads as well again); decide sending live: true for a change that is not live.
await leg("a line sent again after the take back is not well, and the choices follow the record as it is now", async () => {
  const D = await import(join(ROOT, "loki-ts/src/ship/deliver.ts")), { shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const { shipCauseStandIn } = await incidentStandIn();
  const g = hub(true), repo = "acme/inc2", p = OWNER;
  let records = "";
  try {
    eq((await api(g, "PUT", "/v1/switches/signals", p, { on: true })).status, 200, "on");
    const { deploy } = await shipCauseStandIn(g, repo, { newRecord: D.newRecord, writeRecord: (d: string, r: unknown) => { records = d; D.writeRecord(d, r); }, shipRecordDir });
    const post = async () => (await api(g, "POST", "/v1/signals", p, [{ id: "same-alert", source: "lines", repo, kind: "error",
      text: "payment failed for order 7", at: new Date().toISOString(), deployment_id: deploy,
      deployment_target: "prod", deployment_environment: "production" }])).json;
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
await leg("dependency holes follow a repository that moves to another organisation", async () => {
  // Plants: the insert of a scan without its conflict clause.
  eq((await api(q, "PUT", "/v1/holes/scans", OWNER, scan("gone/holes", "aaaa111", { holes: [ONE] }))).status, 200, "first");
  ten.createOrg(q.db, { id: "beta3" }); ten.addProjectRepos(q.db, { orgId: "beta3", repos: ["gone/holes"] });
  eq((await api(q, "PUT", "/v1/holes/scans", OWNER, scan("gone/holes", "aaaa222", { holes: [ONE] }))).status, 200, "a scan after the move");
  eq(q.db.$client.query("select distinct org_id from hole_findings where repo = 'gone/holes'").all(), [{ org_id: "beta3" }], "the row moved");
});
await leg("an imported finding whose fix failed or was cancelled is open again", async () => {
  // Plants: importedRows returning the stored state.
  const sarif = { version: "2.1.0", runs: [{ tool: { driver: { name: "lint" } }, results: [{ ruleId: "r2", message: { text: "a finding" }, locations: [{ physicalLocation: { artifactLocation: { uri: "b.js" }, region: { startLine: 1 } } }] }] }] };
  eq((await api(q, "PUT", "/v1/holes/imports", OWNER, { repo: "stuck/lib", sarif })).status, 200, "imported");
  const sql = q.db.$client, state = async () => (await api(q, "GET", "/v1/holes/imported", OWNER)).json.rows.find((r: { repo: string }) => r.repo === "stuck/lib").state;
  sql.query("update scan_findings set state = 'fixing', item_id = 'q-stuck' where repo = 'stuck/lib'").run();
  sql.query("insert into queue_items (id, org_id, repo, kind, ref, request, state, attempts, lease_epoch, created_at, updated_at) values ('q-stuck', '', 'stuck/lib', 'start', '', '{}', 'queued', 0, 0, ?, ?)").run(new Date().toISOString(), new Date().toISOString());
  eq(await state(), "fixing", "while it waits");
  for (const end of ["failed", "cancelled"]) {
    sql.query("update queue_items set state = ? where id = 'q-stuck'").run(end);
    eq(await state(), "open", end);
  }
  // Plants: the queue's retention deleting the row without opening its finding.
  sql.query("update queue_items set finished_at = '2000-01-01T00:00:00.000Z' where id = 'q-stuck'").run();
  const next = await api(q, "POST", "/v1/queue/items", OWNER, { kind: "scan", ref: "scan:stuck/lib", repo: "stuck/lib" });
  eq([next.status, sql.query("select id from queue_items where id = 'q-stuck'").all()], [201, []], "an enqueue prunes the old item");
  eq(await state(), "open", "after its item is pruned");
  sql.query("delete from queue_items where id = ?").run(next.json.item.id);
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
  // a protocol error is said in the protocol's own shape. Plants: app.ts without the /v1/a2a answer; a2a.ts reading auth.scheme without the ?.
  eq((await api(q, "POST", "/v1/a2a", p1, [])).json.error?.code, -32600, "a list is not a request");
  eq((await rpc(p1, "CreateTaskPushNotificationConfig", { taskId: ids[0], url: "https://example.com/h", authentication: null })).error?.code, -32602, "a null authentication is refused");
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
    const { chatCmd } = await import(join(ROOT, "loki-ts/src/commands/chat.ts")), cli = (...args: string[]) => chatCmd(args, { ...env, LOKI_CONTROL_TOKEN: OWNER }, { url: l.url });
    eq([await cli("match", "U9", "bob"), await cli("unmatch", "U9"), await cli("unmatch", "U9")], [0, 0, 1], "match and unmatch from the command line; removing nobody is said");
    // a question said in a thread, for work that does not wait on it any more (answered or ended elsewhere), is closed there once
    // only what was said since this Hub first posted: the mark is put an hour back, and a question from before it gets no later word
    sqlite.query("insert into chat_seen(org_id, adapter, event_id, at) values(?, 'stand-in', 'followups-since', ?) on conflict(org_id, adapter, event_id) do update set at = excluded.at").run(org, new Date(Date.now() - 3_600_000).toISOString());
    for (const [id, kind, say] of [["chl_old", "start", "start main/site older question"], ["chl_old:ask:000000000000:say", "say", "Loki has a question"]])
      sqlite.query("insert into chat_lines(id, org_id, adapter, channel, thread, chat_user, person, kind, text, work, item_id, trace_id, at) values(?, ?, 'stand-in', 'C0PUBLIC', '7.7', 'U1', 'ann', ?, ?, 'gone', 'gone', 't', ?)").run(id!, org, kind!, say!, new Date(Date.now() - 7_200_000).toISOString());
    for (const [id, kind, say] of [["chl_ask", "start", "start main/site old question"], ["chl_ask:ask:000000000000:say", "say", "Loki has a question"]])
      sqlite.query("insert into chat_lines(id, org_id, adapter, channel, thread, chat_user, person, kind, text, work, item_id, trace_id, at) values(?, ?, 'stand-in', 'C0PUBLIC', '8.8', 'U1', 'ann', ?, ?, 'gone', 'gone', 't', ?)").run(id!, org, kind!, say!, new Date().toISOString());
    await said(/^Loki is no longer waiting on the question above/);
    eq(sqlite.query("select id from chat_lines where id like 'chl_old%:closed:say'").all(), [], "nothing for the older question");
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
  const S = svc(q, mainOrg(), "m-agent"), change = "w-point", work = `change:${change}`, sql = q.db.$client;
  const up = { state: "up", repo: "main/site", address: "http://127.0.0.1:4100", work };
  eq((await api(q, "PUT", "/v1/preview", S, up)).json.code, "preview_changed", "a work this Hub does not hold takes no preview");
  q.db.insert((await import(join(CP, "db/schema.ts"))).runs).values({ sourceId: "00000000000000b2", runId: "e10-point", orgId: mainOrg(), originRepo: "main/site", changeId: change, endedAt: new Date().toISOString(), verdict: "STOPPED", partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 }).run();
  (await import(join(CP, "server/work_index.ts"))).rebuildWork(q.db);
  const id = (await api(q, "PUT", "/v1/preview", S, up)).json.id;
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
  // the goal routes hand a lease to a worker of this machine against its checkout; publish/reconcile reads the run folder here and asks the code host with this machine's sign-in; planted starts and stops a process in a clone here
  // the goal page's challenge and runbook decisions (#1161) read the goal from the folder of this machine, as the goal page does
  const HERE = /^(POST \/v1\/goals\/:id\/(challenges(\/:challenge\/resolve)?|runbook-proposals\/:miss\/decide)|POST \/v1\/queue\/items\/:id\/goal(\/(status|continue))?|POST \/v1\/runs\/:source\/:run\/publish\/reconcile|POST \/v1\/(import|start\/check|repos\/(add|remote)|checkpoints(\/:id\/rollback)?|focus|knowledge\/sync|control\/:action|service\/(restart|stop)|sessions|share\/link|backup)|PUT \/v1\/(config|workspace|repo\/instructions|share)|DELETE \/v1\/focus|(PUT|DELETE) \/v1\/knowledge\/folder\/file|DELETE \/v1\/runs\/:source\/:run|POST \/v1\/runs\/:source\/:run\/(resume|publish|ready|stop-after-step|undo|close)|POST \/v1\/(ship|contract|programs)(\/.*)?|POST \/v1\/verify-pr\/planted(\/stop)?)$/;
  const routes = (loopbackOnly: boolean): string[] => { const dir = join(T, `routes-${loopbackOnly}`); mkdirSync(join(dir, "repo"), { recursive: true }); const a = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly, token: OWNER, tenancy: true, queue: true, owner: "owner" }); try { return a.app.routes.map((r) => `${r.method} ${r.path}`).filter((r) => !/^(ALL|GET) /.test(r)); } finally { a.close(); } };
  const far = new Set(routes(false)), near = routes(true);
  const close = "POST /v1/runs/:source/:run/close";
  ok(near.includes(close) && !far.has(close), "closing an issue requires this machine's sign-in");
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
// Plant: postPublic in loki-ts/src/integrations/a2a.ts asking the name itself again (request to host instead of to.ip), or without its own end of a late send.
await leg("what the Hub sends goes to the address that was checked, follows no redirect and ends when it is late", async () => {
  const { postPublic } = await import(join(ROOT, "loki-ts/src/integrations/a2a.ts")), key = join(T, "send.key"), crt = join(T, "send.crt"), tlsWas = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt, "-days", "2", "-subj", "/CN=made-up"], { stdio: "ignore" });
  const seen: string[] = [], to = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: readFileSync(key, "utf8"), cert: readFileSync(crt, "utf8") }, fetch: async (r) => {
    seen.push(`${r.headers.get("host")!.split(":")[0]} ${await r.text()}`);
    if (r.url.endsWith("/late")) await Bun.sleep(5000);
    return new Response(null, r.url.endsWith("/away") ? { status: 302, headers: { location: "http://127.0.0.1:1/" } } : { status: 204 });
  } });
  const url = (path: string) => `https://name.invalid:${to.port}/${path}`, checked = async () => ({ ok: true as const, ip: "127.0.0.1" });
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try {
    eq([await postPublic(url("in"), {}, "one", undefined, checked), await postPublic(url("away"), {}, "two", undefined, checked), seen], [{ status: 204 }, { status: 302 }, ["name.invalid one", "name.invalid two"]], "sent to the checked address under its own name");
    eq([await postPublic(url("late"), {}, "three", AbortSignal.timeout(200), checked).catch((e: Error) => e.message), await postPublic(url("in"), {}, "four", AbortSignal.abort(), checked).catch((e: Error) => e.message)], ["no answer in time", "no answer in time"], "a late send ends");
    ok("refused" in await postPublic("https://10.0.0.1/", {}, "five"), "a private address is refused");
  } finally { if (tlsWas === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = tlsWas; to.stop(true); }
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
    // work the queue has forgotten. Plant: taskOf without the branch for an item that is gone
    const gone = async (s: string, result: string | null): Promise<string> => {
      sql.query("update a2a_tasks set state = ?, result = ?, item_id = 'qi-forgotten' where id = ?").run(s, result, cut.id);
      return (await rpc("GetTask", { id: cut.id })).result.status.message.parts[0].text;
    };
    eq(await gone("TASK_STATE_COMPLETED", "VERIFIED"), "VERIFIED", "the kept result");
    ok((await gone("TASK_STATE_WORKING", null)).includes("outcome is not known"), "never the quote again");
    // a quiet stream says it is alive. Plant: the stream without its heartbeat
    const beat = process.env.LOKI_CONTROL_STREAM_HEARTBEAT_MS;
    process.env.LOKI_CONTROL_STREAM_HEARTBEAT_MS = "50";
    try {
      const r = await fetch(`${l.url}/v1/a2a`, { method: "POST", headers: { authorization: `Bearer ${ann}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SubscribeToTask", params: { id: cut.id } }) });
      const reader = r.body!.getReader(), dec = new TextDecoder(), until = Date.now() + 3000;
      let heard = "";
      while (!heard.includes(": heartbeat") && Date.now() < until) {
        const got = await Promise.race([reader.read(), Bun.sleep(3000).then(() => null)]);
        if (!got || got.done) break;
        heard += dec.decode(got.value);
      }
      await reader.cancel();
      ok(heard.includes(": heartbeat"), `heartbeat: ${heard.slice(0, 200)}`);
    } finally {
      if (beat === undefined) delete process.env.LOKI_CONTROL_STREAM_HEARTBEAT_MS; else process.env.LOKI_CONTROL_STREAM_HEARTBEAT_MS = beat;
    }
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
    const previewCommit = "a".repeat(40);
    sql.query("insert into previews (id, org_id, work, repo, address, state, by, at, commit_sha) values ('prv-s', ?, 'w-open', 'main/site', '', 'starting', 'owner', ?, ?)").run(org, new Date().toISOString(), previewCommit);
    eq([(await wanted(OWNER)).json.id, rows().length], ["prv-s", 1], "a second press meets the row");
    const launch = { state: "up", id: "prv-s", repo: "main/site", address: "http://127.0.0.1:4100" };
    eq((await api(h, "PUT", "/v1/preview", OWNER, { ...launch, commit: "b".repeat(40) })).json.code, "preview_changed", "a different checkout cannot publish");
    eq((await api(h, "PUT", "/v1/preview", OWNER, { ...launch, commit: previewCommit })).status, 200, "the reserved checkout can publish");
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
    // Plants: the host test dropped from commandGone.
    const { commandGone } = await import(join(CP, "server/routes/preview.ts"));
    eq([commandGone(true, "another-machine", gone), commandGone(true, hostname(), gone), commandGone(true, null, gone), commandGone(false, "another-machine", gone)], [false, true, true, true], "on a shared store a Hub does not end a preview that runs on another machine");
    const kept = await api(h, "PUT", "/v1/preview/points", OWNER, { work: "w-open", route: "/", text: "make it shorter" });
    const point = (await api(h, "GET", "/v1/preview?work=w-open", OWNER)).json.points[0];
    const yes = await api(h, "POST", `/v1/preview/points/${kept.json.id}/decide`, OWNER, { yes: true, shown: point.seen });
    eq([yes.status, /only for what is open on it/.test(yes.json.error)], [409, true], "a ready pull request gets no second one");
    eq([(sql.query("select count(*) n from queue_items").get() as { n: number }).n, (await api(h, "GET", "/v1/preview?work=w-open", OWNER)).json.points[0].state], [0, "said"], "nothing started, the point waits");
    eq((await api(h, "PUT", "/v1/preview/points", svc(h, "beta", "b-agent"), { work: "w-open", route: "/", text: "x" })).status, 404, "another organisation");
    sql.query("update work_index set bucket = 'delivered', change_id = 'c-open' where id = 'w-open'").run();
    eq((await api(h, "PUT", "/v1/preview", OWNER, { ...launch, state: "heartbeat", commit: previewCommit })).json.code, "preview_down", "a heartbeat settles ended work without a dashboard read");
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
await leg("SARIF: a rule pack's security-severity is read, and a run that did not finish is not read whole", async () => {
  const { fromSarif, toolsReadWhole } = await import(join(ROOT, "loki-ts/src/contrib/sarif.ts"));
  const results = [{ ruleId: "r1", ruleIndex: 0, rule: { toolComponent: { index: 0 } }, message: { text: "a finding" }, locations: [{ physicalLocation: { artifactLocation: { uri: "a.js" }, region: { startLine: 1 } } }] }];
  const log = (more = {}) => ({ version: "2.1.0", runs: [{ tool: { driver: { name: "scan" }, extensions: [{ name: "pack", rules: [{ id: "r1", properties: { "security-severity": "9.8" } }] }] }, results, ...more }] });
  eq(fromSarif(log(), "acme/web").findings.map((f: { severity: string }) => f.severity), ["critical"], "severity from tool.extensions[].rules");
  eq(toolsReadWhole(log()), ["scan"], "a finished run is read whole");
  eq(toolsReadWhole(log({ invocations: [{ executionSuccessful: false }] })), [], "a run that did not finish");
});
q.stop();
console.log(out.join("\n"));
process.exit(0);
