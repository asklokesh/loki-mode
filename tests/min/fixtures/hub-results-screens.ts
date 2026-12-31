import "./home-guard.ts";
// Results screens (server/rights, routes/index.ts): `bun hub-results-screens.ts <repo root> <work dir>` prints "PASS <leg>" or "FAIL <leg>". A real store in a throwaway folder.
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!), CP = join(ROOT, "packages/control-plane");
const { createApp } = await import(join(CP, "src/server/app.ts"));
const { requiredScope } = await import(join(CP, "src/server/auth.ts"));
const ten = await import(join(CP, "src/db/tenancy.ts"));
const schema = await import(join(CP, "src/db/schema.ts"));
const RIGHTS = await Promise.all(["changes", "ship", "programs", "learning", "montrics", "holes"].map(async (n) => (await import(join(CP, `src/server/rights/${n}.ts`))).rights as { routes: [string, string, string][] }));

const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
let failed = 0;
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); } };

mkdirSync(join(T, "repo"), { recursive: true });
const OWNER = "owner-test-token-results-screens";
const h = createApp({ dbPath: join(T, "control.db"), repoDir: join(T, "repo"), loopbackOnly: true, token: OWNER, tenancy: true });
const db = h.db, now = new Date().toISOString();
ten.createOrg(db, { id: "acme" }); ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/api", "acme/web"] });
for (const u of ["ada", "held"]) { ten.createUser(db, { id: u }); ten.setMembership(db, { orgId: "acme", userId: u, role: "member" }); }
db.insert(schema.memberScopes).values({ orgId: "acme", userId: "held", scope: "repository", subject: "acme/api", setBy: "test", setAt: now }).run();
for (const [run, repo] of [["r1", "acme/api"], ["r2", "acme/web"]]) {
  db.insert(schema.runs).values({ sourceId: "src1", runId: run, changeId: `c-${run}`, originRepo: repo, orgId: "acme", actor: "ada", startedAt: now, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 0, tampered: 0 }).run();
  db.insert(schema.changes).values({ changeId: `c-${run}`, repo, status: "completed", lastRunId: run, lastSourceId: "src1", runCount: 1, tampered: 0, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, decisionCount: 0, approvalCount: 0, lastSeen: now, orgId: "acme" }).run();
  db.insert(schema.runReady).values({ sourceId: "src1", runId: run, receiptSha256: "0".repeat(64), prUrl: `https://github.com/${repo}/pull/1`, headSha: "0".repeat(40), actor: "ada", items: "[]", commentPosted: 0, statusSet: 0, createdAt: now }).run();
}
const person = ten.createToken(db, { orgId: "acme", name: "ada-t", userId: "ada" }).token as string;
const held = ten.createToken(db, { orgId: "acme", name: "held-t", userId: "held" }).token as string;
const bot = (name: string, scopes: string[]) => ten.createToken(db, { orgId: "acme", name, role: "member", scopes }).token as string;
const noRead = bot("no-read", ["org:read"]), readOnly = bot("read-only", ["runs:read"]);
const admin = ten.createToken(db, { orgId: "acme", name: "admin-t", role: "admin" }).token as string;

const ask = async (path: string, tok: string, method = "GET"): Promise<{ status: number; text: string }> => {
  const r = await h.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${tok}` } }), { requestIP: () => ({ address: "127.0.0.1" }) });
  return { status: r.status, text: await r.text() };
};

// closed to every token on purpose by #1266, whatever their rights row says (auth.ts)
const OWNER_ONLY = ["POST /v1/learning/lessons/:id/replay", "POST /v1/learning/lessons/:id/keep", "PUT /v1/montrics/cost-limit", "DELETE /v1/montrics/cost-limit", "GET /v1/holes/drift"];
await leg("each new rights row is declared with its scope or closed to tokens, and refuses a narrower token", async () => {
  for (const [method, pattern, scope] of RIGHTS.flatMap((r) => r.routes)) {
    const path = pattern.replace(/:[a-z]+/g, "x");
    const need = requiredScope(method, path);
    const closed = OWNER_ONLY.includes(`${method} ${pattern}`);
    eq(closed ? need === "machine" : [scope, null].includes(need), true, `${method} ${pattern}`); // null: auth.ts does not gather this row yet, so no token reaches it
    if (closed) eq((await ask(path, admin, method)).status, 403, `${method} ${pattern} closed to an admin's token too`);
    eq((await ask(path, scope === "runs:read" ? noRead : readOnly, method)).status, 403, `${method} ${pattern} narrower`);
  }
});
await leg("a statement on a long line is read at once, with one space for a run of them", async () => {
  const { statedIn } = await import(join(CP, "src/server/customer_effect.ts"));
  const gap = " ".repeat(20_000), at = Date.now();
  statedIn(`## who is affected${gap}x\nwho is affected${gap}x`, "decision note");
  eq(Date.now() - at < 1000, true, "time");
  eq(statedIn("## Who is affected ?:\nEveryone      on   call", "decision note").who?.text, "Everyone on call", "the heading and its words");
});
await leg("a held reader gets no other repository's row", async () => {
  // the routes are closed to tokens until auth.ts gathers their rows, so the filtering itself is asked too
  const { customerEffects } = await import(join(CP, "src/server/customer_effect.ts"));
  const own = JSON.stringify(customerEffects(db, { orgs: ["acme"], repos: ["acme/api"] }));
  eq([own.includes("acme/api"), own.includes("acme/web")], [true, false], "the held view");
  const all = await ask("/v1/customer-effect", OWNER);
  eq([all.status, all.text.includes("acme/api"), all.text.includes("acme/web")], [200, true, true], "the owner sees both, so there is a row to leak");
  for (const path of ["/v1/customer-effect", "/v1/journey-links?repo=acme/web"]) {
    const r = await ask(path, held);
    eq([r.status === 200 || r.status === 403 || r.status === 404, r.status === 200 && r.text.includes("acme/web")], [true, false], `${path} ${r.status}`);
  }
});
await leg("what changed for customers: each caller gets the repositories they may read and nothing of another, in lines, words, names and totals", async () => {
  // its own store: the rows of other organisations must not be there for the legs before
  const s = createApp({ dbPath: join(T, "effects.db"), repoDir: join(T, "shop"), loopbackOnly: true, token: OWNER, tenancy: true });
  const { createCompany, placeOrg, setCompanyMember } = await import(join(CP, "src/db/company.ts"));
  const repos = [["acme", "acme/api"], ["acme", "acme/web"], ["beta", "beta/shop"], ["gamma", "gamma/pay"]] as const;
  for (const id of ["acme", "beta", "gamma"]) { ten.createOrg(s.db, { id }); ten.addProjectRepos(s.db, { orgId: id, repos: repos.filter(([o]) => o === id).map(([, r]) => r) }); }
  const sign = (org: string, u: string, role: "member" | "viewer") => { ten.createUser(s.db, { id: u }); ten.setMembership(s.db, { orgId: org, userId: u, role }); return u; };
  const token = (org: string, u: string) => ten.createToken(s.db, { orgId: org, name: `${u}-t`, userId: u }).token as string;
  sign("acme", "ada", "member"); sign("acme", "vera", "viewer"); sign("acme", "held", "member"); sign("acme", "cora", "member"); sign("gamma", "otto", "member");
  s.db.insert(schema.memberScopes).values({ orgId: "acme", userId: "held", scope: "repository", subject: "acme/api", setBy: "test", setAt: now }).run();
  createCompany(s.db, { id: "co" }); placeOrg(s.db, "acme", "co"); placeOrg(s.db, "beta", "co"); setCompanyMember(s.db, { company: "co", userId: "cora", role: "viewer" });
  const tag = (repo: string) => repo.split("/")[1]!;
  for (const [org, repo] of repos) {
    const run = `e-${tag(repo)}`, of = { sourceId: "src2", runId: run };
    s.db.insert(schema.runs).values({ ...of, changeId: `c-${run}`, originRepo: repo, orgId: org, actor: "ada", startedAt: now, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 }).run();
    s.db.insert(schema.changes).values({ changeId: `c-${run}`, orgId: org, repo, status: "deployed", lastRunId: run, lastSourceId: "src2", runCount: 1, tampered: 0, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, decisionCount: 0, approvalCount: 0, firstSeen: now, lastSeen: now }).run();
    s.db.insert(schema.events).values({ ...of, seq: 0, ts: now, type: "stage.completed", stage: "intake", data: { title: `title-${tag(repo)}`, task: `## Who is affected\nwords-${tag(repo)}` }, lineSha256: "0".repeat(64), receivedAt: now }).run();
    s.db.insert(schema.runDecisions).values({ ...of, receiptSha256: "0".repeat(64), itemId: "i1", itemKind: "file", itemFile: `file-${tag(repo)}`, itemRaw: "{}", decision: "fair", note: `## Who is affected\nnote-${tag(repo)}`, actor: `decider-${tag(repo)}`, createdAt: now }).run();
  }
  const get = async (path: string, tok: string) => {
    const r = await s.app.fetch(new Request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1", authorization: `Bearer ${tok}` } }), { requestIP: () => ({ address: "127.0.0.1" }) });
    return { status: r.status, text: await r.text() };
  };
  const service = (name: string, scopes: string[]) => ten.createToken(s.db, { orgId: "acme", name, role: "member", scopes }).token as string;
  const all = ["api", "web", "shop", "pay"], acme = ["api", "web"], ada = token("acme", "ada"), cora = token("acme", "cora");
  const may: [string, string, string, string[]][] = [["the owner", "", OWNER, all], ["a member", "", ada, acme], ["a viewer", "", token("acme", "vera"), acme],
    ["a held person", "", token("acme", "held"), ["api"]], ["another organisation", "", token("gamma", "otto"), ["pay"]], ["a company reader, own organisation", "", cora, acme],
    ["a company reader, the company", "?company=co", cora, ["api", "web", "shop"]], ["a service token that reads runs", "", service("reader", ["runs:read"]), acme]];
  for (const [who, query, tok, want] of may) {
    const r = await get(`/v1/customer-effect${query}`, tok);
    eq(r.status, 200, `${who}: ${r.text.slice(0, 200)}`);
    const body = JSON.parse(r.text) as { lines: unknown[]; read: number; total: number };
    eq([body.read, body.total], [want.length, want.length], `${who}: the totals`);
    for (const t of all) for (const word of [`/${t}"`, `title-${t}`, `words-${t}`, `note-${t}`, `decider-${t}`, `file-${t}`, `c-e-${t}`])
      eq(r.text.includes(word), want.includes(t), `${who}: ${word}`);
  }
  eq((await get("/v1/customer-effect", service("no-runs", ["org:read"]))).status, 403, "a token without runs:read");
  eq((await get("/v1/customer-effect?org=beta", ada)).status, 404, "another organisation by name");
});
await leg("journey links: a reader of the repository gets them and is offered no edit, everybody else is told it is not there", async () => {
  const shop = join(T, "shop"), git = (...a: string[]) => eq(Bun.spawnSync(["git", "-C", shop, ...a]).exitCode, 0, `git ${a[0]}`);
  mkdirSync(shop, { recursive: true });
  if (!existsSync(join(shop, ".git"))) { git("init", "-q"); git("remote", "add", "origin", "https://github.com/acme/web.git"); }
  const s = createApp({ dbPath: join(T, "links.db"), repoDir: shop, loopbackOnly: true, token: OWNER, tenancy: true });
  const { createCompany, placeOrg, setCompanyMember } = await import(join(CP, "src/db/company.ts"));
  ten.createOrg(s.db, { id: "acme" }); ten.addProjectRepos(s.db, { orgId: "acme", repos: ["acme/api", "acme/web"] });
  ten.createOrg(s.db, { id: "gamma" }); ten.addProjectRepos(s.db, { orgId: "gamma", repos: ["gamma/pay"] });
  const person = (org: string, u: string, role: "member" | "viewer" | "admin") => { ten.createUser(s.db, { id: u }); ten.setMembership(s.db, { orgId: org, userId: u, role }); return ten.createToken(s.db, { orgId: org, name: `${u}-t`, userId: u }).token as string; };
  const ada = person("acme", "ada", "member"), vera = person("acme", "vera", "viewer"), held = person("acme", "held", "member"), cora = person("acme", "cora", "member"), otto = person("gamma", "otto", "admin");
  s.db.insert(schema.memberScopes).values({ orgId: "acme", userId: "held", scope: "repository", subject: "acme/api", setBy: "test", setAt: now }).run();
  createCompany(s.db, { id: "co" }); placeOrg(s.db, "acme", "co"); placeOrg(s.db, "gamma", "co"); setCompanyMember(s.db, { company: "co", userId: "cora", role: "viewer" });
  const service = (name: string, scopes: string[]) => ten.createToken(s.db, { orgId: "acme", name, role: "member", scopes }).token as string;
  const call = async (tok: string, method = "GET", repo = "acme/web") => {
    const r = await s.app.fetch(new Request(`http://127.0.0.1/v1/journey-links?repo=${repo}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${tok}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) }), { requestIP: () => ({ address: "127.0.0.1" }) });
    return { status: r.status, body: await r.json() as { can?: string[]; code?: string } };
  };
  for (const [who, tok, can] of [["the owner", OWNER, ["state"]], ["a member", ada, []], ["a viewer", vera, []], ["a company reader", cora, []], ["a service token that reads runs", service("reader", ["runs:read"]), []]] as const) {
    const r = await call(tok);
    eq([r.status, r.body.can], [200, can], `${who} ${r.body.code ?? ""}`);
  }
  for (const [who, tok] of [["a held person", held], ["another organisation", otto]] as const) { const r = await call(tok); eq([r.status, r.body.code], [404, "repo_not_found"], who); }
  eq((await call(cora, "GET", "gamma/pay")).status, 404, "a company reader reads no journeys of another organisation");
  eq((await call(service("no-runs", ["org:read"]))).status, 403, "a token without runs:read");
  eq((await call(ada, "POST")).status, 403, "the POST stays the owner's");
});
await leg("journey links: a link left out for this person is left out of the findings and the count too", async () => {
  const { linksFor } = await import(join(CP, "src/server/journey_links.ts"));
  const hidden = "d:person:pay:depends_on:artifact:src/secret.ts", shown = "d:person:pay:serves:person:ann";
  const link = (id: string) => ({ id, corrects: null, corrected_by: null, withdrawn: false });
  const state = { repo: "github.com/acme/web", journeys: [], links: [link(hidden), link(shown)], stale: [hidden], complete: true, say: "2 links stand, 1 stale.",
    findings: [{ id: `github.com/acme/web:stale_link:pay:${hidden}`, what: "stale_link", journey: "pay" }] };
  for (const [who, may, owner, sees, can] of [["a member", { act: true, admin: false }, false, false, []], ["an administrator", { act: true, admin: true }, false, true, []], ["the owner", { act: true, admin: true }, true, true, ["state"]]] as const) {
    const v = linksFor(state as never, may, owner) as { say: string; can: string[] };
    eq([JSON.stringify(v).includes("secret"), v.can], [sees, can], who);
    eq(v.say, sees ? state.say : "Links shown to you: 1 standing, 0 stale.", `${who}: the count`);
  }
});
await leg("the run page: no tries record says so, unknown work is 404, a reader without the patch is 403", async () => {
  const work = (JSON.parse((await ask("/v1/work/c-r1", OWNER)).text) as { work: { id: string } }).work;
  const none = await ask(`/v1/work/${encodeURIComponent(work.id)}/diff?tries=1`, OWNER);
  eq([none.status, (JSON.parse(none.text) as { tries: unknown }).tries], [200, null], "no record");
  eq((await ask("/v1/work/nothing/diff?tries=1", OWNER)).status, 404, "unknown work");
  eq((await ask(`/v1/work/${encodeURIComponent(work.id)}/diff?tries=1`, person)).status, 403, "not the owner");
});
process.exit(failed ? 1 : 0);
