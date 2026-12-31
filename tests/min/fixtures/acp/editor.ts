import "../home-guard.ts";
// A stand-in editor: it starts `loki acp` the way an editor does and drives it through the published client library.
//   bun editor.ts <loki> <folder> <prompt> [cancel]   Prints: init, text (one line, the whole reply), label, stop. cancel: cancels once the first text is in.
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream } from "../../../../loki-ts/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js";

const [loki, cwd, text, cancel] = process.argv.slice(2) as [string, string, string, string?];
const child = spawn(loki, ["acp"], { stdio: ["pipe", "pipe", "inherit"] });
let reply = "", first = (): void => {};
const started = new Promise<void>((done) => { first = done; });
const connection = client({ name: "stand-in-editor" })
  .onNotification(methods.client.session.update, ({ params }) => {
    if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") reply += params.update.content.text;
    first();
  })
  .connect(ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>));
const hello = await connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
console.log(`init: version ${hello.protocolVersion} load ${hello.agentCapabilities?.loadSession} embedded ${hello.agentCapabilities?.promptCapabilities?.embeddedContext} logins ${hello.authMethods?.length}`);
const { sessionId } = await connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
const answer = connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
if (cancel) {
  await started;
  await connection.agent.notify(methods.agent.session.cancel, { sessionId });
}
const done = await answer;
console.log(`text: ${JSON.stringify(reply)}`);
console.log(`label: ${(done._meta?.["loki"] as { label?: string } | undefined)?.label ?? "none"}`);
console.log(`stop: ${done.stopReason}`);
child.stdin.end();
process.exit(await new Promise<number>((res) => child.on("close", (code) => res(code ?? 1))));
