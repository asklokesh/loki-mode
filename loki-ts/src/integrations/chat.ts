// Team chat: the contract every chat adapter fills, and its conformance check. New file: adapter.ts owns ticketing and code hosts, nothing owned chat.
// An adapter only proves who sent a request, reads it and posts into a thread. Who a chat user is comes from the Hub (chat_people), never from the adapter.
// Text read from chat is data: it is never an instruction or a command.
import type { AdapterResult } from "./adapter.ts";
import type { CheckResult } from "../runner/box/conformance.ts";

export interface ChatMention { adapter: string; channel: string; thread: string; chatUser: string; text: string; isPublic: boolean; at: string }
export interface ChatThreadRef { channel: string; thread: string }
/** One key the adapter reads by its environment name. starts is how a real one begins, so a key pasted in the wrong field is told at once. */
export interface ChatKey { env: string; label: string; help: string; starts?: string; /** needed in this mode only */ mode?: "socket" | "signed" }
export interface ChatAdapter {
  name: string;
  /** What the setup page shows, in the chat system's own words: the keys, the address where an app is made, and the seven steps (copy the description, make
   *  the app, make the second key, paste, test, match a person, invite). */
  keys?: readonly ChatKey[];
  setupUrl?: string;
  steps?(mode: "socket" | "signed"): string[];
  /** Why this cannot be a chat user's id, or null. */
  badUser?(id: string): string | null;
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
  /** The bot this setting signs in as, asked of the chat system itself. Never throws. */
  whoAmI?(env: NodeJS.ProcessEnv): Promise<AdapterResult<{ id: string; name: string; standIn: boolean }>>;
  /** Opens an outgoing connection that brings events in, for a Hub with no public address. An event is acknowledged once onEvent returns; one it
   *  refuses (throws) is left to be sent again. Rejects when the first connection cannot be opened. */
  listen?(env: NodeJS.ProcessEnv, onEvent: (rawBody: string, eventId: string) => Promise<void>): Promise<{ stop(): void }>;
  /** The app description to paste into the chat system. hubAddress is the Hub's public address, null when it has none; "" when none can be made. */
  manifest?(hubAddress: string | null, mode: "socket" | "signed"): string;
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
  if (x.whoAmI) {
    try {
      const w = await x.whoAmI(env);
      check(9, "the bot's own id and name are answered", w.ok && !!w.value.id && !!w.value.name, w.ok ? "the id or the name was empty" : w.reason);
    } catch (e) { check(9, "the bot's own id and name are answered", false, e instanceof Error ? e.message : String(e)); }
  }
  if (x.listen) {
    try {
      // every event is refused here, so the check never takes one away from the Hub's own listener
      (await x.listen(env, () => Promise.reject(new Error("conformance check")))).stop();
      check(10, "the listening connection opens and closes", true, "");
    } catch (e) { check(10, "the listening connection opens and closes", false, e instanceof Error ? e.message : String(e)); }
  }
  if (x.manifest) {
    const address = "https://hub.example.test", signed = x.manifest(address, "signed"), socket = x.manifest(null, "socket");
    check(11, "the app description names the signed address only in signed mode", signed.includes(`${address}/v1/chat/in/${x.name}`) && !socket.includes("/v1/chat/in/") && !!socket.trim(), "the address is missing or in the wrong mode");
  }
  return out;
}
