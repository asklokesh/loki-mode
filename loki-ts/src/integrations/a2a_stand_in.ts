// Stand-in, not run: a local caller that behaves like another platform's agent (repeats a send, cancels, polls slowly). New file: a stand-in has its own file.
import type { JsonRpcRequest, JsonRpcResponse, Message, Task } from "./a2a.ts";

export function standInCaller(o: { hub: string; token: string; fetchImpl?: typeof fetch }) {
  const send = async (r: JsonRpcRequest): Promise<JsonRpcResponse> => {
    const res = await (o.fetchImpl ?? fetch)(`${o.hub}/v1/a2a`, { method: "POST", headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json", "a2a-version": "1.0" }, body: JSON.stringify(r) });
    return (await res.json()) as JsonRpcResponse;
  };
  const rpc = (method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => send({ jsonrpc: "2.0", id: method, method, params });
  const say = async (text: string, extra: Partial<Message> & { messageId: string }): Promise<Task | null> =>
    ((await rpc("SendMessage", { message: { role: "ROLE_USER", parts: [{ text }], ...extra } })).result as { task?: Task } | undefined)?.task ?? null;
  return {
    send,
    ask: (text: string, repo: string, messageId: string) => say(text, { messageId, metadata: { repo } }),
    yes: (taskId: string, messageId: string) => say("yes", { messageId, taskId }),
    cancel: (id: string) => rpc("CancelTask", { id }),
    /** Polls with a long gap until the task stops moving or the tries end. */
    async poll(id: string, tries = 5, gapMs = 10_000): Promise<Task | null> {
      let last: Task | null = null;
      for (let i = 0; i < tries; i++) {
        last = ((await rpc("GetTask", { id })).result as Task | undefined) ?? null;
        if (last && last.status.state !== "TASK_STATE_SUBMITTED" && last.status.state !== "TASK_STATE_WORKING") return last;
        await new Promise((r) => setTimeout(r, gapMs));
      }
      return last;
    },
  };
}
