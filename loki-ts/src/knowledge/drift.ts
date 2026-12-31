// The drift report: documents that no longer match the code. A document is checked against what it names in code: file paths, and functions written name().
// Only connected repositories are looked at: a document of which none of them has, or ever had, anything it names is about code nobody connected, and is left alone.
import { safeGit } from "../util/safe_git.ts";
import type { ItemRow, KnowledgeStore, SourceRow } from "./store.ts";

export interface Drift {
  id: string;
  title: string;
  url: string | null;
  at: string;
  reasons: string[];
}
const PATH = /(?<![\w./:-])((?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z][\w]{0,5})(?![\w/])/g;
const CALL = /`([A-Za-z_$][\w$]{2,})\(\)?[^`]*`/g;
const MAX_REASONS = 10;

interface Checkout {
  source: SourceRow;
  files: string[];
  /** Every file its history removed; read once, and only when a document names a file that is not there. */
  gone: () => readonly string[];
  /** Which of the run's lost names were functions here; the history is read once, and only when asked. */
  had: () => ReadonlySet<string>;
}
const checkouts = (store: KnowledgeStore, lost: readonly string[]): Checkout[] => store.sources().filter((s) => s.kind === "code").flatMap((source) => {
  try {
    let gone: string[] | null = null;
    let had: Set<string> | null = null;
    const removed = (): string[] => safeGit(source.location, ["log", "--no-renames", "--diff-filter=D", "--name-only", "--format=", "-z", "HEAD"]).split("\0").map((f) => f.trim()).filter(Boolean);
    return [{ source, had: () => (had ??= wereFunctions(source.location, lost)), files: safeGit(source.location, ["ls-files", "-z"]).split("\0").filter(Boolean), gone: () => (gone ??= removed()) }];
  } catch {
    return []; // the checkout is gone: nothing can be said about it
  }
});
function hasWord(location: string, word: string): boolean {
  try {
    return safeGit(location, ["grep", "-l", "-w", "-F", "-e", word]) !== "";
  } catch {
    return false;
  }
}
/** What the history of a checkout answered, kept while HEAD stays the same. */
const past = new Map<string, { head: string; answers: Map<string, boolean> }>();
/** One argument of a command has a size limit, so a very long list of names is asked in parts. */
const MAX_PATTERN = 100_000;
/** The names among these that were a function at some commit: a name that no code has now is still about this repository. */
function wereFunctions(location: string, names: readonly string[]): Set<string> {
  try {
    const head = safeGit(location, ["rev-parse", "HEAD"]).trim();
    let kept = past.get(location);
    if (kept?.head !== head) past.set(location, (kept = { head, answers: new Map() }));
    const ask = names.filter((n) => !kept.answers.has(n));
    const parts: string[][] = [];
    let size = MAX_PATTERN;
    for (const n of ask) {
      if (size + n.length + 2 > MAX_PATTERN) {
        parts.push([]);
        size = 0;
      }
      parts.at(-1)!.push(n.replace(/\$/g, "\\$"));
      size += n.length + 2;
    }
    for (const part of parts) {
      const pattern = `(function|def|func|fn)[[:space:]]+(${part.join("|")})([^A-Za-z0-9_$]|$)`;
      const patch = safeGit(location, ["log", "--format=", "-p", "-U0", "--no-color", "-E", `-G${pattern}`, "HEAD"]);
      for (const m of patch.matchAll(/^[+-].*$/gm)) {
        for (const d of m[0].matchAll(/(?:function|def|func|fn)[ \t\r\f\v]+([A-Za-z_$][\w$]*)/g)) kept.answers.set(d[1]!, true);
      }
    }
    for (const n of ask) if (!kept.answers.has(n)) kept.answers.set(n, false);
    return new Set(names.filter((n) => kept.answers.get(n)));
  } catch {
    return new Set(); // history that cannot be read shows nothing
  }
}
function changedAfter(c: Checkout, path: string, date: string): boolean {
  const last = Number(safeGit(c.source.location, ["log", "-1", "--format=%ct", "--", path]).trim()) * 1000;
  return last > Date.parse(date);
}

const callsIn = (doc: ItemRow): Set<string> => new Set([...doc.body.matchAll(CALL)].map((m) => m[1]!));

/** Why a document no longer matches, or [] when all it names is there and older than it, or none of it is about a connected repository. */
function reasonsFor(doc: ItemRow, repos: readonly Checkout[], absent: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const missing: string[] = [];
  let ours = false;
  const lost: string[] = [];
  const named = (c: Checkout, path: string) => (f: string): boolean => f === path || f.endsWith(`/${path}`) || `${c.source.name.split("/").at(-1)}/${f}` === path;
  for (const path of new Set([...doc.body.matchAll(PATH)].map((m) => m[1]!))) {
    const at = repos.flatMap((c) => c.files.filter(named(c, path)).map((f) => ({ c, f })));
    ours = ours || at.length > 0;
    if (at.length === 0) {
      missing.push(path);
      out.push(`it names ${path}, which no connected repository has`);
    } else {
      const newer = at.filter((x) => changedAfter(x.c, x.f, doc.at));
      if (newer.length === at.length) out.push(`${path} changed after the document was last edited (${doc.at.slice(0, 10)})`);
      else if (newer.length) out.push(`${path} matches multiple repositories and some copies changed since the document was edited. Identify the intended repository.`);
    }
  }
  for (const name of callsIn(doc)) {
    if (!absent.has(name)) ours = true;
    else {
      lost.push(name);
      out.push(`it names ${name}(), which no connected repository has`);
    }
  }
  if (!ours && !missing.some((path) => repos.some((c) => c.gone().some(named(c, path)))) && !lost.some((name) => repos.some((c) => c.had().has(name)))) return [];
  return out.slice(0, MAX_REASONS);
}

/** Checks every document and marks the ones that drifted stale, so a run is not given them; one that matches again is current again. */
export function driftReport(store: KnowledgeStore, sources: readonly SourceRow[]): Drift[] {
  const docs = sources.filter((s) => s.kind === "documents").flatMap((s) => store.items(s.id));
  // The names no checkout has now, collected before any history is read, so each history is read once for all of them.
  const lost: string[] = [];
  const repos = checkouts(store, lost);
  if (repos.length === 0) return [];
  for (const name of new Set(docs.flatMap((doc) => [...callsIn(doc)]))) if (!repos.some((c) => hasWord(c.source.location, name))) lost.push(name);
  const absent = new Set(lost);
  const complete = repos.length === store.sources().filter((s) => s.kind === "code").length;
  const out: Drift[] = [];
  for (const doc of docs) {
    const reasons = reasonsFor(doc, repos, absent);
    if (reasons.length > 0) {
      store.setState(doc.id, "stale", reasons.join("; ").slice(0, 500));
      out.push({ id: doc.id, title: doc.title, url: doc.url, at: doc.at, reasons });
    } else if (complete && doc.state === "stale") {
      store.setState(doc.id, "current", null);
    }
  }
  return out;
}
