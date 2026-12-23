// A local tool server that stands in for a company's own: the same protocol (MCP over streamable HTTP, served by the library's server parts,
// server/index.js and server/webStandardStreamableHttp.js of @modelcontextprotocol/sdk 1.29.0) with a key, a list in pages, an error tool, a slow
// tool and an unknown-tool error. New file: the stand-in of the contract in tool_door.ts, kept apart so the default client does not carry a
// server. Stand-in, not run.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

export const STAND_IN_NAME = "loki-tool-stand-in";
export interface ToolStandIn { address: string; calls: { tool: string; args: unknown }[]; stop: () => void }

const TOOLS = [
  { name: "echo", description: "Answers with the text it was given", inputSchema: { type: "object" as const, properties: { text: { type: "string" } } } },
  { name: "add_note", description: "Keeps a note and says so", inputSchema: { type: "object" as const, properties: { note: { type: "string" } } } },
  { name: "fail", description: "Always answers with an error", inputSchema: { type: "object" as const } },
  { name: "slow", description: "Answers after a wait", inputSchema: { type: "object" as const } },
];
const PAGE = 2;

/** key: when set, a request without it is a 401. slowMs: how long `slow` waits. */
export function startToolStandIn(o: { key?: string; slowMs?: number; port?: number } = {}): ToolStandIn {
  const calls: ToolStandIn["calls"] = [];
  const mcp = (): Server => {
    const s = new Server({ name: STAND_IN_NAME, version: "1" }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, (req) => {
      const from = Number(req.params?.cursor ?? 0);
      return { tools: TOOLS.slice(from, from + PAGE), ...(from + PAGE < TOOLS.length ? { nextCursor: String(from + PAGE) } : {}) };
    });
    s.setRequestHandler(CallToolRequestSchema, async (req) => {
      const tool = req.params.name, args = req.params.arguments ?? {};
      if (!TOOLS.some((t) => t.name === tool)) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${tool}`);
      calls.push({ tool, args });
      const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });
      if (tool === "fail") return text("the stand-in was asked to fail", true);
      if (tool === "slow") await new Promise((r) => setTimeout(r, o.slowMs ?? 5_000));
      return text(tool === "echo" ? String(args["text"] ?? "") : tool === "add_note" ? "noted" : "done");
    });
    return s;
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: o.port ?? 0,
    idleTimeout: 0,
    async fetch(req) {
      if (o.key && req.headers.get("authorization") !== `Bearer ${o.key}`) return new Response("no key", { status: 401 });
      if (req.method !== "POST") return new Response("POST only", { status: 405 });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp().connect(transport);
      return transport.handleRequest(req);
    },
  });
  return { address: `http://127.0.0.1:${server.port}/`, calls, stop: () => server.stop(true) };
}
