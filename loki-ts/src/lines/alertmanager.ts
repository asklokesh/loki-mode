// An alert sender's call as a trigger. The body is the open Alertmanager webhook format (version "4"). The sender is proven by a bearer token that is one of
// the secrets the job names, or by the Standard Webhooks headers (webhook.ts). Everything in the body is outside text: it is cut, cleaned and kept in
// Firing.data; the problem key comes from the group key alone, so no label or note can pick a job, a key or a time.
import { createHash, timingSafeEqual } from "node:crypto";
import type { AdapterResult } from "../integrations/adapter.ts";
import type { Firing, Trigger } from "./trigger.ts";
import { webhookTrigger } from "./webhook.ts";

export const ALERT_DATA_MAX = 20000;
const FIELD_MAX = 2000;
const TITLE_MAX = 200;

const refuse = (reason: string): AdapterResult<Firing | null> => ({ ok: false, reason, retryable: false });
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const sha = (s: string): Buffer => createHash("sha256").update(s).digest();
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const clean = (s: unknown, max: number): string => (typeof s === "string" ? s : "").replace(CONTROL, " ").trim().slice(0, max);

/** Strings of an object, cleaned and cut; anything that is not text is dropped. */
function texts(o: unknown): Record<string, string> {
  const r: Record<string, string> = {};
  if (isObj(o)) for (const [k, v] of Object.entries(o).slice(0, 100)) if (typeof v === "string") r[clean(k, 100)] = clean(v, FIELD_MAX);
  return r;
}

function bearer(headers: Headers): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "");
  return m ? (m[1] as string) : null;
}

export function alertmanagerTrigger(senders: string[], secret: (name: string) => string | null, line = ""): Trigger {
  const signed = webhookTrigger(senders, secret, line);
  const NO_SENDER = "No sender this job names proved this call: it needs an Authorization bearer token or signed webhook headers.";
  const isSigned = (h: Headers): boolean => !!h.get("webhook-signature");
  /** The bearer is a secret this job names. Every named secret is compared, so the time taken does not say which one matched. */
  const bearerProven = (h: Headers): boolean => {
    const given = bearer(h);
    if (!given) return false;
    const g = sha(given);
    let proven = false;
    for (const name of senders) { const v = secret(name); if (v && timingSafeEqual(g, sha(v))) proven = true; }
    return proven;
  };
  return {
    kind: "alertmanager",
    describe: () => `when an alert sender ${senders.map((s) => `"${s}"`).join(", ")} reports a problem of the app`,
    headersRefuse: (h) => ((isSigned(h) ? signed.headersRefuse!(h) === null : bearerProven(h)) ? null : NO_SENDER),
    async accept(request: Request): Promise<AdapterResult<Firing | null> & { proven?: true }> {
      let text = "";
      if (isSigned(request.headers)) {
        const p = await signed.accept!(request);
        if (!p.ok) return refuse(NO_SENDER);
        text = p.value?.data ?? "";
      } else if (bearerProven(request.headers)) text = await request.text();
      else return refuse(NO_SENDER);
      const refuseBody = (reason: string): AdapterResult<Firing | null> & { proven: true } => ({ ...refuse(reason), proven: true });
      let j: unknown;
      try { j = JSON.parse(text); } catch { return refuseBody("The body is not the open alert format: it is not JSON."); }
      if (!isObj(j) || j["version"] !== "4") return refuseBody('The body is not the open alert format: its version must be "4".');
      const status = j["status"];
      if (typeof j["groupKey"] !== "string" || !j["groupKey"] || (status !== "firing" && status !== "resolved")) return refuseBody("The body is not the open alert format: it needs a groupKey and a status of firing or resolved.");
      if (!isObj(j["commonLabels"]) || !isObj(j["commonAnnotations"]) || !Array.isArray(j["alerts"])) return refuseBody("The body is not the open alert format: it needs commonLabels, commonAnnotations and a list of alerts.");
      const alerts = j["alerts"] as unknown[];
      if (alerts.length === 0 || alerts.some((a) => !isObj(a) || !isObj(a["labels"]) || !isObj(a["annotations"]) || typeof a["startsAt"] !== "string" || typeof a["fingerprint"] !== "string")) return refuseBody("The body is not the open alert format: every alert needs labels, annotations, startsAt and a fingerprint.");
      const starts = (alerts as Record<string, unknown>[]).map((a) => a["startsAt"] as string).filter((s) => !Number.isNaN(Date.parse(s))).sort((a, b) => Date.parse(a) - Date.parse(b));
      if (starts.length === 0) return refuseBody("The body is not the open alert format: no alert has a start time that can be read.");
      const started = new Date(Date.parse(starts[0] as string)).toISOString().replace(/\.\d{3}Z$/, "Z");
      const labels = texts(j["commonLabels"]);
      const notes = texts(j["commonAnnotations"]);
      const first = alerts[0] as Record<string, unknown>;
      const alertname = clean(labels["alertname"] ?? texts(first["labels"])["alertname"], TITLE_MAX) || "an alert";
      const key = `am:${sha(j["groupKey"] as string).toString("hex").slice(0, 32)}`;
      const data = JSON.stringify({
        alertname, labels, summary: notes["summary"] ?? "", description: notes["description"] ?? "",
        alerts: (alerts as Record<string, unknown>[]).slice(0, 20).map((a) => ({ labels: texts(a["labels"]), annotations: texts(a["annotations"]), startsAt: clean(a["startsAt"], 40) })), started,
      }).slice(0, ALERT_DATA_MAX);
      return { ok: true, value: { line, due_at: started, cause: "webhook", key: `${key}:${started}`, data, problem: { key, title: alertname, status, alerts: alerts.length } } };
    },
  };
}
