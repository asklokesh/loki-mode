// What one change is, read from git (#1012, #1011, #1015): its files with the lines it adds, and its category. New file: util/check_result.ts grades the
// risk of a change to choose checks; nothing named the kind of change a team opens to merging without a reviewer or a scorecard counts by.
import { LOCKFILE_RE, MANIFEST } from "../util/lock_ecosystems.ts";
import { safeGit } from "../util/safe_git.ts";
import { isTestFile } from "../util/test_file_text.ts";

export interface ChangedFile { path: string; status: "added" | "modified" | "deleted"; added: string; removed: string }
export interface Change { base: string | null; head: string; files: ChangedFile[] }

/** The empty tree: the base of a first deploy, where every file is new. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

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
  const range = [base ?? EMPTY_TREE, head, "--"];
  const names = safeGit(repoDir, ["diff", "--name-status", "--no-renames", "-z", ...range]).split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  const blocks: ChangedFile[] = [];
  for (let i = 0; i + 1 < names.length; i += 2) {
    const status = names[i]!.startsWith("A") ? "added" : names[i]!.startsWith("D") ? "deleted" : "modified";
    files.push({ path: names[i + 1]!, status, added: "", removed: "" });
    blocks.push(files.at(-1)!);
    if (names[i]!.startsWith("T")) blocks.push(files.at(-1)!); // a file that became a link, or the other way round, is shown as two
  }
  // The patch lists the files in the same order as the names, so a file is known by its place and never by a name in the text: a name may be quoted
  // there, and an added line may look like a header. --text: a repository's own attributes can hide a file's lines ("-diff").
  let at = -1;
  let inLines = false;
  for (const line of safeGit(repoDir, ["diff", "--text", "--no-renames", "--no-color", "--no-ext-diff", "--submodule=short", "-U0", ...range]).split("\n")) {
    if (line.startsWith("diff --git ")) {
      at++;
      inLines = false;
    } else if (line.startsWith("@@ ")) inLines = true;
    else if (inLines && line.startsWith("+")) blocks[at]!.added += `${line.slice(1)}\n`;
    else if (inLines && line.startsWith("-")) blocks[at]!.removed += `${line.slice(1)}\n`;
  }
  if (at + 1 !== blocks.length) throw new Error(`git shows ${at + 1} changed files where it lists ${blocks.length}, so the change could not be read`);
  return { base, head, files };
}

export const CATEGORIES = ["docs", "tests", "dependencies", "schema", "user-interface", "code"] as const;
export type Category = (typeof CATEGORIES)[number];
// A document is known by what the file is. A folder named docs can hold a server, and a .txt can be a list of dependencies or a build script.
const DOC = /\.(md|mdx|rst|adoc)$|(^|\/)(licen[cs]e|notice|readme|changelog|authors|copying)(\.txt)?$|(^|\/)docs?\/([^/]+\/)*[^/]+\.(txt|png|jpe?g|gif|webp|ico|pdf)$/i;
const PINS = /(^|\/)(requirements|constraints)[\w.-]*\.(txt|in)$/i;
const UI = /\.(css|scss|less|html|svg|tsx|jsx|vue|svelte)$|(^|\/)(components|styles|public)\//i;
/** Where the journeys a person wrote live. Here and not in ship/journeys.ts, which loads the delivery code: util/test_guard.ts reads them and must stay outside that import cycle. */
export const JOURNEYS_FILE = ".loki/journeys.json";
export const JOURNEYS_DIR = ".loki/journeys";

export const MIGRATION_FILE = /(^|\/)(migrations?|migrate|alembic\/versions)\/.*\.(sql|py|rb|js|ts)$|(^|\/)schema\.(prisma|sql|rb)$/i;

const kindOf = (path: string): Category => {
  if (MIGRATION_FILE.test(path)) return "schema";
  if (isTestFile(path)) return "tests";
  if (MANIFEST.test(path) || LOCKFILE_RE.test(path) || PINS.test(path)) return "dependencies";
  if (DOC.test(path)) return "docs";
  return UI.test(path) ? "user-interface" : "code";
};
/** A document changes nothing that runs. */
export const isDocument = (path: string): boolean => kindOf(path) === "docs";
/** The one category of a change: what all its files are, else the strongest kind in it. Tests and docs beside code do not change what it is. */
export function categoryOf(paths: readonly string[]): Category {
  const kinds = new Set(paths.map(kindOf));
  for (const k of ["schema", "code", "user-interface", "dependencies", "tests"] as const) if (kinds.has(k)) return k;
  return "docs";
}
