// The Loki MCP server: the 43 tools, 3 resources and 2 prompts of the retired Python server, over stdio (the default) or loopback HTTP.
// Built on the official MCP SDK's low-level Server so each tool keeps its own JSON schema and the one result contract (contract.ts) wraps every call.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getVersion } from "../version.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { type Args, ToolArgError, capResult, classifyException, errorPayload, inputSchemaOf, legacyErrorPayload, markUntrusted, maxResultBytes, parseArgs, type ResourceDef, type ToolDef } from "./contract.ts";
import { allTools } from "./registry.ts";
import { setMemoryReadOnly } from "./memory_store.ts";
import { PROJECT_RESOURCES } from "./tools_project.ts";
import { setCodeReadOnly } from "./tools_code.ts";
import { setTelemetryOff, toolFinished, toolStarted } from "./telemetry.ts";

const INSTRUCTIONS = "Loki Mode autonomous agent orchestration";

export interface ServerOptions {
  readOnly?: boolean;
  tools?: readonly ToolDef[];
  resources?: readonly ResourceDef[];
  /** serverInfo name and instructions; the language-server proxy is a second server with its own. */
  name?: string;
  instructions?: string;
  /** Offer the prompts (default true). */
  prompts?: boolean;
  /** Apply the result contract (default true). The language-server proxy answers with the plain JSON of its tool, as it always did. */
  contract?: boolean;
}

const OUTPUT_SCHEMA = { type: "object", properties: { result: { type: "string" } }, required: ["result"] };
const PROMPTS: Record<string, {
  description: string;
  args: {
    name: string;
    description: string;
    required: boolean;
  }[];
  text: (a: Record<string, string>) => string;
}> = {
  loki_start: {
    description: "Initialize a Loki Mode session with optional PRD", args: [{ name: "prd_path", description: "Path to a PRD file", required: false }],
    text: (a) => `You are now operating in Loki Mode - autonomous agent orchestration.\n\nRARV Cycle: Reason -> Act -> Reflect -> Verify\n\nCurrent PRD: ${a["prd_path"] || "None specified"}\n\nSteps:\n1. Analyze the PRD and extract requirements\n2. Break down into actionable tasks\n3. Execute tasks following RARV cycle\n4. Verify completion against acceptance criteria\n\nUse loki_* tools to manage tasks and memory.\nBegin by analyzing the requirements.`,
  },
  loki_phase_report: {
    description: "Generate a status report for the current phase", args: [],
    text: () => "Generate a comprehensive status report including:\n\n1. Current SDLC Phase\n2. Tasks Completed / In Progress / Pending\n3. Quality Gate Status\n4. Key Decisions Made\n5. Blockers or Risks\n6. Next Steps\n\nUse loki_state_get and loki_task_queue_list to gather data.",
  },
};

/** One call under the result contract: {isError, text}. */
export async function callTool(def: ToolDef, rawArgs: unknown, contract = true): Promise<{
  isError: boolean;
  text: string;
}> {
  let args: Args;
  try {
    args = parseArgs(def.params, rawArgs);
  }
  catch (e) {
    return { isError: true, text: classifyException(e instanceof ToolArgError ? e : new ToolArgError(String(e))) };
  }
  if (!contract) {
    try {
      return { isError: false, text: JSON.stringify(await def.run(args)) };
    }
    catch (e) {
      return { isError: true, text: classifyException(e) };
    }
  }
  const logged: Record<string, unknown> = {};
  for (const k of def.log ?? [])
    logged[k] = args[k];
  const t0 = Date.now();
  toolStarted(def.name, logged);
  let raw: unknown;
  try {
    raw = await def.run(args);
  }
  catch (e) {
    const text = classifyException(e);
    toolFinished(def.name, Date.now() - t0, "error", logged, e instanceof Error ? e.message : String(e));
    return { isError: true, text };
  }
  const legacy = legacyErrorPayload(typeof raw === "string" ? safeParse(raw) : raw);
  if (legacy !== null) {
    toolFinished(def.name, Date.now() - t0, "error", logged, JSON.parse(legacy).error);
    return { isError: true, text: legacy };
  }
  let text = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
  if (def.untrusted?.length)
    text = markUntrusted(text, def.untrusted);
  toolFinished(def.name, Date.now() - t0, "success", logged);
  return { isError: false, text: capResult(text, maxResultBytes()) };
}

/** Calls that are still running, so a server whose client closed stdin finishes them (a seal copies its receipt back at the end) before it exits. */
const inFlight = new Set<Promise<unknown>>();

function tracked<T>(p: Promise<T>): Promise<T> {
  inFlight.add(p);
  const drop = (): void => { inFlight.delete(p); };
  p.then(drop, drop);
  return p;
}

const safeParse = (s: string): unknown => { try {
  return JSON.parse(s);
}
catch {
  return null;
} };

/** A resource under the contract: stored text goes under untrusted_content (a non-object body is first wrapped as {"content": text}), then the byte cap. */
export async function readResource(def: ResourceDef): Promise<string> {
  let text = await def.read();
  const parsed = safeParse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    text = JSON.stringify({ content: text });
  return capResult(markUntrusted(text, def.untrusted), maxResultBytes());
}

/** The server object with every handler attached. read-only keeps only the tools marked readOnly and stops every write the server makes of its own. */
export async function buildServer(opts: ServerOptions = {}): Promise<import("@modelcontextprotocol/sdk/server/index.js").Server> {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const types = await import("@modelcontextprotocol/sdk/types.js");
  const ro = opts.readOnly === true || agentSeated(process.env); // a server started with an agent's seat offers read-only tools only
  if (ro) {
    setMemoryReadOnly(true);
    setTelemetryOff(true);
    setCodeReadOnly(true);
  }
  const tools = (opts.tools ?? allTools()).filter((t) => !ro || t.readOnly === true);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const resources = opts.resources ?? PROJECT_RESOURCES;
  const prompts = opts.prompts !== false;
  const contract = opts.contract !== false;
  const server = new Server({ name: opts.name ?? "loki-mode", version: getVersion() }, { capabilities: { tools: {}, ...(resources.length ? { resources: {} } : {}), ...(prompts ? { prompts: {} } : {}) }, instructions: opts.instructions ?? INSTRUCTIONS });
  server.setRequestHandler(types.ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchemaOf(t.params) as {
        type: "object";
      }, outputSchema: OUTPUT_SCHEMA as {
        type: "object";
      } })),
  }));
  server.setRequestHandler(types.CallToolRequestSchema, async (req) => {
    const def = byName.get(req.params.name);
    if (!def) {
      const text = errorPayload("invalid_argument", `Unknown tool: ${req.params.name}`);
      return { isError: true, content: [{ type: "text" as const, text }], structuredContent: { result: text } };
    }
    const { isError, text } = await tracked(callTool(def, req.params.arguments, contract));
    return { isError, content: [{ type: "text" as const, text }], structuredContent: { result: text } };
  });
  if (resources.length) {
    server.setRequestHandler(types.ListResourcesRequestSchema, async () => ({ resources: resources.map((r) => ({ uri: r.uri, name: r.name, description: r.description, mimeType: "text/plain" })) }));
    server.setRequestHandler(types.ReadResourceRequestSchema, async (req) => {
      const def = resources.find((r) => r.uri === req.params.uri);
      if (!def)
        throw new types.McpError(types.ErrorCode.InvalidParams, `Unknown resource: ${req.params.uri}`);
      return { contents: [{ uri: def.uri, mimeType: "text/plain", text: await readResource(def) }] };
    });
  }
  if (prompts) {
    server.setRequestHandler(types.ListPromptsRequestSchema, async () => ({ prompts: Object.entries(PROMPTS).map(([name, p]) => ({ name, description: p.description, arguments: p.args })) }));
    server.setRequestHandler(types.GetPromptRequestSchema, async (req) => {
      const p = PROMPTS[req.params.name];
      if (!p)
        throw new types.McpError(types.ErrorCode.InvalidParams, `Unknown prompt: ${req.params.name}`);
      return { description: p.description, messages: [{ role: "user" as const, content: { type: "text" as const, text: p.text((req.params.arguments ?? {}) as Record<string, string>) } }] };
    });
  }
  return server;
}

/** Serve over stdio until the client closes it. stdout carries only the protocol; anything else goes to stderr. */
export async function serveStdio(opts: ServerOptions = {}): Promise<number> {
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const server = await buildServer(opts);
  const done = new Promise<void>((resolve) => {
    server.onclose = resolve;
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  await server.connect(new StdioServerTransport());
  await done;
  while (inFlight.size)
    await Promise.allSettled([...inFlight]);
  await new Promise<void>((ok) => setTimeout(ok, 0)); // the last answer is written after its call settles
  await server.close().catch(() => { });
  return 0;
}

const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** True when a request names this server by a loopback name, and comes from no web page or from a page served by this machine. A page on another site can
 *  point its own name at 127.0.0.1 and then post to this port; its Host and Origin still carry that name. */
export function loopbackRequest(headers: IncomingMessage["headers"]): boolean {
  const named = (url: string): boolean => {
    try {
      return LOOPBACK_NAMES.has(new URL(url).hostname);
    }
    catch {
      return false;
    }
  };
  if (!named(`http://${headers.host ?? ""}`))
    return false;
  return headers.origin === undefined || named(headers.origin);
}

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();

/** Serve over Streamable HTTP on loopback only, and only for requests that name this machine (loopbackRequest). With LOKI_MCP_AUTH_TOKEN set, every request must carry `Authorization: Bearer <token>` or it is refused 401;
 *  unset, the server is loopback-only and unauthenticated. */
export async function serveHttp(port: number, opts: ServerOptions = {}, env: NodeJS.ProcessEnv = process.env): Promise<{
  close: () => Promise<void>;
  port: number;
}> {
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const token = env["LOKI_MCP_AUTH_TOKEN"] ?? "";
  const expected = digest(`Bearer ${token}`);
  const http = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!loopbackRequest(req.headers)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden: the Host or Origin of this request is not this machine" }));
        return;
      }
      if (token && !timingSafeEqual(digest(String(req.headers["authorization"] ?? "")), expected)) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if ((req.url ?? "").split("?")[0] !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req)
        chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      // Stateless: a server and transport per request, so one client's session never leaks into another's.
      const server = await buildServer(opts);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    }
    catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (e as Error).message }));
      }
    }
  });
  await new Promise<void>((ok, bad) => {
    http.once("error", bad);
    http.listen(port, "127.0.0.1", () => ok());
  });
  const addr = http.address();
  return { port: typeof addr === "object" && addr ? addr.port : port, close: () => new Promise<void>((ok) => {
      http.close(() => ok());
      http.closeAllConnections();
    }) };
}
