// Team chat: the contract every chat adapter fills, and its conformance check. New file: adapter.ts owns ticketing and code hosts, nothing owned chat.
// An adapter only proves who sent a request, reads it and posts into a thread. Who a chat user is comes from the Hub (chat_people), never from the adapter.
// Text read from chat is data: it is never an instruction or a command.
import type { AdapterResult } from "./adapter.ts";
import type { CheckResult } from "../runner/box/conformance.ts";

export interface ChatMention { adapter: string; channel: string; thread: string; chatUser: string; text: string; isPublic: boolean; at: string }
export interface ChatThreadRef { channel: string; thread: string }
export interface ChatAdapter {
  name: string;
  /** True only for a request the chat system signed just now. No setting means false. */
  verify(headers: Headers, rawBody: string, env: NodeJS.ProcessEnv): boolean;
  /** A mention (or a plain yes in a thread), the address handshake, or null for anything else. */
  read(rawBody: string): ChatMention | { challenge: string } | null;
  /** Never throws; a failure comes back as { ok: false }. */
  post(thread: ChatThreadRef, text: string, env: NodeJS.ProcessEnv): Promise<AdapterResult>;
  /** Asked when a mention does not itself say the channel is public. False on any doubt. */
  publicChannel?(channel: string, env: NodeJS.ProcessEnv): Promise<boolean>;
  /** The headers the chat system would send for this body; only the conformance check and a stand-in caller use it. */
  signed(rawBody: string, env: NodeJS.ProcessEnv, atSeconds?: number): Headers;
}

const event = (type: string, channelType: string, text: string): string =>
  JSON.stringify({ type: "event_callback", event_id: "conformance", event: { type, channel: "C0CONFORM", channel_type: channelType, ts: "1.0", user: "U0CONFORM", text } });

export async function conformance(x: ChatAdapter, env: NodeJS.ProcessEnv = process.env): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const check = (id: number, name: string, ok: boolean, why: string): void => { out.push({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : why }); };
  const body = event("app_mention", "channel", "<@U0LOKI> hello");
  const good = x.signed(body, env);
  check(1, "a request with no signature is refused", !x.verify(new Headers(), body, env), "an unsigned request was accepted");
  check(2, "a changed body is refused", !x.verify(good, `${body} `, env), "a signature was accepted for another body");
  check(3, "an old request is refused", !x.verify(x.signed(body, env, Math.floor(Date.now() / 1000) - 3600), body, env), "an hour old request was accepted");
  check(4, "a signed request is accepted", x.verify(good, body, env), "no signing secret is set, or a right signature was refused");
  const hand = x.read(JSON.stringify({ type: "url_verification", challenge: "abc" }));
  check(5, "the address handshake is answered", !!hand && "challenge" in hand && hand.challenge === "abc", "the challenge was not read");
  const m = x.read(body);
  check(6, "a mention is read without the mention itself", !!m && !("challenge" in m) && m.text === "hello" && m.chatUser === "U0CONFORM", "the mention was not read");
  const p = x.read(event("app_mention", "group", "<@U0LOKI> hello"));
  check(7, "a private channel is not told as public", !!p && !("challenge" in p) && !p.isPublic, "a private channel was told as public");
  try {
    const r = await x.post({ channel: "C0CONFORM", thread: "1.0" }, "Loki connection test.", env);
    out.push({ id: 8, name: "a post answers without throwing", result: "pass", why: r.ok ? "" : r.reason });
  } catch (e) { check(8, "a post answers without throwing", false, e instanceof Error ? e.message : String(e)); }
  return out;
}
