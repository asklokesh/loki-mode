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

// a server with no catalog entry whose key is forgotten is not then called without one; the tool server's address is closed, so nothing leaves this machine
const { headersFor } = await import(join(ROOT, "packages/control-plane/src/server/routes/tool_connect.ts"));
const { toolsCmd } = await import(join(ROOT, "loki-ts/src/commands/tools.ts"));
const own = "http://127.0.0.1:1/mcp", row = () => sqlite.query("select * from tool_servers where id = 's2'").get() as Parameters<typeof headersFor>[1] & { state: string | null; uses: string | null };
sqlite.query("insert into tool_servers (id, org_id, name, address, key_ref, added_by, at, writes, uses, last_test) values ('s2', ?, 'own', ?, 'env:SAMPLE_TOOL_KEY', 'owner', ?, 0, ?, ?)")
  .run(org, own, new Date().toISOString(), JSON.stringify({ prefix: "https://tracker.example.test/", read: { tool: "get", arg: "url" }, write: null }),
    JSON.stringify({ say: "1 tool listed by the server.", mark: "real", tools: [{ name: "comment", description: "d", readOnly: false }] }));
sqlite.query("insert into tool_rules (server_id, tool, rule, by, at) values ('s2', 'comment', 'allow', 'owner', ?)").run(new Date().toISOString());
// the server itself is passed on, or no caller counts as this computer and a forget is refused
process.env["SAMPLE_TOOL_KEY"] = "made-up-for-this-suite"; // so the test below reaches the closed address and fails there
const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: cp.app.fetch });
let printed = "";
const write = process.stdout.write.bind(process.stdout);
const cli = async (...args: string[]): Promise<number> => {
  printed = "";
  process.stdout.write = ((s: string) => { printed += s; return true; }) as typeof process.stdout.write;
  try { return await toolsCmd(args, process.env, { url: `http://127.0.0.1:${hub.port}` }); } finally { process.stdout.write = write; }
};
try {
  await cli("list");
  check(printed.includes("writes off") && printed.includes("allowed, but writes are off"), "the list says what a call would meet");
  sqlite.query("insert into tool_rules (server_id, tool, rule, by, at, seen) values ('s2', 'vanished', 'allow', 'owner', ?, ?)").run(new Date().toISOString(), JSON.stringify({ mark: "m", description: "d" }));
  await cli("list");
  check(printed.includes("vanished  refuse (the server no longer lists it)"), "a tool that left the server's list is not shown as allowed");
  check((await cli("rule", "own", "--writes", "on")) === 0 && printed.includes("Allowed to write now: comment."), "turning writes on names what may write again");
  check((await cli("test", "own")) === 1, "a failed test fails the command");
  check((await cli("remove", "own", "--forget")) === 0, "the command line forgets a sign-in");
  const after = await headersFor(sqlite, row());
  check("no" in after && after.no.includes("forgotten") && row().state === "not_signed_in", "nothing is sent to a server whose key was forgotten");
  check((await cli("add", "own", "http://127.0.0.1:2/mcp")) === 0 && row().uses === null, "a moved server keeps no link use");
} finally {
  hub.stop(true);
}
process.exit(0);
