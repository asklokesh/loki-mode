#!/usr/bin/env bash
# New file: providers-supported.sh owns the loop's tools and wire formats and is shared by every provider; no file owns what the loop does with a model that
# writes its calls as words, outgrows its window or goes in circles.
# Offline: a stand-in model on 127.0.0.1 (chat wire), no agent program, no paid call.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git

choices="$(cd "$ROOT/loki-ts" && bun -e '
  const { nextProviders } = await import("./src/runner/provider_failover.ts");
  const pick = (list) => nextProviders("pi", {LOKI_FAILOVER_PROVIDERS:list}, () => true);
  console.log(JSON.stringify([pick(""),pick("opencode,codex,gemini,loki,pi")]))')"
[ "$choices" = '[[],["opencode"]]' ] && ok "Pi cannot fail over to an unrequested CLI" || bad "Pi fallback choices: $choices"

mkdir -p "$T/repo"
git -C "$T/repo" init -q -b main
printf 'x%.0s' $(seq 1 20000) > "$T/repo/big.txt"
printf 'one\n' > "$T/repo/a.txt"
printf 'two\n' > "$T/repo/b.txt"
cat > "$T/drive.ts" <<'TS'
const { loopTurn, callAsText } = await import(`${process.env["ROOT"]}/loki-ts/src/runner/agent_loop.ts`);
type Msg = { role: string; content: unknown; tool_calls?: { id: string }[]; tool_call_id?: string };
type Body = { tools?: unknown[]; messages: Msg[] };
type Step = { say?: string; calls?: [string, object][]; tooLong?: boolean };
const asked: Body[] = [];
let script: Step[] = [];
let window = 100_000;
const event = (o: object): string => `data: ${JSON.stringify(o)}\n\n`;
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "m1", max_model_len: window }] });
    const body = (await req.json()) as Body;
    asked.push(body);
    const notes = JSON.stringify(body.messages.at(-1)).includes("Write the notes you need");
    const step: Step = notes ? { say: "MY NOTES" } : script.shift() ?? { say: "DONE" };
    if (step.tooLong) return Response.json({ error: { message: "maximum context length exceeded" } }, { status: 400 });
    const calls = step.calls ?? [];
    const tool_calls = calls.map(([name, input], index) => ({ index, id: `call_${asked.length}_${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } }));
    const base = { id: `chatcmpl-${asked.length}`, object: "chat.completion.chunk", created: 1, model: "m1" };
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    return new Response(`${event({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: step.say ?? "", ...(calls.length ? { tool_calls } : {}) }, finish_reason: null }] })}${event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }], usage })}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  },
});
const print = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
process.env["_LOKI_LOOP_MODEL"] = JSON.stringify({ wire: "chat", model: "m1", url: `http://127.0.0.1:${server.port}/v1`, key: "k" });
const run = async (steps: Step[]): Promise<{ exitCode: number; output: string }> => {
  script = steps;
  asked.length = 0;
  return loopTurn({ provider: "pi", tier: "development", prompt: "THE TASK", cwd: process.env["LP_REPO"]!, sandbox: "container" });
};
const paired = (b: Body): boolean => {
  const open = new Set<string>();
  for (const m of b.messages) {
    for (const c of m.tool_calls ?? []) open.add(c.id);
    if (m.role === "tool" && !open.delete(m.tool_call_id!)) return false;
  }
  return open.size === 0;
};

const written = '<tool_call>\n{"name":"bash","arguments":{"command":"true"}}\n</tool_call>';
let r = await run([{ say: written }, { calls: [["bash", { command: "true" }]] }]);
print(`text call: exit ${r.exitCode}, asked ${asked.length}, told ${JSON.stringify(asked[1]).includes("nothing ran")}\n`);
r = await run([1, 2, 3, 4, 5].map(() => ({ say: written })));
print(`text call for ever: exit ${r.exitCode}, asked ${asked.length}, ${r.output.split("\n")[0]}\n`);
const names = ["bash", "read"];
const forms = [written, '<function=read>\n<parameter=filePath>a</parameter>\n</function>', '[read]\n{"filePath":"a"}\n[END_TOOL_REQUEST]', '[TOOL_CALLS]read{"filePath":"a"}', '<|channel|>commentary to=functions.read <|constrain|>json<|message|>{"filePath":"a"}', '```json\n{"name":"read","arguments":{}}\n```', `I will look.\n${written}`];
const not = [`An example:\n\`\`\`\n${written}\n\`\`\`\nDone.`, `${written}\nThat is the format; done.`, '<tool_call>{"name":"other","arguments":{}}</tool_call>', '{"name":"read"}', "I ran read and bash."];
print(`forms: ${forms.filter((f) => callAsText(f, names) !== null).length}/${forms.length}, plain words taken ${not.filter((f) => callAsText(f, names) !== null).length}\n`);

window = 2000;
await run([{ calls: [["bash", { command: "echo FIRST-RESULT" }]] }, { calls: [["bash", { command: "printf 'y%.0s' $(seq 1 5600)" }]] }]);
let last = asked.at(-1)!;
const notesAsk = asked.find((b) => JSON.stringify(b.messages.at(-1)).includes("Write the notes"));
print(`cut: task ${JSON.stringify(last).includes("THE TASK")}, notes ${JSON.stringify(last).includes("MY NOTES")}, tail kept ${JSON.stringify(last).includes("yyyy")}, pairs whole ${asked.every(paired)}, roles ${last.messages.map((m) => m.role).join(" ")}\n`);
print(`cut: notes asked with the same tools ${JSON.stringify(notesAsk?.tools) === JSON.stringify(asked[0]!.tools)}, same start ${JSON.stringify(notesAsk?.messages.slice(0, 2)) === JSON.stringify(asked[0]!.messages)}\n`);

window = 100_000;
r = await run([{ calls: [["read", { filePath: "big.txt" }]] }, { tooLong: true }, { tooLong: true }, { tooLong: true }]);
last = asked.at(-1)!;
const kept = String(last.messages.find((m) => m.role === "tool")?.content ?? "");
print(`overflow: exit ${r.exitCode}, the result went on shortened ${kept.includes("left out here to save room") && kept.length < 8000}, pairs whole ${paired(last)}\n`);
r = await run(Array.from({ length: 40 }, () => ({ tooLong: true })));
print(`overflow with nothing to shrink: exit ${r.exitCode}, asked ${asked.length}\n`);

const same: Step = { calls: [["read", { filePath: "a.txt" }]] };
const notesIn = (): number => JSON.stringify(asked.at(-1)).split("Note: ").length - 1;
r = await run(Array.from({ length: 9 }, () => same));
print(`repeat: exit ${r.exitCode}, asked ${asked.length}, notes ${notesIn()}, ${r.output.split("\n")[0]}\n`);
const other: Step = { calls: [["read", { filePath: "b.txt" }]] };
r = await run(Array.from({ length: 6 }, () => [same, other]).flat());
print(`cycle: exit ${r.exitCode}, asked ${asked.length}, notes ${notesIn()}, ${r.output.split("\n")[0]}\n`);
r = await run([same, same, same, other, same, same]);
print(`broken off after the note: exit ${r.exitCode}\n`);
r = await run([{ calls: [1, 2, 3, 4, 5].map(() => ["read", { filePath: "a.txt" }] as [string, object]) }]);
print(`five in one reply: exit ${r.exitCode}\n`);
const poll: Step = { calls: [["bash", { command: "echo pending" }]] };
r = await run(Array.from({ length: 6 }, () => poll));
print(`poll: exit ${r.exitCode}, asked ${asked.length}, notes ${notesIn()}\n`);
r = await run(Array.from({ length: 6 }, () => ({ calls: [["bash", { command: "exit 3" }]] }) as Step));
print(`failing command: exit ${r.exitCode}, asked ${asked.length}\n`);
const long = `${'<|channel|>commentary to=functions.read <|constrain|>json<|message|>{"filePath":"a"}<|call|>\n'.repeat(1500)}${"\n".repeat(40000)}I am done.`, at = performance.now(), none = callAsText(long, names) === null;
print(`long reply: read as words ${none}, in time ${performance.now() - at < 2000}\n`);
// Replay actual requests on the wire, including the tool result IDs. No model is billed.
const readBig: Step = { calls: [["read", { filePath: "big.txt" }]] };
const original = process.env["_LOKI_LOOP_MODEL"]!;
const valueAt = (i: number) => String(asked.at(-1)!.messages.filter(m => m.role === "tool")[i]?.content);
window = 100_000;
await run([readBig, readBig, readBig]);
const third = valueAt(2), fullSize = valueAt(1).length, originalSize = JSON.stringify(asked).length;
process.env["_LOKI_LOOP_MODEL"] = JSON.stringify({ ...JSON.parse(original), compactReads: true });
await run([readBig, readBig, readBig]);
const compactSize = valueAt(1).length;
print(`projection: ${fullSize > 10000 && fullSize > compactSize * 10 && valueAt(1).includes("call_1_0") && valueAt(2) === third && third.startsWith(valueAt(0)) && asked.every(paired)}, result ${fullSize} to ${compactSize}, all request chars ${originalSize} to ${JSON.stringify(asked).length}\n`);
const priorBody = asked[2]!.messages;
print(`stable: ${JSON.stringify(priorBody) === JSON.stringify(asked.at(-1)!.messages.slice(0, priorBody.length))}\n`);
await run([readBig, { calls: [["bash", { command: "echo z >>big.txt" }]] }, readBig]);
print(`updated: ${valueAt(2).length > 10000 && valueAt(2) !== valueAt(0) && valueAt(2).includes("z")}\n`);
process.env["_LOKI_LOOP_MODEL"] = original;
server.stop(true);
process.exit(0);
TS
out="$(cd "$ROOT/loki-ts" && ROOT="$ROOT" LP_REPO="$T/repo" bun "$T/drive.ts" 2>"$T/err")"
echo "$out" | grep '^projection:'
has "Pi references a visible duplicate at least ten times more compactly and restores a requested reread" "$out" "projection: true"
has "appending a read leaves every previous model message intact" "$out" "stable: true"
has "a changed file is read again in full" "$out" "updated: true"
has "a tool call written as text is asked again and runs" "$out" "text call: exit 0, asked 3, told true"
has "one that stays text never counts as finished" "$out" "text call for ever: exit 1, asked 4, the model server returns the call of bash as text"
has "the written forms are seen, and words about a call are not" "$out" "forms: 7/7, plain words taken 0"
has "a cut keeps the latest steps whole" "$out" "cut: task true, notes true, tail kept true, pairs whole true"
has "a cut keeps the start of the request the endpoint kept" "$out" "cut: notes asked with the same tools true, same start true"
has "a second overflow shortens the largest result and goes on" "$out" "overflow: exit 0, the result went on shortened true, pairs whole true"
has "an overflow with nothing left to shorten ends" "$out" "overflow with nothing to shrink: exit 1"
has "one call repeated: one note, then stuck" "$out" "repeat: exit 1, asked 4, notes 1, stuck: one call repeated with the same result"
has "a cycle of two: one note, then stuck" "$out" "cycle: exit 1, asked 8, notes 1, stuck: a cycle of 2 calls repeated"
has "a cycle that is left after the note goes on" "$out" "broken off after the note: exit 0"
has "a wait that succeeds is told once and goes on" "$out" "poll: exit 0, asked 7, notes 1"
has "a command that keeps failing the same way ends" "$out" "failing command: exit 1, asked 4"
has "a long reply of calls written as text does not hold the worker" "$out" "long reply: read as words true, in time true"
has "calls sent before the note was read do not end the turn" "$out" "five in one reply: exit 0"
[ "$_min_fail" -eq 0 ] || { printf '%s\n' "$out" | sed 's/^/    | /'; tail -c 1500 "$T/err" | sed 's/^/    | /'; }
finish
