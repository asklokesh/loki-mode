// The Hub calls of the product book, and the book as chapters and as one file. New file: no library file owns the book.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface BookSource { path: string; symbol: string }
export interface BookSection { id: string; title: string; text: string; sources: BookSource[]; made_at: string }
export type ChapterKey = "what" | "who" | "can" | "flows" | "words" | "built" | "builders";
export interface BookChapter { key: ChapterKey; title: string; sections: BookSection[] }
export interface BookJob { state: "running" | "done" | "stopped" | "failed" | "writing_elsewhere"; /** the last sign of the writer */ beat_at: string; step: number; of: number; chapter: string | null; started_at: string; ended_at: string | null; by: string; usd: number | null; say: string; go_on: boolean }
export interface BookPlan { chapters: string[]; minutes_low: number; minutes_high: number; usd_low: number | null; usd_high: number | null; model: string | null; say: string }
export interface BookAnswer {
  repo: string;
  chapters?: BookChapter[];
  sections: BookSection[];
  edits: { id: string; section: string; text: string; state: string; by: string; at: string; work: string | null }[];
  job?: BookJob | null;
  made_at?: string | null;
  /** the written chapters that are older than the code */
  older?: { key: string; title: string; changed?: string[] }[];
  say: string;
  can: { make: boolean; edit: boolean; start: boolean };
  plan?: BookPlan;
}
export const getBook = (repo: string): Promise<BookAnswer> => hubGet(`/v1/book?repo=${encodeURIComponent(repo)}`);
/** Starts nothing: the answer carries the plan, with the expected time and cost. */
export const planBook = (repo: string): Promise<BookAnswer> => sendJson("POST", "/v1/book/make", { repo });
/** Spends money: only the press on "Start writing" or "Go on" calls it. */
export const writeBook = (repo: string, goOn = false): Promise<BookAnswer> => sendJson("POST", "/v1/book/make", { repo, yes: true, ...(goOn ? { go_on: true } : {}) });
/** Another Hub is writing this book. Without yes nothing starts and the answer carries the plan; with yes this Hub writes on and spends money. */
export const takeOverBook = (repo: string, yes: boolean): Promise<BookAnswer> => sendJson("POST", "/v1/book/make", { repo, take_over: true, ...(yes ? { yes: true } : {}) });
export const editSection = (repo: string, id: string, text: string): Promise<BookAnswer> => sendJson("PUT", `/v1/book/sections/${encodeURIComponent(id)}`, { repo, text });
/** Without yes nothing starts, and a start answers with the brief whose expected cost is shown first. */
export const decideEdit = (id: string, act: "start" | "drop", yes = false): Promise<BookAnswer & { brief?: string }> => sendJson("POST", `/v1/book/edits/${encodeURIComponent(id)}/decide`, { act, ...(yes ? { yes: true } : {}) });

/** The chapters of an answer; a Hub that sends none, or a book made before chapters, has its paragraphs grouped by title. */
export function chaptersOf(b: BookAnswer): BookChapter[] {
  if (b.chapters?.length) return b.chapters;
  const by = new Map<string, BookSection[]>();
  for (const s of b.sections) by.set(s.title, [...(by.get(s.title) ?? []), s]);
  return [...by].map(([title, sections]) => ({ key: title as ChapterKey, title, sections }));
}
/** The chapters written for a reader; what is known about the code ("built", "builders") is not among them. */
export const READER_KEYS: readonly string[] = ["what", "who", "can", "flows", "words"];
export const readerChapters = (b: BookAnswer): BookChapter[] => chaptersOf(b).filter((c) => READER_KEYS.includes(c.key));
/** A paragraph without its commands: fenced blocks and shell lines are dropped, and a whole script is nothing. */
export function proseOf(text: string): string {
  if (text.trimStart().startsWith("#!")) return "";
  return text.replace(/```[\s\S]*?(```|$)/g, "").split("\n").filter((l) => !/^\s*(#!|\$ )/.test(l)).join("\n").trim();
}
/** The first two sentences of what the product is, or "". */
export function introOf(b: BookAnswer): string {
  const what = readerChapters(b).find((c) => c.key === "what");
  const first = what?.sections.map((s) => proseOf(s.text)).find(Boolean)?.split(/\n\s*\n/)[0] ?? "";
  return first.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ");
}
/** What a chapter was written from, each source once. */
export const sourcesOf = (c: BookChapter): string[] => [...new Set(c.sections.flatMap((s) => s.sources.map((x) => `${x.path} (${x.symbol})`)))];

/** The date a book was written, in full: a printed or saved copy is read long after. */
export const writtenSay = (at: string): string => `Written ${at.slice(0, 10)} (UTC).`;

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c]!);

/** The whole book as one HTML file: no script, nothing loaded from outside, every value escaped. */
export function bookHtml(b: BookAnswer): string {
  const body = chaptersOf(b).map((c) => {
    const text = c.sections.map((s) => `<p>${esc(s.text)}</p>`).join("\n");
    const sources = `<details><summary>Sources</summary><ul>${sourcesOf(c).map((x) => `<li>${esc(x)}</li>`).join("")}</ul></details>`;
    const stale = b.older?.some((o) => o.key === c.key) ? `<p><strong>${esc(c.title)} is older than the code.</strong></p>\n` : "";
    return c.key === "builders" ? `<details><summary>${esc(c.title)}</summary>\n${stale}${text}\n${sources}</details>` : `<h2>${esc(c.title)}</h2>\n${stale}${text}\n${sources}`;
  }).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(b.repo)}</title>
<style>body{max-width:66ch;margin:0 auto;padding:1rem;font:1rem/1.7 system-ui,sans-serif;overflow-wrap:anywhere}h2{margin-top:2rem}details{margin:1rem 0}</style></head>
<body><h1>${esc(b.repo)}</h1>
${b.made_at ? `<p>${esc(writtenSay(b.made_at))}</p>\n` : ""}${body}
</body></html>
`;
}
