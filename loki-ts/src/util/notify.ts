// The one notifier: the channels (webhook, email, slack, teams and the screen of this computer) behind one seat. A notice's link opens a Hub page and never decides anything:
// no token, no query, no answer. There is no receive and no answer call here. A channel is set when its address is set; a failure is recorded with one
// plain sentence and the next channel is still tried. No address, key or secret reaches any note.
import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { partOff, offSentence } from "./parts_off.ts";
import { redactSecrets } from "./redact.ts";
import { sendMail } from "./notify_email.ts";

export type Delivery = "delivered" | "failed" | "unknown";
/** extra: the exact body today's webhook or Slack message carries, when the caller has one; the other channels build theirs from the lines. */
export interface Notice { id: string; kind: "question" | "finished" | "blocked" | "pr_opened" | "alarm" | "test"; title: string; lines: [name: string, text: string][]; link: string | null; extra?: { webhook?: Record<string, unknown>; slack?: unknown } }
export interface Notifier { readonly channel: string; address(env: NodeJS.ProcessEnv): string | null; where(env: NodeJS.ProcessEnv): string; /** what is still missing when only half of its settings are there */ missing?(env: NodeJS.ProcessEnv): string | null; send(to: string, notice: Notice, env: NodeJS.ProcessEnv): Promise<{ outcome: Delivery; note: string }> }
export interface NoticeRecord { channel: string; outcome: Delivery; note: string; at: string; stand_in: boolean }

/** The Hub names its pages after the # (#needs/answer), so that part stays when it is a page of the Hub and is dropped when it is anything else. */
const PAGE = /^#(needs|work|repos?|deploys|montrics|settings|runs?|goal)(\/[A-Za-z0-9_.:-]+)*(\?run=[A-Za-z0-9_.:%~-]+\/[A-Za-z0-9_.:%~-]+|\?proposal=[A-Za-z0-9_-]+)?$/;
/** The Hub page address and nothing else: no user, no query, no other fragment. A link that is not http or https is dropped. */
export function cleanLink(link: string | null | undefined): string | null {
  if (!link) return null;
  try { const u = new URL(link); if (u.protocol !== "http:" && u.protocol !== "https:") return null; u.username = ""; u.password = ""; u.search = ""; if (!PAGE.test(u.hash)) u.hash = ""; return u.toString(); } catch { return null; }
}
const text = (n: Notice): string => [n.title, "", ...n.lines.map(([a, b]) => `${a}: ${b}`), ...(n.link ? ["", n.link] : [])].join("\n");
const loopback = (a: string): boolean => { try { return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(new URL(a).hostname); } catch { return false; } };

async function post(url: string, body: string, headers: Record<string, string>): Promise<{ outcome: Delivery; note: string }> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, redirect: "manual" });
    return r.status >= 200 && r.status < 300 ? { outcome: "delivered", note: "the address took the message" } : { outcome: "failed", note: `the address answered ${r.status}, so the message was not taken` };
  } catch { return { outcome: "failed", note: "the address could not be reached" }; }
}

/** The signature headers of a webhook body. x-loki-signature covers the body only, so it does not show how old a message is; webhook-id, webhook-timestamp and
 *  webhook-signature follow the Standard Webhooks form (v1, HMAC-SHA256 over id.timestamp.body, base64; a key that starts with whsec_ is base64 after that word). */
export function webhookHeaders(secret: string, id: string, body: string, nowSec = Math.floor(Date.now() / 1000)): Record<string, string> {
  const mac = (s: string, key: string | Buffer = secret): ReturnType<typeof createHmac> => createHmac("sha256", key).update(s);
  return { "x-loki-signature": `sha256=${mac(body).digest("hex")}`, "webhook-id": id, "webhook-timestamp": String(nowSec), "webhook-signature": `v1,${mac(`${id}.${nowSec}.${body}`, secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : secret).digest("base64")}` };
}

const slackUrl = (env: NodeJS.ProcessEnv): string | null => env[env.LOKI_SLACK_WEBHOOK_ENV || "LOKI_SLACK_WEBHOOK_URL"] || null;

/** Text for the screen: an argument of the program that shows it, never a part of a script or a shell line. */
const shown = (t: string): string => t.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 200);
function show(title: string, body: string, env: NodeJS.ProcessEnv): Promise<{ outcome: Delivery; note: string }> {
  const [program, args]: [string, string[]] = process.platform === "darwin"
    ? ["osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", "--", title, body]]
    : ["notify-send", ["--", title, body]];
  return new Promise((done) => {
    execFile(program, args, { env, timeout: notifyTimeoutMs(env) }, (err) => done(err ? { outcome: "failed", note: `${program} did not show the notice` } : { outcome: "delivered", note: "the notice was shown on the screen" }));
  });
}

export const NOTIFIERS: Record<string, Notifier> = {
  webhook: {
    channel: "webhook",
    address: (env) => (env.LOKI_WEBHOOK_URL && env.LOKI_WEBHOOK_SECRET ? env.LOKI_WEBHOOK_URL : null),
    missing: (env) => (env.LOKI_WEBHOOK_URL && !env.LOKI_WEBHOOK_SECRET ? "LOKI_WEBHOOK_URL is set and LOKI_WEBHOOK_SECRET is not; messages are signed with it, so none is sent without it" : null),
    where: () => "LOKI_WEBHOOK_URL holds the address and LOKI_WEBHOOK_SECRET holds the key that signs each message",
    async send(to, n, env) {
      const body = JSON.stringify(n.extra?.webhook ?? { schema_version: 1, source: "loki-mode", event: n.kind, timestamp: new Date().toISOString(), title: n.title, lines: Object.fromEntries(n.lines), link: n.link });
      return post(to, body, webhookHeaders(env.LOKI_WEBHOOK_SECRET ?? "", n.id, body));
    },
  },
  email: {
    channel: "email",
    address: (env) => (env.LOKI_SMTP_URL && env.LOKI_NOTIFY_EMAIL_TO ? env.LOKI_SMTP_URL : null),
    missing: (env) => (env.LOKI_SMTP_URL && !env.LOKI_NOTIFY_EMAIL_TO ? "LOKI_SMTP_URL is set and LOKI_NOTIFY_EMAIL_TO is not, so there is nobody to send to" : null),
    where: () => "LOKI_SMTP_URL holds the mail server (with the sign-in, when it needs one), LOKI_NOTIFY_EMAIL_TO who gets the mail and LOKI_NOTIFY_EMAIL_FROM who it is from",
    send: (to, n, env) => sendMail(to, { from: env.LOKI_NOTIFY_EMAIL_FROM || "loki@localhost", to: (env.LOKI_NOTIFY_EMAIL_TO ?? "").split(",").map((x) => x.trim()).filter(Boolean), subject: n.title, title: n.title, lines: n.lines, link: n.link }),
  },
  slack: {
    channel: "slack",
    address: (env) => slackUrl(env),
    where: () => "LOKI_SLACK_WEBHOOK_URL holds the address (or LOKI_SLACK_WEBHOOK_ENV names the setting that does)",
    send: (to, n) => post(to, JSON.stringify(n.extra?.slack ?? { text: n.title, attachments: [{ color: n.kind === "finished" ? "#36a64f" : "#ff9800", text: text({ ...n, title: "" }).trim(), footer: "Loki Mode", ts: Math.floor(Date.now() / 1000) }] }), {}),
  },
  teams: {
    channel: "teams",
    address: (env) => env.LOKI_TEAMS_WEBHOOK_URL || null,
    where: () => "LOKI_TEAMS_WEBHOOK_URL holds the address",
    send: (to, n) => post(to, JSON.stringify({ text: [n.title, ...n.lines.map(([a, b]) => `${a}: ${b}`), ...(n.link ? [n.link] : [])].join("\n\n") }), {}),
  },
  desktop: {
    channel: "desktop",
    address: (env) => (!/^(0|false|off|no)$/i.test(env.LOKI_NOTIFY_DESKTOP ?? "") && process.stdout.isTTY === true && !env.CI && (process.platform === "darwin" || (process.platform === "linux" && !!(env.DISPLAY || env.WAYLAND_DISPLAY))) ? "this computer" : null),
    where: () => "on by default in a terminal on a computer with a screen; LOKI_NOTIFY_DESKTOP=0 turns it off",
    send: (_to, n, env) => show(shown(n.title), shown(n.lines[0]?.[1] ?? ""), env),
  },
};
export const notifier = (channel: string): Notifier | null => NOTIFIERS[channel] ?? null;

/** True when at least one channel is set and not turned off. */
export const anyChannelSet = (env: NodeJS.ProcessEnv = process.env): boolean => Object.values(NOTIFIERS).some((n) => n.address(env) && !partOff(`notices/${n.channel}`, env));

/** Channels a person set that send nothing, and why: one that was removed, or one with half of its settings. */
export const silentChannels = (env: NodeJS.ProcessEnv = process.env): { channel: string; note: string }[] => Object.values(NOTIFIERS).flatMap((n) => {
  const note = n.address(env) ? (partOff(`notices/${n.channel}`, env) ? `it is set, and ${offSentence(`notices/${n.channel}`)}` : null) : n.missing?.(env) ?? null;
  return note ? [{ channel: n.channel, note }] : [];
});

/** How long one notice may take: LOKI_E10_NOTIFY_TIMEOUT_MS. Only a finite positive value is honored; negative, zero, NaN or junk fall back to 5000. */
export function notifyTimeoutMs(env: NodeJS.ProcessEnv): number {
  const n = Number(env.LOKI_E10_NOTIFY_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 5000;
}

async function one(n: Notifier, notice: Notice, env: NodeJS.ProcessEnv): Promise<NoticeRecord> {
  const to = n.address(env) ?? "", at = new Date().toISOString(), stand_in = loopback(to);
  let r: { outcome: Delivery; note: string };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = notifyTimeoutMs(env);
  try {
    r = await Promise.race([n.send(to, notice, env), new Promise<typeof r>((d) => { timer = setTimeout(() => d({ outcome: "unknown", note: `no answer came in ${wait / 1000} seconds (LOKI_E10_NOTIFY_TIMEOUT_MS sets how long Loki waits)` }), wait); })]);
  } catch { r = { outcome: "failed", note: "the send stopped before it finished" }; } finally { clearTimeout(timer); }
  const secrets = [to, env.LOKI_WEBHOOK_SECRET, env.LOKI_SMTP_URL, env.LOKI_NOTIFY_EMAIL_TO].filter((s): s is string => !!s && s.length > 3);
  const note = redactSecrets(secrets.reduce((t, s) => t.split(s).join("[hidden]"), r.note));
  return { channel: n.channel, outcome: r.outcome, note, at, stand_in };
}

/** The ids a notice belongs to, for the Hub's record. A null is null, never made up. */
export interface NoticeIds { source_id: string | null; run_id: string | null; goal: string | null; work: string | null; session: string | null; trace_id: string | null }
/** A question and a blocked run are asked once, of a person, in the order they chose. Everything else is a report and goes to every set channel. */
export const ASKS: readonly Notice["kind"][] = ["question", "blocked"];
/** The kinds the Hub sends, to where each person chose. */
export const VIA_HUB: readonly Notice["kind"][] = ["question", "blocked", "pr_opened", "finished"];

/** The channels that are set and not turned off, in the order LOKI_NOTIFY_ORDER names (a comma list), else the order of NOTIFIERS. */
export function noticeOrder(env: NodeJS.ProcessEnv = process.env): string[] {
  const named = (env.LOKI_NOTIFY_ORDER ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const want = named.length > 0 ? named : Object.keys(NOTIFIERS);
  return [...new Set(want)].filter((c) => { const n = NOTIFIERS[c]; return !!n && !!n.address(env) && !partOff(`notices/${c}`, env); });
}

/** One channel at a time, in the order given; stops at the first that delivers. A failed or unknown try goes on to the next. Every try is in the answer. */
export async function sendOnce(notice: Notice, order: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<NoticeRecord[]> {
  const n = { ...notice, link: cleanLink(notice.link) }, out: NoticeRecord[] = [];
  for (const c of order) {
    const x = NOTIFIERS[c];
    if (!x || !x.address(env) || partOff(`notices/${c}`, env)) continue;
    const r = await one(x, n, env);
    out.push(r);
    if (r.outcome === "delivered") break;
  }
  return out;
}

/** The same question twice is one; a new question of the same run is another. */
export function questionKey(notice: Notice): string {
  return `${notice.id}:${createHash("sha256").update(notice.lines.map(([a, b]) => `${a}\n${b}`).join("\n")).digest("hex").slice(0, 16)}`;
}

/** How long an ask may take in all: it tries one channel after the other, each for as long as one notice may take, so a silent first channel never keeps the next from its try. */
export const askTimeoutMs = (env: NodeJS.ProcessEnv): number => (Object.keys(NOTIFIERS).length + 1) * notifyTimeoutMs(env);

/** Hands an ask to the Hub, which keeps the record and sends it once to where each person chose. Null when there is no Hub, LOKI_CONTROL=0, or any answer but 200:
 *  the run then sends by itself. */
export async function hubSend(notice: Notice, ids: NoticeIds, env: NodeJS.ProcessEnv = process.env): Promise<NoticeRecord[] | null> {
  if (env.LOKI_CONTROL === "0") return null;
  try {
    const hub = await (await import("../../../packages/control-plane/src/shipper/discover.ts")).discoverControlUrl(env);
    if (!hub) return null;
    const r = await fetch(`${hub.replace(/\/+$/, "")}/v1/notices/send`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(await import("./credential_env.ts")).hubHeaders(env, hub) },
      body: JSON.stringify({ notice: { ...notice, link: cleanLink(notice.link) }, ids }),
      signal: AbortSignal.timeout(askTimeoutMs(env)),
    });
    if (r.status !== 200) return null;
    const j = (await r.json()) as { records?: unknown };
    return Array.isArray(j.records) ? (j.records as NoticeRecord[]) : null;
  } catch { return null; }
}

/** A kind in VIA_HUB goes to the Hub first, and the Hub's answer is then the whole answer. Otherwise a question or a blocked notice goes through the channels in
 *  order, stopping at the first that delivers, and every other kind goes to every set channel, each tried once; a failure is recorded and the others are still tried.
 *  Nothing answers by itself after a wait. */
export async function sendNotice(notice: Notice, env: NodeJS.ProcessEnv = process.env, ids?: NoticeIds): Promise<NoticeRecord[]> {
  const viaHub = ids && VIA_HUB.includes(notice.kind) ? await hubSend(notice, ids, env) : null;
  if (viaHub) return viaHub;
  if (ASKS.includes(notice.kind)) return sendOnce(notice, noticeOrder(env), env);
  const n = { ...notice, link: cleanLink(notice.link) };
  return Promise.all(Object.values(NOTIFIERS).filter((x) => x.address(env) && !partOff(`notices/${x.channel}`, env)).map((x) => one(x, n, env)));
}

/** A test notice through each channel that is set, or through the one named (a named channel that is off or not set says so). */
export async function testNotice(env: NodeJS.ProcessEnv = process.env, channel?: string): Promise<NoticeRecord[]> {
  const link = cleanLink(await (await import("../../../packages/control-plane/src/shipper/discover.ts")).needsYouLink(env).catch(() => null));
  const notice: Notice = { id: `test_${randomUUID()}`, kind: "test", title: "Loki test notice", link, lines: [["Done", "this is a test, nothing ran"], ["Left", "nothing"], ["Who", "nobody"], ["Next", "nothing to do"]] };
  if (!channel) return sendNotice(notice, env);
  const n = notifier(channel), at = new Date().toISOString();
  if (!n) return [{ channel, outcome: "failed", note: `there is no channel called ${channel}; the channels are ${Object.keys(NOTIFIERS).join(", ")}`, at, stand_in: false }];
  if (partOff(`notices/${channel}`, env)) return [{ channel, outcome: "failed", note: offSentence(`notices/${channel}`), at, stand_in: false }];
  if (!n.address(env)) return [{ channel, outcome: "failed", note: n.missing?.(env) ?? `${channel} is not set: ${n.where(env)}`, at, stand_in: false }];
  return [await one(n, notice, env)];
}
