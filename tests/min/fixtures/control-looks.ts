import "./home-guard.ts";
// Driver for the night round: the Hub's read-only look (packages/control-plane/src/server/routes/looks.ts). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: no fixture drove a look. A stand-in command takes the reader's place (LOKI_CLAUDE_CLI), so no model is called.
// Usage: bun control-looks.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!, CP = join(ROOT, "packages/control-plane/src");
const reader = join(T, "reader.sh");
writeFileSync(reader, '#!/bin/sh\ncase "$*" in *--help*) exit 0;; esac\nprintf "%s" "$*" > "$LOOK_ARGS"\nsleep 1\nprintf \'{"result":"It is real, src/a.ts line 1.","total_cost_usd":0.25}\'\n');
chmodSync(reader, 0o755);
process.env.LOKI_CLAUDE_CLI = reader;
process.env.LOOK_ARGS = join(T, "args");
const { createApp } = await import(join(CP, "server/app.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { endLooks } = await import(join(CP, "server/routes/looks.ts"));

const out: string[] = [];
const leg = (name: string, f: () => Promise<void>) => f().then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };

mkdirSync(join(T, "api"), { recursive: true });
const repo = realpathSync(join(T, "api"));
const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a]);
git("init", "-q"); writeFileSync(join(repo, "a.txt"), "a\n"); git("add", "a.txt"); git("commit", "-qm", "a");
git("remote", "add", "origin", "https://example.invalid/acme/api.git");

const make = () => createApp({ dbPath: join(T, "control.db"), repoDir: repo, answerDir: join(T, "a"), loopbackOnly: false, token: "looks-owner", tenancy: true, owner: "owner" });
const app = make();
const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.app.fetch });
ten.createOrg(app.db, { id: "acme" }); ten.addProjectRepos(app.db, { orgId: "acme", repos: ["acme/api", "acme/web"] });
ten.createOrg(app.db, { id: "beta" }); ten.addProjectRepos(app.db, { orgId: "beta", repos: ["beta/app"] });
const person = (org: string, id: string): string => {
  ten.createUser(app.db, { id }); ten.setMembership(app.db, { orgId: org, userId: id, role: "admin" });
  return ten.createToken(app.db, { orgId: org, name: `t-${id}`, userId: id }).token as string;
};
const A = person("acme", "ada"), B = person("beta", "bo");
const service = ten.createToken(app.db, { orgId: "acme", name: "svc", role: "admin" }).token as string;
const sql = app.db.$client;
sql.query("insert or ignore into local_repos (source_id, realpath, name, discovered_at) values ('api', ?, 'api', ?)").run(repo, new Date().toISOString());
const proposal = (id: string, r: string) => sql.query("insert into proposals (id, org_id, repo, title, why, state, at, updated_at) values (?, 'acme', ?, 't', 'w', 'proposed', 'x', 'x')").run(id, r);
proposal("p1", "acme/api"); proposal("p2", "acme/web");

const api = async (method: string, path: string, tok: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${s.port}${path}`, { method, headers: { authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
};
const press = (tok: string, id = "p1") => api("POST", "/v1/looks", tok, { kind: "proposal", id });
const rows = () => (sql.query("select count(*) n from looks").get() as { n: number }).n;

await leg("one press makes one running row and the same press again makes no second", async () => {
  eq((await press(A)).json.look.state, "running", "first");
  eq((await press(A)).json.look.state, "running", "second");
  eq(rows(), 1, "rows");
});
await leg("a service credential gets 403", async () => { eq((await press(service)).status, 403, "status"); });
await leg("no checkout gets 409 with the sentence", async () => {
  const r = await press(A, "p2");
  eq([r.status, r.json.error], [409, "This machine has no checkout of this repository to read."], "answer");
});
await leg("the end stores answer and cost", async () => {
  await Bun.sleep(3000);
  const l = (await api("GET", "/v1/looks?kind=proposal&id=p1", A)).json.looks.p1;
  eq([l.state, l.answer, l.usd], ["done", "It is real, src/a.ts line 1.", 0.25], "look");
});
await leg("the reader is held to the checkout, has no shell and may not open a credential store", async () => {
  const args = readFileSync(join(T, "args"), "utf8");
  eq([args.includes(`--allowedTools Read(/${repo}/**) `), args.includes(",Bash,"), args.includes("Bash(cat:*)"), args.includes("/.ssh")], [true, true, false, true], "arguments");
});
await leg("a stop ends the reader and the row says so", async () => {
  eq((await press(A)).json.look.state, "running", "pressed again");
  await Bun.sleep(400);
  eq(endLooks(sql, "beta"), [], "another organisation");
  eq(endLooks(sql, "acme"), [], "not reached");
  await Bun.sleep(400);
  const l = (await api("GET", "/v1/looks?kind=proposal&id=p1", A)).json.looks.p1;
  eq([l.state, l.why], ["failed", "It was stopped before it was finished."], "look");
});
await leg("another organisation reads nothing", async () => { eq((await api("GET", "/v1/looks?kind=proposal&id=p1", B)).json.looks, {}, "looks"); });
await leg("a restart fails a running row", async () => {
  sql.query("insert into looks (id, org_id, kind, ref, repo, commit_sha, state, \"by\", at) values ('look-old', 'acme', 'proposal', 'p2', 'acme/web', 'c', 'running', 'ada', '2026-12-01T00:00:00.000Z')").run();
  make().close();
  eq(sql.query("select state, why from looks where id = 'look-old'").get(), { state: "failed", why: "The Hub restarted while it looked." }, "row");
});
await leg("one row never has two running looks", async () => {
  const put = (id: string) => sql.query("insert into looks (id, org_id, kind, ref, repo, commit_sha, state, \"by\", at) values (?, 'acme', 'proposal', 'p9', 'acme/web', 'c', 'running', 'ada', 'x') on conflict do nothing").run(id).changes;
  eq([put("look-a"), put("look-b")], [1, 0], "rows written");
});
await leg("a queuing Hub with no checkout hands the look to a runner and keeps its answer and cost", async () => {
  const q = createApp({ dbPath: join(T, "control.db"), repoDir: repo, answerDir: join(T, "a"), loopbackOnly: false, token: "looks-owner", tenancy: true, owner: "owner", queue: true });
  const s2 = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: q.app.fetch });
  const call = async (method: string, path: string, tok: string, body?: unknown) => (await (await fetch(`http://127.0.0.1:${s2.port}${path}`, { method, headers: { authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) })).json()) as any;
  eq((await call("POST", "/v1/looks", A, { kind: "proposal", id: "p2" })).look.why, "Waiting for a runner.", "waits");
  eq((await call("POST", "/v1/queue/lease", "looks-owner", { owner: "old", repo: "acme/web" })).item, null, "an older runner");
  const got = await call("POST", "/v1/queue/lease", "looks-owner", { owner: "new", kinds: ["look"], repo: "acme/web" });
  await call("POST", `/v1/queue/items/${got.item.id}/complete`, "looks-owner", { lease_token: got.lease_token, lease_epoch: got.lease_epoch, result: { answer: "Real, a.txt line 1.", why: null, usd: 0.05, commit: "abc" } });
  const l = (await call("GET", "/v1/looks?kind=proposal&id=p2", A)).looks.p2;
  eq([l.state, l.answer, l.usd], ["done", "Real, a.txt line 1.", 0.05], "look");
  // Plant: sweepExpired puts a look back in the queue as it does a start.
  await call("POST", "/v1/looks", A, { kind: "proposal", id: "p2" });
  const lost = await call("POST", "/v1/queue/lease", "looks-owner", { owner: "gone", kinds: ["look"], repo: "acme/web" });
  sql.query("update queue_items set lease_expires_at = '2020-01-01T00:00:00.000Z' where id = ?").run(lost.item.id);
  eq((await call("POST", "/v1/queue/lease", "looks-owner", { owner: "next", kinds: ["look"], repo: "acme/web" })).item, null, "a lost look is not paid for twice");
  const said = (await call("GET", "/v1/looks?kind=proposal&id=p2", A)).looks.p2;
  eq([said.state, said.why], ["failed", "The runner that was looking was lost before it answered."], "the row says so");
  s2.stop(true); q.close();
});
console.log(out.join("\n"));
s.stop(true); app.close();
process.exit(0);
