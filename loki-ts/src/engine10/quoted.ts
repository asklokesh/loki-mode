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

interface SideLine { path: string; text: string; spot: number }
/** The lines of a unified diff by side, file headers and hunk headers left out. An added line carries the path after the change, a removed line the path before;
 *  spot numbers the unbroken block of changed lines it stands in. */
export function diffSides(diff: string): { added: SideLine[]; removed: SideLine[] } {
  const added: SideLine[] = [], removed: SideLine[] = [];
  let a = "", b = "", inHunk = false, spot = 0;
  for (const l of diff.split("\n")) {
    const g = /^diff --git a\/(.+?) b\/(.+)$/.exec(l);
    if (g) { a = g[1]!; b = g[2]!; inHunk = false; continue; }
    if (l.startsWith("@@")) { inHunk = true; spot++; continue; }
    if (!inHunk) { const m = /^\+\+\+ (?:b\/)?(.+)$/.exec(l); if (m && m[1] !== "/dev/null") b = m[1]!; const o = /^--- (?:a\/)?(.+)$/.exec(l); if (o && o[1] !== "/dev/null") a = o[1]!; continue; }
    if (l.startsWith("+")) added.push({ path: b, text: l.slice(1), spot });
    else if (l.startsWith("-")) removed.push({ path: a, text: l.slice(1), spot });
    else if (!l.startsWith("\\")) spot++;
  }
  return { added, removed };
}

/** The 1-based acceptance lines a text names: "acceptance line N" or "UNMET: line N" (in range; a bare "line N" is most often a line of a source file), or the first 60 characters of the line (lowercased) are in the text. */
export function askedLineOf(text: string, asks: readonly string[]): number[] {
  const hit = new Set<number>(), low = text.toLowerCase();
  for (const m of text.matchAll(/\b(?:acceptance\s+|unmet[\s:*]+)line\s+(\d{1,3})\b/gi)) { const n = Number(m[1]); if (n >= 1 && n <= asks.length) hit.add(n); }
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
// A reading that names a fault in another form than the one asked for is read all the same, and a reader line that cannot be read is said on the receipt: none is dropped.
export const ASKED_READER_BLOCK = [
  "After your MET and UNMET lines you may add reader lines, one for each point where the diff below differs from what was asked, in one of these three ways. Copy words exactly as they stand in the acceptance lines above or in the diff below.",
  "READER MISSING <n>: \"<words copied from acceptance line n>\" -- <the asked part that has no code in the diff>",
  "READER DIFFERENT <n>: \"<words copied from acceptance line n>\" || \"<one added line copied from the diff>\" -- <how what the code does differs from what was asked>",
  "READER BESIDE <n>: \"<words copied from acceptance line n>\" || \"<one removed line copied from the diff>\" -- <what stops working that line n did not ask to change>",
  "READER UNSURE: <what you could not tell>",
  "You see the diff and not the rest of the repository. When an asked part may have been there before this change, write READER UNSURE for it, never READER MISSING. A line that only moved or was indented again, or whose removal the acceptance lines ask for, is no READER BESIDE.",
  "Write a reader line only when you can copy both sides exactly as they stand above. If you are not sure, write READER UNSURE. A reader line never makes a line MET.",
].join("\n");
export const askedReaderOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_ASKED_READER"] ?? "").trim());

export type AskedKind = "MISSING" | "DIFFERENT" | "BESIDE";
export interface AskedFinding { kind: AskedKind; n: number; asked: string; changed: string | null; path: string | null; words: string; quoted: boolean; why_not?: string }
export interface AskedReading { findings: AskedFinding[]; unsure: string[] }
export interface AskedResult { read: boolean; why?: string; votes: number; held: AskedFinding[]; said: AskedFinding[]; unsure: string[]; say: string }

const WORDS_MAX = 300;
const tidy = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, WORDS_MAX);
// A model writes the asked form with curly quotes, a long dash, a list mark or bold as well. \u2013 and \u2014 are the long dashes.
const READER_LINE = /^[\s>*_+`~-]*(?:\d{1,3}[.)]\s*)?[\s*_`]*(READER)\b[\s*_:]*(?:(MISSING|DIFFERENT|BESIDE|UNSURE)\b)?[\s*_:]*(.*)$/i;
const LINE_NO = /^(?:(?:acceptance\s+)?line\s+)?[<([#]*(\d{1,3})[>)\]]*/i;
const BETWEEN = /^[\s*_:|,.=>\u2013\u2014-]+/, ENDS_QUOTE = /^[\s*_]*(?:\|\||[\u2013\u2014-]|$)/;
const MARKS = ["\"\u201c\u201d\u201e\u00ab\u00bb", "`", "'\u2018\u2019"];
const NOTHING = /^[\W_]*(?:none|nothing|no|nil|lines|n\/a)?[\W_]*$/i;
/** The quoted text s begins with, and what stands after it: the longest one that is really there (code holds quote marks of its own), else up to the first mark that ends it. */
function takeQuote(s: string, there: (q: string) => boolean): { q: string; rest: string } | null {
  const t = s.replace(BETWEEN, ""), marks = MARKS.find((m) => t !== "" && m.includes(t[0]!));
  if (marks === undefined) return null;
  const ends = [...t.split("").keys()].filter((i) => i > 0 && marks.includes(t[i]!));
  const end = [...ends].reverse().find((i) => there(t.slice(1, i))) ?? ends.find((i) => ENDS_QUOTE.test(t.slice(i + 1))) ?? ends[0];
  return end === undefined ? null : { q: tidy(t.slice(1, end)), rest: t.slice(end + 1) };
}

/** One reply's reader lines, each checked against the acceptance lines, the diff and the same reading's own MET and UNMET marks. */
export function readAsked(reply: string, marks: { met: number[]; unmet: number[] }, asks: readonly string[], diff: string, isTest: (path: string) => boolean): AskedReading {
  const sides = diffSides(diff), findings: AskedFinding[] = [], unsure: string[] = [];
  const inAsk = (n: number, w: string): boolean => n >= 1 && n <= asks.length && quoteIn(asks[n - 1]!, w);
  const back = (x: SideLine): boolean => sides.added.some((a) => a.spot === x.spot && squash(a.text) === squash(x.text)); // the whole line stands in the same place after the change; a copy somewhere else does not give back what this place did
  for (const l of reply.split("\n")) {
    const m = READER_LINE.exec(l);
    if (!m || (!m[2] && m[1] !== "READER") || NOTHING.test(m[3]!)) continue;
    const kind = m[2]?.toUpperCase() as AskedKind | "UNSURE" | undefined, no = LINE_NO.exec(m[3]!), n = Number(no?.[1]);
    if (kind === "UNSURE") { unsure.push(tidy(m[3]!)); continue; }
    const side = kind === "DIFFERENT" ? sides.added : sides.removed.filter((x) => !isTest(x.path));
    const a = kind && no ? takeQuote(m[3]!.slice(no[0].length), (q) => inAsk(n, q)) : null, c = a && kind !== "MISSING" ? takeQuote(a.rest, (q) => side.some((x) => quoteIn(x.text, q))) : null;
    if (!kind || !a || (kind !== "MISSING" && !c)) { unsure.push(`Loki could not read this line of the reader: ${tidy(l)}`); continue; }
    const asked = a.q, words = tidy((c ?? a).rest.replace(BETWEEN, "")) || "it gave no reason", at = c ? side.filter((x) => quoteIn(x.text, c.q)) : [], line = at.find((x) => kind !== "BESIDE" || !back(x)) ?? at[0];
    const why = !inAsk(n, asked) ? "the quoted words are not in the asked line" : c && !line ? "the quoted line is not in the change"
      : kind === "BESIDE" ? (back(line!) ? "the quoted line is still there, indented again" : undefined) : !marks.unmet.includes(n) ? "the same reading counts the line as delivered" : undefined;
    findings.push({ kind, n, asked, changed: c?.q ?? null, path: line?.path ?? null, words, quoted: why === undefined, ...(why ? { why_not: why } : {}) });
  }
  return { findings, unsure };
}
/** The extra paragraph of the line check and what to do with each reply. */
export function askedReader(asks: readonly string[], diff: string, isTest: (path: string) => boolean): LineCheckExtra {
  return { block: ASKED_READER_BLOCK, read: (reply, marks) => readAsked(reply, marks, asks, diff, isTest) };
}

/** Why the reader did not compare. Every reason but the first is said on the receipt. */
export const NO_LINE_CHECK = "no line check ran", READ_IN_PARTS = "the change was read in parts";
/** The reader's result an earlier receipt holds, for a run that only checks the same change again: a hold stays until the change or the asked line moves. The lines are
 *  read again when the receipt has no reading (the reader was off, or an older Loki wrote it) or a held finding no longer quotes the line it names; a change read in parts is not. Pure. */
export function askedCarried(v: unknown, asks: readonly string[]): AskedResult | "read again" {
  const r = v as AskedResult | null | undefined, list = (x: unknown): x is AskedFinding[] => Array.isArray(x) && x.every((f) => !!f && typeof f === "object" && typeof (f as AskedFinding).asked === "string" && Number.isInteger((f as AskedFinding).n));
  if (!r || typeof r !== "object" || (r.read !== true && r.why !== READ_IN_PARTS) || !list(r.held) || !list(r.said) || !Array.isArray(r.unsure) || typeof r.say !== "string") return "read again";
  return r.held.every((f) => quoteIn(asks[f.n - 1] ?? "", f.asked)) ? r : "read again";
}

const isReading = (x: unknown): x is AskedReading => !!x && typeof x === "object" && Array.isArray((x as AskedReading).findings) && Array.isArray((x as AskedReading).unsure);
/** What two readings agree on: the asked line that is not delivered, whichever way each says it, or the file the change takes something away from, whichever line of it each quotes: a miss costs more than a question. */
const agreeOn = (f: AskedFinding): string => (f.kind === "BESIDE" ? `file ${f.path}` : `line ${f.n}`);
const sameSaid = (a: AskedFinding, b: AskedFinding): boolean => a.kind === b.kind && a.n === b.n && a.asked === b.asked && a.changed === b.changed;
const cut = (s: string, n = 120): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const doesSay = (f: AskedFinding): string => (f.kind === "MISSING" ? `asked "${cut(f.asked)}", and nothing in the change does it` : f.kind === "DIFFERENT" ? `asked "${cut(f.asked)}", and the change does something else` : `the change takes away "${cut(f.changed ?? "")}", which was not asked for`);

/** What the readings say together: a point that at least 2 readings give with quotes that are there (agreeOn) is held, by the first finding of it; every other
 *  finding is said, and so is what could not be read. Pure. */
export function askedResult(readings: readonly unknown[] | undefined, why?: string): AskedResult {
  const rs = (readings ?? []).filter(isReading);
  const off = (w: string): AskedResult => ({ read: false, why: w, votes: rs.length, held: [], said: [], unsure: [], say: `A reader did not compare what was asked with the change: ${w}.` });
  if (why) return off(why);
  if (!rs.length) return off(NO_LINE_CHECK);
  const groups = new Map<string, { f: AskedFinding; reader: number }[]>(), held: AskedFinding[] = [], said: AskedFinding[] = [];
  const say1 = (f: AskedFinding): void => { if (![...held, ...said].some((x) => sameSaid(x, f))) said.push(f); };
  rs.forEach((r, reader) => { for (const f of r.findings) if (f.quoted) groups.set(agreeOn(f), [...(groups.get(agreeOn(f)) ?? []), { f, reader }]); });
  const agreed = [...groups.values()].map((g) => ({ g, two: new Set(g.map((x) => x.reader)).size >= 2 }));
  for (const { g, two } of agreed) if (two) held.push(g[0]!.f);
  for (const { g, two } of agreed) for (const { f } of g) say1({ ...f, why_not: two ? "more on what a reader already holds" : "only one reading said it" });
  for (const r of rs) for (const f of r.findings) if (!f.quoted) say1(f);
  const unsure = [...new Set(rs.flatMap((r) => r.unsure))], notes = said.length + unsure.length;
  const say = held.length ? `A reader holds ${held.length} thing${held.length === 1 ? "" : "s"}: ${held.map(doesSay).join("; ")}.`
    : notes ? `A reader compared what was asked with the change: it holds nothing and leaves ${notes} note${notes === 1 ? "" : "s"}.` : "A reader compared what was asked with the change and found nothing to hold.";
  return { read: true, votes: rs.length, held, said, unsure, say };
}

/** The leads of the reader's two holds, which hold_labels.ts words for a person. */
export const READER_SAYS = "a reader says ", READER_LINE_LEAD = "a reader compared what was asked with the change: ";
const noteText = (f: AskedFinding): string => (f.kind === "MISSING" ? `"${f.asked}" has nothing in the change: ${f.words}` : f.kind === "DIFFERENT" ? `"${f.asked}" against "${f.changed}": ${f.words}` : `the change takes away "${f.changed}", which the request ("${f.asked}") did not ask for: ${f.words}`);
/** The reader's result as the seal reads it: the reasons for unmet acceptance lines, the open notes for an edit that was not asked for, and the lines disclosed
 *  that hold nothing. Pure. */
export function askedNotes(r: AskedResult): { unmet: Record<number, string>; beside: { path: string; text: string }[]; disclosed: string[] } {
  const unmet: Record<number, string> = {}, beside: { path: string; text: string }[] = [];
  for (const f of r.held) {
    if (f.kind === "BESIDE") { if (f.path) beside.push({ path: f.path, text: `${READER_SAYS}${noteText(f)}` }); }
    else if (unmet[f.n] === undefined) unmet[f.n] = `${READER_LINE_LEAD}${noteText(f)}`;
  }
  if (!r.read) return { unmet, beside, disclosed: r.why === NO_LINE_CHECK ? [] : [`${r.say} (disclosed, does not cap)`] };
  const disclosed = [...r.said.map((f) => `reader note, not a hold: ${noteText(f)}${f.why_not ? ` (${f.why_not})` : ""} (disclosed, does not cap)`), ...r.unsure.map((t) => `reader note, not a hold: ${t} (disclosed, does not cap)`)];
  return { unmet, beside, disclosed };
}
