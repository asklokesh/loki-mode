import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: a fact's owner, review date and last day changed in the Hub (POST /v1/knowledge/facts/:id/terms). Prints
// "PASS <leg>" or "FAIL <leg>: <why>". New file: no fixture drives the knowledge routes' writes on both stores. SQLite, and Postgres under --preload
// on-postgres.ts. Usage: bun knowledge-fact-terms.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = process.argv[3]!;
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src"), K = join(ROOT, "loki-ts/src/knowledge");
const { createApp } = await import(join(CP, "server/app.ts"));
const { requiredScope } = await import(join(CP, "server/auth.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { setProvider } = await import(join(CP, "db/people.ts"));
const { Knowledge } = await import(join(K, "knowledge.ts"));
const { CodeIndex } = await import(join(K, "code_index.ts"));
const { KnowledgeStore, knowledgeDir } = await import(join(K, "store.ts"));
const { addCodeFact, hasTerms } = await import(join(K, "facts.ts"));
const { mintAgentToken } = await import(join(ROOT, "loki-ts/src/util/agent_identity.ts"));

const leg = async (name: string, f: () => Promise<void>): Promise<void> => {
  try { await f(); console.log(`PASS ${name}`); } catch (e) { console.log(`FAIL ${name}: ${(e as Error).message.slice(0, 600)}`); }
};
const eq = (a: unknown, b: unknown, w: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };

const OWNER = "owner-test-token-terms";
const repo = join(T, "repo");
mkdirSync(join(repo, "src"), { recursive: true });
const git = (...a: string[]): string => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "src/rate.ts"), "export function rate(n: number): number {\n  return n * 2;\n}\n");
git("add", "-A");
git("commit", "-q", "-m", "first");

const app = (loopbackOnly: boolean) => createApp({ dbPath: join(T, "control.db"), repoDir: repo, answerDir: join(T, "answers"), loopbackOnly, token: OWNER, tenancy: true });
const here = app(true), net = app(false);
const db = here.db, sqlite = db.$client;
ten.createOrg(db, { id: "acme", name: "Acme" });
ten.createOrg(db, { id: "beta", name: "Beta" });
for (const [u, org] of [["ada", "acme"], ["bob", "beta"]] as const) {
  ten.createUser(db, { id: u });
  ten.setMembership(db, { orgId: org, userId: u, role: "admin" });
  setProvider(db, org, { kind: "oidc", issuer: "https://idp.example.test", client_id: "hub", client_secret: "env:SSO_TERMS_SECRET", base_url: "https://hub.example.test", default_role: "viewer" });
}
const ada = ten.createToken(db, { orgId: "acme", name: "ada", userId: "ada" }).token, bob = ten.createToken(db, { orgId: "beta", name: "bob", userId: "bob" }).token;

const layer = async (tenant: string) => {
  const store = new KnowledgeStore(sqlite, knowledgeDir(), tenant);
  const k = new Knowledge(store, new CodeIndex(store.dir), { env: {} });
  const source = k.connect(repo);
  await k.sync(source, { drift: false }); // as `loki knowledge connect` does: a source never read has no snapshot of who may read it, and is refused
  return { k, store, source, fact: addCodeFact(store, source, { text: "rate doubles its input", path: "src/rate.ts", symbol: "function rate" }) };
};
const mine = await layer(ten.ownerOrg(db) ?? ""), acme = await layer("acme");
// the columns come with the store migration; without them only the refusals can be driven, and the rest is said to be skipped
const columns: boolean = hasTerms(mine.store);
const withColumns = async (name: string, f: () => Promise<void>): Promise<void> => (columns ? leg(name, f) : console.log(`SKIP no columns on knowledge_items: ${name}`));

const call = async (t: typeof here, method: string, path: string, tok: string, body?: unknown, more: Record<string, string> = {}) => {
  const headers: Record<string, string> = { host: "127.0.0.1", authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...more };
  const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), { requestIP: () => ({ address: "127.0.0.1" }) });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, text, json };
};
const at = (id: string): string => `/v1/knowledge/facts/${encodeURIComponent(id)}/terms`;
const set = (id: string, body: unknown, tok = OWNER, t = here, more: Record<string, string> = {}) => call(t, "POST", at(id), tok, body, more);
const listed = async (id: string) => (await call(here, "GET", "/v1/knowledge/facts", OWNER)).json.facts.find((f: any) => f.id === id);
const rows = () => sqlite.query("select detail from actions where kind = 'knowledge.fact_terms' and result = 'ok'").all() as { detail: string }[];

await withColumns("the three values are set, listed and put on one audit row with the old and new ones", async () => {
  const r = await set(mine.fact, { owner: "@ann", review_by: "2099-01-02", expires: "2099-02-03" });
  eq(r.status, 200, r.text);
  const f = await listed(mine.fact);
  eq([f.owner, f.review_by, f.expires, f.expired, f.can], ["@ann", "2099-01-02", "2099-02-03", false, { terms: true }], "listed");
  eq(rows().length, 1, "one row");
  ok(rows()[0]!.detail.includes("no owner") && rows()[0]!.detail.includes("owner @ann"), rows()[0]!.detail);
});
await withColumns("null clears one value and leaves the others", async () => {
  eq((await set(mine.fact, { review_by: null })).status, 200, "cleared");
  const f = await listed(mine.fact);
  eq([f.owner, f.review_by, f.expires], ["@ann", null, "2099-02-03"], "listed");
});
await withColumns("a date that is not a day and a fact that is not there are refused", async () => {
  const bad = await set(mine.fact, { expires: "2099-02-30" });
  eq([bad.status, bad.json.error], [400, "expires must be a date, YYYY-MM-DD"], "bad date");
  const none = await set("nothere/0", { owner: "@ann" });
  eq([none.status, none.json.error], [404, "no such fact"], "no fact");
});
await withColumns("a last day before today is accepted and reads expired; a later one gives the fact to runs again", async () => {
  const given = () => mine.k.brief(repo, "rate doubles").includes("rate doubles its input");
  ok(given(), "given before");
  const past = await set(mine.fact, { expires: "2000-01-01" });
  eq([past.status, past.json.expired], [200, true], past.text);
  eq((await listed(mine.fact)).expired, true, "listed expired");
  ok(!given(), "an expired fact is given to no run");
  const later = await set(mine.fact, { expires: "2099-01-01" });
  eq([later.status, later.json.expired], [200, false], later.text);
  ok(given(), "given again");
});
await withColumns("a fact kept in the repository is refused", async () => {
  const kept = mine.store.addFact(mine.source.id, { id: "repo-000000000000", kind: "fact", title: "kept", body: "kept", at: "2026-01-01T00:00:00.000Z", commit: git("rev-parse", "HEAD") });
  const r = await set(kept, { owner: "@ann" });
  eq([r.status, r.json.error], [409, "this fact is kept in the repository: change it there in a pull request"], r.text);
  const f = await listed(kept);
  eq([f.can, f.terms_why], [{ terms: false }, r.json.error], "listed");
});
await leg("a run and an agent are refused", async () => {
  const before = rows().length;
  eq((await set(mine.fact, { owner: "@x" }, OWNER, here, { "x-loki-knowledge-run": "r1" })).json.code, "person_only", "a run header");
  const run = ten.mintRunToken(OWNER, "item-1", new Date(Date.now() + 60_000))!;
  ok([401, 403].includes((await set(mine.fact, { owner: "@x" }, run)).status), "a run token");
  const agent = mintAgentToken(ten.ownerTokenSha256(OWNER)!, { v: 1, run: "r1", session: "s1", role: "build", for: "ann", exp: Math.floor(Date.now() / 1000) + 60 });
  ok([401, 403].includes((await set(mine.fact, { owner: "@x" }, agent)).status), "an agent's credential");
  eq(rows().length, before, "nothing was written");
});
await withColumns("on a Hub people sign in to, another organisation's fact is not found and an administrator changes their own", async () => {
  eq(requiredScope("POST", at(acme.fact), true), "org:admin", "the shared Hub's scope for this route");
  const other = await set(acme.fact, { owner: "@bob" }, bob, net);
  eq([other.status, other.json.error], [404, "no such fact"], "another organisation");
  const blind = await set(acme.fact, { owner: "@ada" }, ada, net);
  eq([blind.status, blind.json.error], [404, "no such fact"], "a source this administrator cannot read");
  acme.k.share(acme.source, ["org"]);
  const own = await set(acme.fact, { owner: "@ada" }, ada, net);
  eq(own.status, 200, own.text);
});
await leg("a store with no columns for them refuses, and the list says nothing about them", async () => {
  if (columns) for (const c of ["owner", "review_by", "expires_on"]) sqlite.query(`alter table knowledge_items drop column ${c}`).run();
  // on Postgres a statement planned before the columns went is refused once, then answered on a new session (control-store.ts pins that)
  let r = await set(mine.fact, { owner: "@ann" });
  if (r.status === 500 && /cached plan/.test(r.text)) r = await set(mine.fact, { owner: "@ann" });
  eq([r.status, r.json.error], [409, "owner and dates are not available: knowledge_items has no columns for them yet"], r.text);
  const f = await listed(mine.fact);
  eq(["owner" in f, "expires" in f, f.can], [false, false, { terms: false }], "listed");
});
process.exit(0);
