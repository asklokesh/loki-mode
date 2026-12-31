import "./home-guard.ts";
// Driver for the level of a repository, the credentials of one lease and the recorded start revision. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: no control-*.ts driver owns repo_level.ts, lease_credential.ts or start_revision.ts.
// Usage: bun repo-level.ts <repo root> <temp dir>; with --preload fixtures/on-postgres.ts every store is Postgres instead of a SQLite file.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const [, , ROOT, T] = process.argv as [string, string, string, string];
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { createOrg, addProjectRepos, createToken } = await import(join(CP, "db/tenancy.ts"));
const { targetMoved } = await import(join(CP, "server/start_revision.ts"));
delete process.env.LOKI_LEASE_GITHUB_APP_ID;
delete process.env.LOKI_LEASE_GITHUB_APP_KEY_FILE;

const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const out: string[] = [];
const leg = async (name: string, f: () => Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };

const dir = join(T, "hub");
mkdirSync(join(dir, "repo"), { recursive: true });
const OWNER = "repo-level-owner-token";
const hub = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, tenancy: true, queue: true, ghImpl: (async () => ({ code: 1, stdout: "", stderr: "stub" })) as never });
const sql = hub.db.$client;
type Body = Record<string, any>;
const call = async (method: string, path: string, body?: unknown, tok: string = OWNER): Promise<{ status: number; body: Body }> => {
  const headers: Record<string, string> = { host: "127.0.0.1", authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) };
  const r = await hub.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), { requestIP: () => ({ address: "127.0.0.1" }) });
  return { status: r.status, body: await r.json().catch(() => ({})) as Body };
};
const HEAD = { branch: "main", sha: "a".repeat(40) };
/** One start item of its own repository, queued and leased. */
const leased = async (repo: string, request: Body = {}) => {
  const made = await call("POST", "/v1/queue/items", { kind: "start", ref: `${repo}#1`, repo, request });
  eq(made.status, 201, "enqueue");
  const l = await call("POST", "/v1/queue/lease", { owner: "w", repo });
  eq([l.status, l.body.item?.id], [200, made.body.item.id], "lease");
  const id = l.body.item.id as string, held = { lease_token: l.body.lease_token as string, lease_epoch: l.body.lease_epoch as number };
  return { id, held, path: `/v1/queue/items/${id}` };
};
const credential = (w: { path: string; held: Body }) => call("POST", `${w.path}/credential`, w.held);

await leg("no code host App: the answer says not_configured and carries no code host token", async () => {
  const r = await credential(await leased("acme/plain"));
  eq([r.status, r.body.code_host], [200, { status: "not_configured" }], "credential");
  eq(typeof r.body.hub_token, "string", "the lease has its own Hub token");
});

await leg("a goal or an operation item: 409 no_lease_credential", async () => {
  const w = await leased("acme/goal");
  sql.query("update queue_items set kind = 'goal' where id = ?").run(w.id);
  const goal = await credential(w);
  eq([goal.status, goal.body.code], [409, "no_lease_credential"], "goal");
  sql.query("update queue_items set kind = 'start', dedupe_key = 'provider-op:case' where id = ?").run(w.id);
  const op = await credential(w);
  eq([op.status, op.body.code], [409, "no_lease_credential"], "operation");
});

await leg("a stale or missing lease epoch is refused", async () => {
  const w = await leased("acme/epoch");
  for (const lease_epoch of [w.held.lease_epoch + 1, undefined]) {
    const r = await call("POST", `${w.path}/credential`, { lease_token: w.held.lease_token, lease_epoch });
    eq([r.status, r.body.code], [409, "stale_epoch"], `epoch ${lease_epoch}`);
  }
});

await leg("once the lease ended its Hub token is refused and nothing more is issued", async () => {
  const w = await leased("acme/ended"), issued = await credential(w), token = issued.body.hub_token as string;
  const check = () => call("POST", "/v1/grants/check", { goal: "g", action: "deploy.preview", repo: "acme/ended" }, token);
  eq((await check()).status, 200, "live lease");
  eq((await call("POST", `${w.path}/release`, { ...w.held, reason: "the worker is stopping" })).status, 200, "release");
  eq((await check()).status, 401, "ended lease");
  eq((await credential(w)).status, 409, "credential after the end");
});

await leg("a hold for a moved target is kept as target_moved and unhold clears the recorded revision", async () => {
  const w = await leased("acme/moved", { start_revision: HEAD });
  const before = (await call("GET", w.path)).body.start_revision;
  eq([before?.sha, before?.recorded_at], [HEAD.sha, "enqueue"], "recorded at enqueue");
  const why = targetMoved(before, { branch: "main", sha: "b".repeat(40) });
  eq(typeof why, "string", "moved");
  eq((await call("POST", `${w.path}/hold`, { ...w.held, cause: "target_moved", reason: why })).status, 200, "hold");
  eq(sql.query("select held_cause c from queue_items where id = ?").get(w.id), { c: "target_moved" }, "held");
  eq((await call("POST", `${w.path}/unhold`, {})).status, 200, "unhold");
  const after = (await call("GET", w.path)).body;
  eq([after.start_revision, after.start_revision_text], [null, "not recorded"], "cleared");
});

await leg("an item with no start revision runs as before", async () => {
  const w = await leased("acme/unrecorded");
  const beat = await call("POST", `${w.path}/heartbeat`, w.held);
  eq([beat.status, "start_revision" in beat.body], [200, false], "heartbeat");
  eq((await call("GET", w.path)).body.start_revision, null, "nothing recorded");
});

await leg("one organisation never reads another's level, and a service token cannot lower its own", async () => {
  for (const id of ["one", "two"]) createOrg(hub.db, { id });
  addProjectRepos(hub.db, { orgId: "one", repos: ["one/api"] });
  addProjectRepos(hub.db, { orgId: "two", repos: ["two/api"] });
  const tok = (orgId: string): string => createToken(hub.db, { orgId, name: "case", role: "admin" }).token;
  const one = tok("one"), two = tok("two");
  const own = await call("GET", "/v1/repo-level?repo=one/api", undefined, one);
  eq([own.status, own.body.level, own.body.lower], [200, "unknown", null], "own repository with no checkout");
  const other = await call("GET", "/v1/repo-level?repo=one/api", undefined, two);
  eq([other.status, other.body.code, "level" in other.body], [404, "repo_not_found", false], "another organisation");
  const lower = await call("POST", "/v1/repo-level/lower", { repo: "two/api", from: "unknown" }, two);
  eq([lower.status, lower.body.code], [403, "person_only"], "a service token");
});

hub.close();
console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
