// The door to a company's own tool servers: the contract, the default client (MCP over HTTP), the rule and the conformance check. New file:
// providers/mcp_config.ts owns Loki's own server bundle for a session; nothing owns a customer's tool server. The key is passed in at call time
// by the caller (the Hub) and is never stored, logged or returned here. What a server answers is data.
import type { AdapterResult } from "./adapter.ts";
import type { CheckResult } from "../runner/box/conformance.ts";

export interface ToolServerClient {
  listTools(address: string, key: string | null): Promise<AdapterResult<{ name: string; description: string }[]>>;
  call(address: string, key: string | null, tool: string, args: unknown): Promise<AdapterResult<{ text: string }>>;
}
export type ToolRule = "allow" | "refuse";
/** A tool with no rule is refused. */
export const decide = (rules: Record<string, ToolRule>, tool: string): ToolRule => (Object.hasOwn(rules, tool) ? rules[tool]! : "refuse");

type Rpc = { id?: unknown; result?: unknown; error?: { message?: unknown } };
class HttpError extends Error { constructor(readonly status: number) { super(`the tool server answered HTTP ${status}`); } }
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The answer with this id from a JSON body or an event stream (read until it comes; the server may keep the stream open). */
async function answerOf(res: Response, id: number): Promise<Rpc> {
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return (await res.json()) as Rpc;
  const reader = res.body!.getReader(), dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    buf += dec.decode(value, { stream: !done }).replace(/\r/g, "");
    const events = buf.split("\n\n");
    buf = done ? "" : events.pop()!;
    for (const ev of events) {
      const data = ev.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
      let m: Rpc | null = null;
      try { m = JSON.parse(data) as Rpc; } catch { continue; }
      if (m && m.id === id) { void reader.cancel().catch(() => {}); return m; }
    }
    if (done) throw new Error("the tool server ended its stream without an answer");
  }
}

/** MCP over HTTP: initialize, then the one request. A redirect is not followed, so a key never goes to a second address. seen: the server's own name. */
export function mcpClient(o: { seen?: (serverName: string) => void } = {}): ToolServerClient {
  const ask = async (address: string, key: string | null, method: string, params: unknown): Promise<AdapterResult<Record<string, unknown>>> => {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...(key ? { authorization: `Bearer ${key}` } : {}) };
    const post = async (body: unknown): Promise<Response> => {
      const res = await fetch(address, { method: "POST", headers, body: JSON.stringify(body), redirect: "manual" });
      if (res.status >= 300) throw new HttpError(res.status);
      return res;
    };
    let sent = false;
    try {
      const first = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "loki-hub", version: "1" } } });
      const session = first.headers.get("mcp-session-id");
      if (session) headers["mcp-session-id"] = session;
      const hello = obj((await answerOf(first, 1)).result);
      const version = hello["protocolVersion"];
      if (typeof version === "string") headers["mcp-protocol-version"] = version;
      o.seen?.(String(obj(hello["serverInfo"])["name"] ?? ""));
      await (await post({ jsonrpc: "2.0", method: "notifications/initialized" })).body?.cancel();
      sent = true;
      const m = await answerOf(await post({ jsonrpc: "2.0", id: 2, method, params }), 2);
      if (m.error) return { ok: false, reason: String(m.error.message ?? "the tool server answered with an error"), retryable: false };
      return { ok: true, value: obj(m.result) };
    } catch (e) {
      const status = e instanceof HttpError ? e.status : null;
      return { ok: false, reason: e instanceof Error ? e.message : String(e), retryable: status === null || status === 429 || status >= 500, ...(sent && status === null ? { unsure: true as const } : {}) };
    }
  };
  return {
    async listTools(address, key) {
      const tools: { name: string; description: string }[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const r = await ask(address, key, "tools/list", cursor ? { cursor } : {});
        if (!r.ok) return r;
        for (const t of Array.isArray(r.value["tools"]) ? (r.value["tools"] as unknown[]) : []) {
          const name = obj(t)["name"];
          if (typeof name === "string" && name) tools.push({ name: name.slice(0, 200), description: String(obj(t)["description"] ?? "").slice(0, 1000) });
        }
        cursor = typeof r.value["nextCursor"] === "string" ? (r.value["nextCursor"] as string) : undefined;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor);
      return { ok: true, value: tools };
    },
    async call(address, key, tool, args) {
      const r = await ask(address, key, "tools/call", { name: tool, arguments: args ?? {} });
      if (!r.ok) return r;
      const parts = Array.isArray(r.value["content"]) ? (r.value["content"] as unknown[]) : [];
      const text = parts.map((p) => (obj(p)["type"] === "text" ? String(obj(p)["text"] ?? "") : JSON.stringify(p))).join("\n");
      return r.value["isError"] === true ? { ok: false, reason: text || "the tool answered with an error", retryable: false } : { ok: true, value: { text } };
    },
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
