// Intercom posts as signals. Signature, from https://developers.intercom.com/docs/references/webhooks/webhook-models : header X-Hub-Signature is
// "sha1=" and the hex HMAC-SHA1 of the JSON body, keyed with the app's client secret (that is the secret to name here). A notification holds id, topic,
// created_at and data.item. The conversation's fields are from https://developers.intercom.com/docs/references/rest-api/api.intercom.io/conversations/conversation ;
// an item of another type is taken and gives no signal.
import { hmacOf, jsonObject, obj, sameText, SOURCES, str, type Signal, type SignalSource } from "./signal.ts";

const SIGNATURE = "x-hub-signature";
const sign = (secret: string, body: string): string => `sha1=${hmacOf("sha1", secret, body, "hex")}`;
const plain = (html: string): string => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

export const intercomSignals: SignalSource = {
  kind: "intercom",
  docs: "https://developers.intercom.com/docs/references/webhooks/webhook-models",
  signed: true,
  verify: (headers, rawBody, secret) => {
    const given = headers.get(SIGNATURE);
    return !!secret && !!given && sameText(given, sign(secret, rawBody));
  },
  read: (rawBody) => {
    const b = jsonObject(rawBody);
    if (!b) return { error: "the body is not a JSON object" };
    const data = obj(b["data"]) ? b["data"] : {}, item = obj(data["item"]) ? data["item"] : {};
    if (item["type"] !== "conversation") return [];
    const source = obj(item["source"]) ? item["source"] : {}, company = obj(item["company"]) ? item["company"] : {};
    const list = obj(item["contacts"]) && Array.isArray(item["contacts"]["contacts"]) ? item["contacts"]["contacts"] : [];
    const contact = obj(list[0]) ? list[0] : {};
    const id = str(item["id"]), text = str(item["title"]) || plain(str(source["subject"])) || plain(str(source["body"]));
    if (!id || !text) return { error: "the conversation has no id or no text" };
    const sent = Number(b["created_at"]);
    const signal: Signal = { id, source: "intercom", customer: str(company["name"]) || str(contact["id"]) || null, text, count: 1, at: new Date(sent > 0 ? sent * 1000 : Date.now()).toISOString() };
    return [signal];
  },
  sample: (secret) => {
    const body = JSON.stringify({ id: "stand-in-notification-1", topic: "stand-in", created_at: 1767225600, data: { item: { type: "conversation", id: "1", source: { body: "<p>Export to CSV fails</p>" } } } });
    const headers = new Headers({ "content-type": "application/json" });
    if (secret) headers.set(SIGNATURE, sign(secret, body));
    return { headers, body };
  },
};
SOURCES[intercomSignals.kind] = intercomSignals;
