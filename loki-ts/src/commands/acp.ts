// `loki acp`: Loki as an agent for an editor, over the Agent Client Protocol on stdio (docs/acp-editors.md). stdout carries protocol messages only.
// Each prompt runs `loki quick "<prompt>"` in the session's folder, sends its output back as it comes and ends with one of the four labels.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { agent, methods, ndJsonStream, RequestError, type AgentContext, type AnyMessage, type ContentBlock, type PromptResponse, type Stream } from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";

const ACP_VERSION = 1;
export function stdioStream(out: Writable, input: Readable): Stream {
  return ndJsonStream(Writable.toWeb(out) as WritableStream<Uint8Array>, Readable.toWeb(input) as unknown as ReadableStream<Uint8Array>);
}
import { REPO_ROOT } from "../util/paths.ts";
import { getVersion } from "../version.ts";

export type EditorLabel = "VERIFIED" | "TESTED" | "NOT PROVEN" | "FAILED";
/** The one label a run ends with in an editor, from its exit code (docs/exit-codes.md) and the word on its last `Outcome:` line, and what it means. The word
 *  only tells apart outcomes that share a code, so no text in the output can raise a label. */
export function editorLabel(exit: number | null, outcome: string): { label: EditorLabel; why: string } {
  if (exit === 0 && outcome === "VERIFIED") return { label: "VERIFIED", why: "Every line you asked for was proved." };
  if (exit === 0 && outcome === "ALREADY DONE") return { label: "NOT PROVEN", why: "The work was already there and Loki changed nothing, so there is no change to prove." };
  if (exit === 0) return { label: "NOT PROVEN", why: "The run ended without saying what it proved." };
  if (exit === 2) return { label: "NOT PROVEN", why: "Nothing ran. The reason is above." };
  const done = exit === 6 || exit === 20; // 20: the same outcomes with LOKI_DURABLE_STATE=1
  if (done && outcome === "TESTED") return { label: "TESTED", why: "Every line you asked for has a check that passed. A few items wait for you, listed above." };
  if (exit === 6 || (exit === 20 && outcome !== "FAILED")) return { label: "NOT PROVEN", why: "What is left is listed above." };
  if (exit === 3) return { label: "NOT PROVEN", why: "A limit or a company rule stopped the run. The reason is above." };
  if (exit === 4) return { label: "NOT PROVEN", why: "The run has a question for you, listed above." };
  return { label: "FAILED", why: exit === null ? "The run was stopped by a signal." : "The run did not finish the work." };
}
const OUTCOME_LINE = /^Outcome:\s+(VERIFIED|ALREADY DONE|TESTED|NOT PROVEN|FAILED|STOPPED|NEEDS ANSWER)\b/;

/** The words of a prompt: its text, a linked file by its address, an attached file by its content. */
export function promptText(blocks: readonly ContentBlock[]): string {
  const parts = blocks.map((b) => {
    if (b.type === "text") return b.text;
    if (b.type === "resource_link") return b.uri;
    if (b.type === "resource") return "text" in b.resource ? b.resource.text : b.resource.uri;
    return "";
  });
  return parts.filter(Boolean).join("\n").trim();
}
/** The command one prompt runs. Text that starts with a dash goes in as a value, so it is never read as an option. */
export function runArgv(text: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return [env["LOKI_ACP_LOKI"] || join(REPO_ROOT, "bin", "loki"), "quick", ...(text.startsWith("-") ? [`--brief=${text}`] : [text])];
}

interface EditorSession { cwd: string; run: ChildProcess | null; cancelled: boolean }

/** One prompt: the run, its output as it comes, its label. */
async function runPrompt(to: AgentContext, sessionId: string, s: EditorSession, text: string): Promise<PromptResponse> {
  const say = (line: string): Promise<void> => to.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: line } } });
  if (text === "") { // every reply ends with a label
    await say("Label: NOT PROVEN. Nothing ran: the prompt had no text.\n");
    return { stopReason: "end_turn", _meta: { loki: { label: "NOT PROVEN", exit_code: null } } };
  }
  const argv = runArgv(text);
  const child = spawn(argv[0]!, argv.slice(1), { cwd: s.cwd, env: { ...process.env, LOKI_NO_BROWSER: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  s.run = child;
  s.cancelled = false;
  let outcome = "", failure = "";
  const read = async (from: NodeJS.ReadableStream): Promise<void> => {
    for await (const line of createInterface({ input: from })) {
      outcome = OUTCOME_LINE.exec(line)?.[1] ?? outcome;
      await say(`${line}\n`);
    }
  };
  const ended = new Promise<number | null>((done) => {
    child.on("error", (e) => { failure = e.message; done(2); });
    child.on("exit", (code) => done(code));
  });
  const all = Promise.all([read(child.stdout), read(child.stderr)]);
  const exit = await ended;
  await Promise.race([all, new Promise((done) => setTimeout(done, 2000))]); // the last lines; something the run left behind may hold its output open
  s.run = null;
  if (s.cancelled) return { stopReason: "cancelled" };
  if (failure) await say(`Loki could not start: ${failure}\n`);
  const { label, why } = editorLabel(exit, outcome);
  await say(`\nLabel: ${label}. ${why}\n`);
  return { stopReason: "end_turn", _meta: { loki: { label, exit_code: exit } } };
}

/** The stream with its end held back until every request in it has its answer: `printf ... | loki acp` closes stdin at once, and a run in flight still
 *  sends its label. */
export function answeredBeforeEnd(stream: Stream): Stream {
  const open = new Set<unknown>();
  let settled: (() => void) | null = null;
  const readable = stream.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
    transform(m, to) {
      if ("method" in m && typeof m.method === "string" && "id" in m) open.add(m.id); // a message with no method name is never answered: waiting for it would hang
      to.enqueue(m);
    },
    async flush() {
      if (open.size > 0) await new Promise<void>((done) => { settled = done; });
    },
  }));
  const out = new TransformStream<AnyMessage, AnyMessage>({
    transform(m, to) {
      to.enqueue(m);
      if (!("method" in m) && open.delete(m.id) && open.size === 0) setTimeout(() => settled?.(), 0);
    },
  });
  void out.readable.pipeTo(stream.writable).catch(() => { /* the editor is gone */ });
  return { readable, writable: out.writable };
}

export async function runAcp(args: readonly string[]): Promise<number> {
  if (args.length > 0) {
    const help = args[0] === "--help" || args[0] === "-h";
    (help ? process.stdout : process.stderr).write("usage: loki acp\nRuns Loki as an Agent Client Protocol agent on stdin and stdout, for an editor to start. Setup: docs/acp-editors.md\n");
    return help ? 0 : 2;
  }
  const sessions = new Map<string, EditorSession>();
  const known = (id: string): EditorSession => {
    const s = sessions.get(id);
    if (!s) throw RequestError.sessionNotFound(id);
    return s;
  };
  process.on("exit", () => { for (const s of sessions.values()) s.run?.kill("SIGTERM"); }); // an editor that stops its agent stops the run too
  const app = agent({ name: "loki" })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: ACP_VERSION,
      agentCapabilities: { loadSession: false, promptCapabilities: { embeddedContext: true } },
      agentInfo: { name: "loki", title: "Loki Mode", version: getVersion() },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      if (!isAbsolute(params.cwd) || !statSync(params.cwd, { throwIfNoEntry: false })?.isDirectory()) throw RequestError.invalidParams(undefined, `${params.cwd} is not a folder here; give its full path`);
      const sessionId = `loki-${randomUUID()}`;
      sessions.set(sessionId, { cwd: params.cwd, run: null, cancelled: false });
      return { sessionId };
    })
    .onRequest(methods.agent.session.prompt, ({ params, client: to }) => {
      const s = known(params.sessionId);
      if (s.run) throw RequestError.invalidRequest(undefined, "a run is already going in this session; cancel it first");
      return runPrompt(to, params.sessionId, s, promptText(params.prompt));
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      const s = sessions.get(params.sessionId);
      if (!s?.run) return;
      s.cancelled = true;
      s.run.kill("SIGTERM"); // `loki` ends its own sessions and seals what it has
    });
  await app.connect(answeredBeforeEnd(stdioStream(process.stdout, process.stdin))).closed;
  return 0;
}
