// Zendesk posts as signals. Signature, from https://developer.zendesk.com/documentation/webhooks/verifying/ : header X-Zendesk-Webhook-Signature is
// base64(HMAC-SHA256(timestamp + body)) keyed with the webhook's signing secret; the timestamp is header X-Zendesk-Webhook-Signature-Timestamp.
// Payload, from https://developer.zendesk.com/api-reference/webhooks/event-types/ticket-events/ : only zen:event-type:ticket.created is read.
import { hmacOf, jsonObject, obj, sameText, SOURCES, str, type Signal, type SignalSource } from "./signal.ts";

const SIGNATURE = "x-zendesk-webhook-signature", TIMESTAMP = "x-zendesk-webhook-signature-timestamp";
const AT = "2026-01-01T00:00:00.000Z";
const sign = (secret: string, at: string, body: string): string => hmacOf("sha256", secret, at + body, "base64");

export const zendeskSignals: SignalSource = {
  kind: "zendesk",
  docs: "https://developer.zendesk.com/documentation/webhooks/verifying/",
  signed: true,
  verify: (headers, rawBody, secret) => {
    const given = headers.get(SIGNATURE), at = headers.get(TIMESTAMP);
    return !!secret && !!given && !!at && sameText(given, sign(secret, at, rawBody));
  },
  read: (rawBody) => {
    const b = jsonObject(rawBody);
    if (!b) return { error: "the body is not a JSON object" };
    if (b["type"] !== "zen:event-type:ticket.created") return [];
    const d = obj(b["detail"]) ? b["detail"] : {};
    const id = str(b["subject"]) || str(b["id"]), text = str(d["subject"]) || str(d["description"]), at = str(b["time"]);
    if (!id || !text) return { error: "the ticket has no id or no text" };
    const signal: Signal = { id, source: "zendesk", customer: str(d["organization_id"]) || str(d["requester_id"]) || null, text, count: 1, at: Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString() };
    return [signal];
  },
  sample: (secret) => {
    const body = JSON.stringify({ type: "zen:event-type:ticket.created", id: "stand-in-event-1", subject: "zen:ticket:1", time: AT, detail: { subject: "Export to CSV fails", organization_id: "1" } });
    const headers = new Headers({ "content-type": "application/json", [TIMESTAMP]: AT });
    if (secret) headers.set(SIGNATURE, sign(secret, AT, body));
    return { headers, body };
  },
};
SOURCES[zendeskSignals.kind] = zendeskSignals;
