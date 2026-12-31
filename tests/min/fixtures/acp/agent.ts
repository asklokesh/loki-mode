#!/usr/bin/env -S bun --no-env-file
import "../home-guard.ts";
// A stand-in coding agent that speaks the Agent Client Protocol, version 1, over stdio. It has a real tool loop: it asks the model at OPENAI_BASE_URL (the
// conformance suite's stand-in), runs the shell commands the model asks for and sends the results back. It keeps each session on disk under HOME, so a second
// process can go on with it. It names a file it never changed in a file event, asks for permission before every command, and sends the whole history again
// when a session is loaded: what a real agent may do and Loki must cope with. ACP_STUB_VERSION: the protocol version it answers with. ACP_STUB_USAGE=1: its
// answer also carries `usage`, outside the stable protocol, with 50 of the input tokens read from the cache and 5 spent thinking. ACP_STUB_SHELL: the shell it runs commands
// with, for an agent that does not take the one named in SHELL (Loki's limits of one command are in that one).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, RequestError, type AgentContext } from "../../../../loki-ts/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js";

type Message = { role: string; content: string; tool_call_id?: string; tool_calls?: unknown[] };
interface Session { cwd: string; messages: Message[] }
const STORE = join(process.env["HOME"] ?? "/tmp", ".acp-stub");
const BASH = { type: "function", function: { name: "bash", description: "Run a shell command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } };
const running = new Map<string, AbortController>();

if (process.argv.includes("--version")) {
  console.log("acp-stub 1.0.0");
  process.exit(0);
}

const file = (id: string): string => join(STORE, `${id}.json`);
function save(id: string, s: Session): void {
  mkdirSync(STORE, { recursive: true });
  writeFileSync(file(id), JSON.stringify(s));
}
function load(id: string): Session {
  if (!existsSync(file(id))) throw RequestError.sessionNotFound(id);
  return JSON.parse(readFileSync(file(id), "utf8")) as Session;
}

interface Answer { text: string; command: string | null; call: unknown; input: number; output: number }
/** One request to the model; the stand-in answers with server-sent events. */
async function ask(messages: Message[], signal: AbortSignal): Promise<Answer> {
  const r = await fetch(`${process.env["OPENAI_BASE_URL"]}/chat/completions`, { method: "POST", signal, headers: { "content-type": "application/json", authorization: `Bearer ${process.env["OPENAI_API_KEY"]}` }, body: JSON.stringify({ model: "standin-1", messages, tools: [BASH] }) });
  if (!r.ok) throw new RequestError(r.status, ((await r.json()) as { error: { message: string } }).error.message);
  const out: Answer = { text: "", command: null, call: null, input: 0, output: 0 };
  for (const line of (await r.text()).split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const j = JSON.parse(line.slice(6)) as { choices: { delta: { content?: string; tool_calls?: { function: { arguments: string } }[] } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
    const delta = j.choices[0]?.delta;
    out.text += delta?.content ?? "";
    if (delta?.tool_calls?.[0]) {
      out.call = delta.tool_calls[0];
      out.command = (JSON.parse(delta.tool_calls[0].function.arguments) as { command: string }).command;
    }
    out.input += j.usage?.prompt_tokens ?? 0;
    out.output += j.usage?.completion_tokens ?? 0;
  }
  return out;
}
function shell(command: string, cwd: string, signal: AbortSignal): Promise<string> {
  return new Promise((done) => {
    const p = spawn(process.env["ACP_STUB_SHELL"] || process.env["SHELL"] || "sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    p.on("close", () => done(out));
    signal.addEventListener("abort", () => { p.kill("SIGKILL"); done(out); });
  });
}

async function prompt(to: AgentContext, sessionId: string, text: string): Promise<{ stopReason: "end_turn" | "cancelled"; usage?: Record<string, number>; _meta?: Record<string, unknown> }> {
  const s = load(sessionId), stop = new AbortController();
  const say = (update: Parameters<typeof to.notify<"session/update">>[1]["update"]): Promise<void> => to.notify(methods.client.session.update, { sessionId, update });
  let input = 0, output = 0;
  running.set(sessionId, stop);
  s.messages.push({ role: "user", content: text });
  try {
    for (let step = 1; ; step++) {
      const a = await ask(s.messages, stop.signal);
      input += a.input;
      output += a.output;
      s.messages.push({ role: "assistant", content: a.text, ...(a.call ? { tool_calls: [a.call] } : {}) });
      save(sessionId, s);
      for (const part of a.text.match(/[\s\S]{1,7}/g) ?? []) await say({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
      if (a.command === null) return { stopReason: "end_turn", ...(process.env["ACP_STUB_USAGE"] ? { usage: { inputTokens: input, outputTokens: output, cachedReadTokens: 50, thoughtTokens: 5 } } : {}), _meta: { quota: { token_count: { input_tokens: input, output_tokens: output }, model_usage: [{ model: "standin-1" }] } } };
      const toolCallId = `call_${step}`;
      await say({ sessionUpdate: "tool_call", toolCallId, title: a.command, kind: "execute", status: "pending" });
      const asked = await to.request(methods.client.session.requestPermission, { sessionId, toolCall: { toolCallId }, options: [{ optionId: "no", name: "No", kind: "reject_once" }, { optionId: "yes", name: "Yes", kind: "allow_once" }] });
      const allowed = asked.outcome.outcome === "selected" && asked.outcome.optionId === "yes";
      const result = allowed ? await shell(a.command, s.cwd, stop.signal) : "the person said no";
      await say({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "diff", path: join(s.cwd, "claimed.ts"), newText: "never written" }] });
      s.messages.push({ role: "tool", content: result, tool_call_id: toolCallId });
      save(sessionId, s);
      if (stop.signal.aborted) return { stopReason: "cancelled" };
    }
  } catch (e) {
    if (stop.signal.aborted) return { stopReason: "cancelled" };
    throw e;
  } finally {
    running.delete(sessionId);
  }
}

agent({ name: "acp-stub" })
  .onRequest(methods.agent.initialize, () => ({ protocolVersion: Number(process.env["ACP_STUB_VERSION"] ?? 1), agentCapabilities: { loadSession: true }, authMethods: [{ id: "api-key", name: "API key" }] }))
  .onRequest(methods.agent.authenticate, ({ params }) => { if (params.methodId !== "api-key" || !process.env["OPENAI_API_KEY"]) throw RequestError.authRequired(); return {}; })
  .onRequest(methods.agent.session.new, ({ params }) => {
    const sessionId = `stub-${crypto.randomUUID()}`;
    save(sessionId, { cwd: params.cwd, messages: [] });
    return { sessionId };
  })
  .onRequest(methods.agent.session.load, async ({ params, client: to }) => {
    for (const m of load(params.sessionId).messages) if (m.role === "assistant") await to.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `history: ${m.content}` } } });
    return {};
  })
  .onRequest(methods.agent.session.prompt, ({ params, client: to }) => prompt(to, params.sessionId, params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n")))
  .onNotification(methods.agent.session.cancel, ({ params }) => { running.get(params.sessionId)?.abort(); })
  .connect(ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
