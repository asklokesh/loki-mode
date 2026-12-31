// Events sent out from the Hub in the open CloudEvents 1.0.2 format over HTTP. New file: nothing owns events sent out in an open format.
// Read with: "CloudEvents - Version 1.0.2" (cloudevents/spec.md: specversion, id, source, type, subject, time, datacontenttype, data),
// "HTTP Protocol Binding for CloudEvents" (bindings/http-protocol-binding.md: structured mode, content-type application/cloudevents+json) and
// "JSON Event Format for CloudEvents" (formats/json-format.md). Signed with the notifier's webhook headers. Never throws; an answer is read for its status only.
import { randomUUID } from "node:crypto";
import type { CheckResult } from "../runner/box/conformance.ts";
import { webhookHeaders } from "../util/notify.ts";
import { postPublic, safePushAddress } from "./a2a.ts";
import type { AdapterResult } from "./adapter.ts";

export interface OutEvent { specversion: "1.0"; id: string; source: string; type: string; subject: string; time: string; datacontenttype: "application/json"; data: Record<string, unknown> }

export function eventOf(hub: string, type: string, subject: string, data: Record<string, unknown>, at: Date = new Date()): OutEvent {
  return { specversion: "1.0", id: randomUUID(), source: hub || "urn:loki:hub", type: type.startsWith("dev.loki.") ? type : `dev.loki.${type}`, subject: subject || "hub", time: at.toISOString(), datacontenttype: "application/json", data };
}

const HERE = ["localhost", "127.0.0.1", "[::1]"]; // this machine itself

/** Null when an event may be sent there, else the plain sentence that refuses it. This machine itself may be http; anywhere else is https and a public address. */
export async function addressRefusal(address: string): Promise<string | null> {
  let u: URL;
  try { u = new URL(address); } catch { return "the address is not a URL"; }
  if (u.username || u.password) return "the address carries no user or password";
  if (HERE.includes(u.hostname)) return u.protocol === "http:" || u.protocol === "https:" ? null : "the address must be http or https";
  const safe = await safePushAddress(address);
  return safe.ok ? null : safe.why;
}

export async function sendEvent(address: string, secret: string | null, e: OutEvent): Promise<AdapterResult> {
  let attempted = false;
  try {
    const no = await addressRefusal(address);
    if (no) return { ok: false, reason: no, retryable: false };
    const body = JSON.stringify(e);
    const headers = { "content-type": "application/cloudevents+json; charset=utf-8", ...(secret ? webhookHeaders(secret, e.id, body) : {}) };
    attempted = true;
    const signal = AbortSignal.timeout(20_000);
    const r = HERE.includes(new URL(address).hostname) ? await fetch(address, { method: "POST", headers, body, redirect: "manual", signal }) : await postPublic(address, headers, body, signal);
    if ("refused" in r) return { ok: false, reason: r.refused, retryable: false };
    if (r.status >= 200 && r.status < 300) return { ok: true, value: undefined };
    if (r.status === 408 || r.status >= 500) return { ok: false, reason: `the address answered ${r.status} and did not confirm receipt`, retryable: true, unsure: true };
    return { ok: false, reason: `the address answered ${r.status} and refused the event`, retryable: r.status === 429 };
  } catch {
    return attempted
      ? { ok: false, reason: "the address did not confirm receipt of the event", retryable: true, unsure: true }
      : { ok: false, reason: "the event could not be prepared for delivery", retryable: true };
  }
}

/** A receiver that stands in for a real one: /refused says no, /slow gives up on the request, any other path takes a well formed event. */
export async function standInReceiver(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (path === "/refused") return new Response(null, { status: 403 });
  if (path === "/slow") return new Response(null, { status: 408 });
  if (!(req.headers.get("content-type") ?? "").startsWith("application/cloudevents+json")) return new Response(null, { status: 415 });
  const e = (await req.json().catch(() => null)) as Partial<OutEvent> | null;
  return new Response(null, { status: e?.specversion === "1.0" && e.id && e.source && e.type ? 204 : 400 });
}

/** What a sender of events must do, against the stand-in receiver on this machine. Written, not run. */
export async function conformance(send: typeof sendEvent): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: standInReceiver });
  const to = (path: string): Promise<AdapterResult> => send(`http://127.0.0.1:${server.port}${path}`, "stand-in-secret", eventOf("urn:loki:hub", "test", "hub", {}));
  const check = async (id: number, name: string, f: () => Promise<boolean>): Promise<void> => {
    try { const ok = await f(); out.push({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : "the answer was not the expected one" }); } catch (e) { out.push({ id, name, result: "fail", why: e instanceof Error ? e.message : String(e) }); }
  };
  try {
    await check(1, "an event that is taken is accepted", async () => (await to("/in")).ok);
    await check(2, "a refused event is not retryable", async () => { const r = await to("/refused"); return !r.ok && !r.retryable; });
    await check(3, "a slow receiver is retryable", async () => { const r = await to("/slow"); return !r.ok && r.retryable; });
  } finally { server.stop(true); }
  return out;
}
