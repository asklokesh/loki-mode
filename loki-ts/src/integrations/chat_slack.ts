// The chat adapter for Slack, the only file of the chat door with the vendor's name. New file: it fills the contract of chat.ts.
// Signature and mention reading are the ones the existing Slack path has (contrib/slack_inbound.ts); nothing is copied.
// Every method, field, header and scope name below is from these pages:
//   app manifests        https://docs.slack.dev/reference/app-manifest
//   Socket Mode          https://docs.slack.dev/apis/events-api/using-socket-mode
//                        https://docs.slack.dev/reference/methods/apps.connections.open (scope connections:write)
//   Events API, retries  https://docs.slack.dev/apis/events-api (x-slack-retry-num, x-slack-retry-reason; a repeat carries the same event_id)
//   verifying requests   https://docs.slack.dev/authentication/verifying-requests-from-slack
//   rate limits          https://docs.slack.dev/apis/web-api/rate-limits (429 with Retry-After in seconds)
//   posting in a thread  https://docs.slack.dev/reference/methods/chat.postMessage
//   who the bot is       https://docs.slack.dev/reference/methods/auth.test
//   events and scopes    https://docs.slack.dev/reference/events/app_mention, https://docs.slack.dev/reference/events/message.channels,
//                        https://docs.slack.dev/reference/methods/conversations.info
import { parseMention, signSlackBody, verifySlackSignature } from "../contrib/slack_inbound.ts";
import type { ChatAdapter, ChatMention } from "./chat.ts";

export const SECRET_ENV = "LOKI_CHAT_SLACK_SIGNING_SECRET";
export const TOKEN_ENV = "LOKI_CHAT_SLACK_TOKEN";
export const APP_TOKEN_ENV = "LOKI_CHAT_SLACK_APP_TOKEN";
const API = "https://slack.com/api";
/** Pause before a dropped listening connection is opened again. */
const REOPEN_MS = 5000;
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function verifySigned(headers: Headers, rawBody: string, env: NodeJS.ProcessEnv): boolean {
  return verifySlackSignature(env[SECRET_ENV] ?? "", headers.get("x-slack-request-timestamp") ?? "", rawBody, headers.get("x-slack-signature") ?? "");
}
export function signedHeaders(rawBody: string, env: NodeJS.ProcessEnv, atSeconds: number = Math.floor(Date.now() / 1000)): Headers {
  return new Headers({ "content-type": "application/json", "x-slack-request-timestamp": String(atSeconds), "x-slack-signature": signSlackBody(env[SECRET_ENV] ?? "", String(atSeconds), rawBody) });
}
export function readEvent(adapter: string, rawBody: string): ChatMention | { challenge: string } | null {
  let p: Record<string, unknown>;
  try { p = rec(JSON.parse(rawBody)); } catch { return null; }
  if (p.type === "url_verification") return { challenge: str(p.challenge) };
  if (p.type !== "event_callback") return null;
  const e = rec(p.event), text = parseMention(str(e.text));
  if (!text || e.bot_id || !str(e.user) || !str(e.channel) || !str(e.ts)) return null;
  // a reply without a mention counts only when it is the plain yes a plan waits for
  if (e.type !== "app_mention" && !(e.type === "message" && !e.subtype && str(e.thread_ts) && /^yes[.!]?$/i.test(text))) return null;
  return { adapter, channel: str(e.channel), thread: str(e.thread_ts) || str(e.ts), chatUser: str(e.user), text, isPublic: e.channel_type === "channel", at: new Date(Number(str(e.ts)) * 1000 || 0).toISOString() };
}

/** One call. On a 429 it waits as long as Retry-After says, then sends once more. */
export async function sendWithWait(send: () => Promise<Response>): Promise<Response> {
  const first = await send();
  const wait = Number(first.headers.get("retry-after") ?? "");
  if (first.status !== 429 || !Number.isFinite(wait) || wait < 0) return first;
  await Bun.sleep(wait * 1000);
  return send();
}

type Opener = () => Promise<string>;
/** The listening loop: open an address, take envelopes, acknowledge each by its envelope_id, open again when the connection ends. */
export async function socketListen(open: Opener, onEvent: (rawBody: string, eventId: string) => Promise<void>): Promise<{ stop(): void }> {
  let stopped = false, socket: WebSocket | null = null;
  const again = (): void => { if (!stopped) setTimeout(() => { if (!stopped) connect().catch(again); }, REOPEN_MS); };
  const connect = async (): Promise<void> => {
    const url = await open();
    if (stopped) return;
    const ws = new WebSocket(url);
    socket = ws;
    ws.onmessage = (ev: MessageEvent) => {
      let m: Record<string, unknown>;
      try { m = rec(JSON.parse(String(ev.data))); } catch { return; }
      if (m.type === "disconnect") {
        if (m.reason === "link_disabled") stopped = true;
        if (m.reason !== "warning") ws.close();
        return;
      }
      const envelope = str(m.envelope_id), payload = rec(m.payload);
      if (!envelope) return;
      const took = payload.type === "event_callback" ? onEvent(JSON.stringify(payload), str(payload.event_id) || envelope) : Promise.resolve();
      took.then(() => ws.send(JSON.stringify({ envelope_id: envelope })), () => { /* not acknowledged, so it is sent again */ });
    };
    ws.onclose = again;
  };
  await connect();
  return { stop: () => { stopped = true; socket?.close(); } };
}

const api = async (method: string, token: string, init: { type: string; body?: string }): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; reason: string; retryable: boolean }> => {
  try {
    const r = await sendWithWait(() => fetch(`${API}/${method}`, { method: "POST", headers: { "content-type": init.type, authorization: `Bearer ${token}` }, body: init.body }));
    const j = rec(await r.json().catch(() => null));
    if (r.ok && j.ok === true) return { ok: true, value: j };
    return { ok: false, reason: `${method} was refused: ${str(j.error) || `HTTP ${r.status}`}`, retryable: r.status === 429 || r.status >= 500 };
  } catch { return { ok: false, reason: `${method} did not answer`, retryable: true }; }
};

function manifestText(hubAddress: string | null, mode: "socket" | "signed"): string {
  const url = hubAddress ? `${hubAddress.replace(/\/+$/, "")}/v1/chat/in/slack` : null;
  return [
    ...(mode === "socket" ? ["# After the app is made: create an app level token with the scope connections:write."] : url ? [] : ["# This Hub has no public address. Signed mode needs one; use socket mode, or give the Hub an https address."]),
    "display_information:",
    "  name: Loki",
    "features:",
    "  bot_user:",
    "    display_name: Loki",
    "oauth_config:",
    "  scopes:",
    "    bot:",
    "      - app_mentions:read",
    "      - channels:history",
    "      - channels:read",
    "      - chat:write",
    "settings:",
    "  event_subscriptions:",
    ...(mode === "signed" && url ? [`    request_url: ${url}`] : []),
    "    bot_events:",
    "      - app_mention",
    "      - message.channels",
    `  socket_mode_enabled: ${mode === "socket"}`,
    "",
  ].join("\n");
}

export const slackChat: ChatAdapter = {
  name: "slack",
  verify: verifySigned,
  signed: signedHeaders,
  read: (rawBody) => readEvent("slack", rawBody),
  async post(thread, text, env) {
    const token = env[TOKEN_ENV] ?? "";
    if (!token) return { ok: false, reason: `${TOKEN_ENV} is not set`, retryable: false };
    const safe = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const r = await api("chat.postMessage", token, { type: "application/json; charset=utf-8", body: JSON.stringify({ channel: thread.channel, thread_ts: thread.thread, text: safe }) });
    return r.ok ? { ok: true, value: undefined } : r;
  },
  async whoAmI(env) {
    const token = env[TOKEN_ENV] ?? "";
    if (!token) return { ok: false, reason: `${TOKEN_ENV} is not set`, retryable: false };
    const r = await api("auth.test", token, { type: "application/x-www-form-urlencoded" });
    return r.ok ? { ok: true, value: { id: str(r.value.user_id), name: str(r.value.user), standIn: false } } : r;
  },
  async listen(env, onEvent) {
    const token = env[APP_TOKEN_ENV] ?? "";
    if (!token) throw new Error(`${APP_TOKEN_ENV} is not set`);
    return socketListen(async () => {
      const r = await api("apps.connections.open", token, { type: "application/x-www-form-urlencoded" });
      if (!r.ok) throw new Error(r.reason);
      return str(r.value.url);
    }, onEvent);
  },
  manifest: manifestText,
  async publicChannel(channel, env) {
    const token = env[TOKEN_ENV] ?? "";
    if (!token) return false;
    try {
      const r = await fetch(`https://slack.com/api/conversations.info?channel=${encodeURIComponent(channel)}`, { headers: { authorization: `Bearer ${token}` } });
      const j = rec(await r.json()), c = rec(j.channel);
      return j.ok === true && c.is_channel === true && c.is_private === false;
    } catch { return false; }
  },
};
