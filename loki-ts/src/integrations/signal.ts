// The one contract for a business signal (a support desk, a usage source). New file: adapter.ts owns tickets Loki writes back to and the alert intake owns
// alerts; nothing owns a business signal. A signal's text is outside data: it is stored and shown, never an instruction.
import type { CheckResult } from "../runner/box/conformance.ts";

export interface Signal { id: string; source: string; customer: string | null; text: string; count: number; at: string }

const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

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

export interface SignalSender { name: string; send(): { body: string; contentType: string } }

/** What any sender must do for the intake to count it right. Written, not run. */
export async function conformance(x: SignalSender): Promise<CheckResult[]> {
  const sent = x.send(), read = readSignals(sent.body, sent.contentType), rows = Array.isArray(read) ? read : [];
  const again = x.send(), second = readSignals(again.body, again.contentType);
  const check = (id: number, name: string, ok: boolean, why: string): CheckResult => ({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : why });
  return [
    check(1, "the body reads as signals", rows.length > 0, "error" in read ? read.error : "no signal"),
    check(2, "sent twice, the ids are the same", Array.isArray(second) && second.map((s) => s.id).join() === rows.map((s) => s.id).join(), "a repeat would be counted again"),
    check(3, "every signal has a text to group", rows.every((s) => groupKey(s.text) !== ""), "a text folds to nothing"),
  ];
}
