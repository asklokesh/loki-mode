// Changed files for a finished run when its events carry no diff: the run's receipt.json names base_sha and head_sha, and
// `git diff --numstat base head` in the run's discovered repo gives the per-file counts. Shas are validated as hex, git is
// spawned without a shell and with an explicit env, and a failure of any step reads as null (unmeasured), never as zero files.
import { safeGit } from "../../../../loki-ts/src/util/safe_git.ts";
import { closeSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/migrate.ts";
import { localRepos } from "../db/schema.ts";

export interface DiffStat {
  base: string;
  head: string;
  files: { path: string; added: number | null; removed: number | null }[];
  added: number;
  removed: number;
  source: "git";
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA = /^[0-9a-f]{40,64}$/;
const MAX_RUN_JSON_BYTES = 64 * 1024 * 1024; // only so that a file which is no receipt is not read into memory: a long run's receipt is well over 1 MiB
const GIT_TIMEOUT_MS = 5000;
const cache = new Map<string, DiffStat>();
// A git failure (timeout, unknown object) is remembered per run and range for a short while so a list refresh does not respawn git for every row.
const FAIL_TTL_MS = 60_000;
const failed = new Map<string, number>();
export const diffStatGitRuns = { n: 0 };

const gitEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });

/** Parses `git diff --numstat` output; a binary file ("-\t-") keeps null counts. */
export function parseNumstat(out: string): DiffStat["files"] {
  const files: DiffStat["files"] = [];
  for (const line of out.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    files.push({ path: m[3]!, added: m[1] === "-" ? null : Number(m[1]), removed: m[2] === "-" ? null : Number(m[2]) });
  }
  return files;
}

type RunJson = "receipt.json" | "merge-state.json" | "published-pr.json";
/** One JSON object file of a run directory, read through one descriptor; null when it is not there, "unreadable" when it is there and cannot be read as one (no
 *  right to open it, not a file, too large, cut off, not an object). A label asks for the difference: a receipt that is there and says nothing keeps no VERIFIED. */
export function runJsonState(runDir: string, name: RunJson): Record<string, unknown> | "unreadable" | null {
  let fd: number;
  try { fd = openSync(join(runDir, name), "r"); } catch (e) { return ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "") ? null : "unreadable"; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_RUN_JSON_BYTES) return "unreadable";
    const j = JSON.parse(readFileSync(fd, "utf8"));
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : "unreadable";
  } catch { return "unreadable"; } finally { closeSync(fd); }
}
/** runJsonState for a reader that only shows what is there: null for a file that is absent or cannot be read. */
export function readRunJson(runDir: string, name: RunJson): Record<string, unknown> | null { const j = runJsonState(runDir, name); return j === "unreadable" ? null : j; }

/** The run's discovered repository and its run directory <repo>/.loki/runs/<run>, both realpaths, the run directory contained under the runs root
 *  (a symlinked run directory is refused). Null for an unsafe id, an undiscovered source or any path that does not resolve. */
export function runDirFor(db: Db, source: string, run: string): { repoReal: string; runDir: string } | null {
  if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return null;
  const repo = db.select({ p: localRepos.realpath }).from(localRepos).where(and(eq(localRepos.sourceId, source))).get();
  if (!repo) return null;
  let repoReal: string, runsRoot: string, runDir: string;
  try {
    repoReal = realpathSync(repo.p);
    runsRoot = realpathSync(join(repoReal, ".loki", "runs"));
    runDir = realpathSync(join(runsRoot, run));
  } catch { return null; }
  if (runDir !== join(runsRoot, run) || !runDir.startsWith(runsRoot + sep)) return null;
  return { repoReal, runDir };
}

/** Null when the run is unknown, has no local repo or receipt, has no valid shas, or git cannot answer. Successes are cached for good (a finished run's range never changes); git failures are cached for FAIL_TTL_MS. */
export function diffStatFor(db: Db, source: string, run: string): DiffStat | null {
  if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return null;
  const key = `${source}/${run}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const loc = runDirFor(db, source, run);
  if (!loc) return null;
  const { repoReal, runDir } = loc;
  const r = readRunJson(runDir, "receipt.json");
  const base = typeof r?.base_sha === "string" ? r.base_sha : "", head = typeof r?.head_sha === "string" ? r.head_sha : "";
  if (!SHA.test(base) || !SHA.test(head)) return null;
  const failKey = `${key}:${base}:${head}`;
  const failedAt = failed.get(failKey);
  if (failedAt !== undefined && Date.now() - failedAt < FAIL_TTL_MS) return null;
  try {
    diffStatGitRuns.n++;
    const out = safeGit(repoReal, ["-c", "core.quotePath=false", "diff", "--numstat", "--no-renames", `${base}..${head}`, "--"], { env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
    const files = parseNumstat(out);
    const stat: DiffStat = { base, head, files, added: files.reduce((n, f) => n + (f.added ?? 0), 0), removed: files.reduce((n, f) => n + (f.removed ?? 0), 0), source: "git" };
    cache.set(key, stat);
    return stat;
  } catch { failed.set(failKey, Date.now()); return null; }
}

/** Whether the run's branch merges into its target (lane F1's branch_merges fact): the run directory's merge-state.json first (the latest), else the
 *  receipt's pr_base.branch_merges, else null. Display only; nothing that gates reads it. */
export interface MergeFact { state: true | false | "unknown"; target: string; conflicts: string[]; behind: number | null }
export function mergeFor(db: Db, source: string, run: string): MergeFact | null {
  const loc = runDirFor(db, source, run);
  if (!loc) return null;
  const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
  const bm = obj(readRunJson(loc.runDir, "merge-state.json")?.["branch_merges"]) ?? obj(obj(readRunJson(loc.runDir, "receipt.json")?.["pr_base"])?.["branch_merges"]);
  if (!bm) return null;
  const conflicts = Array.isArray(bm.conflicts) ? bm.conflicts.filter((c): c is string => typeof c === "string").slice(0, 50).map((c) => c.slice(0, 300)) : [];
  const behind = typeof bm.behind === "number" && Number.isFinite(bm.behind) && bm.behind >= 0 ? Math.floor(bm.behind) : null;
  return { state: bm.state === true ? true : bm.state === false ? false : "unknown", target: typeof bm.target === "string" ? bm.target.slice(0, 200) : "", conflicts, behind };
}

/** One changed file's diff between the run's recorded base and head, for the checks view: at most DIFF_MAX_LINES lines and DIFF_MAX_BYTES bytes
 *  unless the caller asks for more lines (the change view's "show more"), which scales the byte cap with them. */
export interface FileDiff { added: number; removed: number; truncated: boolean; lines: string[] }
export const DIFF_MAX_LINES = 200, DIFF_MAX_BYTES = 20_000;
const fileDiffCache = new Map<string, FileDiff>();
/** A path is read only when it is relative, has no `..` segment, NUL or backslash, is one of the files git itself lists as changed between the
 *  receipt's base and head (diffStatFor), and, when it exists in the checkout, resolves inside the repository. Anything else is null (refused). */
export function fileDiffFor(db: Db, source: string, run: string, file: string, maxLines: number = DIFF_MAX_LINES): FileDiff | null {
  const lineCap = Math.min(Math.max(Math.floor(maxLines) || DIFF_MAX_LINES, DIFF_MAX_LINES), 5000), byteCap = Math.max(DIFF_MAX_BYTES, lineCap * 100);
  if (typeof file !== "string" || !file || file.length > 500 || file.startsWith("/") || /[\\\0]/.test(file) || file.split("/").some((p) => p === ".." || p === "")) return null;
  const stat = diffStatFor(db, source, run);
  const entry = stat?.files.find((f) => f.path === file);
  if (!stat || !entry) return null;
  const loc = runDirFor(db, source, run);
  if (!loc) return null;
  let onDisk: string | null = null;
  try { onDisk = realpathSync(join(loc.repoReal, file)); } catch { /* deleted at head or never checked out: git reads its objects */ }
  if (onDisk !== null && !onDisk.startsWith(loc.repoReal + sep)) return null;
  const key = `${source}/${run}:${lineCap}:${file}`;
  const hit = fileDiffCache.get(key);
  if (hit) return hit;
  let out: string;
  try { out = safeGit(loc.repoReal, ["--literal-pathspecs", "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", `${stat.base}..${stat.head}`, "--", file], { env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }); } catch { return null; }
  const all = out.split("\n");
  const from = all.findIndex((l) => l.startsWith("@@"));
  const body = from < 0 ? [] : all.slice(from);
  if (body.length && body[body.length - 1] === "") body.pop();
  const lines: string[] = [];
  let bytes = 0;
  for (const l of body) {
    const size = Buffer.byteLength(l, "utf8") + 1;
    if (lines.length >= lineCap || bytes + size > byteCap) break;
    lines.push(l); bytes += size;
  }
  const d: FileDiff = { added: entry.added ?? 0, removed: entry.removed ?? 0, truncated: lines.length < body.length, lines };
  if (fileDiffCache.size >= 500) fileDiffCache.clear();
  fileDiffCache.set(key, d);
  return d;
}
