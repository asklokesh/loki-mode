// A signed web call as a trigger. Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature) are checked
// against each named sender's secret in constant time. The body is read as text and kept as data: nothing in it is a command.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AdapterResult } from "../integrations/adapter.ts";
import type { Firing, Trigger } from "./trigger.ts";

const TOLERANCE_SEC = 300;

const refuse = (reason: string): AdapterResult<Firing | null> => ({ ok: false, reason, retryable: false });

/** The signature a sender with this secret makes: the same as util/notify.ts webhookHeaders. */
function sign(secret: string, id: string, ts: string, body: string): Buffer | null {
  const key = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : secret;
  if (key.length === 0) return null; // a secret with no key in it proves nobody
  return createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest();
}

/** The three signature headers, or why they cannot be from a sender whatever the body holds. */
function signedHeaders(h: Headers): { id: string; ts: string; given: Buffer[] } | { why: string } {
  const id = h.get("webhook-id"), ts = h.get("webhook-timestamp"), sig = h.get("webhook-signature");
  if (!id || !ts || !sig) return { why: "The call is missing one of webhook-id, webhook-timestamp or webhook-signature." };
  if (!/^\d{1,12}$/.test(ts)) return { why: "The call's timestamp is not a number of seconds." };
  if (Math.abs(Date.now() / 1000 - Number(ts)) > TOLERANCE_SEC) return { why: "The call's timestamp is more than 5 minutes from now." };
  // a v1 signature is 32 bytes: anything else can match no body
  const given = sig.split(" ").flatMap((part) => { const m = /^v1,(.+)$/.exec(part.trim()), b = m ? Buffer.from(m[1] as string, "base64") : null; return b?.length === 32 ? [b] : []; });
  return given.length === 0 ? { why: "The call carries no v1 signature." } : { id, ts, given };
}

export function webhookTrigger(senders: string[], secret: (name: string) => string | null, line = ""): Trigger {
  return {
    kind: "webhook",
    describe: () => `when a signed web call comes from ${senders.length === 1 ? "the sender" : "one of the senders"} ${senders.map((s) => `"${s}"`).join(", ")}`,
    headersRefuse: (headers) => { const h = signedHeaders(headers); return "why" in h ? h.why : null; },
    async accept(request: Request): Promise<AdapterResult<Firing | null>> {
      const h = signedHeaders(request.headers);
      if ("why" in h) return refuse(h.why);
      const { id, ts, given } = h, body = await request.text();
      // Every sender and every given signature is compared, so the time taken does not say which one matched.
      let proven = false;
      for (const name of senders) {
        const value = secret(name);
        if (!value) continue;
        const want = sign(value, id, ts, body);
        if (!want) continue;
        for (const g of given) if (g.length === want.length && timingSafeEqual(g, want)) proven = true;
      }
      if (!proven) return refuse("No sender this job names signed this call.");
      return { ok: true, value: { line, due_at: new Date(Number(ts) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"), cause: "webhook", key: id, data: body } };
    },
  };
}
