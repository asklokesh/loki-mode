import "./home-guard.ts";
// An incident whose recovery nobody measured (server/routes/signals.ts, routes/needs.ts): `bun incident-returns.ts <repo root> <work dir>` prints "PASS <leg>" or "FAIL <leg>".
// Real delivery records and signed deploy lines in a throwaway home, read through GET /v1/proposals, GET /v1/needs and the decide route with real tokens.
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!);
process.env["LOKI_CONTROL_ALLOW_TEMP_SOURCES"] = "1";
const CP = join(ROOT, "packages/control-plane/src"), SRC = join(ROOT, "loki-ts/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { addProjectRepos, createToken, createUser, ownerOrg, setMembership } = await import(join(CP, "db/tenancy.ts"));
const { holdTo } = await import(join(CP, "db/company.ts"));
const schema = await import(join(CP, "db/schema.ts"));
const { newRecord, writeRecord } = await import(join(SRC, "ship/deliver.ts"));
const { appendShip, newShipId, shipRecordDir } = await import(join(SRC, "ship/ledger.ts"));

const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
let failed = 0;
const leg = async (name: string, f: () => Promise<void>) => { try { await f(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); } };

const OWNER = "owner-token-for-incident-returns";
const app = createApp({ dbPath: join(T, "control.db"), repoDir: T, loopbackOnly: true, token: OWNER, tenancy: true });
const sql = app.db.$client, org = ownerOrg(app.db)!;
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
const call = async (path: string, token = OWNER, body?: unknown) => {
  const res = await app.app.fetch(new Request(`http://127.0.0.1${path}`, { method: body ? "POST" : "GET",
    headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), LOOP);
  return { status: res.status, json: (await res.json()) as any };
};
const flip = (state: "on" | "off") => {
  sql.query("delete from org_switches where org_id = ? and name = 'signals'").run(org);
  sql.query("insert into org_switches (org_id, name, state, by, at) values (?, 'signals', ?, 'test', ?)").run(org, state, new Date().toISOString());
};
flip("on");
createUser(app.db, { id: "cy" });
setMembership(app.db, { orgId: org, userId: "cy", role: "operator" });
addProjectRepos(app.db, { orgId: org, repos: ["acme/other"] });
holdTo(app.db, { org, userId: "cy", teams: [], repos: ["acme/other"], by: "test" });
const HELD = createToken(app.db, { orgId: org, name: "cy", userId: "cy" }).token;
const SERVICE = createToken(app.db, { orgId: org, name: "ci", role: "operator" }).token;

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
// each incident has its own sender: a later signal from the same one would read as heard from, and so as well
const signal = (pid: string, id: string, key: string, at: Date, state: string | null = null) =>
  sql.query("insert into signals (id, org_id, source, text, count, proposal_id, stand_in, at, key, state) values (?, ?, ?, 'Paging fails.', 1, ?, 0, ?, ?, ?)")
    .run(`${pid}-${id}`, org, `sentry-${pid}`, pid, at.toISOString(), key, state);
let n = 0;
/** One incident whose repair went live, or whose change was taken back, `hours` ago, with a sender that has said nothing since. */
async function incident(hours: number, takenBack = false) {
  const k = ++n, repo = `acme/ret${k}`, dir = join(T, `repo-${k}`), source = k.toString(16).padStart(16, "0"), pid = `p-${k.toString(16).padStart(16, "0")}`;
  mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=s", "-c", "user.email=s@invalid", ...a], { cwd: dir, encoding: "utf8" }).stdout.trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", `https://github.com/${repo}.git`);
  git("commit", "-q", "--allow-empty", "-m", "fix");
  const sha = git("rev-parse", "HEAD"), run = `e10-ret-${k}`, at = ago(hours);
  addProjectRepos(app.db, { orgId: org, repos: [repo] });
  app.db.insert(schema.localRepos).values({ sourceId: source, realpath: dir, name: `checkout-${k}`, discoveredAt: new Date().toISOString() }).run();
  const ev = (seq: number, type: string, data: Record<string, unknown>) => ({ v: 1, seq, ts: at.toISOString(), run, type, stage: null, data });
  const sent = await call("/v1/ingest", OWNER, { source, run_id: run, events: [ev(0, "run.started", { task_source: "text", origin_repo: repo, started_by: `queue:q-${k}` }),
    ev(1, "run.completed", { verdict: "NOT_PROVEN", not_proven: [], pr_url: `https://github.com/${repo}/pull/8` })] });
  eq(sent.status, 200, "ingest");
  const records = shipRecordDir(dir, process.env);
  const record = (change: string, more: Record<string, unknown>) => writeRecord(records, { ...newRecord({ repo, change, pr_url: `https://github.com/${repo}/pull/${change}`, branch: `loki/${change}`, base: "main", title: "Paging", head: sha, run_id: change === "8" ? run : null, ids: { goal: null, work: null, run: null, session: null }, trace_id: null, targets: ["prod"], now: at }), ...more });
  if (takenBack) record("7", { state: "taken_back", merge_commit: sha, merged_at: at.toISOString(), ended_at: at.toISOString() });
  else {
    record("8", { state: "watching", merge_commit: sha, merged_at: at.toISOString(), merged_by: "ana" });
    appendShip(records, { id: newShipId(at), kind: "deploy", at: at.toISOString(), target: "prod", environment: "production", commit: sha, by: "bo", data: { end: "accepted", rehearsal: false, now: { commit: sha, state: "live", healthy: true, url: null } } });
  }
  const cause = { build: sha, live_at: at.toISOString(), target: "prod", deploy_id: "ship-x", environment: "production", named_by: "deployment", evidence: [], say: "The cause.",
    changes: [{ change: "7", title: "Paging", pr_url: `https://github.com/${repo}/pull/7`, run_id: null, state: "watching", live_at: null, undo_step: null }] };
  const first = ago(hours + 1);
  sql.query("insert into proposals (id, org_id, repo, title, why, state, item_id, at, updated_at, kind, cause) values (?, ?, ?, 'Paging fails.', '1 signal from 0 customers says this', ?, ?, ?, ?, 'incident', ?)")
    .run(pid, org, repo, takenBack ? "proposed" : "accepted", takenBack ? null : `q-${k}`, first.toISOString(), first.toISOString(), JSON.stringify(cause));
  signal(pid, "1", "k1", first);
  return { pid, repo, records };
}
const seen = async (pid: string, token = OWNER) => (await call("/v1/proposals", token)).json.proposals?.find((p: any) => p.id === pid)?.incident ?? null;
const cards = async (pid: string, token = OWNER) => (await call("/v1/needs", token)).json.queue.filter((c: any) => c.id.includes(pid));
const offered = (i: any) => !!i?.choices.some((c: any) => c.id === "confirm_well");
const confirm = (pid: string, token = OWNER) => call(`/v1/proposals/${pid}/decide`, token, { act: "confirm_well" });

await leg("a silent sender 25 hours after live: the choice and one card that links to the incident", async () => {
  const s = await incident(25), i = await seen(s.pid);
  eq([i.well.state, offered(i)], ["not measured", true], "incident");
  const got = await cards(s.pid);
  eq(got.map((c: any) => [c.id, c.title, c.why, c.actions[0].id, c.actions[0].method, c.actions[0].path]),
    [[`recovery:${s.pid}`, "Recovery was not measured: Paging fails.", i.well.say, "open", "LINK", `#needs?proposal=${s.pid}`]], "card");
});
await leg("23 hours after live: the choice and no card", async () => {
  const s = await incident(23);
  eq([offered(await seen(s.pid)), (await cards(s.pid)).length], [true, 0], "too soon");
});
await leg("a taken back change: the proposed card says its first step not done, and recovery has its own card", async () => {
  const s = await incident(25, true), got = await cards(s.pid);
  eq(got.map((c: any) => c.id).sort(), [`proposal:${s.pid}`, `recovery:${s.pid}`], "cards");
  eq(got.find((c: any) => c.id.startsWith("proposal:")).steps, ["The cause."], "first step not done");
});
await leg("confirm records the name, then a new signal reads not yet, and a later resolve does not count the confirmed problem again", async () => {
  const s = await incident(25), done = await confirm(s.pid);
  eq(done.status, 200, "confirm");
  const i = await seen(s.pid);
  eq([i.well.state, / confirmed it is well at .* UTC\.$/.test(i.well.say), offered(i), (await cards(s.pid)).length], ["well", true, false, 0], "after confirm");
  const audit = sql.query("select count(*) n from actions where kind = 'proposal.well' and target = ?").get(s.pid) as { n: number };
  eq(audit.n, 1, "act");
  await new Promise((r) => setTimeout(r, 20));
  signal(s.pid, "2", "k2", new Date());
  eq([(await seen(s.pid)).well.state, (await confirm(s.pid)).json.code], ["not yet", "wrong_state"], "a new signal");
  await new Promise((r) => setTimeout(r, 20));
  const at = new Date();
  signal(s.pid, "3", "k2", at, "resolved");
  sql.query("update proposals set well_at = ?, well_say = ? where id = ?").run(at.toISOString(), "sentry reported it resolved.", s.pid);
  eq((await seen(s.pid)).well.state, "well", "only the newer problem needed its resolve");
});
await leg("a service token confirms nothing", async () => {
  const s = await incident(25), got = await confirm(s.pid, SERVICE);
  eq([got.status, got.json.code, (await seen(s.pid)).well.state], [403, "person_only", "not measured"], "service");
});
await leg("a person held to another repository sees no card and confirms nothing", async () => {
  const s = await incident(25), got = await confirm(s.pid, HELD);
  eq([got.status, got.json.code, (await cards(s.pid, HELD)).length, await seen(s.pid, HELD), (await seen(s.pid)).well.state], [403, "whole_organisation", 0, null, "not measured"], "held");
});
await leg("a delivery record that cannot be read: no card, no choice, and the confirm is refused", async () => {
  const s = await incident(25);
  writeFileSync(join(s.records, "deliver", "9.json"), "not a record");
  eq([offered(await seen(s.pid)), (await cards(s.pid)).length, (await confirm(s.pid)).json.code], [false, 0, "wrong_state"], "unreadable");
});
await leg("signals off: no card and no confirm", async () => {
  const s = await incident(25);
  flip("off");
  try { eq([(await cards(s.pid)).length, (await confirm(s.pid)).status], [0, 404], "off"); } finally { flip("on"); }
});
process.exit(failed ? 1 : 0);
