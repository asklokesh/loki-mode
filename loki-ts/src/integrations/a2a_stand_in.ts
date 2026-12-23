// Stand-in, not run: a local caller that behaves like another platform's agent (repeats a send, cancels, polls slowly, streams, registers a push address,
// tries a private one, and says yes as a service with and without a caller row). New file: a stand-in has its own file.
import type { JsonRpcRequest, JsonRpcResponse, Message, StreamResponse, Task } from "./a2a.ts";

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
    /** Sends a task and reads its event stream until it closes or `until` says enough. */
    async stream(text: string, repo: string, messageId: string, until: (e: StreamResponse) => boolean = () => false): Promise<StreamResponse[]> {
      const res = await (o.fetchImpl ?? fetch)(`${o.hub}/v1/a2a`, { method: "POST", headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json", "a2a-version": "1.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: messageId, method: "SendStreamingMessage", params: { message: { role: "ROLE_USER", parts: [{ text }], messageId, metadata: { repo } } } }) });
      const seen: StreamResponse[] = [], reader = res.body?.getReader(), dec = new TextDecoder();
      let buffer = "";
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        const parts = (buffer + dec.decode(value, { stream: true })).split("\n\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          if (!part.startsWith("data: ")) continue;
          const got = (JSON.parse(part.slice(6)) as JsonRpcResponse).result as StreamResponse;
          seen.push(got);
          if (until(got)) { await reader.cancel(); return seen; }
        }
      }
      return seen;
    },
    /** Registers where to be told of changes; a private address comes back as an error. */
    push: (taskId: string, url: string) => rpc("CreateTaskPushNotificationConfig", { taskId, url }),
    /** True when a push to a private address is refused. */
    refusedPrivate: async (taskId: string): Promise<boolean> => (await rpc("CreateTaskPushNotificationConfig", { taskId, url: "https://127.0.0.1/hook" })).error !== undefined,
    /** A service's yes: the answer is the task when a live caller row allows it, else the person_only refusal. */
    async serviceYes(taskId: string, messageId: string): Promise<{ started: boolean; why: string }> {
      const got = (await rpc("SendMessage", { message: { role: "ROLE_USER", parts: [{ text: "yes" }], messageId, taskId } })) as unknown as { result?: { task?: Task }; error?: string | { message: string } };
      const why = typeof got.error === "string" ? got.error : got.error?.message ?? "";
      return { started: !why && got.result?.task?.status.state === "TASK_STATE_SUBMITTED", why };
    },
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
