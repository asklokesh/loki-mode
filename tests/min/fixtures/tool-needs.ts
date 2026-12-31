import "./home-guard.ts";
// Guard cases of the Needs you card for an unsure tool call (server/tool_needs.ts), called from tests/min/control-ui.sh. New file: no fixture covers these
// cards. Usage: bun tool-needs.ts <repo root> <temp dir>. Under --preload on-postgres.ts the same cases run on Postgres. Prints "PASS <leg>" or "FAIL <leg>: <why>".
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const [, , ROOT, T] = process.argv as [string, string, string, string];
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { toolNeeds } = await import(join(CP, "server/tool_needs.ts"));
const { operationId } = await import(join(CP, "server/tool_effects.ts"));
const { sending } = await import(join(CP, "server/routes/tools.ts"));
const { awayStore } = await import(join(CP, "server/actor.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));

const OWNER = "tool-needs-owner-token", ARG = "argument-that-stays-private", ANSWER = "answer-that-stays-private";
const dir = join(T, "tool-needs"); mkdirSync(join(dir, "repo"), { recursive: true });
const hub = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: false, token: OWNER, tenancy: true, queue: false, owner: "owner" });
const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: hub.app.fetch });
const db = hub.db.$client;
const api = async (method: string, path: string, tok: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${srv.port}${path}`, { method, headers: { authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
};
const person = (org: string, id: string, role: string): string => {
  ten.createUser(hub.db, { id }); ten.setMembership(hub.db, { orgId: org, userId: id, role });
  return ten.createToken(hub.db, { orgId: org, name: `t-${id}`, userId: id }).token as string;
};
const cards = async (tok: string) => ((await api("GET", "/v1/needs", tok)).json.queue as any[]).filter((n) => n.id.startsWith("tool:"));
const eq = (got: unknown, want: unknown, what: string) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); };
const leg = async (name: string, f: () => Promise<void>) => { try { await f(); console.log(`PASS ${name}`); } catch (e) { console.log(`FAIL ${name}: ${(e as Error).message.slice(0, 600)}`); } };

ten.createOrg(hub.db, { id: "acme" }); ten.createOrg(hub.db, { id: "beta" });
const admin = person("acme", "ana", "admin"), member = person("acme", "mo", "member"), other = person("beta", "bea", "admin");
const service = ten.createToken(hub.db, { orgId: "acme", name: "svc", role: "admin" }).token as string;
for (const tok of [admin, other]) eq((await api("PUT", "/v1/switches/tools", tok, { on: true })).status, 200, "tools on");
const server = (id: string, name: string) => db.query("insert into tool_servers (id, org_id, name, address, key_ref, added_by, at, removed_at, last_test, catalog, fields, writes) values (?, 'acme', ?, 'https://tools.example/mcp', null, 'suite', '2026-01-01T00:00:00Z', null, null, null, null, 1)").run(id, name);
server("srv-1", "tickets"); server("srv-2", "mailer");
const call = (serverId: string, item: string, at: string): string => {
  const id = operationId("acme", serverId, "create_ticket", item, { title: ARG });
  db.query("insert into tool_calls (id, org_id, server_id, tool, outcome, ms, source_id, run_id, session, work, goal, trace_id, at) values (?, 'acme', ?, 'create_ticket', 'unsure', 5, ?, ?, null, null, null, 'trace', ?)")
    .run(id, serverId, item === "w1" ? "s" : null, item === "w1" ? "r" : null, at);
  db.query("insert into tool_results (call_id, org_id, text, at) values (?, 'acme', ?, ?)").run(id, ANSWER, at);
  return id;
};
const newer = call("srv-2", "w2", new Date(Date.now() - 60_000).toISOString()), older = call("srv-1", "w1", new Date(Date.now() - 120_000).toISOString());

await leg("an admin sees one card for each unsure call, oldest first, with no argument and no answer", async () => {
  const got = await cards(admin);
  eq(got.map((n) => n.id), [`tool:${older}`, `tool:${newer}`], "ids");
  eq([got[0].title, got[0].kind, got[0].link, got[0].run], ["Did create_ticket on tickets happen?", "hold", "#run/s/r", { source_id: "s", run_id: "r" }], "the card");
  eq(got[1].run, null, "no run without both ids");
  eq(got[0].actions.map((a: any) => [a.id, a.label, a.body, a.confirm]), [["tool_done", "It happened", { verdict: "done", at: got[0].at }, null], ["tool_not_done", "It did not happen", { verdict: "not_done", at: got[0].at }, "The same call may be sent again."]], "actions");
  eq([ARG, ANSWER].some((s) => JSON.stringify(got).includes(s)), false, "nothing of the call");
});
await leg("a member, a service, an agent, a run token and another organisation get no card", async () => {
  for (const tok of [member, service, other]) eq(await cards(tok), [], "over HTTP");
  const ctx = { sqlite: db, db: hub.db } as never, base = { orgId: "acme", tokenId: "t", userId: "x", role: "admin", scopes: ["org:admin"], repos: null, company: null };
  eq(toolNeeds(ctx, { ...base, kind: "user", label: "agent:x" }), [], "agent");
  eq(toolNeeds(ctx, { ...base, kind: "service", label: "run:w1", role: "member", scopes: ["runs:ingest"], item: "w1" }), [], "run token");
  eq(toolNeeds(ctx, { ...base, kind: "user", label: "held", repos: ["acme/api"] }), [], "held to repositories");
});
await leg("a removed tool server is named as removed", async () => {
  db.query("update tool_servers set removed_at = '2026-01-02T00:00:00Z' where id = 'srv-2'").run();
  eq((await cards(admin))[1].title, "Did create_ticket on a removed tool server happen?", "title");
});
await leg("a call with no recorded end says it may still arrive and sends the second yes", async () => {
  db.query("update tool_calls set ms = null where id = ?").run(newer);
  const card = (await cards(admin))[1], [yes, no] = card.actions;
  eq([no.body, no.confirm.startsWith("No end of this send is recorded")], [{ verdict: "not_done", at: card.at, confirm_unfinished: true }, true], "the not_done press");
  eq([card.why.includes("may still be on its way"), yes.confirm?.startsWith("No end of this send is recorded")], [true, true], "the done press asks first");
  db.query("update tool_calls set ms = 5 where id = ?").run(newer);
});
await leg("a call still being sent has no card", async () => {
  sending.add(newer);
  try { eq((await cards(admin)).map((n) => n.id), [`tool:${older}`], "while sending"); } finally { sending.delete(newer); }
});
await leg("through the away address the card stands and says where it is decided", async () => {
  const got = awayStore.run(true, () => toolNeeds({ sqlite: db, db: hub.db } as never, { kind: "user", label: "ana", orgId: "acme", tokenId: "t", userId: "ana", role: "admin", scopes: ["org:admin"], repos: null, company: null }));
  eq([got.length, got[0].actions.every((a: any) => typeof a.instead === "string")], [2, true], "away");
});
await leg("a press for an earlier send decides nothing", async () => {
  eq((await api("POST", `/v1/tools/calls/${older}/decide`, admin, { verdict: "done", at: "2026-01-01T00:00:00.000Z" })).status, 409, "stale press");
  eq((await cards(admin)).length, 2, "both still wait");
});
await leg("done and not_done each take the card off the next read", async () => {
  const press = async (id: string, verdict: string) => eq((await api("POST", `/v1/tools/calls/${id}/decide`, admin, { verdict })).status, 200, verdict);
  await press(older, "done");
  eq((await cards(admin)).map((n) => n.id), [`tool:${newer}`], "after done");
  await press(newer, "not_done");
  eq(await cards(admin), [], "after not_done");
});
await leg("a missing tool_calls table gives no card and no error", async () => {
  db.exec("drop table tool_calls");
  eq(toolNeeds({ sqlite: db, db: hub.db } as never, { kind: "user", label: "ana", orgId: "acme", tokenId: "t", userId: "ana", role: "admin", scopes: ["org:admin"], repos: null, company: null }), [], "no cards");
});
srv.stop(true); hub.close();
process.exit(0);
