// A step of the line a company runs itself: Loki asks a station about a change, the station answers pass or hold. New file: nothing owns a step of the line that a company runs itself.
// The ask is a CloudEvent sent and signed by events_out.ts. The answer is signed the same way (webhook-id, webhook-timestamp, webhook-signature), with webhook-id set to the ask's id,
// so an answer counts for one ask only. A station's note is text from outside: it is shown, never run.
import { timingSafeEqual } from "node:crypto";
import type { CheckResult } from "../runner/box/conformance.ts";
import { webhookHeaders } from "../util/notify.ts";
import { eventOf, sendEvent, type OutEvent } from "./events_out.ts";

export interface AskedChange { ask: string; id: string; repo: string; base: string; head: string; pr_url: string | null; files: string[] }

export function askOf(hub: string, c: AskedChange, at: Date = new Date()): OutEvent {
  const data = { repo: c.repo, base: c.base, head: c.head, pr_url: c.pr_url, files: c.files, answer_to: `${hub}/v1/stations/answer/${c.ask}` };
  return { ...eventOf(hub, "station.ask", c.id, data, at), id: c.ask };
}

export type StationAnswer = { ok: true; ask: string; result: "pass" | "hold"; note: string | null; head: string | null } | { ok: false; why: string; signed: boolean };

export function verifyAnswer(secret: string, body: string, headers: Headers): StationAnswer {
  const ask = headers.get("webhook-id") ?? "", stamp = headers.get("webhook-timestamp") ?? "", got = Buffer.from(headers.get("webhook-signature") ?? "");
  const want = Buffer.from(webhookHeaders(secret, ask, body, Number(stamp))["webhook-signature"]!);
  if (!secret || !ask || !/^\d+$/.test(stamp) || got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, why: "the signature does not match", signed: false };
  let b: Record<string, unknown>;
  try { b = (JSON.parse(body) ?? {}) as Record<string, unknown>; } catch { return { ok: false, why: "the answer is not JSON", signed: true }; }
  const result = b["result"];
  if (result !== "pass" && result !== "hold") return { ok: false, why: "result is pass or hold", signed: true };
  return { ok: true, ask, result, note: typeof b["note"] === "string" && b["note"] ? b["note"] : null, head: typeof b["head"] === "string" ? b["head"] : null };
}

/** True when an answer names a head that is not the one that was asked about. */
export const otherHead = (answered: string | null, asked: string): boolean => answered !== null && answered !== asked;

/** A station that stands in for a real one: it takes an ask and returns the signed request it would post back. */
export async function standInStation(secret: string, ask: Request, result: "pass" | "hold", note = ""): Promise<{ body: string; headers: Headers }> {
  const e = (await ask.json()) as OutEvent;
  const body = JSON.stringify({ result, note, head: e.data["head"] });
  return { body, headers: new Headers(webhookHeaders(secret, e.id, body)) };
}

/** What a station's answers must pass, against the stand-in on this machine. Written, not run. */
export async function conformance(verify: typeof verifyAnswer): Promise<CheckResult[]> {
  const out: CheckResult[] = [], secret = "stand-in-secret";
  let result: "pass" | "hold" = "pass", back: { body: string; headers: Headers } | null = null;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => { back = await standInStation(secret, req, result, result === "hold" ? "not yet" : ""); return new Response(null, { status: 204 }); } });
  const change: AskedChange = { ask: "ask-1", id: "change-1", repo: "owner/repo", base: "main", head: "abc", pr_url: null, files: [] };
  const round = async (r: "pass" | "hold"): Promise<{ body: string; headers: Headers }> => {
    result = r;
    back = null;
    const sent = await sendEvent(`http://127.0.0.1:${server.port}/ask`, secret, askOf("http://127.0.0.1", change));
    const got = back as { body: string; headers: Headers } | null;
    if (!sent.ok || !got) throw new Error("the ask did not arrive");
    return got;
  };
  const check = async (id: number, name: string, f: () => Promise<boolean>): Promise<void> => {
    try { const ok = await f(); out.push({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : "the answer was not the expected one" }); } catch (e) { out.push({ id, name, result: "fail", why: e instanceof Error ? e.message : String(e) }); }
  };
  try {
    await check(1, "an ask arrives and pass is read", async () => { const a = await round("pass"), v = verify(secret, a.body, a.headers); return v.ok && v.result === "pass" && v.ask === change.ask; });
    await check(2, "a hold carries its note", async () => { const a = await round("hold"), v = verify(secret, a.body, a.headers); return v.ok && v.result === "hold" && v.note === "not yet"; });
    await check(3, "a wrong signature is refused", async () => { const a = await round("pass"); return !verify("another-secret", a.body, a.headers).ok; });
    await check(4, "an answer for another head is refused", async () => { const a = await round("pass"), v = verify(secret, a.body, a.headers); return v.ok && otherHead(v.head, "def"); });
  } finally { server.stop(true); }
  return out;
}
