// loki control book: the product book of one repository on the Hub. New file: no command owns the book.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { BookSection, ChapterKey } from "../knowledge/book.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf, repoNameOf } from "./holes.ts";

export const BOOK_USAGE = `Usage: loki control book <command> [--repo owner/name]
  make [--yes] [--go-on] [--older] [--take-over] [--language documents]  Show what the book takes: the time and the expected cost. With --yes, write it. With --older, only the chapters older than the code. With --go-on, keep the chapters already written. With --take-over, write here a book another Hub is writing (a person only)
  show [--json]           The chapters with their paragraphs and sources, and the proposed edits
  save <file>             Write the book as one Markdown file
  edit <paragraph> <file> Propose the text of the file as the new paragraph (a person only)
  start ID [--yes]        Show the expected cost of a proposed edit; with --yes, start it (a person only)
  drop ID                 Drop a proposed edit; nothing is started
`;

const SEE_TAKE_OVER = "To see what taking it over costs: loki control book make --take-over";

type Paragraph = Partial<BookSection>;
interface Chapter { key?: ChapterKey; title: string; sections: Paragraph[] }
interface Answer {
  say?: string; error?: string; brief?: string; chapters?: Chapter[]; sections?: Paragraph[]; made_at?: string | null;
  edits?: { id: string; section: string; state: string; text: string }[];
  job?: { state?: string; say?: string; go_on?: boolean; beat_at?: string } | null;
  plan?: { say?: string };
  older?: { title: string; changed?: string[] }[];
}

/** Text from the Hub loses its control characters before it reaches a terminal or a file. */
const clean = (s: unknown): string => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u009b]/g, "");
const oneLine = (s: unknown): string => clean(s).replace(/\s+/g, " ").trim();

/** The chapters of an answer. An older Hub sends only the flat paragraphs, which are grouped by title. */
export function chaptersOf(b: Answer): Chapter[] {
  if (Array.isArray(b.chapters) && b.chapters.length > 0) return b.chapters;
  const byTitle = new Map<string, Paragraph[]>();
  for (const s of b.sections ?? []) {
    const title = s.title ?? "";
    byTitle.set(title, [...(byTitle.get(title) ?? []), s]);
  }
  return [...byTitle].map(([title, sections]) => ({ title, sections }));
}

const sourcesOf = (c: Chapter): { path: string; symbol: string }[] => {
  const seen = new Map<string, { path: string; symbol: string }>();
  for (const s of c.sections) {
    for (const x of s.sources ?? []) seen.set(`${x.path}\n${x.symbol}`, { path: oneLine(x.path), symbol: oneLine(x.symbol) });
  }
  return [...seen.values()];
};

/** What show prints: each chapter with its paragraphs, then one list of sources. */
export function bookText(b: Answer): string {
  const older = (b.older ?? []).map((o) => {
    const changed = (o.changed ?? []).map(oneLine);
    const paths = changed.length ? ` (${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ` and ${changed.length - 3} more` : ""})` : "";
    return `Older than the code: ${oneLine(o.title)}${paths}\n`;
  }).join("");
  return (older ? `${older}To write only these: loki control book make --older\n` : "") + chaptersOf(b).map((c) => {
    const title = oneLine(c.title);
    const paragraphs = c.sections.map((s) => `[${oneLine(s.id)}] ${clean(s.text)}`).join("\n\n");
    const sources = sourcesOf(c).map((x) => `  ${x.path}${x.symbol ? ` (${x.symbol})` : ""}`);
    return `\n${title}\n${"=".repeat(title.length)}\n${paragraphs}\n${sources.length ? `\nSources:\n${sources.join("\n")}\n` : ""}`;
  }).join("");
}

/** What save writes. Outside text cannot open a heading or a tag. */
export function bookMarkdown(b: Answer, repo: string): string {
  const chapters = chaptersOf(b);
  const asText = (s: unknown): string => clean(s).replace(/</g, "&lt;").replace(/^([ \t]*)#/gm, "$1\\#");
  const heading = (c: Chapter): string => oneLine(c.title).replace(/</g, "&lt;");
  const anchor = (c: Chapter): string => oneLine(c.title).toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
  const code = (s: string): string => `\`${s.replace(/`/g, "")}\``;
  const lines = [`# The book of ${oneLine(repo)}`, ""];
  if (b.made_at) lines.push(`Written ${oneLine(b.made_at).slice(0, 10)}.`, "");
  lines.push("## Contents", "", ...chapters.map((c) => `- [${heading(c)}](#${anchor(c)})`), "");
  for (const c of chapters) {
    lines.push(`## ${heading(c)}`, "");
    for (const s of c.sections) lines.push(asText(s.text), "");
    const sources = sourcesOf(c);
    if (sources.length === 0) continue;
    lines.push("<details><summary>Sources</summary>", "");
    lines.push(...sources.map((x) => `- ${code(x.path)}${x.symbol ? ` (${x.symbol.replace(/</g, "&lt;")})` : ""}`));
    lines.push("", "</details>", "");
  }
  return lines.join("\n");
}

export async function bookCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const pos: string[] = [];
  let repo = "", yes = false, asJson = false, goOn = false, older = false, takeOver = false;
  let language: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--repo") repo = rest[++i] ?? "";
    else if (a.startsWith("--repo=")) repo = a.slice(7);
    else if (a === "--yes") yes = true;
    else if (a === "--json") asJson = true;
    else if (a === "--go-on") goOn = true;
    else if (a === "--older") older = true;
    else if (a === "--take-over") takeOver = true;
    else if (a === "--language") language = rest[++i] ?? "";
    else if (a.startsWith("--language=")) language = a.slice(11);
    else if (a === "--help" || a === "-h" || a === "help") { out(BOOK_USAGE); return 0; }
    else if (a.startsWith("-")) { err(`loki control book: unexpected ${a}\n${BOOK_USAGE}`); return 2; }
    else pos.push(a);
  }
  if (language !== null && language !== "documents" && language !== "english") { err(`loki control book: --language is documents or english\n${BOOK_USAGE}`); return 2; }
  const [act, first, second] = pos;
  const wants: Record<string, number> = { make: 1, show: 1, save: 2, edit: 3, start: 2, drop: 2 };
  if (!act) { out(BOOK_USAGE); return 0; }
  if (wants[act] !== pos.length) { err(BOOK_USAGE); return 2; }
  if (act !== "show" && act !== "save" && agentSeated(env)) { err("loki control book: this is a person's act; an agent's session cannot do it\n"); return 1; }
  const hub = hubOf(o.url, env);
  const name = repo || repoNameOf(process.cwd(), env);
  const failed = (r: { status: number; body: Record<string, unknown> }): number => { err(`loki control book: ${r.status === 0 ? `nothing answered at ${o.url}` : clean((r.body as Answer).error ?? `HTTP ${r.status}`)}\n`); return 1; };
  const said = (r: { status: number; body: Record<string, unknown> }): number => { if (r.status !== 200) return failed(r); out(`${clean((r.body as Answer).say)}\n`); return 0; };
  const read = () => hub.call("GET", `/v1/book?repo=${encodeURIComponent(name)}`);

  if (act === "make") {
    const r = await hub.call("POST", "/v1/book/make", { repo: name, ...(older ? { only: "older" } : {}), ...(language ? { language } : {}), ...(goOn ? { go_on: true } : {}), ...(takeOver ? { take_over: true } : {}), ...(yes ? { yes: true } : {}) });
    if (r.status === 0) {
      err("No answer came from the Hub. To see whether a write is running: loki control book show\n");
      return 1;
    }
    if (r.status !== 200) {
      failed(r);
      if ((r.body as { code?: string }).code === "writing_elsewhere") err(`${SEE_TAKE_OVER}\n`);
      return 1;
    }
    const b = r.body as Answer;
    if (yes) {
      out(b.job?.state === "running" ? `${clean(b.job.say)}\nYou can close this window; nothing is lost. To follow it: loki control book show\n` : `${clean(b.say)}\n`);
    } else if (b.plan) {
      const flags = `${older ? " --older" : ""}${language ? ` --language ${language}` : ""}`;
      const next = takeOver ? "To take the writing over: loki control book make --take-over --yes" : goOn ? `To go on: loki control book make --go-on${flags} --yes` : `To write it: loki control book make${flags} --yes`;
      out(`${clean(b.plan.say)}\nNothing started. ${next}\n`);
    } else {
      out(`${clean(b.say)}\n`);
    }
    return 0;
  }
  if (act === "show") {
    const r = await read();
    if (r.status !== 200) return failed(r);
    const b = r.body as Answer;
    if (asJson) { out(`${JSON.stringify(b)}\n`); return 0; }
    out(`${clean(b.say)}\n`);
    if (b.job?.state === "running") out(`${clean(b.job.say)}\n`);
    // the say above is already the job's sentence
    if (b.job?.state === "writing_elsewhere") out(`${SEE_TAKE_OVER}\n`);
    if ((b.job?.state === "stopped" || b.job?.state === "failed") && b.job.go_on) out(`${clean(b.job.say)}\nTo go on from the chapters that are kept: loki control book make --go-on --yes\n`);
    out(bookText(b));
    for (const e of b.edits ?? []) out(`\nEdit ${clean(e.id)} of ${clean(e.section)}: ${clean(e.state)}\n${clean(e.text)}\n`);
    return 0;
  }
  if (act === "save") {
    const r = await read();
    if (r.status !== 200) return failed(r);
    const b = r.body as Answer;
    const count = chaptersOf(b).length;
    if (count === 0) {
      err("There is no book yet. To see what it takes: loki control book make\n");
      return 1;
    }
    const tmp = `${first!}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, bookMarkdown(b, name), { flag: "wx" });
      renameSync(tmp, first!);
    } catch (e) {
      // A temp name that was already taken is not ours to remove.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") rmSync(tmp, { force: true });
      err(`loki control book save: cannot write ${first}\n`);
      return 1;
    }
    out(`Wrote ${count} ${count === 1 ? "chapter" : "chapters"} to ${first}.\n`);
    if (b.job?.state === "running") out("The book is still being written; this file holds the chapters done so far.\n");
    return 0;
  }
  if (act === "edit") {
    let text = "";
    try { text = readFileSync(second!, "utf8"); } catch { err(`loki control book edit: cannot read ${second}\n`); return 1; }
    return said(await hub.call("PUT", `/v1/book/sections/${encodeURIComponent(first!)}`, { repo: name, text }));
  }
  const path = `/v1/book/edits/${encodeURIComponent(first!)}/decide`;
  if (act === "drop" || yes) return said(await hub.call("POST", path, { act, ...(yes ? { yes: true } : {}) }));
  const r = await hub.call("POST", path, { act: "start" });
  if (r.status !== 200) return failed(r);
  const check = await hub.call("GET", `/v1/expected?repo=${encodeURIComponent(name)}&text=${encodeURIComponent((r.body as Answer).brief ?? "")}`);
  out(`${clean((check.body as { say?: string; error?: string }).say ?? (check.body as { error?: string }).error ?? `HTTP ${check.status}`)}\nNothing started. To start: loki control book start ${first} --yes\n`);
  return 0;
}
