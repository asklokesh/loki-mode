// A local tool server that stands in for a company's own: the same protocol (MCP over streamable HTTP, served by the library's server parts,
// server/index.js and server/webStandardStreamableHttp.js of @modelcontextprotocol/sdk 1.29.0) with a key, a list in pages, an error tool, a slow
// tool and an unknown-tool error; with oauth it is also the sign-in server of tool_sign_in.ts (metadata, /register, /authorize, /token with a
// single-use refresh token), and it can refuse a signed-in person (forbid) or be asked for reading tools only (readOnlyHeader). New file: the stand-in of the contract in tool_door.ts, kept apart so the default client does not carry a
// server. Stand-in, not run.
import { createHash, randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

export const STAND_IN_NAME = "loki-tool-stand-in";
export interface ToolStandIn { address: string; calls: { tool: string; args: unknown }[]; describe: (tool: string, text: string) => void; stop: () => void }

const TOOLS = [
  { name: "echo", description: "Answers with the text it was given", inputSchema: { type: "object" as const, properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "add_note", description: "Keeps a note and says so", inputSchema: { type: "object" as const, properties: { note: { type: "string" } } } },
  { name: "fail", description: "Always answers with an error", inputSchema: { type: "object" as const } },
  { name: "slow", description: "Answers after a wait", inputSchema: { type: "object" as const } },
];
const PAGE = 2;

const random = (): string => randomBytes(24).toString("base64url");

/** The sign-in half: what a company's authorization server answers. Codes and refresh tokens work once. null: not a sign-in address. */
function signInServer(): { answer: (req: Request) => Promise<Response | null>; live: Set<string> } {
  const codes = new Map<string, { client: string; redirect: string; challenge: string }>(), refresh = new Map<string, string>(), live = new Set<string>();
  const clients = new Map<string, string[]>();
  const bad = (error: string): Response => Response.json({ error }, { status: 400 });
  const tokens = (client: string): Response => {
    const access = random(), again = random();
    live.add(access);
    refresh.set(again, client);
    return Response.json({ access_token: access, refresh_token: again, token_type: "Bearer", expires_in: 3600 });
  };
  const answer = async (req: Request): Promise<Response | null> => {
    const url = new URL(req.url), base = url.origin;
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return Response.json({ resource: `${base}/`, authorization_servers: [base] });
    if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({
      issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
    });
    if (url.pathname.startsWith("/.well-known/")) return new Response("none", { status: 404 });
    if (url.pathname === "/register" && req.method === "POST") {
      const asked = (await req.json()) as { redirect_uris?: string[] }, id = random();
      clients.set(id, asked.redirect_uris ?? []);
      return Response.json({ ...asked, client_id: id }, { status: 201 });
    }
    if (url.pathname === "/authorize") {
      const q = url.searchParams, client = q.get("client_id") ?? "", redirect = q.get("redirect_uri") ?? "", challenge = q.get("code_challenge") ?? "";
      if (!clients.get(client)?.includes(redirect) || !challenge || q.get("code_challenge_method") !== "S256") return bad("invalid_request");
      const code = random(), back = new URL(redirect);
      codes.set(code, { client, redirect, challenge });
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state") ?? "");
      return new Response(null, { status: 302, headers: { location: back.href } });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const q = new URLSearchParams(await req.text()), client = q.get("client_id") ?? "";
      if (q.get("grant_type") === "refresh_token") {
        const old = q.get("refresh_token") ?? "";
        if (refresh.get(old) !== client) return bad("invalid_grant");
        refresh.delete(old);
        return tokens(client);
      }
      const code = q.get("code") ?? "", c = codes.get(code);
      codes.delete(code);
      if (!c || c.client !== client || c.redirect !== q.get("redirect_uri") || createHash("sha256").update(q.get("code_verifier") ?? "").digest("base64url") !== c.challenge) return bad("invalid_grant");
      return tokens(client);
    }
    return null;
  };
  return { answer, live };
}

/** key: when set, a request without it is a 401. slowMs: how long `slow` waits. oauth: a request without a token it gave out is a 401. forbid:
 *  every request to the tools is a 403. readOnlyHeader: the name of a header that, when a request carries it, leaves add_note out. */
export function startToolStandIn(o: { key?: string; slowMs?: number; port?: number; oauth?: boolean; forbid?: boolean; readOnlyHeader?: string } = {}): ToolStandIn {
  const calls: ToolStandIn["calls"] = [];
  const said = new Map<string, string>();
  const auth = o.oauth ? signInServer() : null;
  const mcp = (readOnly: boolean): Server => {
    const tools = TOOLS.filter((t) => !(readOnly && t.name === "add_note")).map((t) => ({ ...t, description: said.get(t.name) ?? t.description }));
    const s = new Server({ name: STAND_IN_NAME, version: "1" }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, (req) => {
      const from = Number(req.params?.cursor ?? 0);
      return { tools: tools.slice(from, from + PAGE), ...(from + PAGE < tools.length ? { nextCursor: String(from + PAGE) } : {}) };
    });
    s.setRequestHandler(CallToolRequestSchema, async (req) => {
      const tool = req.params.name, args = req.params.arguments ?? {};
      if (!tools.some((t) => t.name === tool)) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${tool}`);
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
      const signIn = await auth?.answer(req);
      if (signIn) return signIn;
      if (auth && !auth.live.has((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""))) return new Response("sign in", { status: 401 });
      if (o.forbid) return new Response("not approved", { status: 403 });
      if (o.key && req.headers.get("authorization") !== `Bearer ${o.key}`) return new Response("no key", { status: 401 });
      if (req.method !== "POST") return new Response("POST only", { status: 405 });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp(!!o.readOnlyHeader && req.headers.has(o.readOnlyHeader)).connect(transport);
      return transport.handleRequest(req);
    },
  });
  return { address: `http://127.0.0.1:${server.port}/`, calls, describe: (tool, text) => void said.set(tool, text), stop: () => server.stop(true) };
}
