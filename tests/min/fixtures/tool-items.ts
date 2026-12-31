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
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
