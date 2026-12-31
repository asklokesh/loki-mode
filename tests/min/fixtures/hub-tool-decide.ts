import "./home-guard.ts";
// A person settles an unsure company tool call in the Hub (routes/tools.ts, ui/src/lib/tools.ts). New file: no fixture owns the decide answers.
// Needs POST /v1/tools/calls/:id/decide. Prints ok/bad lines, exits 1 on any bad. Throwaway HOME, in-process Hub, no call leaves this machine.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-tool-decide-")));
process.env["HOME"] = join(root, "home");
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean, got: unknown = ""): void => { console.log(`${ok ? "ok" : "bad"} ${name}${ok ? "" : ` ${JSON.stringify(got)?.slice(0, 300)}`}`); if (!ok) bad++; };
try {
  const { createApp } = await import("../../../packages/control-plane/src/server/app.ts");
  const ten = await import("../../../packages/control-plane/src/db/tenancy.ts");
  const cp = createApp({ dbPath: join(root, "control.db"), loopbackOnly: true, repoDir: root, tenancy: true, token: "own" });
  const db = cp.db, sqlite = (db as unknown as { $client: import("bun:sqlite").Database }).$client;
  ten.createOrg(db, { id: "other", name: "Other" });
  const org = (sqlite.query("select id from orgs where id <> 'other' limit 1").get() as { id: string }).id;
  const admin = ten.createToken(db, { orgId: org, name: "admin-svc", role: "admin" }).token;
  for (const o of [org, "other"]) sqlite.query("insert into org_switches (org_id, name, state, by, at) values (?, 'tools', 'on', 't', '2026-12-01')").run(o);
  const server = (id: string, o: string): void => { sqlite.query("insert into tool_servers (id, org_id, name, address, added_by, at) values (?, ?, ?, 'http://127.0.0.1:1', 't', '2026-12-01')").run(id, o, `tracker-${id}`); };
  const unsure = (id: string, o: string, s: string): void => { sqlite.query("insert into tool_calls (id, org_id, server_id, tool, outcome, trace_id, at) values (?, ?, ?, 'comment', 'unsure', 't', '2026-12-01T00:00:00Z')").run(id, o, s); };
  server("s1", org); server("s2", "other");
  const call = async (method: string, path: string, tok = "own", body?: unknown): Promise<{ status: number; body: Record<string, any> }> => {
    const r = await cp.app.request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) as Record<string, any> };
  };
  const calls = () => call("GET", "/v1/tools/calls");

  const none = await calls();
  check("nothing waiting: waiting is 0", none.body.waiting === 0, none.body);

  unsure("op_one", org, "s1"); unsure("op_two", org, "s1"); unsure("op_far", "other", "s2");
  const mine = await calls();
  check("the owner may decide and sees this organisation's two waiting calls only", mine.body.can?.decide === true && mine.body.waiting === 2 && !JSON.stringify(mine.body.calls).includes("op_far"), mine.body);
  const svc = await call("GET", "/v1/tools/calls", admin);
  check("a caller the decide route refuses is told it cannot", svc.body.can?.decide === false, svc.body);

  // the client sends one request for each verdict
  const { decideToolCall } = await import("../../../packages/control-plane/ui/src/lib/tools.ts");
  const real = globalThis.fetch, sent: { url: string; body: string }[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => { sent.push({ url: String(url), body: String(init?.body) }); return new Response(JSON.stringify({ outcome: "allowed", say: "" }), { headers: { "content-type": "application/json" } }); }) as typeof fetch;
  try { await decideToolCall("op_one", "done"); await decideToolCall("op_two", "not_done"); } finally { globalThis.fetch = real; }
  check("each verdict sends one request", sent.length === 2 && sent[0]!.url.endsWith("/v1/tools/calls/op_one/decide") && sent[0]!.body === '{"verdict":"done"}' && sent[1]!.body === '{"verdict":"not_done"}', sent);

  const far = await call("POST", "/v1/tools/calls/op_far/decide", "own", { verdict: "done" });
  check("another organisation's call is 404", far.status === 404, far);
  const done = await call("POST", "/v1/tools/calls/op_one/decide", "own", { verdict: "done" });
  const again = await call("POST", "/v1/tools/calls/op_one/decide", "own", { verdict: "not_done" });
  const after = await calls();
  check("a second word on a settled call is 409 and the row stays", done.status === 200 && again.status === 409 && again.body.code === "not_unsure" && (after.body.calls as { id: string }[]).some((c) => c.id === "op_one") && after.body.waiting === 1, [done, again, after.body]);

  const self = await call("PUT", "/v1/tools/s1/rules", "own", { tool: "comment", rule: "refuse", status_tool: "comment" });
  check("a tool cannot be its own status tool", self.status === 400, self);
  cp.close?.();
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
