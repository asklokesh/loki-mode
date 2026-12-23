// The shapes and calls of the company tools part (GET and PUT /v1/tools, server/routes/tools.ts). New file: no lib holds tool servers.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface ToolRow { name: string; description: string; rule: "allow" | "refuse" }
export interface ToolServerRow { id: string; name: string; address: string; key_ref: string | null; key_kept: boolean; removed: boolean; last_test: string | null; mark: string; tools: ToolRow[]; calls_7d: number }
export interface ToolsAnswer { servers: ToolServerRow[]; say: string; can: { change: boolean } }
export interface ToolCallsAnswer { calls: { id: string; server: string; tool: string; outcome: string; ms: number | null; at: string; run_id: string | null }[]; say: string }

const one = (id: string): string => `/v1/tools/${encodeURIComponent(id)}`;
export const getTools = (): Promise<ToolsAnswer> => hubGet("/v1/tools");
export const getToolCalls = (run: string): Promise<ToolCallsAnswer> => hubGet(`/v1/tools/calls?run=${encodeURIComponent(run)}`);
export const saveTool = (b: { name: string; address: string; key_ref: string | null; key?: string; yes?: boolean }): Promise<ToolsAnswer> => sendJson("PUT", "/v1/tools", b);
export const setToolRule = (id: string, tool: string, rule: "allow" | "refuse"): Promise<ToolsAnswer> => sendJson("PUT", `${one(id)}/rules`, { tool, rule });
export const testTool = (id: string): Promise<ToolsAnswer> => sendJson("POST", `${one(id)}/test`, {});
export const removeTool = (id: string): Promise<ToolsAnswer> => sendJson("DELETE", one(id), {});
export const restoreTool = (id: string): Promise<ToolsAnswer> => sendJson("POST", `${one(id)}/restore`, {});
export const forgetToolKey = (id: string): Promise<ToolsAnswer> => sendJson("DELETE", `/v1/tools/${encodeURIComponent(id)}?forget=1`, {});
