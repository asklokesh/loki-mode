// The door to a company's own tool servers: the contract, the default client, the rule and the conformance check. New file:
// providers/mcp_config.ts owns Loki's own server bundle for a session; nothing owns a customer's tool server. The key is passed in at call time
// by the caller (the Hub) and is never stored, logged or returned here: not even in a reason a server echoes it into. What a server answers is data.
// Signing in to a server that asks for it is tool_sign_in.ts.
//
// The protocol is MCP over streamable HTTP, spoken by the library (@modelcontextprotocol/sdk 1.29.0, client/index.js and client/streamableHttp.js):
//   https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
//   https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
//   https://modelcontextprotocol.io/specification/2025-11-25/server/tools
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { AdapterResult } from "./adapter.ts";
import type { CheckResult } from "../runner/box/conformance.ts";
import { authHeader, beginSignIn, finishSignIn, refreshToken, type TokenDoc } from "./tool_sign_in.ts";
import type { startToolStandIn, ToolStandIn } from "./tool_stand_in.ts";

/** readOnly: only what the server itself says (annotations.readOnlyHint true); a server that says nothing is not read only. */
export interface ServerTool { name: string; description: string; inputSchema?: Record<string, unknown>; readOnly: boolean }
/** What a person reads about a tool and what it takes, as one value: it changes when either does. */
export const toolMark = (t: Pick<ServerTool, "description" | "inputSchema">): string => createHash("sha256").update(JSON.stringify([t.description, t.inputSchema])).digest("hex");
export type ToolFailureState = "not_signed_in" | "not_approved" | "not_reachable" | null;
export type ToolResult<T> = Extract<AdapterResult<T>, { ok: true }> | (Extract<AdapterResult<T>, { ok: false }> & { state: ToolFailureState });
/** headers go on every request; an authorization header among them is sent instead of "Bearer key". */
export interface ToolServerClient {
  listTools(address: string, key: string | null, headers?: Record<string, string>): Promise<ToolResult<ServerTool[]>>;
  /** operationId: the same for every send of one call, so a server that reads it can drop a repeat. A failure marked unsure may or may not have happened. */
  call(address: string, key: string | null, tool: string, args: unknown, headers?: Record<string, string>, operationId?: string): Promise<ToolResult<{ text: string }>>;
}
export type ToolRule = "allow" | "refuse";
/** A tool with no rule is refused. */
export const decide = (rules: Record<string, ToolRule>, tool: string): ToolRule => (Object.hasOwn(rules, tool) ? rules[tool]! : "refuse");

const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const line = (v: string): string => v.replace(/\s+/g, " ").trim().slice(0, 300);
// The library gives up on a request after its own default; Loki sets no limit of its own, so the longest a timer takes is passed.
const NO_LIMIT = { timeout: 2 ** 31 - 1 };
const DESCRIPTION = 1000;
// A longer description is cut, and ends in the hash of the whole text, so toolMark still changes when the part that was cut does.
const described = (v: string): string => {
  if (v.length <= DESCRIPTION) return v;
  const end = ` [cut; sha256 ${createHash("sha256").update(v).digest("hex")}]`;
  return v.slice(0, DESCRIPTION - end.length) + end;
};

/** One plain sentence for what went wrong. status: the HTTP status, when there was one. */
// clean runs before line cuts the text, or the start of an echoed secret would stay.
function sentence(e: unknown, tool: string | null, clean: (v: string) => string): { reason: string; status: number | null; answered: boolean } {
  const message = line(clean(e instanceof Error ? e.message : String(e)));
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
  const use = async <T>(address: string, key: string | null, given: Record<string, string> | undefined, tool: string | null, f: (c: Client, clean: (v: string) => string) => Promise<ToolResult<T>>): Promise<ToolResult<T>> => {
    // a server may put what it was sent into its error: the key and every given header value long enough to be one are hidden
    const secrets = [key ?? ""];
    for (const [name, value] of Object.entries(given ?? {})) {
      if (name.toLowerCase() === "authorization") secrets.push(value, value.slice(value.indexOf(" ") + 1));
      else if (value.length >= 8) secrets.push(value);
    }
    const clean = (v: string): string => secrets.filter(Boolean).reduce((t, x) => t.split(x).join("[hidden]"), v);
    let silent = false; // the last request got no answer at all
    const client = new Client({ name: "loki-hub", version: "1" });
    let transport: StreamableHTTPClientTransport | null = null;
    let sent = false;
    try {
      const headers = new Headers(key ? { authorization: `Bearer ${key}` } : {});
      for (const [name, value] of Object.entries(given ?? {})) headers.set(name, value);
      transport = new StreamableHTTPClientTransport(new URL(address), {
        requestInit: { headers: Object.fromEntries(headers) },
        fetch: async (url, init) => {
          try {
            const r = await fetch(url, { ...init, redirect: "manual" });
            if (init?.method === "POST") silent = false;
            return r;
          } catch (e) {
            if (init?.method === "POST") silent = true;
            throw e;
          }
        },
      });
      await client.connect(transport, NO_LIMIT);
      o.seen?.(client.getServerVersion()?.name ?? "");
      sent = true;
      return await f(client, clean);
    } catch (e) {
      const s = sentence(e, tool, clean);
      const state: ToolFailureState = s.status === 401 ? "not_signed_in" : s.status === 403 ? "not_approved" : silent ? "not_reachable" : null;
      // a gateway that answers 5xx or 408 may have passed the call on
      const unsure = sent && (!s.answered || (e instanceof StreamableHTTPError && s.status !== null && (s.status >= 500 || s.status === 408)));
      return { ok: false, reason: s.reason, state, retryable: s.status === null || s.status === 429 || s.status >= 500, ...(unsure ? { unsure: true as const } : {}) };
    } finally {
      await transport?.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  };
  return {
    listTools: (address, key, headers) => use(address, key, headers, null, async (client) => {
      const tools: ServerTool[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const r = await client.listTools(cursor ? { cursor } : {}, NO_LIMIT);
        for (const t of r.tools) if (t.name) tools.push({ name: t.name.slice(0, 200), description: described(t.description ?? ""), inputSchema: t.inputSchema, readOnly: t.annotations?.readOnlyHint === true });
        cursor = r.nextCursor;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor);
      return { ok: true, value: tools };
    }),
    call: (address, key, tool, args, headers, operationId) => use(address, key, headers, tool, async (client, clean) => {
      const r = obj(await client.callTool({ name: tool, arguments: obj(args), ...(operationId ? { _meta: { "loki/operationId": operationId } } : {}) }, undefined, NO_LIMIT));
      const parts = Array.isArray(r["content"]) ? (r["content"] as unknown[]) : [];
      const text = parts.map((p) => (obj(p)["type"] === "text" ? String(obj(p)["text"] ?? "") : JSON.stringify(p))).join("\n");
      if (r["isError"] !== true) return { ok: true, value: { text } };
      const missing = /(unknown tool|tool .* not found)/i.test(text);
      return { ok: false, reason: missing ? `The tool server has no tool named ${tool}.` : `The tool ${tool} failed: ${line(clean(text)) || "it gave no reason"}`, retryable: false, state: null };
    }),
  };
}

/** What any client behind this contract has to do, against one server with one tool that is safe to call. standIn: startToolStandIn, passed in
 *  so the default client carries no server; 6 to 9 each start one of their own. Written, run by the test round. */
export async function conformance(x: { client: ToolServerClient; address: string; key: string | null; tool: string; args: unknown; standIn: typeof startToolStandIn }): Promise<CheckResult[]> {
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
  const against = async (o: Parameters<typeof startToolStandIn>[0], f: (s: ToolStandIn) => Promise<boolean>): Promise<boolean> => {
    const s = x.standIn(o);
    try { return await f(s); } finally { s.stop(); }
  };
  /** Signs in to a stand-in as a person would: opens the address it was given and takes the code from where that sends back to. */
  const signedIn = async (s: ToolStandIn): Promise<TokenDoc> => {
    const redirect = "http://127.0.0.1:1/callback";
    const begun = await beginSignIn({ address: s.address, client: ["register"], redirect, document: null });
    if ("no" in begun) throw new Error(begun.no);
    const back = new URL((await fetch(begun.open, { redirect: "manual" })).headers.get("location") ?? "");
    if (back.searchParams.get("state") !== begun.state) throw new Error("the state did not come back");
    const done = await finishSignIn(begun.keep, back.searchParams.get("code") ?? "", back.searchParams.get("state") ?? "");
    if ("no" in done) throw new Error(done.no);
    return done.doc;
  };
  await check(6, "a person signs in, and the token opens the server", () => against({ oauth: true }, async (s) => {
    const before = await x.client.listTools(s.address, null);
    const doc = await signedIn(s);
    const after = await x.client.listTools(s.address, null, { authorization: authHeader(doc, s.address) ?? "" });
    return !before.ok && before.state === "not_signed_in" && after.ok;
  }));
  await check(7, "a refused refresh answers no", () => against({ oauth: true }, async (s) => {
    const doc = await signedIn(s);
    return "doc" in (await refreshToken(doc, s.address)) && "no" in (await refreshToken(doc, s.address));
  }));
  await check(8, "a 403 is not_approved", () => against({ forbid: true }, async (s) => { const r = await x.client.listTools(s.address, null); return !r.ok && r.state === "not_approved"; }));
  await check(9, "a changed description changes the tool's mark", () => against({}, async (s) => {
    const mark = async (): Promise<string> => { const r = await x.client.listTools(s.address, null); const t = r.ok ? r.value.find((y) => y.name === "echo") : undefined; if (!t) throw new Error("echo was not listed"); return toolMark(t); };
    const was = await mark();
    s.describe("echo", "Answers with something else");
    return was !== (await mark());
  }));
  return out;
}
