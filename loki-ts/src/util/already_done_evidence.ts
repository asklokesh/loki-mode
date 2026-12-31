// loki-ts/src/util/already_done_evidence.ts -- deterministic evidence search behind the E-66
// already-done check (moved out of engine10/already_done.ts to keep the core under its line cap,
// D29/D33). Pure reads over the repo map, test map and CHANGELOG/README headings.
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { RepoMap } from "../engine10/repomap.ts";
import { linkedHits } from "../e10ext/compound_match.ts";
import { escapeRegex } from "./regex_escape.ts";
import type { TestMap } from "../engine10/types.ts";

export interface EvidenceHit {
  source: "code" | "test" | "changelog";
  path: string;
  line: string; // the matching symbol, test path, or heading text
}

const DOC_FILES = ["CHANGELOG.md", "README.md"];
// One keyword hit alone is too weak (a task naming an existing file would always look like a candidate); a second independent source is the cheap gate.
const MIN_CATEGORIES = 2;
// Caps the brief and receipt evidence per source, not on the concatenated total, so one noisy source cannot crowd out the other two.
const PER_SOURCE_CAP = 7;

// Generic words carry no signal that THIS task's feature exists (E-66 review: "Add a dark mode toggle" matched 653 lines on words alone).
// A curated list, not a dictionary; a surviving keyword still needs a second independent category.
const STOP_WORDS = new Set([
  // function words
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "had", "has", "have",
  "if", "in", "into", "is", "it", "its", "not", "of", "on", "or", "such", "than", "that", "the",
  "their", "them", "then", "there", "these", "they", "this", "those", "to", "too", "via", "was",
  "were", "will", "with", "without", "your", "you", "can",
  // generic task verbs: every feature request says one of these, none of them names the feature
  "add", "adds", "added", "adding", "remove", "removes", "removed", "removing",
  "update", "updates", "updated", "updating", "support", "supports", "supported", "supporting",
  "allow", "allows", "allowed", "allowing", "enable", "enables", "enabled", "enabling",
  "disable", "disables", "disabled", "disabling", "create", "creates", "created", "creating",
  "make", "makes", "made", "making", "implement", "implements", "implemented", "implementing",
  "change", "changes", "changed", "changing", "build", "builds", "built", "building",
  "fix", "fixes", "fixed", "fixing", "improve", "improves", "improved", "improving", "new", "old",
  // generic UI/domain nouns: recur across unrelated features in any real product's history
  "mode", "modes", "toggle", "toggles", "toggled", "setting", "settings", "option", "options",
  "page", "pages", "button", "buttons", "panel", "panels", "screen", "screens", "view", "views",
  "menu", "menus", "dialog", "dialogs", "modal", "modals", "tab", "tabs", "field", "fields",
  "form", "forms", "list", "lists", "item", "items", "file", "files", "feature", "features", "data",
]);

function keywords(task: string): string[] {
  const words = task.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  return Array.from(new Set(words.filter((w) => w.length > 2 && !STOP_WORDS.has(w))));
}

/** Whole tokens in `s` (split on anything that is not a letter or digit), never a substring set:
 *  "page" must not match inside "ProjectsPage" or "projectspage.state.test.mjs". */
function tokenSet(s: string): Set<string> {
  return new Set(s.toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

function codeEvidence(words: string[], repoMap: RepoMap): EvidenceHit[] {
  const hits: EvidenceHit[] = [];
  for (const entry of repoMap.entries) {
    for (const sym of entry.symbols) {
      if (words.includes(sym.toLowerCase())) hits.push({ source: "code", path: entry.path, line: sym });
    }
  }
  return hits;
}

function testEvidence(words: string[], testMap: TestMap): EvidenceHit[] {
  const hits: EvidenceHit[] = [];
  for (const t of testMap.tests) {
    const toks = tokenSet(basename(t.path));
    if (words.some((w) => toks.has(w))) hits.push({ source: "test", path: t.path, line: t.path });
  }
  return hits;
}

/** Markdown headings ("# ...", "## ...") in CHANGELOG.md / README.md naming a task keyword. */
function docEvidence(words: string[], repoDir: string): EvidenceHit[] {
  const hits: EvidenceHit[] = [];
  for (const name of DOC_FILES) {
    let text: string;
    try {
      text = readFileSync(join(repoDir, name), "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("#")) continue;
      const heading = line.replace(/^#+\s*/, "");
      const toks = tokenSet(heading);
      if (words.some((w) => toks.has(w))) hits.push({ source: "changelog", path: name, line: heading });
    }
  }
  return hits;
}

/** True when `word` alone (not the task's keyword set as a whole) is named in at least
 *  MIN_CATEGORIES distinct sources -- the real signal that a search across many keywords must
 *  require. Two unrelated keywords each hitting a different source coincidentally (E-66 review:
 *  "toggle" matched an unrelated test, "mode" matched an unrelated changelog entry -- neither said
 *  anything about the other) is not evidence that the *same* feature already exists; one keyword
 *  naming the feature in more than one place is. */
function wordSpansCategories(word: string, repoMap: RepoMap, testMap: TestMap, repoDir: string): boolean {
  const cats = new Set<EvidenceHit["source"]>();
  if (codeEvidence([word], repoMap).length > 0) cats.add("code");
  if (testEvidence([word], testMap).length > 0) cats.add("test");
  if (docEvidence([word], repoDir).length > 0) cats.add("changelog");
  return cats.size >= MIN_CATEGORIES;
}

/** Candidate evidence: at least one keyword individually clears MIN_CATEGORIES (see
 *  wordSpansCategories), then every keyword's hits are returned, each source capped to
 *  PER_SOURCE_CAP. Empty means "not a candidate" -- Intake must never start a session over a
 *  single weak match, over words too generic to name this task's actual feature (STOP_WORDS), or
 *  over unrelated keywords that only coincidentally cover different sources. */
export function findEvidence(task: string, repoMap: RepoMap, testMap: TestMap, repoDir: string): EvidenceHit[] {
  const words = keywords(task);
  if (words.length === 0) return [];
  const linked = words.flatMap((w) => linkedHits(w, repoMap, testMap, repoDir));
  if (linked.length === 0 && !words.some((w) => wordSpansCategories(w, repoMap, testMap, repoDir))) return [];
  const all = [...codeEvidence(words, repoMap), ...testEvidence(words, testMap), ...docEvidence(words, repoDir), ...linked];
  const uniq = [...new Map(all.map((h) => [`${h.source}|${h.path}|${h.line}`, h])).values()];
  return (["code", "test", "changelog"] as const).flatMap((s) => uniq.filter((h) => h.source === s).slice(0, PER_SOURCE_CAP));
}

export function evidenceLines(hits: EvidenceHit[]): string[] {
  return hits.map((h) => `${h.path}: ${h.line}`);
}


const DOC = /(?:^|\/)(?:CHANGELOG|README|HISTORY|RELEASES?|NEWS)[^/]*$|\.(?:md|mdx|markdown|rst|txt|adoc)$/i, SNIP_LINES = 12, SNIP_MAX = 8;
export interface Citation { ok: true; files: string[]; code: string /* the cited lines as they stand in the tree */ }
/** What a "this is already there" answer points at, read in the tree the answer is about: at least one line of a code or test file, every cited line inside its
 *  file. A changelog or a README says that something was written down, not that it works. `files` resolves a file cited by its name alone, or by the end of its path when one file has it. Pure reads. */
export function citationOf(text: string, dir: string, files: readonly string[]): Citation | { ok: false; reason: string } {
  const out: string[] = [], code: string[] = []; let last: string | null = null, docs = 0;
  for (const m of text.matchAll(/(?<![\w@./[-])((?:[\w@.+()[\]-]+\/)*[\w@.+()[\]-]*\w\.[A-Za-z]\w{0,9})(?::(\d+)(?:-(\d+))?)?|(?<![\w:]):(\d+)(?:-(\d+))?/g)) {
    const at = Number(m[2] ?? m[4] ?? 0), to = Number(m[3] ?? m[5] ?? 0) || at; let file: string | null = last;
    if (m[1]) {
      const named = m[1].replace(/^\.\//, ""), real = named.split("/").includes("..") ? [] : existsSync(join(dir, named)) ? [named] : files.filter((f) => f.endsWith(`/${named}`) && existsSync(join(dir, f)));
      file = named.includes("/") && real.length > 1 ? null : real[0] ?? null; last = file; // a path written from its package's folder names one file, or none
      if (DOC.test(named)) { docs++; last = null; continue; }
      if (!file) { if (at) return { ok: false, reason: `${named} is not in this code` }; continue; } // without a line it may be any word with a dot in it
    }
    if (!file || !at) continue;
    let lines: string[]; try { lines = readFileSync(join(dir, file), "utf8").split("\n"); } catch { return { ok: false, reason: `${file} could not be read` }; }
    if (lines.at(-1) === "") lines.pop(); // the newline that ends the file starts no line
    if (at > lines.length || to > lines.length || to < at) return { ok: false, reason: `${file} has ${lines.length} lines, and line ${Math.max(at, to)} was cited` };
    if (!out.includes(file)) out.push(file);
    if (code.length < SNIP_MAX) code.push(`${file}:${at}\n${lines.slice(at - 1, Math.max(to, at - 1 + SNIP_LINES)).slice(0, 2 * SNIP_LINES).join("\n").slice(0, 1200)}`);
  }
  return out.length ? { ok: true, files: out, code: code.join("\n\n") } : { ok: false, reason: docs ? "it names only documentation" : "it names no line of code" };
}
