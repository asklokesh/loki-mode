// The shapes and calls of the company tools part (GET and PUT /v1/tools, server/routes/tools.ts). New file: no lib holds tool servers.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface ToolRow { name: string; description: string; rule: "allow" | "refuse"; read_only: boolean; held: string | null; /** what "I have looked" sends back, so a second change is not approved unread */ held_mark: string | null; /** the tool that says what happened to an unsure call of this one; absent: the Hub does not say */ status_tool?: string | null }
export interface ToolUses { prefix: string; read: { tool: string; arg: string }; write: { tool: string; link_arg: string; text_arg: string } | null }
export type ToolState = "working" | "not_signed_in" | "not_approved" | "not_reachable" | "not_tested";
export interface ToolServerRow {
  id: string; name: string; address: string; catalog: string | null; state: ToolState; do: string; writes: boolean; key_kept: boolean; signed_in: boolean; removed: boolean; calls_7d: number; uses: ToolUses | string | null; tools: ToolRow[];
  key_ref?: string | null; last_test?: string | null; mark?: string;
}
export interface CatalogRow { id: string; title: string; fields: { name: string; label: string }[]; client: string[]; key: string | null; unattended: { say: string }; approve: string | null; notes: string[] }
export interface ToolsAnswer { catalog?: CatalogRow[]; servers: ToolServerRow[]; say: string; can: { change: boolean } }
export interface ToolCallsAnswer { calls: { id: string; server: string; tool: string; outcome: string; ms: number | null; at: string; run_id: string | null }[]; say: string; can?: { decide: boolean }; /** unsure calls of the organisation */ waiting?: number }

const one = (id: string): string => `/v1/tools/${encodeURIComponent(id)}`;
export const getTools = (): Promise<ToolsAnswer> => hubGet("/v1/tools");
/** With no run: the calls of every run, unsure ones first. */
export const getToolCalls = (run?: string): Promise<ToolCallsAnswer> => hubGet(run === undefined ? "/v1/tools/calls" : `/v1/tools/calls?run=${encodeURIComponent(run)}`);
export type ToolVerdict = "done" | "not_done";
/** unfinished: no end of the send is recorded and the person was told so; the Hub frees such a call only on that second yes. */
export const decideToolCall = (id: string, verdict: ToolVerdict, unfinished = false): Promise<{ outcome: string; say: string }> => sendJson("POST", `/v1/tools/calls/${encodeURIComponent(id)}/decide`, { verdict, ...(unfinished ? { confirm_unfinished: true } : {}) });
export type ToolSave = { name: string; address: string; key_ref: string | null; key?: string; yes?: boolean } | { catalog: string; fields: Record<string, string>; key?: string; client_id?: string; client_secret?: string; yes?: boolean };
export const saveTool = (b: ToolSave): Promise<ToolsAnswer> => sendJson("PUT", "/v1/tools", b);
export const signInTool = (id: string): Promise<{ open: string }> => sendJson("POST", `${one(id)}/sign-in`, {});
export const setToolRule = (id: string, b: { tool: string; rule: "allow" | "refuse"; status_tool?: string | null } | { writes: boolean } | { tool: string; seen: string }): Promise<ToolsAnswer> => sendJson("PUT", `${one(id)}/rules`, b);
// this route answers only what it saved, so the whole list is read again
export const setToolUses = (id: string, uses: ToolUses): Promise<ToolsAnswer> => sendJson("PUT", `${one(id)}/uses`, uses).then(getTools);
export const testTool = (id: string): Promise<ToolsAnswer> => sendJson("POST", `${one(id)}/test`, {});
export const removeTool = (id: string): Promise<ToolsAnswer> => sendJson("DELETE", one(id), {});
export const restoreTool = (id: string): Promise<ToolsAnswer> => sendJson("POST", `${one(id)}/restore`, {});
export const forgetToolKey = (id: string): Promise<ToolsAnswer> => sendJson("DELETE", `/v1/tools/${encodeURIComponent(id)}?forget=1`, {});

/** The rule goes with the choice, so it is read now: a rule or description changed since the panel was drawn is not written over. */
export async function chooseStatusTool(id: string, tool: string, status: string | null, read: typeof getTools = getTools, write: typeof setToolRule = setToolRule): Promise<ToolsAnswer> {
  const fresh = (await read()).servers.find((x) => x.id === id)?.tools.find((x) => x.name === tool);
  if (!fresh || fresh.held) throw new Error("This tool changed. Reload the page and read it before choosing.");
  return write(id, { tool, rule: fresh.rule, status_tool: status });
}
