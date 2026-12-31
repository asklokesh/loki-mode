import "./home-guard.ts";
// Results screens (server/rights, routes/index.ts): `bun hub-results-screens.ts <repo root> <work dir>` prints "PASS <leg>" or "FAIL <leg>". A real store in a throwaway folder.
import { mkdirSync, realpathSync } from "node:fs";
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

await leg("each new rights row is declared with its scope or closed to tokens, and refuses a narrower token", async () => {
  for (const [method, pattern, scope] of RIGHTS.flatMap((r) => r.routes)) {
    const path = pattern.replace(/:[a-z]+/g, "x");
    const need = requiredScope(method, path);
    eq([scope, null, "machine"].includes(need), true, `${method} ${pattern}`); // null or "machine": no token reaches it, whatever the row says (auth.ts)
    if (need !== scope) eq((await ask(path, admin, method)).status, 403, `${method} ${pattern} closed to an admin's token too`);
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
await leg("the run page: no tries record says so, unknown work is 404, a reader without the patch is 403", async () => {
  const work = (JSON.parse((await ask("/v1/work/c-r1", OWNER)).text) as { work: { id: string } }).work;
  const none = await ask(`/v1/work/${encodeURIComponent(work.id)}/diff?tries=1`, OWNER);
  eq([none.status, (JSON.parse(none.text) as { tries: unknown }).tries], [200, null], "no record");
  eq((await ask("/v1/work/nothing/diff?tries=1", OWNER)).status, 404, "unknown work");
  eq((await ask(`/v1/work/${encodeURIComponent(work.id)}/diff?tries=1`, person)).status, 403, "not the owner");
});
process.exit(failed ? 1 : 0);
