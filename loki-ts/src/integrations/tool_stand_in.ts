// A local tool server that stands in for a company's own: MCP over HTTP with a key, an error tool, a slow tool and an unknown-tool error.
// New file: the stand-in of the contract in tool_door.ts, kept apart so the default client does not carry a server. Stand-in, not run.
export const STAND_IN_NAME = "loki-tool-stand-in";
export interface ToolStandIn { address: string; calls: { tool: string; args: unknown }[]; stop: () => void }

const TOOLS = [
  { name: "echo", description: "Answers with the text it was given", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "add_note", description: "Keeps a note and says so", inputSchema: { type: "object", properties: { note: { type: "string" } } } },
  { name: "fail", description: "Always answers with an error", inputSchema: { type: "object" } },
  { name: "slow", description: "Answers after a wait", inputSchema: { type: "object" } },
];

/** key: when set, a request without it is a 401. slowMs: how long `slow` waits. */
export function startToolStandIn(o: { key?: string; slowMs?: number; port?: number } = {}): ToolStandIn {
  const calls: ToolStandIn["calls"] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: o.port ?? 0,
    async fetch(req) {
      if (o.key && req.headers.get("authorization") !== `Bearer ${o.key}`) return new Response("no key", { status: 401 });
      if (req.method !== "POST") return new Response("POST only", { status: 405 });
      const m = (await req.json().catch(() => null)) as { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } } | null;
      if (!m) return new Response("not JSON", { status: 400 });
      if (m.id === undefined) return new Response(null, { status: 202 });
      const answer = (result: unknown): Response => Response.json({ jsonrpc: "2.0", id: m.id, result });
      const no = (message: string): Response => Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message } });
      if (m.method === "initialize") return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: STAND_IN_NAME, version: "1" } });
      if (m.method === "tools/list") return answer({ tools: TOOLS });
      if (m.method !== "tools/call") return no("unknown method");
      const tool = m.params?.name ?? "", args = m.params?.arguments ?? {};
      if (!TOOLS.some((t) => t.name === tool)) return no(`unknown tool ${tool}`);
      calls.push({ tool, args });
      const text = (t: string, isError = false): Response => answer({ content: [{ type: "text", text: t }], isError });
      if (tool === "fail") return text("the stand-in was asked to fail", true);
      if (tool === "slow") await new Promise((r) => setTimeout(r, o.slowMs ?? 5_000));
      return text(tool === "echo" ? String(args["text"] ?? "") : tool === "add_note" ? "noted" : "done");
    },
  });
  return { address: `http://127.0.0.1:${server.port}/`, calls, stop: () => server.stop(true) };
}
