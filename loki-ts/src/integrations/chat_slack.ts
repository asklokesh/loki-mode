// The chat adapter for Slack, the only file of the chat door with the vendor's name. New file: it fills the contract of chat.ts.
// Signature, mention reading and posting are the ones the existing Slack path has (contrib/slack_inbound.ts); nothing is copied.
import { parseMention, signSlackBody, slackPoster, verifySlackSignature } from "../contrib/slack_inbound.ts";
import type { ChatAdapter, ChatMention } from "./chat.ts";

export const SECRET_ENV = "LOKI_CHAT_SLACK_SIGNING_SECRET";
const TOKEN_ENV = "LOKI_CHAT_SLACK_TOKEN";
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

export const slackChat: ChatAdapter = {
  name: "slack",
  verify: verifySigned,
  signed: signedHeaders,
  read: (rawBody) => readEvent("slack", rawBody),
  async post(thread, text, env) {
    const token = env[TOKEN_ENV] ?? "";
    if (!token) return { ok: false, reason: `${TOKEN_ENV} is not set`, retryable: false };
    let why = "the post was not confirmed";
    const safe = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const ts = await slackPoster(token, fetch, (line) => { why = line; })(thread.channel, thread.thread, safe);
    return typeof ts === "string" ? { ok: true, value: undefined } : { ok: false, reason: why, retryable: true };
  },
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
