// The drift report: documents that no longer match the code. A document is checked against what it names in code: file paths, and functions written name().
// Only connected repositories are looked at, so a document about code nobody connected is reported as not checked, never as wrong.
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
}
const checkouts = (store: KnowledgeStore): Checkout[] => store.sources().filter((s) => s.kind === "code").flatMap((source) => {
  try {
    return [{ source, files: safeGit(source.location, ["ls-files", "-z"]).split("\0").filter(Boolean) }];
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
function changedAfter(c: Checkout, path: string, date: string): boolean {
  const last = Number(safeGit(c.source.location, ["log", "-1", "--format=%ct", "--", path]).trim()) * 1000;
  return last > Date.parse(date);
}

/** Why a document no longer matches, or [] when all it names is there and older than it. */
function reasonsFor(doc: ItemRow, repos: readonly Checkout[]): string[] {
  const out: string[] = [];
  for (const path of new Set([...doc.body.matchAll(PATH)].map((m) => m[1]!))) {
    const at = repos.flatMap((c) => c.files.filter((f) => f === path || f.endsWith(`/${path}`) || `${c.source.name.split("/").at(-1)}/${f}` === path).map((f) => ({ c, f })));
    if (at.length === 0) out.push(`it names ${path}, which no connected repository has`);
    else if (at.every((x) => changedAfter(x.c, x.f, doc.at))) out.push(`${path} changed after the document was last edited (${doc.at.slice(0, 10)})`);
  }
  for (const name of new Set([...doc.body.matchAll(CALL)].map((m) => m[1]!))) {
    if (!repos.some((c) => hasWord(c, name))) out.push(`it names ${name}(), which no connected repository has`);
  }
  return out.slice(0, MAX_REASONS);
}

/** Checks every document and marks the ones that drifted stale, so a run is not given them; one that matches again is current again. */
export function driftReport(store: KnowledgeStore, sources: readonly SourceRow[]): Drift[] {
  const repos = checkouts(store);
  if (repos.length === 0) return [];
  const out: Drift[] = [];
  for (const source of sources.filter((s) => s.kind === "documents")) {
    for (const doc of store.items(source.id)) {
      const reasons = reasonsFor(doc, repos);
      if (reasons.length > 0) {
        store.setState(doc.id, "stale", reasons.join("; ").slice(0, 500));
        out.push({ id: doc.id, title: doc.title, url: doc.url, at: doc.at, reasons });
      } else if (doc.state === "stale") {
        store.setState(doc.id, "current", null);
      }
    }
  }
  return out;
}
