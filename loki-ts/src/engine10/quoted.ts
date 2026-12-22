// Is a quote really there? One definition (quoteIn), used twice: each review finding that can hold a change records where it points (placeOf), and the line
// check's reader (askedReader) is held to what it quotes. Pure: no git, no model, no import from seal.ts or verify.ts. A record and a lowering only: nothing here
// can make a line met or give VERIFIED.
import type { LineCheckExtra } from "./stages/xreview.ts";

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();
/** THE one definition of "the quote is there": whitespace runs become one space and the ends are trimmed in both strings, one leading + or - of the quote is dropped,
 *  then a plain substring test with case kept. A quote shorter than 4 characters after that is never there. */
export function quoteIn(text: string, quote: string): boolean {
  const q = squash(squash(quote).replace(/^[+-]/, ""));
  return q.length >= 4 && squash(text).includes(q);
}

/** The lines of a unified diff by side, file headers and hunk headers left out. An added line carries the path after the change, a removed line the path before. */
export function diffSides(diff: string): { added: { path: string; text: string }[]; removed: { path: string; text: string }[] } {
  const added: { path: string; text: string }[] = [], removed: { path: string; text: string }[] = [];
  let a = "", b = "", inHunk = false;
  for (const l of diff.split("\n")) {
    const g = /^diff --git a\/(.+?) b\/(.+)$/.exec(l);
    if (g) { a = g[1]!; b = g[2]!; inHunk = false; continue; }
    if (l.startsWith("@@")) { inHunk = true; continue; }
    if (!inHunk) { const m = /^\+\+\+ (?:b\/)?(.+)$/.exec(l); if (m && m[1] !== "/dev/null") b = m[1]!; const o = /^--- (?:a\/)?(.+)$/.exec(l); if (o && o[1] !== "/dev/null") a = o[1]!; continue; }
    if (l.startsWith("+")) added.push({ path: b, text: l.slice(1) });
    else if (l.startsWith("-")) removed.push({ path: a, text: l.slice(1) });
  }
  return { added, removed };
}

/** The 1-based acceptance lines a text names: "line N" or "acceptance line N" (in range), or the first 60 characters of the line (lowercased) are in the text. */
export function askedLineOf(text: string, asks: readonly string[]): number[] {
  const hit = new Set<number>(), low = text.toLowerCase();
  for (const m of text.matchAll(/\b(?:acceptance\s+)?line\s+(\d{1,3})\b/gi)) { const n = Number(m[1]); if (n >= 1 && n <= asks.length) hit.add(n); }
  asks.forEach((l, i) => { const k = l.toLowerCase().slice(0, 60).trim(); if (k && low.includes(k)) hit.add(i + 1); });
  return [...hit].sort((x, y) => x - y);
}

export interface FindingPlace { n: number; path: string | null; line: number | null; quote: string | null; where: "change" | "file" | "asked" | null; asked_line: number | null; says: string }
const lineCount = (t: string): number => t.replace(/\n$/, "").split("\n").length;
/** Where one review finding points. The path is the first path or path:line token that equals or ends a changed path, or that file() can read; a line is kept only
 *  when the file has that many lines; the quote is the first text in backticks or double quotes that quoteIn finds in an added or removed line of the diff, else in
 *  the named file. With no path the finding may name an acceptance line. */
export function placeOf(n: number, finding: string, src: { changed: readonly string[]; diff: string; file: (path: string) => string | null; asks: readonly string[] }): FindingPlace {
  const none: FindingPlace = { n, path: null, line: null, quote: null, where: null, asked_line: null, says: "names no place" };
  let path: string | null = null, line: number | null = null, body: string | null = null;
  for (const m of finding.matchAll(/([\w@.~+-]+(?:\/[\w@.~+-]+)*\.[A-Za-z][\w-]*|[\w@.~+-]+(?:\/[\w@.~+-]+)+)(?::(\d+))?/g)) {
    const tok = m[1]!.replace(/[.,;:]+$/, ""), hit = src.changed.find((p) => p === tok || p.endsWith(`/${tok}`));
    const p = hit ?? tok, text = src.file(p);
    if (hit === undefined && text === null) continue;
    path = p; body = text;
    if (m[2] !== undefined && body !== null) { const k = Number(m[2]); if (k >= 1 && k <= lineCount(body)) line = k; }
    break;
  }
  if (path === null) {
    const k = askedLineOf(finding, src.asks)[0];
    return k === undefined ? none : { ...none, where: "asked", asked_line: k, says: `acceptance line ${k}` };
  }
  const sides = diffSides(src.diff), lines = [...sides.added, ...sides.removed];
  let quote: string | null = null, where: FindingPlace["where"] = null;
  for (const q of finding.matchAll(/`([^`]+)`|"([^"]+)"/g)) {
    const t = (q[1] ?? q[2])!;
    if (lines.some((x) => quoteIn(x.text, t))) { quote = t; where = "change"; break; }
    if (body !== null && quoteIn(body, t)) { quote = t; where = "file"; break; }
  }
  const at = `${path}${line !== null ? `:${line}` : ""}`;
  const says = quote === null ? `${at}, no line quoted` : where === "change" ? `${at}, with a line of the change quoted` : `${at}, with a line of that file quoted`;
  return { n, path, line, quote, where, asked_line: null, says };
}

// THE READER: what the line check's model may add after its MET and UNMET lines, and the rules that decide which of it can hold.
export const ASKED_READER_BLOCK = [
  "After your MET and UNMET lines you may add reader lines, one for each point where the diff below differs from what was asked, in one of these three ways. Copy words exactly as they stand in the acceptance lines above or in the diff below.",
  "READER MISSING <n>: \"<words copied from acceptance line n>\" -- <the asked part that has no code in the diff>",
  "READER DIFFERENT <n>: \"<words copied from acceptance line n>\" || \"<one added line copied from the diff>\" -- <how what the code does differs from what was asked>",
  "READER BESIDE <n>: \"<words copied from acceptance line n>\" || \"<one removed line copied from the diff>\" -- <what stops working that line n did not ask to change>",
  "READER UNSURE: <what you could not tell>",
  "Write a reader line only when you can copy both sides exactly as they stand above. If you are not sure, write READER UNSURE. A reader line never makes a line MET.",
].join("\n");
export const askedReaderOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_ASKED_READER"] ?? "").trim());

export type AskedKind = "MISSING" | "DIFFERENT" | "BESIDE";
export interface AskedFinding { kind: AskedKind; n: number; asked: string; changed: string | null; path: string | null; words: string; quoted: boolean; why_not?: string }
export interface AskedReading { findings: AskedFinding[]; unsure: string[] }
export interface AskedResult { read: boolean; why?: string; votes: number; held: AskedFinding[]; said: AskedFinding[]; unsure: string[]; say: string }

const WORDS_MAX = 300;
const tidy = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, WORDS_MAX);
const LEAD = String.raw`^\s*(?:[-*+]\s+)?\**READER`;
const R_MISSING = new RegExp(String.raw`${LEAD}\s+MISSING\**\s+(\d{1,3})\s*:\s*"(.*)"\s+--\s+(.*)$`, "i");
const R_CHANGED = (kind: string): RegExp => new RegExp(String.raw`${LEAD}\s+${kind}\**\s+(\d{1,3})\s*:\s*"(.*?)"\s+\|\|\s+"(.*)"\s+--\s+(.*)$`, "i");
const R_DIFFERENT = R_CHANGED("DIFFERENT"), R_BESIDE = R_CHANGED("BESIDE");
const R_UNSURE = new RegExp(String.raw`${LEAD}\s+UNSURE\**\s*:\s*(.+)$`, "i");

/** One reply's reader lines, each checked against the acceptance lines, the diff and the same reading's own MET and UNMET marks. */
export function readAsked(reply: string, marks: { met: number[]; unmet: number[] }, asks: readonly string[], diff: string, isTest: (path: string) => boolean): AskedReading {
  const sides = diffSides(diff), findings: AskedFinding[] = [], unsure: string[] = [];
  const inAsk = (n: number, w: string): boolean => n >= 1 && n <= asks.length && quoteIn(asks[n - 1]!, w);
  for (const l of reply.split("\n")) {
    const u = R_UNSURE.exec(l); if (u) { unsure.push(tidy(u[1]!)); continue; }
    const m = R_MISSING.exec(l);
    if (m) {
      const n = Number(m[1]), asked = tidy(m[2]!), ok = inAsk(n, asked), delivered = marks.unmet.includes(n) === false;
      const why = !ok ? "the quoted words are not in the asked line" : delivered ? "the same reading counts the line as delivered" : undefined;
      findings.push({ kind: "MISSING", n, asked, changed: null, path: null, words: tidy(m[3]!), quoted: why === undefined, ...(why ? { why_not: why } : {}) });
      continue;
    }
    const d = R_DIFFERENT.exec(l);
    if (d) {
      const n = Number(d[1]), asked = tidy(d[2]!), changed = tidy(d[3]!), ok = inAsk(n, asked), line = sides.added.find((x) => quoteIn(x.text, changed)), delivered = marks.unmet.includes(n) === false;
      const why = !ok ? "the quoted words are not in the asked line" : !line ? "the quoted line is not in the change" : delivered ? "the same reading counts the line as delivered" : undefined;
      findings.push({ kind: "DIFFERENT", n, asked, changed, path: line?.path ?? null, words: tidy(d[4]!), quoted: why === undefined, ...(why ? { why_not: why } : {}) });
      continue;
    }
    const b = R_BESIDE.exec(l);
    if (b) {
      const n = Number(b[1]), asked = tidy(b[2]!), changed = tidy(b[3]!), ok = inAsk(n, asked), line = sides.removed.find((x) => !isTest(x.path) && quoteIn(x.text, changed));
      const why = !ok ? "the quoted words are not in the asked line" : !line ? "the quoted line is not in the change" : undefined;
      findings.push({ kind: "BESIDE", n, asked, changed, path: line?.path ?? null, words: tidy(b[4]!), quoted: why === undefined, ...(why ? { why_not: why } : {}) });
    }
  }
  return { findings, unsure };
}
/** The extra paragraph of the line check and what to do with each reply. */
export function askedReader(asks: readonly string[], diff: string, isTest: (path: string) => boolean): LineCheckExtra {
  return { block: ASKED_READER_BLOCK, read: (reply, marks) => readAsked(reply, marks, asks, diff, isTest) };
}

/** The reader's result an earlier receipt holds, for a run that only checks the same change again: a hold stays until the change or the asked line moves. Null when the
 *  receipt has none, or when a held finding no longer quotes the line it names (the lines are then read again). Pure. */
export function askedCarried(v: unknown, asks: readonly string[]): AskedResult | null | "read again" {
  const r = v as AskedResult | null | undefined, list = (x: unknown): x is AskedFinding[] => Array.isArray(x) && x.every((f) => !!f && typeof f === "object" && typeof (f as AskedFinding).asked === "string" && Number.isInteger((f as AskedFinding).n));
  if (!r || typeof r !== "object" || r.read !== true) return null;
  if (!list(r.held) || !list(r.said) || !Array.isArray(r.unsure) || typeof r.say !== "string") return "read again";
  return r.held.every((f) => quoteIn(asks[f.n - 1] ?? "", f.asked)) ? r : "read again";
}

const isReading = (x: unknown): x is AskedReading => !!x && typeof x === "object" && Array.isArray((x as AskedReading).findings) && Array.isArray((x as AskedReading).unsure);
const keyOf = (f: AskedFinding): string => `${f.kind}|${f.n}|${f.kind === "BESIDE" ? f.path ?? "" : ""}`;
const cut = (s: string, n = 120): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const doesSay = (f: AskedFinding): string => (f.kind === "MISSING" ? `asked "${cut(f.asked)}", and nothing in the change does it` : f.kind === "DIFFERENT" ? `asked "${cut(f.asked)}", and the change does something else` : `the change takes away "${cut(f.changed ?? "")}", which was not asked for`);

/** What the readings say together: a finding that quoted correctly and that at least 2 readings give (same kind and line, for BESIDE the same path) is held; every
 *  other one is said. Pure. */
export function askedResult(readings: readonly unknown[] | undefined, why?: string): AskedResult {
  const rs = (readings ?? []).filter(isReading);
  const off = (w: string): AskedResult => ({ read: false, why: w, votes: rs.length, held: [], said: [], unsure: [], say: `A reader did not compare what was asked with the change: ${w}.` });
  if (why) return off(why);
  if (!rs.length) return off("no line check ran");
  const groups = new Map<string, { first: AskedFinding; quoted: AskedFinding | null; readers: number }>();
  for (const r of rs) {
    const seen = new Set<string>();
    for (const f of r.findings) {
      const k = keyOf(f), g = groups.get(k) ?? { first: f, quoted: null, readers: 0 };
      if (f.quoted && !g.quoted) g.quoted = f;
      if (f.quoted && !seen.has(k)) { seen.add(k); g.readers++; }
      groups.set(k, g);
    }
  }
  const held: AskedFinding[] = [], said: AskedFinding[] = [];
  for (const g of groups.values()) {
    if (g.quoted && g.readers >= 2) held.push(g.quoted);
    else if (g.quoted) said.push({ ...g.quoted, why_not: "only one reading said it" });
    else said.push(g.first);
  }
  const unsure = [...new Set(rs.flatMap((r) => r.unsure))].slice(0, 5);
  const say = held.length ? `A reader holds ${held.length} thing${held.length === 1 ? "" : "s"}: ${held.map(doesSay).join("; ")}.` : "A reader compared what was asked with the change and found nothing to hold.";
  return { read: true, votes: rs.length, held, said, unsure, say };
}

const noteText = (f: AskedFinding): string => (f.kind === "MISSING" ? `"${f.asked}" has nothing in the change: ${f.words}` : f.kind === "DIFFERENT" ? `"${f.asked}" against "${f.changed}": ${f.words}` : `the request ("${f.asked}") did not ask for this change, which takes away "${f.changed}": ${f.words}`);
/** The reader's result as the seal reads it: the reasons for unmet acceptance lines, the open notes for an edit that was not asked for, and the lines disclosed
 *  that hold nothing. Pure. */
export function askedNotes(r: AskedResult): { unmet: Record<number, string>; beside: { path: string; text: string }[]; disclosed: string[] } {
  const unmet: Record<number, string> = {}, beside: { path: string; text: string }[] = [];
  for (const f of r.held) {
    if (f.kind === "BESIDE") { if (f.path) beside.push({ path: f.path, text: `a reader says the request ("${f.asked}") did not ask for this change, which takes away "${f.changed}": ${f.words}` }); }
    else if (unmet[f.n] === undefined) unmet[f.n] = `a reader compared what was asked with the change: ${noteText(f)}`;
  }
  const disclosed = [...r.said.map((f) => `reader note, not a hold: ${noteText(f)}${f.why_not ? ` (${f.why_not})` : ""} (disclosed, does not cap)`), ...r.unsure.map((t) => `reader note, not a hold: ${t} (disclosed, does not cap)`)];
  return { unmet, beside, disclosed };
}
