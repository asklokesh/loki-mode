import "./home-guard.ts";
// What a run page says of an unsure company tool call, and the status-tool choice (routes/tools.ts, ui/src/lib/tools.ts). Deciding is in Needs you (tool-needs.ts).
// New file: no fixture owns these.
// Prints ok/bad lines, exits 1 on any bad. Throwaway HOME, in-process Hub, no call leaves this machine.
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
  // a call a person says happened has no answer of its own, so no time is kept and it is never shown as answered
  unsure("op_one", org, "s1");
  sqlite.query("update tool_calls set ms = 5 where id = 'op_one'").run();
  const done = await call("POST", "/v1/tools/calls/op_one/decide", "own", { verdict: "done" });
  const kept = sqlite.query("select outcome, ms from tool_calls where id = 'op_one'").get() as { outcome: string; ms: number | null };
  check("a call recorded as done on a person's word keeps no time taken", done.status === 200 && kept.outcome === "allowed" && kept.ms === null, [done.status, kept]);

  const self = await call("PUT", "/v1/tools/s1/rules", "own", { tool: "comment", rule: "refuse", status_tool: "comment" });
  check("a tool cannot be its own status tool", self.status === 400, self);

  // an allowed tool whose description changed since: choosing its status tool must leave it held
  sqlite.query("update tool_servers set last_test = ? where id = 's1'").run(JSON.stringify({ tools: [{ name: "comment", description: "new words", inputSchema: {}, readOnly: true }] }));
  sqlite.query("insert into tool_rules (server_id, tool, rule, by, at, seen) values ('s1', 'comment', 'allow', 't', '2026-12-01', ?)").run(JSON.stringify({ mark: "old", description: "old words" }));
  const chose = await call("PUT", "/v1/tools/s1/rules", "own", { tool: "comment", rule: "allow", status_tool: "read" });
  const rule = sqlite.query("select seen from tool_rules where server_id = 's1' and tool = 'comment'").get() as { seen: string };
  check("choosing a status tool does not approve a changed description", chose.status === 200 && rule.seen.includes("old words"), [chose.status, rule]);

  const { renderToStaticMarkup } = await import("../../../packages/control-plane/ui/node_modules/react-dom/server.js");
  const { createElement } = await import("../../../packages/control-plane/ui/node_modules/react/index.js");
  const view = await import("../../../packages/control-plane/ui/src/components/ToolDoor.tsx");
  const { chooseStatusTool } = await import("../../../packages/control-plane/ui/src/lib/tools.ts");
  const draw = (id: string, ms: number | null): string => renderToStaticMarkup(createElement("p", null, view.unsureCell(id, ms) as never));
  check("an unsure call points at its card in Needs you", draw("op_two", 7).includes("#needs?open=tool%3Aop_two") && draw("op_two", 7).includes("no answer came back"), draw("op_two", 7));
  check("a call with no answer time is not said to have had no answer", draw("op_two", null).includes("No answer is recorded yet") && !draw("op_two", null).includes("no answer came back"));
  check("a call Needs you has no card for gets no link", !draw("abc", 7).includes("#needs"));
  check("each run draws its own calls", view.ToolCalls({ runId: "a" }).key === "a" && view.ToolCalls({ runId: "b" }).key === "b");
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
