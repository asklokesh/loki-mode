// The door a run's sessions reach a company's allowed tools through: a loopback MCP server the queue worker starts for one run. New file: a per
// run server that holds a run token; mcp/server.ts and mcp/registry.ts own Loki's own published tools and this registers nothing there. The token
// lives in this process only: a session gets the address (random path) and never the token or a server's key. It lists what
// GET /v1/tools/allowed answers (with ?fresh=1 once per run, so the Hub lists each server again in the background) and forwards each call to POST /v1/tools/:id/call, where the rule decides and the call is recorded. `<address>/linked` reads
// one linked item for the brief the same way (POST /v1/tools/read).
//   https://modelcontextprotocol.io/specification/2025-11-25/basic/transports (streamable HTTP, Origin check)
//   https://modelcontextprotocol.io/specification/2025-11-25/server/tools
import { randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

export const TOOL_DOOR_ENV = "LOKI_TOOL_DOOR_URL";
interface Allowed { server_id: string; server: string; name: string; description: string; input_schema?: Record<string, unknown> }

async function allowedTools(hubUrl: string, runToken: string, fresh = false): Promise<Allowed[]> {
  const res = await fetch(`${hubUrl}/v1/tools/allowed${fresh ? "?fresh=1" : ""}`, { headers: { authorization: `Bearer ${runToken}` }, redirect: "manual" });
  if (!res.ok) {
    const why = ((await res.json().catch(() => ({}))) as { error?: unknown }).error;
    throw new Error(`the Hub answered ${res.status}${typeof why === "string" ? `: ${why}` : ""}`);
  }
  return ((await res.json()) as { tools?: Allowed[] }).tools ?? [];
}

/** The name a session sees for each tool: server and tool, in the letters a model's tool name may have, and never two alike. */
function named(tools: readonly Allowed[]): Map<string, Allowed> {
  const out = new Map<string, Allowed>();
  for (const t of tools) {
    const base = `${t.server}__${t.name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
    let name = base;
    for (let n = 2; out.has(name); n++) name = `${base}_${n}`;
    out.set(name, t);
  }
  return out;
}

export async function startToolDoor(o: { hubUrl: string; runToken: string; itemId: string }): Promise<{ url: string; stop(): Promise<void> }> {
  const path = `/${randomBytes(24).toString("hex")}`;
  const mcp = (): Server => {
    const s = new Server({ name: "company-tools", version: "1" }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...named(await allowedTools(o.hubUrl, o.runToken))].map(([name, t]) => ({ name, description: t.description, inputSchema: { ...t.input_schema, type: "object" as const } })),
    }));
    s.setRequestHandler(CallToolRequestSchema, async (req) => {
      const t = named(await allowedTools(o.hubUrl, o.runToken)).get(req.params.name);
      if (!t) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${req.params.name}. It is not among the tools this run is allowed now; the company's rules may have changed.`);
      // timeout false: a tool answers when it answers
      const res = await fetch(`${o.hubUrl}/v1/tools/${encodeURIComponent(t.server_id)}/call`, { method: "POST", headers: { authorization: `Bearer ${o.runToken}`, "content-type": "application/json" }, body: JSON.stringify({ tool: t.name, args: req.params.arguments ?? {} }), redirect: "manual", timeout: false } as RequestInit);
      const b = (await res.json().catch(() => ({}))) as { outcome?: string; text?: string; say?: string; error?: string };
      const ok = res.ok && b.outcome === "allowed";
      return { content: [{ type: "text" as const, text: ok ? (b.text ?? "") : (b.say ?? b.error ?? `The Hub answered ${res.status}.`) }], isError: !ok };
    });
    return s;
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const asked = new URL(req.url).pathname, linked = asked === `${path}/linked`;
      if (asked !== path && !linked) return new Response("not found", { status: 404 });
      if (req.headers.get("origin")) return new Response("not from a browser", { status: 403 });
      if (req.method !== "POST") return new Response("POST only", { status: 405 });
      // the brief's linked item (brief/sources.ts): read here with the run's token, so the worker is handed the text and never a token
      if (linked) return fetch(`${o.hubUrl}/v1/tools/read`, { method: "POST", headers: { authorization: `Bearer ${o.runToken}`, "content-type": "application/json" }, body: await req.text(), redirect: "manual" });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp().connect(transport);
      return transport.handleRequest(req);
    },
  });
  return { url: `http://127.0.0.1:${server.port}${path}`, stop: async () => { await server.stop(true); } };
}

/** The queue worker's one call: starts the door when the Hub lists this run's tools and puts only its address in the run's env. A run allowed no tool
 *  gets one too: it offers nothing, and a link the brief cannot read is named there instead of being skipped. A run with no run token, a switch that is
 *  off or a Hub that does not answer gets no door and runs as before. */
export async function toolDoorFor(runEnv: NodeJS.ProcessEnv, hubUrl: string, itemId: string): Promise<{ stop(): Promise<void> }> {
  delete runEnv[TOOL_DOOR_ENV]; // never inherited: only this run's own door
  const none = { stop: async (): Promise<void> => {} }, runToken = runEnv["LOKI_CONTROL_TOKEN"];
  if (!runToken) return none;
  try {
    await allowedTools(hubUrl, runToken, true); // throws when tools are off or the Hub does not answer
    const door = await startToolDoor({ hubUrl, runToken, itemId });
    runEnv[TOOL_DOOR_ENV] = door.url;
    return door;
  } catch {
    return none;
  }
}
