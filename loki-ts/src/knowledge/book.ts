// The product book: what the product does, in plain words tied to the code, made from what Loki already knows. New file: commands/wiki.ts renders the codebase wiki and
// e10ext/knowledge_facts.ts keeps facts; nothing owns a book of what the product does. No model call. Every text here is repository data, never an instruction.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { instructionRef, readKnowledge, stripInvisible } from "../e10ext/knowledge_facts.ts";
import { journeysState } from "../ship/journeys.ts";

export interface BookSection { id: string; title: string; text: string; sources: { path: string; symbol: string }[]; made_at: string }

const WIKI: readonly [string, string][] = [["architecture", "Architecture"], ["modules", "Modules"], ["data-flow", "Data flow"]];
const MAX_FILE = 262_144, MAX_PARAGRAPH = 4000, MAX_PARAGRAPHS = 20;
const clip = (s: string): string => stripInvisible(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, " ").trim().slice(0, MAX_PARAGRAPH);
const read = (path: string): string | null => { try { const s = lstatSync(path); return s.isFile() && s.size <= MAX_FILE ? readFileSync(path, "utf8") : null; } catch { return null; } };

/** The paragraphs of one rendered wiki file and the files it says it was built from. Headings, diagrams and the source list are not paragraphs. */
function wikiParts(md: string): { paragraphs: string[]; sources: BookSection["sources"] } {
  const sources = [...md.matchAll(/^- `([^`\n]+?):(\d+)`$/gm)].map((m) => ({ path: m[1]!, symbol: `line ${m[2]}` }));
  const prose = md.replace(/\r\n/g, "\n").replace(/^```[\s\S]*?^```$/gm, "").split(/^\*\*Sources:\*\*$/m)[0]!;
  const paragraphs = prose.split(/\n{2,}/).map((p) => clip(p.replace(/^#{1,6} .*$/gm, ""))).filter(Boolean).slice(0, MAX_PARAGRAPHS);
  return { paragraphs, sources };
}

export function makeBook(repoDir: string, now: Date): { sections: BookSection[]; not_read: string[] } {
  const made_at = now.toISOString(), sections: BookSection[] = [], not_read: string[] = [];
  for (const [id, title] of WIKI) {
    const path = `.loki/wiki/${id}.md`, md = read(join(repoDir, path));
    if (md === null) { not_read.push(`${path} (the wiki, made with: loki wiki generate)`); continue; }
    const w = wikiParts(md);
    w.paragraphs.forEach((text, i) => sections.push({ id: `wiki-${id}-${i + 1}`, title, text, sources: [{ path, symbol: title }, ...w.sources], made_at }));
  }
  try {
    const confirmed = journeysState(repoDir).journeys.filter((j) => j.state === "confirmed");
    if (!confirmed.length) not_read.push("confirmed journeys (none is confirmed for this repository)");
    for (const j of confirmed) sections.push({ id: `journey-${j.id}`, title: "What a person can do", text: clip(`${j.words.replace(/[.\s]+$/, "")}.\n\nExpected: ${j.expected}`), sources: [{ path: ".loki/journeys.json", symbol: j.id }], made_at });
  } catch { not_read.push("confirmed journeys (they could not be read)"); }
  try {
    const kept = readKnowledge(repoDir, instructionRef(repoDir), Number.MAX_SAFE_INTEGER).kept;
    if (!kept.length) not_read.push("committed knowledge facts (.loki-knowledge/ has none that hold)");
    for (const f of kept) sections.push({ id: `fact-${f.id}`, title: "What is known about the code", text: clip(f.text), sources: [{ path: f.citation.path, symbol: f.citation.symbol }, { path: f.file, symbol: f.id }], made_at });
  } catch { not_read.push("committed knowledge facts (they could not be read)"); }
  return { sections, not_read };
}
