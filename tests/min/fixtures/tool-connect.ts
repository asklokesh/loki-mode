import "./home-guard.ts";
// Guard cases of the browser sign-in for tool servers (packages/control-plane/src/server/routes/tool_connect.ts). New file: no driver holds the sign-in.
// argv: an empty folder for the store. No vendor is asked: the kept sign-in is written as the start route would, and finishing it is expected to fail.
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../.."), [TMP] = process.argv.slice(2) as [string];
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
const { ensureOwnerTenant } = await import(join(ROOT, "packages/control-plane/src/db/tenancy.ts"));
const { keepSignIn, readToken } = await import(join(ROOT, "packages/control-plane/src/db/tool_tokens.ts"));

const check = (ok: boolean, what: string): void => { if (!ok) { console.error(`FAIL ${what}`); process.exit(1); } console.log(`PASS ${what}`); };
const file = join(TMP, "tool-connect.db");
const cp = createApp({ dbPath: file, loopbackOnly: true, repoDir: TMP });
const { db, sqlite } = openDb(file);
ensureOwnerTenant(db, "owner");
const org = (sqlite.query("select id from orgs where owner = 1").get() as { id: string }).id;
sqlite.query("insert into org_switches (org_id, name, state, by, at) values (?, 'tools', 'on', 'owner', ?) on conflict (org_id, name) do update set state = 'on'").run(org, new Date().toISOString());
const address = "https://tools.example/mcp";
sqlite.query("insert into tool_servers (id, org_id, name, address, added_by, at) values ('s1', ?, 'sample', ?, 'owner', ?)").run(org, address, new Date().toISOString());

const state = "state-1", browser = "browser-1", hash = (v: string): string => createHash("sha256").update(v).digest("base64url");
keepSignIn(sqlite, { state, org, serverId: "s1", by: "owner", doc: { for_address: address, browser: hash(browser) } });
const call = async (cookie: boolean): Promise<string> => {
  const r = await cp.app.request(`http://127.0.0.1/auth/tools/callback?state=${state}&code=CODE-SECRET`, { headers: { host: "127.0.0.1", ...(cookie ? { cookie: `loki_tool_${hash(state).slice(0, 16)}=${browser}` } : {}) } });
  return decodeURIComponent(`${r.status} ${r.headers.get("location")}`).replaceAll("+", " ");
};

const bare = await call(false);
check(bare.includes("not started in this browser"), "a link alone takes nothing");
const first = await call(true);
check(first.startsWith("302 /#settings/connections?sign_in=failed") && !first.includes("already used"), "the kept sign-in is taken once");
const second = await call(true);
check(second.includes("already used"), "a state works once");
check(![bare, first, second].some((t) => t.includes("CODE-SECRET")), "the code is in no redirect");
check(!JSON.stringify(sqlite.query("select * from actions").all()).includes("CODE-SECRET"), "the code is in no audit row");
check(readToken(sqlite, org, "s1") === null, "a sign-in that failed keeps no token");
const doc = await (await cp.app.request("http://127.0.0.1/auth/tools/client.json", { headers: { host: "127.0.0.1" } })).json() as Record<string, unknown>;
check(doc["token_endpoint_auth_method"] === "none" && !("client_secret" in doc), "the client document holds no secret");
process.exit(0);
