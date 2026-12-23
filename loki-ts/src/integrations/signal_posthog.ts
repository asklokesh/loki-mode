// PostHog webhook destination posts as signals. https://posthog.com/docs/cdp/destinations/webhook documents no signature of its own, so this sender is
// named by a shared secret and its body is not signed: add the header X-Loki-Signal-Secret with the secret's value to the destination's headers.
// The default body is { event, person }; their fields are from https://posthog.com/docs/cdp/destinations/customizing-destinations .
import { jsonObject, obj, sameText, SOURCES, str, type Signal, type SignalSource } from "./signal.ts";

const SHARED = "x-loki-signal-secret";

export const posthogSignals: SignalSource = {
  kind: "posthog",
  docs: "https://posthog.com/docs/cdp/destinations/webhook",
  signed: false,
  verify: (headers, _rawBody, secret) => {
    const given = headers.get(SHARED);
    return !!secret && !!given && sameText(given, secret);
  },
  read: (rawBody) => {
    const b = jsonObject(rawBody);
    if (!b) return { error: "the body is not a JSON object" };
    const event = obj(b["event"]) ? b["event"] : {}, person = obj(b["person"]) ? b["person"] : {};
    const props = obj(event["properties"]) ? event["properties"] : {};
    const id = str(event["uuid"]), text = str(props["message"]) || str(event["event"]), at = str(event["timestamp"]);
    if (!id || !text) return { error: "the event has no uuid or no name" };
    const signal: Signal = { id, source: "posthog", customer: str(person["name"]) || str(event["distinct_id"]) || null, text, count: 1, at: Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString() };
    return [signal];
  },
  sample: (secret) => {
    const body = JSON.stringify({ event: { uuid: "stand-in-event-1", event: "Sign in page left before finishing", distinct_id: "stand-in", timestamp: "2026-01-01T00:00:00.000Z" }, person: {} });
    const headers = new Headers({ "content-type": "application/json" });
    if (secret) headers.set(SHARED, secret);
    return { headers, body };
  },
};
SOURCES[posthogSignals.kind] = posthogSignals;
