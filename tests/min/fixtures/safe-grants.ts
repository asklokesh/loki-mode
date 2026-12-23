// 13.3.0 lane grants. Run with a throwaway HOME: HOME=$(mktemp -d) bun tests/min/fixtures/safe-grants.ts <repo root>
// Prints "ok <what>" or "bad <what>: <why>"; exit 1 on any bad. The Hub table is made here with the SQL of drizzle 0030.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { Hono } from "hono";

const ROOT = process.argv[2] ?? process.cwd();
const G = await import(join(ROOT, "loki-ts/src/util/grants.ts"));
const { mount } = await import(join(ROOT, "packages/control-plane/src/server/routes/grants.ts"));
const { actorStore } = await import(join(ROOT, "packages/control-plane/src/server/actor.ts"));
const { grantLine } = await import(join(ROOT, "loki-ts/src/commands/grants.ts"));

let bad = 0;
const check = (name: string, cond: boolean, why = "") => { if (cond) console.log(`ok ${name}`); else { bad++; console.log(`bad ${name}${why ? `: ${why}` : ""}`); } };

const sqlite = new Database(":memory:");
sqlite.exec("create table orgs (id text primary key, owner integer); create table runs (source_id text, run_id text, org_id text, started_at text); create table queue_items (id text, org_id text);");
sqlite.exec("create table actions (id integer primary key autoincrement, ts text, actor text, kind text, target text, result text, detail text, org_id text)");
sqlite.exec("CREATE TABLE `grants` (`id` text PRIMARY KEY NOT NULL, `org_id` text, `goal` text NOT NULL, `actions` text NOT NULL, `repos` text NOT NULL, `targets` text NOT NULL, `until` text NOT NULL, `limit_count` integer NOT NULL, `limit_usd` real, `used_count` integer DEFAULT 0 NOT NULL, `used_usd` real DEFAULT 0 NOT NULL, `given_by` text NOT NULL, `given_at` text NOT NULL, `taken_back_at` text, `taken_back_by` text)");
sqlite.exec("insert into queue_items values ('abc', 'o1'), ('xyz', 'o2')"); // a run token carries its queue item, and the item its organisation
const app = new Hono();
app.use("*", (c, next) => {
  const who = c.req.header("x-actor") ?? "owner";
  const actor = who === "owner" ? { kind: "owner", label: "owner:test" } : who === "user" ? { kind: "user", label: "user:ann", orgId: "o1", tokenId: "", userId: "u1", role: "admin", scopes: [], repos: null, company: null } : who === "stranger" ? { kind: "user", label: "user:bo", orgId: "o2", tokenId: "", userId: "u2", role: "admin", scopes: [], repos: null, company: null } : { kind: "service", label: who, orgId: "", tokenId: "", userId: null, role: "viewer", scopes: [], ...(who.startsWith("run:") ? { item: who.slice(4) } : {}), repos: null, company: null };
  return actorStore.run(actor, next);
});
mount({ app, act: app, db: { $client: sqlite }, sqlite, repoDir: process.cwd(), peerIsLoopback: () => true });
const call = async (method: string, path: string, body?: unknown, who = "owner") => {
  const r = await app.request(path, { method, headers: { "content-type": "application/json", "x-actor": who }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, j: (await r.json()) as Record<string, any> };
};
const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
const good = { goal: "g1", actions: ["pr.open"], repos: ["acme/app"], targets: [], until: soon, limit: 2 };

// pure rules
check("production is never granted", G.neverGranted({ action: "deploy.preview", environment: "production" }) !== null);
check("G-M1 a grant for merge:main is refused as an action no grant can cover", /is not one a grant can cover/.test(G.neverGranted({ action: "merge:main" }) ?? "") && !G.GRANT_ACTION_RE.test("merge:main"));
check("a data change is never granted", G.neverGranted({ action: "merge:data-migration" }) !== null);
check("an unknown action is never granted", G.neverGranted({ action: "frobnicate" }) !== null);
check("pr.open is grantable", G.neverGranted({ action: "pr.open" }) === null);
const base: any = { id: "x", org_id: null, goal: "g1", actions: ["pr.open"], repos: ["acme/app"], targets: [], until: soon, limit: 1, limit_usd: null, used: 0, used_usd: 0, given_by: "a", given_at: "t", taken_back_at: null, taken_back_by: null };
const act = { goal: "g1", action: "pr.open", repo: "acme/app" };
const now = new Date();
check("a live grant covers", G.covers(base, act, now) === null);
check("an ended grant does not", G.covers({ ...base, until: new Date(now.getTime() - 1000).toISOString() }, act, now) !== null);
check("a taken back grant does not", G.covers({ ...base, taken_back_at: "t" }, act, now) !== null);
check("a used up grant does not", G.covers({ ...base, used: 1 }, act, now) !== null);
check("another repository is not covered", G.covers(base, { ...act, repo: "acme/other" }, now) !== null);

// give refusals
for (const [name, patch] of [["production target", { targets: ["production"] }], ["data action", { actions: ["merge:migration"] }], ["unknown action", { actions: ["rm"] }], ["wildcard repo", { repos: ["acme/*"] }], ["past until", { until: new Date(Date.now() - 1000).toISOString() }], ["over 90 days", { until: new Date(Date.now() + 91 * 86_400_000).toISOString() }], ["limit 0", { limit: 0 }]] as const) {
  const r = await call("POST", "/v1/grants", { ...good, ...patch });
  check(`give refuses ${name}`, r.status === 400, `status ${r.status}`);
}
// services never give, widen or take back
for (const who of ["run:abc", "agent:r/s for ann", "service:x"]) {
  const r = await call("POST", "/v1/grants", good, who);
  check(`give by ${who.split(":")[0]} is 403 person_only`, r.status === 403 && r.j["code"] === "person_only");
}
const given = await call("POST", "/v1/grants", good, "user");
check("a person gives a grant", given.status === 200 && given.j["grant"]?.limit === 2);
const id = given.j["grant"]?.id as string;
check("take-back by a service is 403", (await call("POST", `/v1/grants/${id}/take-back`, undefined, "run:abc")).status === 403);
check("list shows it", (await call("GET", "/v1/grants?goal=g1")).j["grants"]?.length === 1);
check("another organisation neither sees it nor takes it back", (await call("GET", "/v1/grants?goal=g1", undefined, "stranger")).j["grants"]?.length === 0 && (await call("POST", `/v1/grants/${id}/take-back`, undefined, "stranger")).status === 404);
const other = await call("POST", "/v1/grants/check", { ...act, run: "r9" }, "run:xyz");
check("a run of another organisation is not covered, and is told the goal has no grant", other.j["allowed"] === false && other.j["code"] === "no_grants");
check("a target called production is refused too", (await call("POST", "/v1/grants/check", { ...act, target: "production" }, "run:abc")).j["allowed"] === false);

// check: refused kinds, then the two uses and the audit row naming the grant
check("check refuses production", (await call("POST", "/v1/grants/check", { ...act, environment: "production" }, "run:abc")).j["allowed"] === false);
check("check refuses a data change", (await call("POST", "/v1/grants/check", { ...act, action: "merge:data" }, "run:abc")).j["allowed"] === false);
check("check refuses an unknown action", (await call("POST", "/v1/grants/check", { ...act, action: "frobnicate" }, "run:abc")).j["allowed"] === false);
const c1 = await call("POST", "/v1/grants/check", { ...act, run: "r1", agent: "r1/s1" }, "run:abc");
check("check allows and names the grant", c1.j["allowed"] === true && c1.j["grant"] === id);
check("the same run asking again is one use", (await call("POST", "/v1/grants/check", { ...act, run: "r1", agent: "r1/s1" }, "run:abc")).j["allowed"] === true && (sqlite.query("select used_count c from grants where id = ?").get(id) as any).c === 1);
const row = sqlite.query("select * from actions where kind = 'grant.used'").get() as any;
check("the audit row names the grant", row?.target === id && /run r1/.test(row?.detail ?? ""));
check("second use allowed", (await call("POST", "/v1/grants/check", act, "run:abc")).j["allowed"] === true);
check("the used up grant refuses the third", (await call("POST", "/v1/grants/check", act, "run:abc")).j["allowed"] === false);
check("uses were counted once each", (sqlite.query("select used_count c from grants where id = ?").get(id) as any).c === 2);
const spent = await call("POST", "/v1/grants/check", act, "run:abc");
check("a used up grant is not the same as none", spent.j["allowed"] === false && spent.j["code"] === undefined);
const g2 = (await call("POST", "/v1/grants", { ...good, limit: 5 }, "user")).j["grant"].id as string;
check("a person takes it back", (await call("POST", `/v1/grants/${g2}/take-back`, undefined, "user")).j["grant"]?.taken_back_at != null);
check("a taken back grant refuses", (await call("POST", "/v1/grants/check", act, "run:abc")).j["allowed"] === false);
check("the list line shows what is left and the end", /0 of 2 uses left/.test(grantLine({ ...base, limit: 2, used: 2 })) && /ends /.test(grantLine(base)));
// what the engine does with the answer
{
  let status = 200, body: unknown = { allowed: false, why: "taken back", ask: "ask a person" };
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(body as object, { status }) });
  const env = { HOME: process.env["HOME"], LOKI_CONTROL_URL: `http://127.0.0.1:${srv.port}` };
  const ask = () => G.askGrant(act, env);
  check("a refusal is passed on with no code", (await ask()).code === undefined);
  status = 503; body = {};
  const slow = await ask();
  check("a Hub that fails is a refusal, never no grant", slow.allowed === false && slow.code === undefined);
  status = 404;
  check("a Hub without grants reads as no Hub", (await ask()).code === "no_hub");
  srv.stop(true);
  check("LOKI_CONTROL=0 reads as no Hub", (await G.askGrant(act, { LOKI_CONTROL: "0" })).code === "no_hub");
  let said = "";
  const { runGrants } = await import(join(ROOT, "loki-ts/src/commands/grants.ts"));
  check("an agent's session cannot give a grant", (await runGrants(["give", "--goal", "g"], { ...env, LOKI_AGENT_ROLE: "builder" }, () => {}, (s: string) => { said += s; })) === 1 && /only a person/.test(said));
}
check("the pull request gate sets LOKI_GOAL_ID", (await Bun.file(join(ROOT, "loki-ts/src/plan/driver.ts")).text()).includes("LOKI_GOAL_ID: o.key"));

process.exit(bad ? 1 : 0);
