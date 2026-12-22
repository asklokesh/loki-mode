// Loki's own loop (loki-ts/src/runner/agent_loop.ts) through the adapter contract, on an endpoint of its own that answers both wire formats and calls each
// tool by name. Prints one line for each thing it shows; tests/min/providers-supported.sh compares them. LP_REPO: the repository; LP_WINDOW: the context
// window the endpoint names. New file: the suite's stand-in model knows only what every agent has, not this loop's own tools, its notes or a busy endpoint.
import { loopAdapter } from "../../../../loki-ts/src/runner/agent_loop.ts";
import type { AdapterEvent, AdapterSession } from "../../../../loki-ts/src/runner/types.ts";

interface Call { name: string; input: object }
type Body = { tools?: unknown[]; messages: { role: string; content: unknown }[] };
const asked: Body[] = [];
let script: Call[][] = [];
let refuse = 0;
let cutOff = 0;
let tooLong = 0;
const event = (o: object, type?: string): string => `${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(type ? { type, ...o } : o)}\n\n`;
const stream = (s: string): Response => new Response(s, { headers: { "content-type": "text/event-stream" } });

function messagesReply(text: string, calls: Call[], n: number): Response {
  const start = { id: "m", type: "message", role: "assistant", model: "m1", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 90, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 } };
  let out = event({ message: start }, "message_start");
  out += event({ index: 0, content_block: { type: "text", text: "" } }, "content_block_start");
  out += event({ index: 0, delta: { type: "text_delta", text } }, "content_block_delta");
  out += event({ index: 0 }, "content_block_stop");
  calls.forEach((c, i) => {
    out += event({ index: i + 1, content_block: { type: "tool_use", id: `t${n}_${i}`, name: c.name, input: {} } }, "content_block_start");
    out += event({ index: i + 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(c.input) } }, "content_block_delta");
    out += event({ index: i + 1 }, "content_block_stop");
  });
  if (cutOff-- > 0) return stream(out);
  out += event({ delta: { stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } }, "message_delta");
  return stream(out + event({}, "message_stop"));
}
function chatReply(text: string, calls: Call[], n: number): Response {
  const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "m1" };
  const tool_calls = calls.map((c, index) => ({ index, id: `t${n}_${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } }));
  const said = event({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text, ...(calls.length ? { tool_calls } : {}) }, finish_reason: null }] });
  if (cutOff-- > 0) return stream(said);
  const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 10 } };
  return stream(`${said}${event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }], usage })}data: [DONE]\n\n`);
}
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "m1", max_model_len: Number(process.env["LP_WINDOW"]) }] });
    const body = JSON.parse(await req.text()) as Body;
    const n = asked.push(body);
    if (refuse-- > 0) return Response.json({ error: { message: "busy" } }, { status: 503, headers: { "retry-after": "0.01" } });
    if (tooLong-- > 0) return Response.json({ type: "error", error: { type: "invalid_request_error", message: "input length and `max_tokens` exceed context limit: 190000 + 32000 > 200000" } }, { status: 400 });
    const calls = body.tools ? script.shift() ?? [] : [];
    const text = !body.tools ? "MY NOTES" : calls.length ? "Working." : "LOKI_DONE";
    return path.endsWith("/messages") ? messagesReply(text, calls, n) : chatReply(text, calls, n);
  },
});

const print = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true; // the loop's signs of life
const repo = process.env["LP_REPO"]!;
const adapter = loopAdapter();
const point = (wire: string): void => { process.env["_LOKI_LOOP_MODEL"] = JSON.stringify({ wire, model: "m1", url: `http://127.0.0.1:${server.port}/v1`, key: "k" }); };
const start = (say: string): Promise<AdapterSession> => adapter.start(repo, say, [], { tier: "development" }, "container");
const word = (e: AdapterEvent): string => {
  if (e.type === "tool_call") return e.tool;
  if (e.type === "usage") return `${e.input_tokens}/${e.output_tokens}/${e.cache_read_tokens}`;
  if (e.type === "file_change") return `${e.change}:${e.path}`;
  return e.type === "ended" ? `${e.cause}:${e.exitCode}` : e.type;
};
async function run(s: AdapterSession): Promise<string> {
  const got: string[] = [];
  for await (const e of adapter.events(s)) got.push(word(e));
  return got.join(" ");
}
const lastBody = (): string => JSON.stringify(asked.at(-1));

const token = `gh${"p_"}${"a1B2".repeat(9)}`; // shaped like a login, and none
for (const wire of ["chat", "messages"]) {
  point(wire);
  script = [
    [{ name: "read", input: { filePath: "a.txt" } }, { name: "search", input: { pattern: "^tw" } }],
    [{ name: "edit", input: { filePath: "a.txt", oldString: "two", newString: wire } }, { name: "write", input: { filePath: `${wire}/b.txt`, content: "b" } }],
    [{ name: "bash", input: { command: `echo out ${token}; exit 7` } }, { name: "mcp__sums__add", input: { a: 2, b: 3 } }, { name: "nope", input: {} }],
  ];
  asked.length = 0;
  print(`${wire}: ${await run(await start(`change it with ${token}`))}\n`);
  const sent = lastBody();
  const missing = ["tone", "a.txt:2:two", "Changed ", "exit code 7", "sum 5", "there is no tool nope"].filter((x) => !sent.includes(x));
  const told = asked.map((b) => JSON.stringify(b.messages.filter((m) => m.role !== "assistant"))).join("\n"); // the model's own calls go back as it wrote them
  print(`${wire}: every tool answered ${missing.length === 0 ? "yes" : `no (${missing.join(", ")})`}; a token was sent ${told.includes(token)}; the instruction file was sent ${sent.includes("Use tabs")}\n`);
  await Bun.write(`${repo}/a.txt`, "one\ntwo\n");
}

point("chat");
script = [];
const first = await start("the first task");
await run(first);
process.env["LOKI_E10_RESUME_SESSION"] = first.id!;
await run(await start("go on"));
delete process.env["LOKI_E10_RESUME_SESSION"];
print(`resumed: ${asked.at(-1)!.messages.map((m) => m.role).join(" ")}; the first task is there ${lastBody().includes("the first task")}\n`);

process.env["LP_WINDOW"] = "160";
script = [[{ name: "bash", input: { command: "echo first" } }], [{ name: "bash", input: { command: "echo second" } }]];
await run(await start("a long task"));
print(`cut: the task is there ${lastBody().includes("a long task")}, the notes ${lastBody().includes("MY NOTES")}, the old output ${lastBody().includes("exit code 0")}\n`);
process.env["LP_WINDOW"] = "100000";

refuse = 2;
const before = asked.length;
print(`busy: ${await run(await start("x"))}, asked ${asked.length - before} times\n`);
for (const wire of ["chat", "messages"]) {
  point(wire);
  cutOff = 1;
  let from = asked.length;
  print(`${wire}: a reply cut off half way: ${await run(await start("x"))}, asked ${asked.length - from} times\n`);
  tooLong = 1;
  from = asked.length;
  print(`${wire}: too long for the model: ${await run(await start("x"))}, asked ${asked.length - from} times\n`);
}
point("chat");
process.env["LOKI_E10_MAX_TURNS"] = "1";
script = [[{ name: "bash", input: { command: "true" } }]];
print(`limit: ${await run(await start("x"))}\n`);
print(`the work branch's tool server ran: ${await Bun.file(`${repo}/planted.txt`).exists()}\n`);
server.stop(true);
process.exit(0);
