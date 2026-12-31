// The one contract for a business signal (a support desk, a usage source). Each sender is a SignalSource: it checks its own post before a byte is read as
// data, reads it, and makes a sample of it. New file: adapter.ts owns tickets Loki writes back to and the alert intake owns
// alerts; nothing owns a business signal. A signal's text is outside data: it is stored and shown, never an instruction.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { repeatedName } from "../util/receipt_signer.ts";
import type { CheckResult } from "../runner/box/conformance.ts";

/** repo and labels are set by a sender whose post belongs to a repository; the intake holds them against the source. */
export interface Signal {
  id: string; source: string; customer: string | null; text: string; count: number; at: string; repo?: string; labels?: string[];
  /** Missing means complaint. */
  kind?: SignalKind;
  /** The sender's own name for the problem; it groups before the text does. */
  key?: string;
  /** The commit or version the sender says was running. */
  release?: string;
  deployment?: { id: string; target: string; environment: "production" };
  /** The sender's name for the service the signal is about; it only helps find the repository. */
  service?: string;
  /** Missing means firing. */
  state?: "firing" | "resolved";
  measure?: SignalMeasure;
}
export type SignalKind = "error" | "alert" | "slow" | "complaint";
export interface SignalMeasure { name: string; value: number; unit: string | null }
export const isIncident = (s: Pick<Signal, "kind">): boolean => s.kind === "error" || s.kind === "alert" || s.kind === "slow";

/** Match an authenticated lease or heartbeat to its exact reviewed brief. This digest alone grants no approval. */
export function feedbackTestPin(item: { id: string; kind: string; ref: string; repo: string | null; change_id: string | null; trace_id?: string | null;
  request: unknown }): string | null {
  const r = item.request as Record<string, unknown> | null;
  if (item.kind !== "start" || !item.repo || !item.change_id || !item.trace_id || !/^[a-f0-9]{32}$/.test(item.trace_id) ||
      typeof r?.via !== "string" || !/^signal:feedback-[a-f0-9]{64}$/.test(r.via) || typeof r.brief !== "string" ||
      !r.brief || r.brief !== r.brief.trim() || Object.keys(r).some(k => !["via", "brief", "by", "region", "region_org"].includes(k))) return null;
  return createHash("sha256").update(JSON.stringify(["loki.feedback.prior-test/1", item.id, item.repo,
    item.ref, item.change_id, item.trace_id, r.via, r.brief, r.by, r.region, r.region_org])).digest("hex");
}

export const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

/** RFC 4180 rows: quoted fields may hold commas, quotes and line breaks. */
function csvRows(body: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (body[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && body[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (quoted) return null; // the rest of the file sits inside one cell: rows would be lost
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

const deploymentPin = (id: string, target: string, environment: unknown): Signal["deployment"] =>
  /^ship-[a-zA-Z0-9-]{1,80}$/.test(id) && /^[a-z0-9][a-z0-9-]{0,79}$/.test(target) && environment === "production"
    ? { id, target, environment } : undefined;

/** One row, or null when it has no id, source or text. A missing count is 1; a missing time is the time it was read. */
function toSignal(o: Record<string, unknown>, now: string): Signal | null {
  const id = str(o["id"]), source = str(o["source"]), text = str(o["text"]);
  if (!id || !source || !text) return null;
  const n = Number(o["count"] ?? 1), at = str(o["at"]);
  const s: Signal = { id, source, customer: str(o["customer"]) || null, text, count: Number.isInteger(n) && n > 0 ? n : 1, at: Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : now };
  // a bad value in any of these is dropped and the row stays
  const kind = o["kind"], key = str(o["key"]), release = str(o["release"]), state = o["state"];
  if (kind === "error" || kind === "alert" || kind === "slow" || kind === "complaint") s.kind = kind;
  if (key) s.key = key;
  if (release) s.release = release;
  const deployment = deploymentPin(str(o["deployment_id"]), str(o["deployment_target"]), o["deployment_environment"]);
  if (deployment) s.deployment = deployment;
  const repo = str(o["repo"]), service = str(o["service"]);
  if (repo) s.repo = repo;
  if (service) s.service = service;
  if (state === "firing" || state === "resolved") s.state = state;
  const name = str(o["measure_name"]), raw = o["measure_value"];
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (name && Number.isFinite(value)) s.measure = { name, value, unit: str(o["measure_unit"]) || null };
  return s;
}

/** A JSON array, or CSV with a header naming the columns. A bad row is left out; a body with no good row is an error. */
export function readSignals(body: string, contentType: string): Signal[] | { error: string } {
  let raw: Record<string, unknown>[];
  if (contentType.toLowerCase().includes("csv")) {
    const all = csvRows(body);
    if (!all) return { error: "a quoted CSV field is not closed" };
    const [head, ...rows] = all;
    const cols = (head ?? []).map((h) => h.trim().toLowerCase());
    if (new Set(cols).size !== cols.length) return { error: "CSV signal headers must be unique" };
    if (!["id", "source", "text"].every((c) => cols.includes(c))) return { error: "CSV needs a header with id, source and text; customer, count, at, kind, key, release, state, repo, service, measure_name, measure_value and measure_unit are optional" };
    raw = rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] ?? ""])));
  } else {
    let v: unknown;
    try { v = JSON.parse(body); } catch { return { error: "the body is not JSON" }; }
    if (!Array.isArray(v)) return { error: "a JSON array of signals is required" };
    if (repeatedName(body) !== null) return { error: "JSON signal fields must be unique" };
    raw = v.filter(obj);
  }
  // The generic parser normally drops an unfamiliar kind while retaining
  // the row. Never let a feedback report fall through to raw signal storage.
  if (raw.some(row => str(row.kind) === "customer_feedback"))
    return { error: "Submit one consented report as a JSON object." };
  const now = new Date().toISOString();
  const out = raw.map((r) => toSignal(r, now)).filter((s): s is Signal => s !== null);
  return out.length ? out : { error: "no row has an id, a source and a text" };
}

/** The same complaint in the same words: lower case, anything holding a digit folded to one mark, punctuation dropped. */
export function groupKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]*\p{N}[\p{L}\p{N}_-]*/gu, " 0 ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 400);
}

export interface SignalSource {
  kind: string;
  /** The sender's own page the check was written from; empty for the plain address and the log line rule. */
  docs: string;
  /** True when the post is signed; false when only a shared secret (or, for plain, the Hub token) names the sender. */
  signed: boolean;
  verify(headers: Headers, rawBody: string, secret: string | null): boolean;
  /** rule: the words a stored source was given; only the log line rule reads it. */
  read(rawBody: string, contentType: string, rule?: string | null): Signal[] | { error: string };
  sample(secret: string | null): { headers: Headers; body: string };
}

/** Filled here with plain, otlp and rule, and by each signal_<sender>.ts file when it is imported. */
export const SOURCES: Record<string, SignalSource> = {};

/** Constant-time compare of two header values. */
export function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const hmacOf = (hash: "sha1" | "sha256", secret: string, data: string, encoding: "hex" | "base64"): string => createHmac(hash, secret).update(data).digest(encoding);

/** A post's body as a JSON object, or null. */
export function jsonObject(rawBody: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(rawBody);
    return obj(v) ? v : null;
  } catch { return null; }
}

/** The one path every post takes: read is called only after verify says yes. */
export function takePost(x: SignalSource, headers: Headers, rawBody: string, secret: string | null, contentType: string, rule?: string | null): Signal[] | { error: string } | "refused" {
  if (!x.verify(headers, rawBody, secret)) return "refused";
  return x.read(rawBody, contentType, rule);
}

const AT = "2026-01-01T00:00:00.000Z";

/** The plain JSON and CSV address. It is guarded by the Hub token's scope, so it has no signature of its own. */
SOURCES["plain"] = {
  kind: "plain",
  docs: "",
  signed: false,
  verify: () => true,
  read: readSignals,
  sample: () => {
    const row = (id: string, customer: string, text: string) => ({ id, source: "stand-in-desk", customer, text, count: 1, at: AT });
    const first = row("desk-1", "acme", "Export to CSV fails for order 1041");
    return { headers: new Headers({ "content-type": "application/json" }), body: JSON.stringify([first, row("desk-2", "globex", "Export to CSV fails for order 2208"), first, { source: "stand-in-desk", text: "a row with no id" }, "not a row"]) };
  },
};

/** A shared secret sent as a bearer token. It names the sender and does not cover the body. */
function bearer(headers: Headers, secret: string | null): boolean {
  const m = /^bearer (.*)$/i.exec(headers.get("authorization") ?? "");
  return !!secret && m !== null && sameText(m[1]!, secret);
}

const bearerHeaders = (contentType: string, secret: string | null): Headers => new Headers({ "content-type": contentType, ...(secret ? { authorization: `Bearer ${secret}` } : {}) });

const idOf = (...parts: string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(obj) : []);

/** OpenTelemetry writes attributes as [{key, value: {stringValue}}]. */
function attribute(of: unknown, name: string): string {
  const hit = list(of).find((a) => a["key"] === name)?.["value"];
  return obj(hit) ? str(hit["stringValue"]) : "";
}

function nanoTime(v: unknown, now: string): string {
  const n = str(v);
  if (!n || n === "0") return now;
  try { return new Date(Number(BigInt(n) / 1000000n)).toISOString(); } catch { return now; }
}

/** Severity numbers 17 and up are error and fatal; the text is read only when there is no number. */
function isError(record: Record<string, unknown>): boolean {
  const n = str(record["severityNumber"]);
  if (/^\d+$/.test(n)) return Number(n) >= 17;
  return ["error", "fatal", "critical"].includes(str(record["severityText"]).toLowerCase());
}

SOURCES["otlp"] = {
  kind: "otlp",
  docs: "https://opentelemetry.io/docs/specs/otlp/",
  signed: false,
  verify: (headers, _body, secret) => bearer(headers, secret),
  read: (rawBody) => {
    const body = jsonObject(rawBody);
    if (!body || !Array.isArray(body["resourceLogs"])) return { error: "the body is not OpenTelemetry logs as JSON" };
    const now = new Date().toISOString();
    const out: Signal[] = [];
    for (const resource of list(body["resourceLogs"])) {
      const of = obj(resource["resource"]) ? resource["resource"]["attributes"] : [];
      const service = attribute(of, "service.name"), release = attribute(of, "service.version");
      const deployment = deploymentPin(attribute(of, "loki.deployment.id"), attribute(of, "loki.deployment.target"),
        attribute(of, "deployment.environment.name"));
      for (const scope of list(resource["scopeLogs"])) {
        for (const r of list(scope["logRecords"])) {
          if (!isError(r)) continue;
          const text = (obj(r["body"]) ? str(r["body"]["stringValue"]) : "") || attribute(r["attributes"], "exception.message");
          if (!text) continue;
          const time = str(r["timeUnixNano"]) || str(r["observedTimeUnixNano"]);
          const s: Signal = { id: idOf(service, time, str(r["traceId"]), str(r["spanId"]), text), source: "otlp", customer: null, text, count: 1, at: nanoTime(time, now), kind: "error" };
          const key = `${service} ${attribute(r["attributes"], "exception.type")}`.trim();
          if (key) s.key = key;
          if (service) s.service = service;
          if (release) s.release = release;
          if (deployment) s.deployment = deployment;
          out.push(s);
        }
      }
    }
    return out.length ? out : { error: "no log record is an error or worse" };
  },
  sample: (secret) => {
    const record = (time: string, text: string) => ({ timeUnixNano: time, severityNumber: 17, body: { stringValue: text } });
    const first = record("1767225600000000000", "Export to CSV fails for order 1041");
    const resource = { attributes: [{ key: "service.name", value: { stringValue: "stand-in-service" } }] };
    return { headers: bearerHeaders("application/json", secret), body: JSON.stringify({ resourceLogs: [{ resource, scopeLogs: [{ logRecords: [first, record("1767225601000000000", "Export to CSV fails for order 2208"), first] }] }] }) };
  },
};

/** The words the sample lines hold; read uses them only when no rule is passed at all (the conformance check and the test press). */
const SAMPLE_RULE = "stand-in sample line";

SOURCES["rule"] = {
  kind: "rule",
  docs: "",
  signed: false,
  verify: (headers, _body, secret) => bearer(headers, secret),
  // the rule is words a line must hold, compared as plain text: never a pattern that is run
  read: (rawBody, _contentType, rule) => {
    const words = (rule === undefined ? SAMPLE_RULE : rule ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return { error: "this source has no rule: give the words a line must hold" };
    const now = new Date().toISOString();
    const seen = new Map<string, Signal>();
    for (const whole of rawBody.split(/\r?\n/)) {
      const line = whole.slice(0, 2000); // what the intake keeps of a text
      const lower = line.toLowerCase();
      const fold = words.every((w) => lower.includes(w)) ? groupKey(line) : "";
      if (!fold) continue;
      const hit = seen.get(fold);
      if (hit) hit.count++;
      else seen.set(fold, { id: idOf(fold), source: "rule", customer: null, text: line.trim(), count: 1, at: now, kind: "error" });
    }
    return seen.size ? [...seen.values()] : { error: "no line holds every word of the rule" };
  },
  sample: (secret) => ({ headers: bearerHeaders("text/plain", secret), body: `${SAMPLE_RULE}: export failed for order 1041\n${SAMPLE_RULE}: export failed for order 2208\n` }),
};

/** What any sender must do for the intake to count it right and to keep strangers out. Written, not run. */
export async function conformance(x: SignalSource): Promise<CheckResult[]> {
  const secret = btoa("stand-in secret for the conformance check");
  let reads = 0;
  const counted: SignalSource = { ...x, read: (b, t, r) => { reads++; return x.read(b, t, r); } };
  const post = (headers: Headers, body: string) => takePost(counted, headers, body, secret, headers.get("content-type") ?? "application/json");
  const good = x.sample(secret);
  const first = post(good.headers, good.body), second = post(good.headers, good.body);
  const rows = Array.isArray(first) ? first : [];
  const check = (id: number, name: string, ok: boolean, why: string): CheckResult => ({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : why });
  const out = [
    check(1, "a good sample is accepted and reads as signals", rows.length > 0, first === "refused" ? "the sample was refused" : "error" in first ? first.error : "no signal"),
    check(2, "sent twice, the ids are the same", Array.isArray(second) && second.map((s) => s.id).join() === rows.map((s) => s.id).join(), "a repeat would be counted again"),
    check(3, "every signal has a text to group", rows.every((s) => groupKey(s.text) !== ""), "a text folds to nothing"),
  ];
  if (x.kind === "plain") return out;
  reads = 0;
  const bare = new Headers({ "content-type": "application/json" });
  const other = x.sample("YW5vdGhlciBzZWNyZXQgZW50aXJlbHk=");
  // A shared secret does not cover the body, so only a signed sender can notice a changed one.
  if (x.signed) out.push(check(4, "a changed body is refused", post(good.headers, `${good.body} `) === "refused", "a changed body was accepted"));
  out.push(check(5, "a missing signature is refused", post(bare, good.body) === "refused", "a post with no signature was accepted"));
  out.push(check(6, "another secret is refused", post(other.headers, other.body) === "refused", "a post made with another secret was accepted"));
  out.push(check(7, "read is never called on a refused post", reads === 0, `read was called ${reads} times`));
  return out;
}
