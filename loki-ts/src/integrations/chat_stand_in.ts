// A small local chat server that behaves like the real one, wrong signatures and slow answers included. New file: the stand-in of the chat.ts contract.
// Stand-in, not run. It signs as the real one does, with the same secret setting, so an unset secret accepts nothing.
import type { ChatAdapter } from "./chat.ts";
import { chatSignedHeaders, chatVerify, readChatEvent, sendWithWait, socketListen } from "../contrib/slack_inbound.ts";

export const STAND_IN_URL_ENV = "LOKI_CHAT_STAND_IN_URL";

export const standInChat: ChatAdapter = {
  name: "stand-in",
  verify: chatVerify,
  signed: chatSignedHeaders,
  read: (rawBody) => readChatEvent("stand-in", rawBody),
  async post(thread, text, env) {
    const url = env[STAND_IN_URL_ENV] ?? "";
    if (!url) return { ok: false, reason: `${STAND_IN_URL_ENV} is not set`, retryable: false };
    try {
      const r = await sendWithWait(() => fetch(`${url}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...thread, text }) }));
      return r.ok ? { ok: true, value: undefined } : { ok: false, reason: `HTTP ${r.status}`, retryable: r.status === 429 || r.status >= 500 };
    } catch { return { ok: false, reason: "the stand-in chat server did not answer", retryable: true }; }
  },
  async whoAmI(env) {
    const url = env[STAND_IN_URL_ENV] ?? "";
    if (!url) return { ok: false, reason: `${STAND_IN_URL_ENV} is not set`, retryable: false };
    try {
      const r = await sendWithWait(() => fetch(`${url}/whoami`, { method: "POST" }));
      if (!r.ok) return { ok: false, reason: `HTTP ${r.status}`, retryable: r.status === 429 || r.status >= 500 };
      const j = (await r.json()) as { id: string; name: string };
      return { ok: true, value: { id: j.id, name: j.name, standIn: true } };
    } catch { return { ok: false, reason: "the stand-in chat server did not answer", retryable: true }; }
  },
  async listen(env, onEvent) {
    const url = env[STAND_IN_URL_ENV] ?? "";
    if (!url) throw new Error(`${STAND_IN_URL_ENV} is not set`);
    return socketListen(() => Promise.resolve(`${url.replace(/^http/, "ws")}/socket`), onEvent);
  },
  manifest: (hubAddress, mode) =>
    `# Stand-in, not a real chat system.\nmode: ${mode}\n${mode === "signed" && hubAddress ? `request_url: ${hubAddress}/v1/chat/in/stand-in\n` : ""}`,
};

export interface StandInMention { user: string; text: string; channel?: string; thread?: string; private?: boolean; wrongSignature?: boolean }
export interface StandInServer {
  url: string;
  posts: { channel: string; thread: string; text: string }[];
  /** Sends a mention to the Hub as the chat system would. */
  mention(hubUrl: string, m: StandInMention): Promise<Response>;
  /** Sends one event over the listening connections; times above 1 repeats it under the same event_id. */
  emit(m: StandInMention, times?: number): void;
  /** The envelope ids that were acknowledged. */
  acked: string[];
  stop(): void;
}
/** delayMs makes every answer slow; rateLimited makes that many next calls answer 429 with a Retry-After of one second. */
export function startStandInChat(env: NodeJS.ProcessEnv, o: { delayMs?: number; rateLimited?: number; port?: number } = {}): StandInServer {
  const posts: StandInServer["posts"] = [];
  const acked: string[] = [];
  const sockets = new Set<{ send(data: string): unknown }>();
  let n = 0, limited = o.rateLimited ?? 0;
  const event = (m: StandInMention): { event_id: string; body: string } => {
    const ts = `${Math.floor(Date.now() / 1000)}.${String(++n).padStart(6, "0")}`;
    return { event_id: `standin-${ts}`, body: JSON.stringify({ type: "event_callback", event_id: `standin-${ts}`, event: { type: "app_mention", channel: m.channel ?? "C0PUBLIC", channel_type: m.private ? "group" : "channel", ts, thread_ts: m.thread, user: m.user, text: `<@U0LOKI> ${m.text}` } }) };
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: o.port ?? 0,
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/socket") return srv.upgrade(req, { data: undefined }) ? undefined : new Response("not a socket", { status: 400 });
      if (o.delayMs) await Bun.sleep(o.delayMs);
      if (req.method !== "POST" || (path !== "/post" && path !== "/whoami")) return new Response("not found", { status: 404 });
      if (limited > 0) { limited -= 1; return new Response("rate limited", { status: 429, headers: { "retry-after": "1" } }); }
      if (path === "/whoami") return Response.json({ id: "U0LOKI", name: "loki-stand-in" });
      posts.push((await req.json()) as StandInServer["posts"][number]);
      return Response.json({ ok: true });
    },
    websocket: {
      open: (ws) => { sockets.add(ws); ws.send(JSON.stringify({ type: "hello" })); },
      close: (ws) => { sockets.delete(ws); },
      message: (_ws, data) => { try { const id = (JSON.parse(String(data)) as { envelope_id?: string }).envelope_id; if (id) acked.push(id); } catch { /* not an acknowledgement */ } },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    posts,
    acked,
    mention(hubUrl, m) {
      const { body } = event(m);
      // a wrong signature is one made for another body
      const headers = chatSignedHeaders(m.wrongSignature ? `${body} ` : body, env);
      return fetch(`${hubUrl}/v1/chat/in/stand-in`, { method: "POST", headers, body });
    },
    emit(m, times = 1) {
      const { event_id, body } = event(m);
      for (let i = 0; i < times; i++) for (const ws of sockets) ws.send(JSON.stringify({ envelope_id: `${event_id}-${i}`, payload: JSON.parse(body) }));
    },
    stop: () => { void server.stop(true); },
  };
}
