import "./home-guard.ts";
// 13.3.0 lane grants. Run with a throwaway HOME: HOME=$(mktemp -d) bun tests/min/fixtures/safe-grants.ts <repo root>
// Prints "ok <what>" or "bad <what>: <why>"; exit 1 on any bad. The Hub table is made here with the SQL of drizzle 0030.
import { Database } from "bun:sqlite";
import { join } from "node:path";

const ROOT = process.argv[2] ?? process.cwd();
const { Hono } = await import(Bun.resolveSync("hono", join(ROOT, "packages/control-plane")));
const G = await import(join(ROOT, "loki-ts/src/util/grants.ts"));
const { mount } = await import(join(ROOT, "packages/control-plane/src/server/routes/grants.ts"));
const { actorStore } = await import(join(ROOT, "packages/control-plane/src/server/actor.ts"));
const { grantLine } = await import(join(ROOT, "loki-ts/src/commands/grants.ts"));

let bad = 0;
const check = (name: string, cond: boolean, why = "") => { if (cond) console.log(`ok ${name}`); else { bad++; console.log(`bad ${name}${why ? `: ${why}` : ""}`); } };

const sqlite = new Database(":memory:");
sqlite.exec("create table orgs (id text primary key, owner integer); create table runs (source_id text, run_id text, org_id text, started_at text, goal_id text); create table stops (id text, kind text, target text, org_id text, reason text, stopped_by text, stopped_at text, reached text, lifted_at text, lifted_by text); create table queue_items (id text, org_id text);");
sqlite.exec("create table actions (id integer primary key autoincrement, ts text, actor text, kind text, target text, result text, detail text, org_id text)");
sqlite.exec("CREATE TABLE `grants` (`id` text PRIMARY KEY NOT NULL, `org_id` text, `goal` text NOT NULL, `actions` text NOT NULL, `repos` text NOT NULL, `targets` text NOT NULL, `until` text NOT NULL, `limit_count` integer NOT NULL, `limit_usd` real, `used_count` integer DEFAULT 0 NOT NULL, `used_usd` real DEFAULT 0 NOT NULL, `given_by` text NOT NULL, `given_at` text NOT NULL, `taken_back_at` text, `taken_back_by` text)");
sqlite.exec("insert into queue_items values ('abc', 'o1'), ('xyz', 'o2')"); // a run token carries its queue item, and the item its organisation
const app = new Hono();
app.use("*", (c, next) => {
  const who = c.req.header("x-actor") ?? "owner";
  const actor = who === "owner" ? { kind: "owner", label: "owner:test" } : who === "user" ? { kind: "user", label: "user:ann", orgId: "o1", tokenId: "", userId: "u1", role: "admin", scopes: [], repos: null, company: null } : who === "held" ? { kind: "user", label: "user:cy", orgId: "o1", tokenId: "", userId: "u3", role: "member", scopes: [], repos: ["acme/other"], company: null } : who === "stranger" ? { kind: "user", label: "user:bo", orgId: "o2", tokenId: "", userId: "u2", role: "admin", scopes: [], repos: null, company: null } : { kind: "service", label: who, orgId: "", tokenId: "", userId: null, role: "viewer", scopes: [], ...(who.startsWith("run:") ? { item: who.slice(4) } : {}), repos: null, company: null };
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

// 13.53.0 host rows: one host of one repository, given by a person, read back by a run.
{
  const hostGive = { actions: ["host.reach"], repos: ["acme/app"], targets: ["API.Example.com"], until: soon, why: "the docs live there" };
  for (const h of ["10.0.0.1", "localhost", "*.example.com", "example", "EXAMPLE.com", "login.example.com", "db.example.com", `${"a.".repeat(126)}ab`]) check(`hostRefusal refuses ${h.slice(0, 30)}`, G.hostRefusal(h) !== null);
  check("hostRefusal passes a plain name", G.hostRefusal("api.example.com") === null);
  for (const who of ["run:abc", "agent:r/s for ann", "service:x"]) {
    check(`host give by ${who.split(":")[0]} is 403`, (await call("POST", "/v1/grants", hostGive, who)).status === 403);
    check(`host take-back by ${who.split(":")[0]} is 403`, (await call("POST", "/v1/grants/gr_x/take-back", undefined, who)).status === 403);
  }
  check("the refusals are audited", (sqlite.query("select count(*) n from actions where result = 'refused' and detail like 'person_only%'").get() as any).n >= 6);
  check("a host with another act is refused", (await call("POST", "/v1/grants", { ...hostGive, actions: ["host.reach", "pr.open"] })).status === 400);
  check("a host give with no reason is refused", (await call("POST", "/v1/grants", { ...hostGive, why: " " })).status === 400);
  const one = await call("POST", "/v1/grants", hostGive), hid = one.j["grant"]?.id as string;
  const row = sqlite.query("select goal, limit_count, targets from grants where id = ?").get(hid) as any;
  check("one row, goal empty, limit 0, host in lower case", row?.goal === "" && row?.limit_count === 0 && row?.targets === '["api.example.com"]');
  const said = sqlite.query("select detail d from actions where kind = 'grant.give' and target = ?").all(hid) as any[];
  check("one audit row ends in the reason", said.length === 1 && said[0].d.endsWith("; why: the docs live there") && one.j["grant"]?.why === "the docs live there");
  check("a second give writes no second row", (await call("POST", "/v1/grants", hostGive)).j["grant"]?.id === hid && (sqlite.query("select count(*) n from grants where actions = '[\"host.reach\"]'").get() as any).n === 1);
  check("the check route still refuses an empty goal", (await call("POST", "/v1/grants/check", { goal: "", action: "pr.open", repo: "acme/app" }, "run:abc")).j["allowed"] === false);
  check("a host row never covers pr.open", G.covers({ ...base, goal: "", actions: ["host.reach"], limit: 0 }, { ...act, goal: "" }, now) !== null);
  const hosts = async (who = "owner") => (await call("POST", "/v1/grants/hosts", { repo: "acme/app" }, who)).j["hosts"] as any[];
  check("a run reads the host", (await hosts())[0]?.host === "api.example.com");
  check("the list by repository carries why", (await call("GET", "/v1/grants?host_repo=acme/app")).j["grants"]?.[0]?.why === "the docs live there");
  check("another organisation's caller sees none", (await hosts("stranger")).length === 0);
  sqlite.query("update actions set detail = 'u9' where kind = 'grant.by' and target = ?").run(hid);
  check("a giver who lost the right is left out", (await hosts()).length === 0 && (await hosts()).length === 0);
  check("and it is written down once a day", (sqlite.query("select count(*) n from actions where kind = 'grant.host' and target = ? and result = 'left_out'").get(hid) as any).n === 1);
  sqlite.query("update actions set detail = 'owner' where kind = 'grant.by' and target = ?").run(hid);
  sqlite.query("update grants set until = ? where id = ?").run(new Date(Date.now() - 1000).toISOString(), hid);
  check("an ended row is left out", (await hosts()).length === 0);
  const two = (await call("POST", "/v1/grants", hostGive)).j["grant"].id as string;
  await call("POST", `/v1/grants/${two}/take-back`);
  check("a taken back row is left out", (await hosts()).length === 0);
  const listed = async (who: string) => (await call("GET", "/v1/grants", undefined, who)).j["grants"] as any[];
  check("a person held to other repositories sees and takes back none of these", (await listed("user")).length > 0 && (await listed("held")).length === 0 && (await call("POST", `/v1/grants/${(await listed("user"))[0].id}/take-back`, undefined, "held")).status === 404);
}

// elm: the ask, asked once, and the answer that widens it
{
  const ask = { goal: "ga", action: "deploy.preview", repo: "acme/app", environment: "preview", run: "r1" };
  const give = (patch: object, who = "owner") => call("POST", "/v1/grants", { goal: "ga", actions: ["deploy.preview"], repos: ["acme/app"], targets: [], until: soon, limit: 5, ...patch }, who);
  const rows = () => sqlite.query("select detail d from actions where kind = 'grant.asked' and target = 'ga'").all() as { d: string }[];
  const asked = async () => (await call("GET", "/v1/grants?goal=ga")).j["asked"] as any[];
  // Plant: the question written before the goal has any grant; its caller goes on by its own policy, so there is nothing to answer.
  check("a goal nobody set limits for leaves no question", (await call("POST", "/v1/grants/check", { ...ask, target: "web" })).j["code"] === "no_grants" && rows().length === 0 && (await asked()).length === 0);
  await give({ actions: ["pr.open"] });
  await call("POST", "/v1/grants/check", { ...ask, target: "web" });
  await call("POST", "/v1/grants/check", { ...ask, target: "web" });
  check("a refused check leaves one grant.asked row, and a second refusal adds none", rows().length === 1 && (await asked()).length === 1);
  await call("POST", "/v1/grants/check", { ...ask, target: `ghp_${"a".repeat(36)}` });
  check("the asked row is masked", rows().length === 2 && rows().every((r) => !r.d.includes("a".repeat(36))));
  const pack = (goal: string) => call("POST", "/v1/grants/check", { goal, action: "package.add", repo: "acme/app", target: "npm:jsonwebtoken", run: "r1" });
  check("a package whose name reads like a credential is no credential: a goal nobody set limits for goes on", (await pack("gz")).j["code"] === "no_grants");
  check("and a person can allow it by name", (await give({ goal: "gp", widen: "this_act", actions: ["package.add"], targets: ["npm:jsonwebtoken"] })).status === 200 && (await pack("gp")).j["allowed"] === true);
  check("an unknown widen is 400", (await give({ widen: "forever" })).status === 400);
  check("widen this_repository with two repos is 400", (await give({ widen: "this_repository", repos: ["acme/app", "acme/other"] })).status === 400);
  check("a package target without ecosystem: is 400", (await give({ widen: "this_act", actions: ["package.add"], targets: ["left-pad"] })).status === 400);
  check("a run token cannot give with widen", (await give({ widen: "this_goal" }, "run:abc")).j["code"] === "person_only");
  await Bun.sleep(2); // a grant answers what was asked before it, and both times are kept to the millisecond
  const one = await give({ widen: "this_act", targets: ["web"] });
  check("widen this_act stores limit 1 and the one target", one.j["grant"]?.limit === 1 && one.j["grant"]?.targets?.join() === "web");
  check("asked is gone once a grant covers it", !(await asked()).some((q) => q.target === "web"));
  await give({ widen: "this_goal" });
  await call("POST", "/v1/grants/check", { ...ask, target: "web" });
  await call("POST", "/v1/grants/check", { ...ask, target: "docs" });
  check("two targets of one run count two uses", (sqlite.query("select sum(used_count) n from grants where goal = 'ga'").get() as any).n === 2);
  // Plant: askedFor hiding a question because a grant whose uses are spent would have covered it.
  await give({ goal: "gs", widen: "this_act", targets: ["web"] });
  await Bun.sleep(5);
  const spent = async (run: string) => (await call("POST", "/v1/grants/check", { ...ask, goal: "gs", target: "web", run })).j["allowed"];
  const openNow = async () => ((await call("GET", "/v1/grants?goal=gs")).j["asked"] as any[]).length;
  check("a second run after only this once is asked about again, once", (await spent("r1")) === true && (await spent("r2")) === false && (await spent("r2")) === false && (await openNow()) === 1);
  await Bun.sleep(5);
  await give({ goal: "gs", widen: "this_act", targets: ["web"] });
  check("the new answer ends the new question", (await openNow()) === 0 && (await spent("r2")) === true);
  check("only this once for a pull request keeps no target", (await give({ goal: "gt", widen: "this_act", actions: ["pr.open"], targets: ["main"] })).j["grant"]?.targets?.length === 0);
  // Plant: the check route not asking for open stops.
  await give({ goal: "gz", widen: "this_goal" });
  const halted = async (goal: string, run: string) => (await call("POST", "/v1/grants/check", { ...ask, goal, target: "web", run })).j;
  sqlite.exec("insert into runs (source_id, run_id, goal_id) values ('s', 'rz', 'gz')");
  sqlite.exec("insert into stops (id, kind, target, stopped_at) values ('st1', 'goal', 'gz', '2026-12-24T00:00:00Z')");
  const no = await halted("gz", "rz");
  check("a stopped goal gets no leave, whatever was given, and no code to go on by", no["allowed"] === false && no["code"] === undefined && /stopped/.test(no["why"]));
  sqlite.exec("update stops set lifted_at = '2026-12-24T00:01:00Z'");
  check("after the lift the leave counts again", (await halted("gz", "rz"))["allowed"] === true);
  const old = (await give({ goal: "gp", actions: ["pr.open"], limit: 1 })).j["grant"].id as string;
  sqlite.query("insert into actions (kind, target, detail) values ('grant.used', ?, 'pr.open; acme/app; run r7; agent -')").run(old);
  sqlite.query("update grants set used_count = 1 where id = ?").run(old);
  check("pr.open detail is unchanged", (await call("POST", "/v1/grants/check", { goal: "gp", action: "pr.open", repo: "acme/app", run: "r7" })).j["allowed"] === true);
}

process.exit(bad ? 1 : 0);
