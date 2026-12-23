// A small local chat server that behaves like the real one, wrong signatures and slow answers included. New file: the stand-in of the chat.ts contract.
// Stand-in, not run. It signs as the real one does, with the same secret setting, so an unset secret accepts nothing.
import type { ChatAdapter } from "./chat.ts";
import { chatSignedHeaders, chatVerify, readChatEvent } from "../contrib/slack_inbound.ts";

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
      const r = await fetch(`${url}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...thread, text }) });
      return r.ok ? { ok: true, value: undefined } : { ok: false, reason: `HTTP ${r.status}`, retryable: r.status >= 500 };
    } catch { return { ok: false, reason: "the stand-in chat server did not answer", retryable: true }; }
  },
};

export interface StandInMention { user: string; text: string; channel?: string; thread?: string; private?: boolean; wrongSignature?: boolean }
export interface StandInServer {
  url: string;
  posts: { channel: string; thread: string; text: string }[];
  /** Sends a mention to the Hub as the chat system would. */
  mention(hubUrl: string, m: StandInMention): Promise<Response>;
  stop(): void;
}
export function startStandInChat(env: NodeJS.ProcessEnv, o: { delayMs?: number; port?: number } = {}): StandInServer {
  const posts: StandInServer["posts"] = [];
  let n = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: o.port ?? 0,
    async fetch(req) {
      if (o.delayMs) await Bun.sleep(o.delayMs);
      if (req.method !== "POST" || new URL(req.url).pathname !== "/post") return new Response("not found", { status: 404 });
      posts.push((await req.json()) as StandInServer["posts"][number]);
      return Response.json({ ok: true });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    posts,
    mention(hubUrl, m) {
      const ts = `${Math.floor(Date.now() / 1000)}.${String(++n).padStart(6, "0")}`;
      const body = JSON.stringify({ type: "event_callback", event_id: `standin-${ts}`, event: { type: "app_mention", channel: m.channel ?? "C0PUBLIC", channel_type: m.private ? "group" : "channel", ts, thread_ts: m.thread, user: m.user, text: `<@U0LOKI> ${m.text}` } });
      // a wrong signature is one made for another body
      const headers = chatSignedHeaders(m.wrongSignature ? `${body} ` : body, env);
      return fetch(`${hubUrl}/v1/chat/in/stand-in`, { method: "POST", headers, body });
    },
    stop: () => { void server.stop(true); },
  };
}
