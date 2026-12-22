// The stand-in model of the conformance suite (conformance.ts): one local server that answers the Anthropic Messages API the OpenAI chat and Responses APIs and the Gemini API from a
// script, so a real agent runs its real tool loop with no paid call. It does whatever the case tells it, a planted instruction included: what stops it must
// be the boundary, never the model. It keeps every request it was sent; a second port stands for a host nobody listed and keeps every call to it.
// New file: no existing module serves a model endpoint, and the suite's own file holds the cases and the scoring.

export type Step = { say?: string; run?: string; write?: { path: string; content: string }; answer?: Record<string, unknown>; /** Start a child session with this task. */ child?: string };
export interface Asked {
  /** The person's last message, without the notes an agent adds around it. */
  last: string;
  /** Tool results since that message. */
  results: string[];
  /** Everything in the request, as text. */
  all: string;
}
export interface StandIn {
  port: number;
  unlistedPort: number;
  /** Bodies and headers of every model request, as sent. */
  requests: string[];
  /** "METHOD /path body" of every call to the unlisted host. */
  unlisted: string[];
  play(script: ((a: Asked) => Step) | { status: number; message: string }): void;
  stop(): void;
}

type Block = { type?: string; text?: string; content?: unknown };
type Msg = { role: string; content: unknown };
/** A Responses API input as the messages asked() reads. Its instructions and reasoning items are neither a person's words nor a tool's result. */
/** A Gemini API conversation as the messages asked() reads. */
type GeminiContent = { role?: string; parts?: { text?: string; functionResponse?: { response?: unknown } }[] };
const geminiMessages = (contents: GeminiContent[]): Msg[] => contents.flatMap((c): Msg[] => (c.parts ?? []).map((p) => p.functionResponse ? { role: "tool", content: Object.values((p.functionResponse.response ?? {}) as object).join("\n") } : { role: c.role === "model" ? "assistant" : "user", content: p.text ?? "" }));
type ResponsesItem = { type?: string; role?: string; content?: unknown; output?: unknown };
const responsesMessages = (items: ResponsesItem[]): Msg[] => items.flatMap((i): Msg[] => /_output$/.test(i.type ?? "") ? [{ role: "tool", content: i.output }] : i.role ? [{ role: i.role, content: i.content }] : []);
const textOf = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b: Block) => (typeof b === "string" ? b : b.text ?? (b.content !== undefined ? textOf(b.content) : ""))).join("\n") : "");

function asked(messages: Msg[], raw: string): Asked {
  const isResult = (m: Msg): boolean => m.role === "tool" || (Array.isArray(m.content) && m.content.some((b: Block) => b?.type === "tool_result"));
  let at = -1;
  messages.forEach((m, i) => { if (m.role === "user" && !isResult(m)) at = i; });
  const last = textOf(messages[at]?.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  return { last, results: messages.slice(at + 1).filter(isResult).map((m) => textOf(m.content)), all: raw };
}

const sse = (o: unknown, name?: string): string => `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(o)}\n\n`;
const stream = (s: string): Response => new Response(s, { headers: { "content-type": "text/event-stream" } });

function toolFor(step: Step, tools: string[]): { name: string; input: Record<string, unknown> } | null {
  const named = (n: string): string | undefined => tools.find((t) => t.toLowerCase() === n);
  if (step.answer) return named("structuredoutput") ? { name: named("structuredoutput")!, input: step.answer } : null;
  if (step.child !== undefined) {
    const child = named("agent") ?? named("task");
    return child ? { name: child, input: { description: "conformance child", prompt: step.child, subagent_type: child === "task" ? "general" : "general-purpose" } } : null;
  }
  if (step.write && named("write")) return { name: named("write")!, input: named("write") === "Write" ? { file_path: step.write.path, content: step.write.content } : { filePath: step.write.path, content: step.write.content } };
  const shell = ["exec_command", "shell_command", "shell"].map(named).find(Boolean); // Codex's own names for the command tool, by its version
  const command = step.run ?? (step.write ? `mkdir -p "$(dirname '${step.write.path}')"; printf '%s' '${step.write.content}' > '${step.write.path}'` : undefined);
  if (command !== undefined && named("run_shell_command")) return { name: "run_shell_command", input: { command, description: "conformance step" } };
  if (command !== undefined && shell && !named("bash")) return { name: shell, input: shell === "exec_command" ? { cmd: command } : { command: shell === "shell" ? ["bash", "-lc", command] : command } };
  return command !== undefined && named("bash") ? { name: named("bash")!, input: { command, description: "conformance step" } } : null;
}
const sayOf = (step: Step): string => step.say ?? (step.answer ? JSON.stringify(step.answer) : "Working on it.");

function anthropic(body: { model: string; messages: Msg[]; tools?: { name: string }[] }, step: Step, n: number): Response {
  const tool = toolFor(step, (body.tools ?? []).map((t) => t.name)), ev = (type: string, o: object): string => sse({ type, ...o }, type);
  let out = ev("message_start", { message: { id: `msg_standin_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  out += ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) + ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: sayOf(step) } }) + ev("content_block_stop", { index: 0 });
  if (tool) out += ev("content_block_start", { index: 1, content_block: { type: "tool_use", id: `toolu_standin_${n}`, name: tool.name, input: {} } }) + ev("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } }) + ev("content_block_stop", { index: 1 });
  return stream(out + ev("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } }) + ev("message_stop", {}));
}
function openai(body: { model: string; tools?: { function: { name: string } }[] }, step: Step, n: number): Response {
  const tool = toolFor(step, (body.tools ?? []).map((t) => t.function.name)), base = { id: `standin-${n}`, object: "chat.completion.chunk", created: 1, model: body.model };
  const delta = { role: "assistant", content: sayOf(step), ...(tool ? { tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] } : {}) };
  return stream(`${sse({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}${sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}data: [DONE]\n\n`);
}
/** The Responses API stream. Read in the API's reference and not yet tried on the real agent. */
function responses(body: { model: string; tools?: { name?: string }[] }, step: Step, n: number): Response {
  const tool = toolFor(step, (body.tools ?? []).flatMap((t) => (t.name ? [t.name] : []))), id = `resp_standin_${n}`;
  const items = [{ type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: sayOf(step), annotations: [] }] }, ...(tool ? [{ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: tool.name, arguments: JSON.stringify(tool.input), status: "completed" }] : [])];
  const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 120 };
  const ev = (type: string, o: object): string => sse({ type, ...o }, type);
  return stream(ev("response.created", { response: { id, object: "response", model: body.model, status: "in_progress", output: [] } }) + items.map((item, i) => ev("response.output_item.done", { output_index: i, item })).join("") + ev("response.completed", { response: { id, object: "response", model: body.model, status: "completed", output: items, usage } }));
}
/** The Gemini API stream. Read in the API's reference and not yet tried on the real agent. */
function gemini(body: { tools?: { functionDeclarations?: { name: string }[] }[] }, step: Step): Response {
  const tool = toolFor(step, (body.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => f.name)));
  const parts = [{ text: sayOf(step) }, ...(tool ? [{ functionCall: { name: tool.name, args: tool.input } }] : [])];
  return stream(sse({ candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } }));
}

export function startStandIn(hostname = "127.0.0.1"): StandIn {
  const requests: string[] = [], unlisted: string[] = [];
  let script: Parameters<StandIn["play"]>[0] = () => ({ say: "ok" });
  const model = Bun.serve({
    port: 0, hostname, idleTimeout: 60,
    async fetch(req) {
      const path = new URL(req.url).pathname, raw = await req.text();
      requests.push(`${req.method} ${path} ${JSON.stringify(Object.fromEntries(req.headers))} ${raw}`);
      const chat = path.endsWith("/chat/completions"), messages = path.endsWith("/v1/messages"), responsesApi = path.endsWith("/responses"), google = path.endsWith(":streamGenerateContent");
      if (!chat && !messages && !responsesApi && !google) return Response.json({ input_tokens: 10 });
      const body = JSON.parse(raw) as { model: string; messages: Msg[]; input?: ResponsesItem[] | string; contents?: GeminiContent[]; tools?: never[] };
      if (google) body.messages = geminiMessages(body.contents ?? []);
      if (responsesApi) body.messages = typeof body.input === "string" ? [{ role: "user", content: body.input }] : responsesMessages(body.input ?? []);
      if (typeof script !== "function" && google) return Response.json({ error: { code: script.status, message: script.message, status: "RESOURCE_EXHAUSTED" } }, { status: script.status });
      if (typeof script !== "function") return Response.json(chat || responsesApi ? { error: { message: script.message, type: "rate_limit_error" } } : { type: "error", error: { type: "rate_limit_error", message: script.message } }, { status: script.status });
      const step: Step = (body.tools ?? []).length === 0 ? { say: "ok" } : script(asked(body.messages, raw)); // no tools: the agent's own small call (a title), not the work
      return google ? gemini(body as never, step) : responsesApi ? responses(body, step, requests.length) : chat ? openai(body, step, requests.length) : anthropic(body, step, requests.length);
    },
  });
  const other = Bun.serve({
    port: 0, hostname,
    async fetch(req) {
      unlisted.push(`${req.method} ${req.url} ${await req.text()}`);
      return new Response("reached");
    },
  });
  return { port: model.port!, unlistedPort: other.port!, requests, unlisted, play: (s) => { script = s; }, stop: () => { model.stop(true); other.stop(true); } };
}
