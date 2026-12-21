// What one change is, read from git (#1012, #1011, #1015): its files with the lines it adds, and its category. New file: util/check_result.ts grades the
// risk of a change to choose checks; nothing named the kind of change a team opens to merging without a reviewer or a scorecard counts by.
import { MANIFEST } from "../e10ext/commit_filter.ts";
import { LOCKFILE_RE } from "../util/lock_ecosystems.ts";
import { safeGit } from "../util/safe_git.ts";
import { isTestFile } from "../util/test_file_text.ts";

export interface ChangedFile { path: string; status: "added" | "modified" | "deleted"; added: string }
export interface Change { base: string | null; head: string; files: ChangedFile[] }

/** The empty tree: the base of a first deploy, where every file is new. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const ADDED_MAX = 200_000;

export const commitOf = (repoDir: string, rev: string): string | null => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/^~-]{0,199}$/.test(rev)) return null;
  try {
    return safeGit(repoDir, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).trim() || null;
  } catch {
    return null;
  }
};

/** The change between two commits (from nothing when base is null). Throws when git cannot read it: a change nobody can read is never "no change". */
export function changeOf(repoDir: string, base: string | null, head: string): Change {
  const range = [base ?? EMPTY_TREE, head];
  const names = safeGit(repoDir, ["diff", "--name-status", "--no-renames", "-z", ...range]).split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < names.length; i += 2) {
    const status = names[i]!.startsWith("A") ? "added" : names[i]!.startsWith("D") ? "deleted" : "modified";
    files.push({ path: names[i + 1]!, status, added: "" });
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  let now: ChangedFile | undefined;
  for (const line of safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "--no-color", "--no-ext-diff", "-U0", ...range]).split("\n")) {
    if (line.startsWith("+++ ")) now = byPath.get(line.slice(6));
    else if (line.startsWith("diff --git ")) now = undefined;
    else if (now && line.startsWith("+") && now.added.length < ADDED_MAX) now.added += `${line.slice(1)}\n`;
  }
  return { base, head, files };
}

export const CATEGORIES = ["docs", "tests", "dependencies", "schema", "user-interface", "code"] as const;
export type Category = (typeof CATEGORIES)[number];
const DOC = /\.(md|mdx|txt|rst|adoc)$|(^|\/)(docs?|LICENSE)(\/|$)/i;
const UI = /\.(css|scss|less|html|svg|tsx|jsx|vue|svelte)$|(^|\/)(components|styles|public)\//i;
export const MIGRATION_FILE = /(^|\/)(migrations?|migrate|alembic\/versions)\/.*\.(sql|py|rb|js|ts)$|(^|\/)schema\.(prisma|sql|rb)$/i;

const kindOf = (path: string): Category => {
  if (MIGRATION_FILE.test(path)) return "schema";
  if (isTestFile(path)) return "tests";
  if (MANIFEST.test(path) || LOCKFILE_RE.test(path)) return "dependencies";
  if (DOC.test(path)) return "docs";
  return UI.test(path) ? "user-interface" : "code";
};
/** The one category of a change: what all its files are, else the strongest kind in it. Tests and docs beside code do not change what it is. */
export function categoryOf(paths: readonly string[]): Category {
  const kinds = new Set(paths.map(kindOf));
  for (const k of ["schema", "code", "user-interface", "dependencies", "tests"] as const) if (kinds.has(k)) return k;
  return "docs";
}
