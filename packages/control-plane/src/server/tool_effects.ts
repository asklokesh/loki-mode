// A writing tool call happens once. New file: routes/tools.ts holds the door; nothing held what a call did across a repeat or a restart. The record is the
// call's own tool_calls row, whose id is the operation id, so the primary key lets one Hub claim it, on SQLite and on Postgres.
//   unsure   sent, or being sent, with no answer that settles it: never sent again until a status read or a person says what happened
//   allowed  done: repeated from the record
//   failed   a status read or an older row says it failed: repeated from the record. A call answered with an error, or that did not reach the tool,
//            gives its id up and may be sent again.
// tool_results keeps the answer to repeat, tool_status_reads names the tool that says what happened to an operation.
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { hasTable } from "../db/migrate.ts";

export interface Effect { id: string; outcome: string; ms: number | null; at: string }

const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
  : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]))
  : v;

/** The same work item, server, tool and arguments give the same id, whatever the order of the keys. The item stands for the run: it is what the run
 *  token names, and it stays the same when the item is tried again. */
export function operationId(org: string, serverId: string, address: string, tool: string, item: string, args: unknown): string {
  const a = args !== null && typeof args === "object" && !Array.isArray(args) ? args : {};
  return `op_${createHash("sha256").update(JSON.stringify([org, serverId, address, tool, item, sorted(a)])).digest("hex").slice(0, 32)}`;
}
export const isOperation = (id: string): boolean => id.startsWith("op_");

export const effectOf = (db: Database, org: string, id: string): Effect | null => db.query("select id, outcome, ms, at from tool_calls where org_id = ? and id = ?").get(org, id) as Effect | null;

/** Gives the id up, so the same call may be sent again; the row stays as a failed call. False when the row changed since it was read. */
export function release(db: Database, e: Effect, ms: number | null): boolean {
  return !!db.query("update tool_calls set id = ?, outcome = 'failed', ms = ? where id = ? and at = ? and outcome = 'unsure'").run(randomBytes(8).toString("hex"), ms, e.id, e.at).changes;
}
export function settle(db: Database, e: Effect, outcome: "allowed" | "failed" | "unsure", ms: number | null): void {
  db.query("update tool_calls set outcome = ?, ms = ? where id = ? and at = ?").run(outcome, ms, e.id, e.at);
}

export const keepsResults = (db: Database): boolean => hasTable(db, "tool_results");
export function keepResult(db: Database, org: string, id: string, text: string): void {
  if (!keepsResults(db)) return;
  db.query("insert into tool_results (call_id, org_id, text, at) values (?, ?, ?, ?) on conflict (call_id) do update set text = excluded.text, at = excluded.at").run(id, org, text, new Date().toISOString());
}
export function keptResult(db: Database, org: string, id: string): string | null {
  if (!keepsResults(db)) return null;
  return (db.query("select text from tool_results where org_id = ? and call_id = ?").get(org, id) as { text: string } | null)?.text ?? null;
}

export const hasStatusReads = (db: Database): boolean => hasTable(db, "tool_status_reads");
export function statusTool(db: Database, serverId: string, tool: string): string | null {
  if (!hasStatusReads(db)) return null;
  return (db.query("select status_tool from tool_status_reads where server_id = ? and tool = ?").get(serverId, tool) as { status_tool: string } | null)?.status_tool ?? null;
}
export function setStatusTool(db: Database, serverId: string, tool: string, status: string | null, by: string): void {
  if (!hasStatusReads(db)) return;
  if (status === null) db.query("delete from tool_status_reads where server_id = ? and tool = ?").run(serverId, tool);
  else db.query("insert into tool_status_reads (server_id, tool, status_tool, by, at) values (?, ?, ?, ?, ?) on conflict (server_id, tool) do update set status_tool = excluded.status_tool, by = excluded.by, at = excluded.at").run(serverId, tool, status, by, new Date().toISOString());
}
export function forgetStatusTools(db: Database, serverId: string): void {
  if (hasStatusReads(db)) db.query("delete from tool_status_reads where server_id = ?").run(serverId);
}

/** What a status tool answered: the JSON object {"state":"done"} or {"state":"not_done"}. Anything else is unknown. */
export function statusSaid(text: string): "done" | "not_done" | null {
  try {
    const s = (JSON.parse(text) as { state?: unknown } | null)?.state;
    return s === "done" || s === "not_done" ? s : null;
  } catch { return null; }
}
