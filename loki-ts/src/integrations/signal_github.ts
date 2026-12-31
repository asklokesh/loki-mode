// GitHub issues as signals. Signature, from https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries : header
// X-Hub-Signature-256 is "sha256=" and the hex HMAC-SHA256 of the payload body, keyed with the webhook's secret. Payload, from
// https://docs.github.com/en/webhooks/webhook-events-and-payloads (issues): action, issue, label and repository. Each signal carries its repository and
// the issue's labels; the intake keeps only those of the source's repository and chosen label. Send the webhook as application/json.
import { hmacOf, jsonObject, obj, sameText, SOURCES, str, type Signal, type SignalSource } from "./signal.ts";

const SIGNATURE = "x-hub-signature-256";
const sign = (secret: string, body: string): string => `sha256=${hmacOf("sha256", secret, body, "hex")}`;
/** The actions after which an open issue still asks for work. */
const ASKS = new Set(["opened", "edited", "labeled", "reopened"]);

export const githubSignals: SignalSource = {
  kind: "github",
  docs: "https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries",
  signed: true,
  verify: (headers, rawBody, secret) => {
    const given = headers.get(SIGNATURE);
    return !!secret && !!given && sameText(given, sign(secret, rawBody));
  },
  read: (rawBody) => {
    const b = jsonObject(rawBody);
    if (!b) return { error: "the body is not a JSON object" };
    const issue = obj(b["issue"]) ? b["issue"] : null, repository = obj(b["repository"]) ? b["repository"] : {};
    // A comment event carries an issue too; a ping carries none.
    if (!issue || obj(b["comment"]) || !ASKS.has(str(b["action"])) || str(issue["state"]) === "closed") return []; // a closed issue asks for nothing
    const repo = str(repository["full_name"]), number = str(issue["number"]), title = str(issue["title"]);
    if (!repo || !number || !title) return { error: "the issue has no repository, number or title" };
    const user = obj(issue["user"]) ? issue["user"] : {};
    const labels = (Array.isArray(issue["labels"]) ? issue["labels"] : []).flatMap((l) => (obj(l) && str(l["name"]) ? [str(l["name"])] : []));
    const signal: Signal = { id: `${repo}#${number}`, source: "github", customer: str(user["login"]) || null, text: title, count: 1, at: new Date().toISOString(), repo, labels };
    return [signal];
  },
  sample: (secret) => {
    const body = JSON.stringify({ action: "labeled", issue: { number: 1, title: "Export to CSV fails", labels: [{ name: "loki" }] }, repository: { full_name: "stand-in/repository" } });
    const headers = new Headers({ "content-type": "application/json", "x-github-event": "issues" });
    if (secret) headers.set(SIGNATURE, sign(secret, body));
    return { headers, body };
  },
};
SOURCES[githubSignals.kind] = githubSignals;
