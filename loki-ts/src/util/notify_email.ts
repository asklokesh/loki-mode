// The one sender of mail: plain SMTP on node:net and node:tls for LOKI_SMTP_URL. Nothing else in the engine speaks SMTP.
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { randomUUID } from "node:crypto";

export interface Mail { from: string; to: string[]; subject: string; lines: [string, string][]; title: string; link: string | null }
type Reply = { code: number; text: string };

const oneLine = (s: string): string => s.replace(/[\r\n]+/g, " ").trim();
/** The message: plain text, the title, the four lines, and the link on its own line. */
export function mailText(m: Mail, now = new Date()): string {
  const head = [`From: ${oneLine(m.from)}`, `To: ${m.to.map(oneLine).join(", ")}`, `Subject: ${oneLine(m.subject)}`, `Date: ${now.toUTCString()}`, `Message-ID: <${randomUUID()}@loki.local>`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit"];
  const body = [oneLine(m.title), "", ...m.lines.map(([n, t]) => `${n}: ${oneLine(t)}`), ...(m.link ? ["", m.link] : [])];
  return [...head, "", ...body].join("\r\n");
}

function reader(sock: Socket): (() => Promise<Reply>) & { detach(): void; swap(s: Socket): void } {
  let buf = "", wake: (() => void) | null = null, dead: Error | null = null, off: () => void = () => {};
  const attach = (s: Socket): void => {
    const d = (c: Buffer): void => { buf += c.toString("utf8"); wake?.(); }, e = (x: Error): void => { dead = x; wake?.(); }, c = (): void => { dead ??= new Error("closed"); wake?.(); };
    s.on("data", d); s.on("error", e); s.on("close", c);
    off = () => { s.off("data", d); s.off("error", e); s.off("close", c); };
  };
  attach(sock);
  const take = (): Reply | null => {
    const lines = buf.split("\r\n");
    for (let i = 0; i < lines.length - 1; i++) { const l = lines[i]!; if (/^\d{3} /.test(l) || /^\d{3}$/.test(l)) { buf = lines.slice(i + 1).join("\r\n"); return { code: Number(l.slice(0, 3)), text: lines.slice(0, i + 1).map((x) => x.slice(4)).join("\n") }; } }
    return null;
  };
  const next = async (): Promise<Reply> => { for (;;) { const r = take(); if (r) return r; if (dead) throw dead; await new Promise<void>((res) => { wake = res; }); wake = null; } };
  return Object.assign(next, { detach: () => off(), swap(s: Socket) { buf = ""; attach(s); } });
}

const isLoopback = (h: string): boolean => h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";

/** Sends one mail. Returns a plain sentence on failure, never the address, the user or the password. */
export async function sendMail(smtpUrl: string, m: Mail): Promise<{ outcome: "delivered" | "failed" | "unknown"; note: string }> {
  let u: URL;
  try { u = new URL(smtpUrl); } catch { return { outcome: "failed", note: "the mail address in LOKI_SMTP_URL could not be read" }; }
  if (u.protocol !== "smtp:" && u.protocol !== "smtps:") return { outcome: "failed", note: "LOKI_SMTP_URL must start with smtp:// or smtps://" };
  const host = u.hostname.replace(/^\[|\]$/g, ""), implicit = u.protocol === "smtps:", port = Number(u.port) || (implicit ? 465 : 25);
  const user = decodeURIComponent(u.username), pass = decodeURIComponent(u.password);
  let sock: Socket;
  try {
    sock = await new Promise<Socket>((res, rej) => { const s = implicit ? tlsConnect({ host, port, servername: host }) : netConnect({ host, port }); s.once(implicit ? "secureConnect" : "connect", () => res(s)); s.once("error", rej); });
  } catch { return { outcome: "failed", note: "the mail server could not be reached" }; }
  const read = reader(sock);
  let encrypted = implicit, sentData = false;
  const say = (l: string): void => void sock.write(`${l}\r\n`);
  const expect = async (ok: number[], what: string): Promise<Reply> => { const r = await read(); if (!ok.includes(r.code)) throw new Error(`the mail server did not accept ${what} (it answered ${r.code})`); return r; };
  try {
    await expect([220], "the connection");
    say("EHLO loki.local"); let caps = (await expect([250], "the greeting")).text;
    if (!encrypted && /(^|\n)STARTTLS\b/i.test(caps)) {
      say("STARTTLS"); await expect([220], "encryption");
      read.detach(); const t = tlsConnect({ socket: sock, servername: host }); await new Promise<void>((res, rej) => { t.once("secureConnect", () => res()); t.once("error", rej); });
      sock = t; read.swap(t); encrypted = true;
      say("EHLO loki.local"); caps = (await expect([250], "the greeting")).text;
    }
    if (user) {
      if (!encrypted && !isLoopback(host)) throw new Error("the mail server offers no encryption, so Loki did not send the sign-in");
      if (!/(^|\n)AUTH\b.*\bPLAIN\b/i.test(caps)) throw new Error("the mail server does not offer a sign-in Loki can use");
      say(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`).toString("base64")}`); await expect([235], "the sign-in");
    }
    say(`MAIL FROM:<${oneLine(m.from).replace(/^.*<|>.*$/g, "")}>`); await expect([250], "the sender");
    for (const to of m.to) { say(`RCPT TO:<${oneLine(to).replace(/^.*<|>.*$/g, "")}>`); await expect([250, 251], "a recipient"); }
    say("DATA"); await expect([354], "the message");
    sentData = true;
    sock.write(`${mailText(m).split("\r\n").map((l) => (l.startsWith(".") ? `.${l}` : l)).join("\r\n")}\r\n.\r\n`);
    await expect([250], "the message");
    say("QUIT"); sock.end();
    return { outcome: "delivered", note: "the mail server took the message" };
  } catch (e) {
    sock.destroy();
    const msg = String((e as Error)?.message ?? e);
    if (sentData && msg === "closed") return { outcome: "unknown", note: "the connection closed after the message was sent, so it may or may not have arrived" };
    return { outcome: "failed", note: /^the mail server/.test(msg) ? msg : "the mail server stopped answering" };
  }
}
