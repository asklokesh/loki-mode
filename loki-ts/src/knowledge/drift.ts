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
  /** Whether a name was a function here, asked of the history once each. */
  had: Map<string, boolean>;
}
const checkouts = (store: KnowledgeStore): Checkout[] => store.sources().filter((s) => s.kind === "code").flatMap((source) => {
  try {
    let gone: string[] | null = null;
    const removed = (): string[] => safeGit(source.location, ["log", "--no-renames", "--diff-filter=D", "--name-only", "--format=", "-z", "HEAD"]).split("\0").map((f) => f.trim()).filter(Boolean);
    return [{ source, had: new Map<string, boolean>(), files: safeGit(source.location, ["ls-files", "-z"]).split("\0").filter(Boolean), gone: () => (gone ??= removed()) }];
  } catch {
    return []; // the checkout is gone: nothing can be said about it
  }
});
function hasWord(c: Checkout, word: string): boolean {
  try {
    return safeGit(c.source.location, ["grep", "-l", "-w", "-F", "-e", word]) !== "";
  } catch {
    return false;
  }
}
/** A function of this name was defined at some commit: a name that no code has now is still about this repository. */
function hadFunction(c: Checkout, name: string): boolean {
  const seen = c.had.get(name);
  if (seen !== undefined) return seen;
  let had = false;
  const pattern = `(function|def|func|fn)[[:space:]]+${name.replace(/\$/g, "\\$")}([^A-Za-z0-9_$]|$)`;
  try {
    had = safeGit(c.source.location, ["log", "-1", "--format=%H", "-E", `-G${pattern}`, "HEAD"]).trim() !== "";
  } catch { /* history that cannot be read shows nothing */ }
  c.had.set(name, had);
  return had;
}
function changedAfter(c: Checkout, path: string, date: string): boolean {
  const last = Number(safeGit(c.source.location, ["log", "-1", "--format=%ct", "--", path]).trim()) * 1000;
  return last > Date.parse(date);
}

/** Why a document no longer matches, or [] when all it names is there and older than it, or none of it is about a connected repository. */
function reasonsFor(doc: ItemRow, repos: readonly Checkout[]): string[] {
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
  for (const name of new Set([...doc.body.matchAll(CALL)].map((m) => m[1]!))) {
    if (repos.some((c) => hasWord(c, name))) ours = true;
    else {
      lost.push(name);
      out.push(`it names ${name}(), which no connected repository has`);
    }
  }
  if (!ours && !missing.some((path) => repos.some((c) => c.gone().some(named(c, path)))) && !lost.some((name) => repos.some((c) => hadFunction(c, name)))) return [];
  return out.slice(0, MAX_REASONS);
}

/** Checks every document and marks the ones that drifted stale, so a run is not given them; one that matches again is current again. */
export function driftReport(store: KnowledgeStore, sources: readonly SourceRow[]): Drift[] {
  const repos = checkouts(store);
  if (repos.length === 0) return [];
  const complete = repos.length === store.sources().filter((s) => s.kind === "code").length;
  const out: Drift[] = [];
  for (const source of sources.filter((s) => s.kind === "documents")) {
    for (const doc of store.items(source.id)) {
      const reasons = reasonsFor(doc, repos);
      if (reasons.length > 0) {
        store.setState(doc.id, "stale", reasons.join("; ").slice(0, 500));
        out.push({ id: doc.id, title: doc.title, url: doc.url, at: doc.at, reasons });
      } else if (complete && doc.state === "stale") {
        store.setState(doc.id, "current", null);
      }
    }
  }
  return out;
}
