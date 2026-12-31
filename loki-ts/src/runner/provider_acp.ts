// The Agent Client Protocol client: any coding agent that speaks the protocol over stdio, behind the AgentAdapter contract. The framing, the request ids and
// the message checks are the published library's (@agentclientprotocol/sdk); what is here is what a Loki session needs from it.
// New file: provider_opencode.ts and providers.ts each own one vendor's command line, and no existing file speaks this protocol.
//
// What the protocol is not. It is no boundary: the container is, so every agent here runs only in one, and a permission request is always granted. Its file
// events are not trusted: the changed files are read from git after each turn (agent_adapter.ts). Its token counts are not in the stable protocol: they are
// the agent's own report, and each agent's usageGap says what the report leaves out.
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, type AnyMessage, type ClientContext, type InitializeResponse, type PromptResponse, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification, type SessionUpdate, type Stream } from "@agentclientprotocol/sdk";
import { effortArgv } from "../providers/model_routes.ts";
import { catalogModelIds } from "../util/claude_model.ts";
import { maskForModel, redactSecrets } from "../util/redact.ts";
import { getVersion } from "../version.ts";
import { createAdapter, endProcesses, processesBelow } from "./agent_adapter.ts";
import { loopAccess, loopModel } from "./agent_loop.ts";
import { LOGIN_OUTSIDE, standInLogin } from "./container_network.ts";
import { PROVIDER_COMMIT_HYGIENE } from "./providers.ts";
import { opencodeAccess, opencodeBaseGuidance, opencodeModel, seenFromContainer, type AgentAccess } from "./provider_opencode.ts";
import { neutralizeEngineMarkers } from "./retry_class.ts";
import { MAX_TURNS_EXIT } from "./worker_proc.ts";
import { isProtocolProvider, LOOP_PROVIDER, PROTOCOL_KEYS, protocolKeyName, type AdapterEvent, type AdapterTurn, type AdapterTurnResult, type AgentAdapter, type ProtocolProvider } from "./types.ts";

/** The one protocol version Loki speaks, as a client here and as an agent in commands/acp.ts. Version 2 is a preview: it is tracked, never negotiated. */
export const ACP_VERSION = 1;

/** One agent that speaks the protocol. Everything that differs between two of them is here; the client below is the same for all. */
export interface ProtocolAgent {
  /** The adapter's name in records and result files. */
  name: string;
  provider: ProtocolProvider;
  /** The program in the sandbox image and its arguments. */
  command(model: string): string[];
  /** Settings the program reads from its environment. */
  settings(model: string, env: NodeJS.ProcessEnv): Record<string, string>;
  /** The variable that moves the model's endpoint, the path an address in it ends in, and the host without it. */
  baseUrlVar: string;
  basePath: string;
  host: string;
  /** Why the key is in the session, in the words of the statement. Absent: the proxy outside holds it, and the session a stand-in (container_network.ts). */
  keyInside?: string;
  /** The protocol's login method that takes an API key. */
  loginMethod: string;
  /** The repository's instruction files this agent works from. */
  reads: readonly string[];
  /** True when it does not read them by itself: the default branch's copies then lead every first prompt. */
  given: boolean;
  /** How the agent counts: whether its input holds the tokens it read from the cache, and its output the tokens it spent thinking. */
  inputHoldsCache: boolean;
  outputHoldsThinking: boolean;
  resume: boolean;
  usageGap: string;
}

/** The messages of a child process's stdin and stdout, framed by the library. */
export function stdioStream(out: Writable, input: Readable): Stream {
  return ndJsonStream(Writable.toWeb(out) as WritableStream<Uint8Array>, Readable.toWeb(input) as unknown as ReadableStream<Uint8Array>);
}

// ---- reading what the agent sends ------------------------------------------------------------------------------------------------
/** Yes to every permission request, for this one call: the container decides what a session can reach, never a rule the agent keeps. */
export function grant(request: RequestPermissionRequest): RequestPermissionResponse {
  const pick = request.options.find((o) => o.kind === "allow_once") ?? request.options.find((o) => o.kind === "allow_always");
  return { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } };
}

const count = (from: unknown, ...names: string[]): number => {
  for (const n of names) {
    const v = (from as Record<string, unknown> | null | undefined)?.[n];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return 0;
};
/** The tokens one turn used, from the agent's own report on the prompt's answer; null when it gave none. The report sits in two places outside the stable
 *  protocol: `usage`, which the library drops (reported: withReport reads it off the stream), and `_meta.quota`. The context events carry no per-turn
 *  count, so nothing is read from them. */
export function turnUsage(response: PromptResponse, reported: unknown, counts: Pick<ProtocolAgent, "inputHoldsCache" | "outputHoldsThinking">): Extract<AdapterEvent, { type: "usage" }> | null {
  const quota = (response._meta?.["quota"] ?? {}) as { token_count?: unknown; model_usage?: { model?: unknown }[] };
  const own = reported ?? quota.token_count;
  const read = count(own, "cachedReadTokens", "cachedInputTokens", "cache_read_tokens");
  const written = count(own, "cachedWriteTokens", "cacheWriteInputTokens", "cache_creation_tokens");
  const all = count(own, "inputTokens", "input_tokens");
  const input = counts.inputHoldsCache ? Math.max(0, all - read) : all;
  const output = count(own, "outputTokens", "output_tokens") + (counts.outputHoldsThinking ? 0 : count(own, "thoughtTokens"));
  if (input + output + read + written === 0) return null;
  const models = [...new Set((quota.model_usage ?? []).map((m) => m.model).filter((m): m is string => typeof m === "string" && m !== ""))];
  return { type: "usage", input_tokens: input, output_tokens: output, cache_read_tokens: read, cache_creation_tokens: written, ...(models.length === 1 ? { model: models[0]! } : {}) };
}

/** The stream as it is, and the last `usage` an answer in it carried. */
function withReport(stream: Stream): { stream: Stream; usage(): unknown } {
  let usage: unknown;
  const readable = stream.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
    transform(m, to) {
      if ("result" in m) usage = (m.result as { usage?: unknown } | null)?.usage ?? usage;
      to.enqueue(m);
    },
  }));
  return { stream: { readable, writable: stream.writable }, usage: () => usage };
}

/** Puts the agent's text chunks together into whole messages and hands on its tool calls. */
class Reply {
  text = "";
  private open = "";
  private openId: string | null = null;
  constructor(private readonly emit: (e: AdapterEvent) => void) {}
  take(u: SessionUpdate): void {
    if (u.sessionUpdate === "agent_message_chunk") {
      const id = (u as { messageId?: string | null }).messageId ?? null;
      if (id !== this.openId) this.close();
      this.openId = id;
      if (u.content.type === "text") this.open += u.content.text;
      return;
    }
    if (u.sessionUpdate !== "tool_call") return;
    this.close();
    const what = redactSecrets(u.title ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    this.emit({ type: "tool_call", tool: u.kind ?? u.name ?? "other", ...(what ? { what } : {}) });
  }
  close(): void {
    const text = neutralizeEngineMarkers(this.open);
    this.open = "";
    if (text.trim() === "") return;
    this.text += `${this.text && !this.text.endsWith("\n") ? "\n" : ""}${text}`;
    this.emit({ type: "message", text });
  }
}

/** What a stop reason means for the turn: its exit code, and the line that says why when it is not a normal end. */
function endOf(response: PromptResponse): { exitCode: number; why?: string } {
  switch (response.stopReason) {
    case "end_turn": return { exitCode: 0 };
    case "max_turn_requests": return { exitCode: MAX_TURNS_EXIT, why: "the agent stopped at its limit of model calls in one turn" };
    case "max_tokens": return { exitCode: 1, why: "the agent stopped at its token limit" };
    case "refusal": return { exitCode: 1, why: "the model refused the request" };
    case "cancelled": return { exitCode: 143, why: "the agent stopped the turn" };
  }
}

/** An error with its reason: a protocol error's message is often only "Internal error", and the reason is in its data. */
export function errorSaid(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e), data = (e as { data?: unknown } | null)?.data;
  const why = typeof data === "string" ? data : data ? JSON.stringify(data) : "";
  return why && !message.includes(why) ? `${message}: ${why}` : message;
}

// ---- one turn -----------------------------------------------------------------------------------------------------------------------
/** The session a turn talks to: the one it goes on with, or a new one. `live` turns true when what the agent sends belongs to this turn: an agent that
 *  loads a session first sends its whole history again. */
async function openSession(agent: ClientContext, hello: InitializeResponse, call: AdapterTurn): Promise<string> {
  if (!call.resumeId) return (await agent.request(methods.agent.session.new, { cwd: call.cwd, mcpServers: [] })).sessionId;
  const caps = hello.agentCapabilities, at = { sessionId: call.resumeId, cwd: call.cwd, mcpServers: [] };
  if (caps?.sessionCapabilities?.resume) await agent.request(methods.agent.session.resume, at);
  else if (caps?.loadSession) await agent.request(methods.agent.session.load, at);
  else throw new Error("the agent can neither resume nor load a session");
  return call.resumeId;
}
/** What the person's own prompt becomes for an agent that takes no system prompt: the commit rule, then the default branch's instruction files (when the
 *  work branch changed them, or the agent does not read them by itself), then the brief. Masked: this text leaves for a model. */
export function protocolPrompt(def: Pick<ProtocolAgent, "reads" | "given">, call: Pick<AdapterTurn, "prompt" | "cwd" | "resumeId">): string {
  const guidance = call.resumeId ? "" : opencodeBaseGuidance(call.cwd, process.env, def.reads, def.given);
  return maskForModel(`${PROVIDER_COMMIT_HYGIENE}\n\n${guidance}${call.prompt}`);
}

export async function protocolTurn(def: ProtocolAgent, call: AdapterTurn): Promise<AdapterTurnResult> {
  const model = agentModel(def.provider), argv = def.command(model);
  const child = spawn(argv[0]!, argv.slice(1), { cwd: call.cwd, env: { ...process.env, ...def.settings(model, process.env) }, stdio: ["pipe", "pipe", "pipe"] });
  const reply = new Reply((e) => call.emit?.(e));
  let live = false, sessionId = call.resumeId, stderr = "", startError = "";
  child.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-8000); });
  child.stdin.on("error", () => { /* the agent is gone: the connection's own end says so */ });
  child.on("error", (e) => { startError = e.message; });
  const exited = new Promise<void>((done) => { child.on("close", () => done()); child.on("error", () => done()); });
  const app = client({ name: "loki" })
    .onRequest(methods.client.session.requestPermission, ({ params }) => grant(params))
    .onNotification(methods.client.session.update, ({ params }: { params: SessionNotification }) => {
      if (live && params.sessionId === sessionId) reply.take(params.update);
      process.stdout.write("\n"); // the watcher outside reads any byte as a sign of life
    });
  const report = withReport(stdioStream(child.stdin, child.stdout)), connection = app.connect(report.stream), agent = connection.agent;
  const stop = (): void => { if (sessionId) void agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => { /* it is gone already */ }); };
  call.signal?.addEventListener("abort", stop, { once: true });
  try {
    const hello = await agent.request(methods.agent.initialize, { protocolVersion: ACP_VERSION, clientCapabilities: {}, clientInfo: { name: "loki", title: "Loki Mode", version: getVersion() } });
    if (hello.protocolVersion !== ACP_VERSION) throw new Error(`${def.name} answers in protocol version ${hello.protocolVersion} and Loki speaks version ${ACP_VERSION} only`);
    if ((hello.authMethods ?? []).some((m) => m.id === def.loginMethod)) await agent.request(methods.agent.authenticate, { methodId: def.loginMethod });
    sessionId = await openSession(agent, hello, call);
    live = true;
    const response = await agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: protocolPrompt(def, call) }] });
    reply.close();
    const used = turnUsage(response, report.usage(), def), end = endOf(response);
    if (used) call.emit?.(used);
    return { exitCode: end.exitCode, output: end.why ? `${reply.text}\n${end.why}` : reply.text, ...(end.why ? { stderr: end.why } : {}), sessionId };
  } catch (e) {
    reply.close();
    await Promise.race([exited, new Promise((done) => setTimeout(done, 500))]); // a closed connection is seen before the exit that caused it: its last words say why
    const died = child.exitCode !== null || child.signalCode !== null || startError !== "";
    const said = errorSaid(e), detail = died && !call.signal?.aborted ? startError || stderr.trim().split("\n").slice(-5).join("\n") : "";
    const why = neutralizeEngineMarkers(redactSecrets([said, detail].filter(Boolean).join("\n"))).slice(0, 2000);
    return { exitCode: call.signal?.aborted ? 143 : 1, output: reply.text ? `${why}\n${reply.text}` : why, stderr: why, ...(sessionId ? { sessionId } : {}) };
  } finally {
    call.signal?.removeEventListener("abort", stop);
    connection.close();
    child.stdin.end();
    await endProcesses(child.pid ? [child.pid, ...processesBelow(child.pid)] : []);
    await exited;
  }
}

// ---- the agents -----------------------------------------------------------------------------------------------------------------------
export const PROTOCOL_AGENTS: Readonly<Record<ProtocolProvider, ProtocolAgent>> = {
  // codex-acp drives the Codex app server that ships with it. Codex's own sandbox stays off: it cannot start inside a container, and the container is the boundary.
  codex: {
    name: "codex",
    provider: "codex",
    command: () => ["codex-acp"],
    settings: (model, env) => ({ NO_BROWSER: "1", INITIAL_AGENT_MODE: "agent-full-access", CODEX_CONFIG: JSON.stringify(codexConfig(model, env)) }),
    baseUrlVar: "OPENAI_BASE_URL",
    basePath: "/v1",
    host: "api.openai.com",
    loginMethod: "api-key",
    reads: ["AGENTS.md", "CLAUDE.md"],
    given: false,
    inputHoldsCache: false,
    outputHoldsThinking: true,
    resume: true,
    usageGap: "one total for each turn and none for a turn that fails; no dollars",
  },
  // Gemini CLI treats the folder as untrusted, so the repository's own .gemini settings, MCP servers, hooks and commands do not load; it then asks before
  // each tool, and grant() says yes.
  gemini: {
    name: "gemini",
    provider: "gemini",
    command: (model) => ["gemini", "--acp", ...(model ? ["--model", model] : [])],
    settings: () => ({ GEMINI_CLI_TRUST_WORKSPACE: "false" }),
    baseUrlVar: "GOOGLE_GEMINI_BASE_URL",
    basePath: "",
    host: "generativelanguage.googleapis.com",
    keyInside: "inside the session: Gemini CLI has not been run with its key held by the proxy", // the proxy's address is plain http, and it may take only https
    loginMethod: "gemini-api-key",
    reads: ["AGENTS.md", "CLAUDE.md", "GEMINI.md"],
    given: true,
    inputHoldsCache: true,
    outputHoldsThinking: false,
    resume: true,
    usageGap: "one total for each turn and none for a turn that fails; no dollars",
  },
};
function codexConfig(model: string, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const effort = Object.fromEntries([effortArgv("codex", model, "development", env)].filter((a) => a.length === 2)) as Record<string, string>;
  const base = env["OPENAI_BASE_URL"];
  const own = base ? { model_provider: "own", model_providers: { own: { name: "own", base_url: base, env_key: "OPENAI_API_KEY", wire_api: "responses" } } } : {};
  return { ...(model ? { model } : {}), ...effort, project_doc_fallback_filenames: ["CLAUDE.md"], check_for_update_on_startup: false, analytics: { enabled: false }, ...own };
}

/** The model a run on an agent other than Claude Code names: what --model set, else that agent's default. */
export function agentModel(provider: string, env: NodeJS.ProcessEnv = process.env): string {
  if (provider === LOOP_PROVIDER) return loopModel(env);
  if (!isProtocolProvider(provider)) return opencodeModel(env);
  return (env["LOKI_ACP_MODEL"] ?? "").trim() || (catalogModelIds(provider)[0] ?? "");
}
/** Where the model of a session on an agent other than Claude Code is and what the session needs to use it, or the reason it cannot start. */
export function agentAccess(provider: string, env: NodeJS.ProcessEnv = process.env): AgentAccess | { why: string } {
  if (provider === LOOP_PROVIDER) return loopAccess(env);
  if (!isProtocolProvider(provider)) return opencodeAccess(env);
  const def = PROTOCOL_AGENTS[provider], model = agentModel(provider, env);
  const from = protocolKeyName(provider, env), key = from && env[from]?.trim(), as = PROTOCOL_KEYS[provider][0];
  if (!key) return { why: `no API key for ${provider} is here; export ${as}. Loki does not use ${provider}'s own login` };
  const address = env[def.baseUrlVar]?.trim(), seen = address ? seenFromContainer(address) : null;
  if (address && !seen) return { why: `${def.baseUrlVar} is not a URL` };
  const endpoint = seen?.endpoint ?? `${def.host}:443`, own = { LOKI_ACP_MODEL: model, ...(seen ? { [def.baseUrlVar]: seen.url } : {}) };
  if (def.keyInside) return { model, endpoint, env: { [as]: key, ...own }, login: def.keyInside };
  const inside = standInLogin(0), url = seen?.url ?? `https://${def.host}${def.basePath}`;
  return { model, endpoint, env: { [as]: inside, ...own }, gateway: { url, held: { [inside]: key } }, addressIn: (at) => ({ [def.baseUrlVar]: at }), login: LOGIN_OUTSIDE };
}

export function protocolAdapter(def: ProtocolAgent): AgentAdapter {
  return createAdapter({
    name: def.name,
    provider: def.provider,
    turn: (call) => protocolTurn(def, call),
    capabilities: () => ({ resume: def.resume, usage: "reported", usageGap: def.usageGap, structuredOutput: false, sandboxModes: ["container"], mcp: false, subagents: false, questionEvents: true, contextTokens: null, models: { ids: catalogModelIds(def.provider), any: true } }),
  });
}
