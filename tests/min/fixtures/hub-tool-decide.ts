import "./home-guard.ts";
// A person settles an unsure company tool call in the Hub (routes/tools.ts, ui/src/lib/tools.ts). New file: no fixture owns the decide answers.
// The legs that settle a call need a Hub with POST /v1/tools/calls/:id/decide, which comes with server/tool_effects.ts; without that file the driver
// plants that nothing is settled. Prints ok/bad lines, exits 1 on any bad. Throwaway HOME, in-process Hub, no call leaves this machine.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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

  if (existsSync(new URL("../../../packages/control-plane/src/server/tool_effects.ts", import.meta.url))) {
    const far = await call("POST", "/v1/tools/calls/op_far/decide", "own", { verdict: "done" });
    check("another organisation's call is 404", far.status === 404, far);
    const done = await call("POST", "/v1/tools/calls/op_one/decide", "own", { verdict: "done" });
    const again = await call("POST", "/v1/tools/calls/op_one/decide", "own", { verdict: "not_done" });
    const after = await calls();
    check("a second word on a settled call is 409 and the row stays", done.status === 200 && again.status === 409 && again.body.code === "not_unsure" && (after.body.calls as { id: string }[]).some((c) => c.id === "op_one") && after.body.waiting === 1, [done, again, after.body]);

    const self = await call("PUT", "/v1/tools/s1/rules", "own", { tool: "comment", rule: "refuse", status_tool: "comment" });
    check("a tool cannot be its own status tool", self.status === 400, self);

    // an allowed tool whose description changed since: choosing its status tool must leave it held
    sqlite.query("update tool_servers set last_test = ? where id = 's1'").run(JSON.stringify({ tools: [{ name: "comment", description: "new words", inputSchema: {}, readOnly: true }] }));
    sqlite.query("insert into tool_rules (server_id, tool, rule, by, at, seen) values ('s1', 'comment', 'allow', 't', '2026-12-01', ?)").run(JSON.stringify({ mark: "old", description: "old words" }));
    const chose = await call("PUT", "/v1/tools/s1/rules", "own", { tool: "comment", rule: "allow", status_tool: "read" });
    const rule = sqlite.query("select seen from tool_rules where server_id = 's1' and tool = 'comment'").get() as { seen: string };
    check("choosing a status tool does not approve a changed description", chose.status === 200 && rule.seen.includes("old words"), [chose.status, rule]);
  } else {
    const no = await call("POST", "/v1/tools/calls/op_one/decide", "own", { verdict: "done" });
    const still = await calls();
    check("a Hub with no way to settle a call records nothing and both still wait", no.status === 404 && still.body.waiting === 2, [no, still.body]);
  }

  // the views of one read, with no server
  const { renderToStaticMarkup } = await import("../../../packages/control-plane/ui/node_modules/react-dom/server.js");
  const { createElement } = await import("../../../packages/control-plane/ui/node_modules/react/index.js");
  const view = await import("../../../packages/control-plane/ui/src/components/ToolDoor.tsx");
  const { chooseStatusTool } = await import("../../../packages/control-plane/ui/src/lib/tools.ts");
  const row = { id: "op_two", server: "tracker", tool: "comment", outcome: "unsure", ms: null, at: "2026-12-01T00:00:00Z", run_id: "r1" };
  const read = { calls: [row], say: "", can: { decide: true }, waiting: 1 };
  const draw = (part: unknown, data: unknown, error: string | null): string =>
    renderToStaticMarkup(createElement(part as never, { data, error, buttons: () => null, dialog: createElement("p", null, "the answer said") } as never));
  const failed = draw(view.WaitingList, read, "boom");
  check("a failed read of the waiting calls is said, offers no row and keeps the answer said", failed.includes("could not be read") && !failed.includes("Calls that need your word") && failed.includes("the answer said"), failed);
  check("a failed read of a run's calls keeps the answer said", draw(view.CallsTable, read, "boom").includes("the answer said"));
  const open = draw(view.WaitingList, read, null);
  check("a call with no answer time is not said to have had no answer", open.includes("No answer is recorded yet") && !open.includes("no answer came back"), open);
  check("each run draws its own calls", view.ToolCalls({ runId: "a" }).key === "a" && view.ToolCalls({ runId: "b" }).key === "b");

  const before = globalThis.fetch, bodies: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => { bodies.push(String(init?.body)); return new Response(JSON.stringify({ outcome: "failed", say: "" }), { headers: { "content-type": "application/json" } }); }) as typeof fetch;
  try { const { decideToolCall } = await import("../../../packages/control-plane/ui/src/lib/tools.ts"); await decideToolCall("op_two", "not_done", true); } finally { globalThis.fetch = before; }
  check("freeing a call with no recorded end says it was told", bodies[0] === '{"verdict":"not_done","confirm_unfinished":true}', bodies);
  check("the person is told it may still arrive before freeing it, and only then", view.verdictSay("not_done", null).includes("may still arrive") && !view.verdictSay("not_done", 5).includes("may still arrive") && !view.verdictSay("done", null).includes("may still arrive"));
  check("a call a person recorded as done is not shown as answered", view.answeredWords(null).startsWith("Recorded as done") && view.answeredWords(5) === "Answered");

  const wrote: unknown[] = [];
  const listing = (tool: Record<string, unknown>) => (async () => ({ servers: [{ id: "s1", tools: [tool] }] })) as never;
  const write = (async (_id: string, b: unknown) => { wrote.push(b); return {}; }) as never;
  await chooseStatusTool("s1", "comment", "read", listing({ name: "comment", rule: "refuse", held: null }), write);
  check("the choice goes with the rule as it is now", JSON.stringify(wrote) === '[{"tool":"comment","rule":"refuse","status_tool":"read"}]', wrote);
  const held = await chooseStatusTool("s1", "comment", "read", listing({ name: "comment", rule: "allow", held: "new words" }), write).then(() => false, () => true);
  check("a changed description is not written over", held && wrote.length === 1, wrote);
  cp.close?.();
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
