// The one contract for a business signal (a support desk, a usage source). Each sender is a SignalSource: it checks its own post before a byte is read as
// data, reads it, and makes a sample of it. New file: adapter.ts owns tickets Loki writes back to and the alert intake owns
// alerts; nothing owns a business signal. A signal's text is outside data: it is stored and shown, never an instruction.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { CheckResult } from "../runner/box/conformance.ts";

/** repo and labels are set by a sender whose post belongs to a repository; the intake holds them against the source. */
export interface Signal { id: string; source: string; customer: string | null; text: string; count: number; at: string; repo?: string; labels?: string[] }

export const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

/** RFC 4180 rows: quoted fields may hold commas, quotes and line breaks. */
function csvRows(body: string): string[][] {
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
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

/** One row, or null when it has no id, source or text. A missing count is 1; a missing time is the time it was read. */
function toSignal(o: Record<string, unknown>, now: string): Signal | null {
  const id = str(o["id"]), source = str(o["source"]), text = str(o["text"]);
  if (!id || !source || !text) return null;
  const n = Number(o["count"] ?? 1), at = str(o["at"]);
  return { id, source, customer: str(o["customer"]) || null, text, count: Number.isInteger(n) && n > 0 ? n : 1, at: Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : now };
}

/** A JSON array, or CSV with a header naming the columns. A bad row is left out; a body with no good row is an error. */
export function readSignals(body: string, contentType: string): Signal[] | { error: string } {
  let raw: Record<string, unknown>[];
  if (contentType.toLowerCase().includes("csv")) {
    const [head, ...rows] = csvRows(body);
    const cols = (head ?? []).map((h) => h.trim().toLowerCase());
    if (!["id", "source", "text"].every((c) => cols.includes(c))) return { error: "CSV needs a header with id, source, customer, text, count and at" };
    raw = rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] ?? ""])));
  } else {
    let v: unknown;
    try { v = JSON.parse(body); } catch { return { error: "the body is not JSON" }; }
    if (!Array.isArray(v)) return { error: "a JSON array of signals is required" };
    raw = v.filter(obj);
  }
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
  /** The sender's own page the check was written from; empty for the plain address. */
  docs: string;
  /** True when the post is signed; false when only a shared secret (or, for plain, the Hub token) names the sender. */
  signed: boolean;
  verify(headers: Headers, rawBody: string, secret: string | null): boolean;
  read(rawBody: string, contentType: string): Signal[] | { error: string };
  sample(secret: string | null): { headers: Headers; body: string };
}

/** Filled here with plain, and by each signal_<sender>.ts file when it is imported. */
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
export function takePost(x: SignalSource, headers: Headers, rawBody: string, secret: string | null, contentType: string): Signal[] | { error: string } | "refused" {
  if (!x.verify(headers, rawBody, secret)) return "refused";
  return x.read(rawBody, contentType);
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

/** What any sender must do for the intake to count it right and to keep strangers out. Written, not run. */
export async function conformance(x: SignalSource): Promise<CheckResult[]> {
  const secret = "c3RhbmQtaW4gc2VjcmV0IGZvciB0aGUgY29uZm9ybWFuY2UgY2hlY2s=";
  let reads = 0;
  const counted: SignalSource = { ...x, read: (b, t) => { reads++; return x.read(b, t); } };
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
