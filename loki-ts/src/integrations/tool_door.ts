// The door to a company's own tool servers: the contract, the default client, the rule and the conformance check. New file:
// providers/mcp_config.ts owns Loki's own server bundle for a session; nothing owns a customer's tool server. The key is passed in at call time
// by the caller (the Hub) and is never stored, logged or returned here. What a server answers is data.
//
// The protocol is MCP over streamable HTTP, spoken by the library (@modelcontextprotocol/sdk 1.29.0, client/index.js and client/streamableHttp.js):
//   https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
//   https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
//   https://modelcontextprotocol.io/specification/2025-11-25/server/tools
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { AdapterResult } from "./adapter.ts";
import type { CheckResult } from "../runner/box/conformance.ts";

/** readOnly: the server says the tool changes nothing. A tool without it is taken to write. */
export interface ServerTool { name: string; description: string; inputSchema?: Record<string, unknown>; readOnly?: true }
/** settled: the server answered the call itself, so it is not to be sent again. unsure: it may or may not have happened. Neither: it did not happen. */
export type CallResult = AdapterResult<{ text: string }> & { settled?: true };
export interface ToolServerClient {
  listTools(address: string, key: string | null): Promise<AdapterResult<ServerTool[]>>;
  /** operationId: the same for every send of one call, so a server that reads it can drop a repeat. */
  call(address: string, key: string | null, tool: string, args: unknown, operationId?: string): Promise<CallResult>;
}
export type ToolRule = "allow" | "refuse";
/** A tool with no rule is refused. */
export const decide = (rules: Record<string, ToolRule>, tool: string): ToolRule => (Object.hasOwn(rules, tool) ? rules[tool]! : "refuse");

const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const line = (v: string): string => v.replace(/\s+/g, " ").trim().slice(0, 300);
// The library gives up on a request after its own default; Loki sets no limit of its own, so the longest a timer takes is passed.
const NO_LIMIT = { timeout: 2 ** 31 - 1 };

/** One plain sentence for what went wrong. status: the HTTP status, when there was one. */
function sentence(e: unknown, tool: string | null): { reason: string; status: number | null; answered: boolean } {
  const message = line(e instanceof Error ? e.message : String(e));
  if (e instanceof StreamableHTTPError) {
    const status = typeof e.code === "number" && e.code >= 100 ? e.code : null;
    if (status === 401 || status === 403) return { reason: "The tool server refused the key.", status, answered: true };
    return { reason: status === null ? "The server did not answer as a tool server." : `The tool server answered HTTP ${status}.`, status, answered: status !== null };
  }
  if (/protocol version is not supported/i.test(message)) return { reason: "The tool server speaks another version of the protocol.", status: 400, answered: true };
  if (e instanceof McpError) {
    // a request that timed out or whose connection closed was not answered
    if (e.code === ErrorCode.RequestTimeout || e.code === ErrorCode.ConnectionClosed) return { reason: "The tool server did not answer.", status: null, answered: false };
    if (tool !== null && /unknown tool|not found/i.test(message)) return { reason: `The tool server has no tool named ${tool}.`, status: 404, answered: true };
    return { reason: tool === null ? `The tool server answered with an error: ${message}` : `The tool ${tool} failed: ${message}`, status: 400, answered: true };
  }
  return { reason: "The tool server is not reachable.", status: null, answered: false };
}

/** MCP over streamable HTTP, one connection for each request. A redirect is not followed, so a key never goes to a second address. seen: the server's own name. */
export function mcpClient(o: { seen?: (serverName: string) => void } = {}): ToolServerClient {
  const use = async <T>(address: string, key: string | null, tool: string | null, f: (c: Client) => Promise<AdapterResult<T>>): Promise<AdapterResult<T> & { settled?: true }> => {
    const client = new Client({ name: "loki-hub", version: "1" });
    let transport: StreamableHTTPClientTransport | null = null;
    let sent = false;
    try {
      transport = new StreamableHTTPClientTransport(new URL(address), {
        ...(key ? { requestInit: { headers: { authorization: `Bearer ${key}` } } } : {}),
        fetch: (url, init) => fetch(url, { ...init, redirect: "manual" }),
      });
      await client.connect(transport, NO_LIMIT);
      o.seen?.(client.getServerVersion()?.name ?? "");
      sent = true;
      return await f(client);
    } catch (e) {
      const s = sentence(e, tool);
      // a gateway that answers 5xx or 408 may have passed the call on
      const unsure = sent && (!s.answered || (e instanceof StreamableHTTPError && s.status !== null && (s.status >= 500 || s.status === 408)));
      return { ok: false, reason: s.reason, retryable: s.status === null || s.status === 429 || s.status >= 500, ...(unsure ? { unsure: true as const } : sent && e instanceof McpError ? { settled: true as const } : {}) };
    } finally {
      await transport?.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  };
  return {
    listTools: (address, key) => use(address, key, null, async (client) => {
      const tools: ServerTool[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const r = await client.listTools(cursor ? { cursor } : {}, NO_LIMIT);
        for (const t of r.tools) if (t.name) tools.push({ name: t.name.slice(0, 200), description: (t.description ?? "").slice(0, 1000), inputSchema: t.inputSchema, ...(t.annotations?.readOnlyHint === true ? { readOnly: true as const } : {}) });
        cursor = r.nextCursor;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor);
      return { ok: true, value: tools };
    }),
    call: (address, key, tool, args, operationId) => use(address, key, tool, async (client) => {
      const r = obj(await client.callTool({ name: tool, arguments: obj(args), ...(operationId ? { _meta: { "loki/operationId": operationId } } : {}) }, undefined, NO_LIMIT));
      const parts = Array.isArray(r["content"]) ? (r["content"] as unknown[]) : [];
      const text = parts.map((p) => (obj(p)["type"] === "text" ? String(obj(p)["text"] ?? "") : JSON.stringify(p))).join("\n");
      if (r["isError"] !== true) return { ok: true, value: { text } };
      const missing = /(unknown tool|tool .* not found)/i.test(text);
      return { ok: false, reason: missing ? `The tool server has no tool named ${tool}.` : `The tool ${tool} failed: ${line(text) || "it gave no reason"}`, retryable: false, settled: true as const } as CallResult & { ok: false };
    }),
  };
}

/** What any client behind this contract has to do, against one server with one tool that is safe to call. Written, run by the test round. */
export async function conformance(x: { client: ToolServerClient; address: string; key: string | null; tool: string; args: unknown }): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const check = async (id: number, name: string, f: () => Promise<boolean>): Promise<void> => {
    try { const ok = await f(); out.push({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : "the answer was not the one the contract asks for" }); }
    catch (e) { out.push({ id, name, result: "fail", why: e instanceof Error ? e.message : String(e) }); }
  };
  await check(1, "the tools are listed by name", async () => { const r = await x.client.listTools(x.address, x.key); return r.ok && r.value.some((t) => t.name === x.tool); });
  await check(2, "a call answers with text", async () => { const r = await x.client.call(x.address, x.key, x.tool, x.args); return r.ok && typeof r.value.text === "string"; });
  await check(3, "a tool that does not exist is a failure, not a throw", async () => !(await x.client.call(x.address, x.key, "no-such-tool", {})).ok);
  await check(4, "a server that is not there is a failure that may be tried again", async () => { const r = await x.client.listTools("http://127.0.0.1:1/", null); return !r.ok && r.retryable; });
  await check(5, "a tool with no rule is refused", async () => decide({}, x.tool) === "refuse" && decide({ [x.tool]: "allow" }, x.tool) === "allow" && decide({}, "constructor") === "refuse");
  return out;
}
