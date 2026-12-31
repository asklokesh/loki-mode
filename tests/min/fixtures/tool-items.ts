import "./home-guard.ts";
// Linked items (routes/tool_items.ts): no note is written while a server's writes are off, and one is tried when they are on. New file: no fixture owns
// this route. Prints ok/bad lines, exits 1 on any bad. Throwaway HOME. The tool server's address is closed, so no call leaves this machine.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "tool-items-")));
process.env["HOME"] = join(root, "home");
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
try {
  const { openDb } = await import("../../../packages/control-plane/src/db/migrate.ts");
  const ten = await import("../../../packages/control-plane/src/db/tenancy.ts");
  const { noteItems } = await import("../../../packages/control-plane/src/server/routes/tool_items.ts");
  const { db, sqlite } = openDb(join(root, "control.db"));
  ten.createOrg(db, { id: "acme", name: "Acme" });
  sqlite.query("insert into org_switches (org_id, name, state, by, at) values ('acme', 'tools', 'on', 't', '2026-12-01')").run();
  const uses = { prefix: "https://tracker.example.test/item/", read: { tool: "get", arg: "url" }, write: { tool: "comment", link_arg: "url", text_arg: "body" } };
  sqlite.query("insert into tool_servers (id, org_id, name, address, key_ref, added_by, at, removed_at, last_test, uses, writes) values ('s1', 'acme', 'tracker', 'http://127.0.0.1:1', null, 't', '2026-12-01', null, null, ?, 0)").run(JSON.stringify(uses));
  sqlite.query("insert into tool_rules (server_id, tool, rule, by, at) values ('s1', 'comment', 'allow', 't', '2026-12-01')").run();
  sqlite.query("insert into tool_items (org_id, source_id, run_id, server_id, link, at, noted_at) values ('acme', 'src', 'r1', 's1', 'https://tracker.example.test/item/7', '2026-12-01', null)").run();
  const ctx = { db, sqlite } as unknown as Parameters<typeof noteItems>[0];
  const note = () => noteItems(ctx, { org: "acme", source_id: "src", run_id: "r1", text: "done" });
  const calls = (): number => sqlite.query("select id from tool_calls").all().length;
  const noted = (): unknown => (sqlite.query("select noted_at from tool_items").get() as { noted_at: unknown }).noted_at;
  await note();
  check("writes 0: no call is made and the item stays unnoted", calls() === 0 && noted() === null);
  sqlite.query("update tool_servers set writes = 1").run();
  await note();
  check("writes 1: the write tool is called; a server that does not answer leaves it unnoted", calls() === 1 && noted() === null);
  // an item read before the run record reached the Hub waits under its work item, and moves to that item's run when a note is due
  const waiting = (org: string, link: string, item: string) => sqlite.query("insert into tool_items (org_id, source_id, run_id, server_id, link, at, noted_at) values (?, '', ?, 's1', ?, '2026-12-01', null)").run(org, `queue:${item}`, `https://tracker.example.test/item/${link}`);
  const run = (id: string, item: string) => { const v: Record<string, unknown> = { source_id: "src", run_id: id, org_id: "acme", started_at: "2026-12-01", cost_usd: null, partial_usd: 0, measured_sessions: 0, total_sessions: 0, input_tokens: 0, output_tokens: 0, last_seq: 0, tampered: 0, started_by: `queue:${item}` }; sqlite.query(`insert into runs (${Object.keys(v).join()}) values (${Object.keys(v).map(() => "?").join()})`).run(...(Object.values(v) as never[])); };
  const rows = (where: string): number => sqlite.query(`select link from tool_items where ${where}`).all().length;
  run("r2", "q2"); waiting("acme", "8", "q2"); waiting("beta", "9", "q2"); waiting("acme", "10", "q3");
  await noteItems(ctx, { org: "acme", source_id: "src", run_id: "r2", text: "done" });
  check("a waiting item moves to the run of its work item and is tried", rows("run_id = 'r2'") === 1 && calls() === 2);
  check("another organisation's and another work item's stay where they are", rows("source_id = ''") === 2);
  const { removeRun } = await import("../../../packages/control-plane/src/db/prune.ts");
  run("r3", "q3"); removeRun(sqlite, "src", "r3");
  check("a waiting item is removed with the run of its work item", rows("run_id = 'queue:q3'") === 0 && rows("source_id = ''") === 1);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
