// Changed files for a finished run when its events carry no diff: the run's receipt.json names base_sha and head_sha, and
// `git diff --numstat base head` in the run's discovered repo gives the per-file counts. Shas are validated as hex, git is
// spawned without a shell and with an explicit env, and a failure of any step reads as null (unmeasured), never as zero files.
import { safeGit } from "../../../../loki-ts/src/util/safe_git.ts";
import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { keptRun } from "../../../../loki-ts/src/util/repo_record.ts";
import type { Db } from "../db/migrate.ts";
import { runBaseOf, runDirsOf, runFolderOf } from "./repos.ts";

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

/** Where this computer has a run (repos.ts runDirsOf): the folder it ran in, or a copy that outlived it. repoReal is that folder only when the files are read from it,
 *  null for a copy, so no reader takes a copy for a checkout. Null for an unsafe id or a run whose files are not here. */
export function runDirFor(db: Db, source: string, run: string): { repoReal: string | null; runDir: string } | null {
  if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return null;
  const folder = runFolderOf(db, source, run), first = runDirsOf(db, source, run)[0];
  if (!first) return null;
  let own = false;
  try { own = !!folder && first.dir === join(realpathSync(join(folder, ".loki", "runs")), run); } catch { /* the run's folder has no runs: what was found is a copy */ }
  return { repoReal: own ? folder : null, runDir: first.dir };
}

/** Where git can read the run's commits: its own folder, else the record that keeps its copy (the bare mirror, or a checkout the record registers for this source),
 *  else the base its worktree was cut from (repos.ts runBaseOf). */
function gitOf(db: Db, loc: { repoReal: string | null; runDir: string }, source: string, run: string): string | null {
  const real = (p: unknown): string | null => {
    if (typeof p !== "string") return null;
    try { const r = realpathSync(p); return statSync(r).isDirectory() ? r : null; } catch { return null; }
  };
  if (loc.repoReal) return real(loc.repoReal);
  const kept = keptRun(source, run);
  if (kept && real(kept) === loc.runDir) {
    const record = resolve(loc.runDir, "../.."), mirror = real(join(record, "mirror.git"));
    if (mirror) return mirror;
    try {
      const j = JSON.parse(readFileSync(join(record, "checkouts", `${source}.json`), "utf8")) as { path?: unknown; source_id?: unknown };
      const own = j.source_id === source ? real(j.path) : null;
      if (own) return own;
    } catch { /* no checkout of this source: its base below */ }
  }
  return runBaseOf(db, source, run)?.git ?? null;
}

/** Why diffStatFor has nothing to say for a run: its files are gone, its receipt names no two commits, or the commits cannot be read here. Null when it can be measured. */
export function diffGap(db: Db, source: string, run: string): "gone" | "no_range" | "no_commits" | null {
  const loc = runDirFor(db, source, run);
  if (!loc) return "gone";
  const r = readRunJson(loc.runDir, "receipt.json");
  if (!SHA.test(String(r?.base_sha ?? "")) || !SHA.test(String(r?.head_sha ?? ""))) return "no_range";
  return diffStatFor(db, source, run) ? null : "no_commits";
}

/** Null when the run is unknown, has no local repo or receipt, has no valid shas, or git cannot answer. Successes are cached per range (a run that goes on after an answer seals a new head under the same id); git failures are cached for FAIL_TTL_MS. */
export function diffStatFor(db: Db, source: string, run: string): DiffStat | null {
  if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return null;
  const key = `${source}/${run}`;
  const loc = runDirFor(db, source, run);
  if (!loc) return null;
  const r = readRunJson(loc.runDir, "receipt.json");
  const base = typeof r?.base_sha === "string" ? r.base_sha : "", head = typeof r?.head_sha === "string" ? r.head_sha : "";
  if (!SHA.test(base) || !SHA.test(head)) return null;
  const failKey = `${key}:${base}:${head}`;
  const hit = cache.get(failKey);
  if (hit) return hit;
  const failedAt = failed.get(failKey);
  if (failedAt !== undefined && Date.now() - failedAt < FAIL_TTL_MS) return null;
  const git = gitOf(db, loc, source, run);
  if (!git) return null;
  try {
    diffStatGitRuns.n++;
    const out = safeGit(git, ["-c", "core.quotePath=false", "diff", "--numstat", "--no-renames", `${base}..${head}`, "--"], { env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
    const files = parseNumstat(out);
    const stat: DiffStat = { base, head, files, added: files.reduce((n, f) => n + (f.added ?? 0), 0), removed: files.reduce((n, f) => n + (f.removed ?? 0), 0), source: "git" };
    cache.set(failKey, stat);
    ranges.set(key, stat);
    return stat;
  } catch { failed.set(failKey, Date.now()); return null; }
}

const ranges = new Map<string, DiffStat>(); // the last counts of each run, whatever its range
const later: { db: Db; source: string; run: string }[] = [];
const waiting = new Set<string>();
function measureNext(): void {
  const next = later.shift();
  if (!next) return;
  try { diffStatFor(next.db, next.source, next.run); } catch { /* the store was closed: nobody asks for it any more */ }
  waiting.delete(`${next.source}/${next.run}`);
  setTimeout(measureNext, 20).unref();
}
/** For a list of runs: the counts when they are known, else null, and they are measured after the answer, one run at a time, so the next reading has them.
 *  Measuring a hundred runs inside one answer held every page of the Hub for seconds after a restart. */
export function diffStatSoon(db: Db, source: string, run: string): DiffStat | null {
  const key = `${source}/${run}`, hit = ranges.get(key);
  if (waiting.has(key)) return hit ?? null;
  // a run that went on under the same id has a new range, so a known count is shown at once and measured again behind the answer
  waiting.add(key);
  if (later.push({ db, source, run }) === 1) setTimeout(measureNext, 20).unref();
  return hit ?? null;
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
const patchCache = new Map<string, string[]>();
/** Where git reads this run's commits on this computer; null when it cannot. */
export function gitDirFor(db: Db, source: string, run: string): string | null {
  const loc = runDirFor(db, source, run);
  return loc ? gitOf(db, loc, source, run) : null;
}
const blobCache = new Map<string, Map<string, string>>();
/** git's own id of every file at `head`; empty when git cannot say. */
export function blobsAt(git: string, head: string): Map<string, string> {
  const key = `${git}\0${head}`, hit = blobCache.get(key);
  if (hit) return hit;
  const blobs = new Map<string, string>();
  if (!SHA.test(head)) return blobs;
  try {
    for (const row of safeGit(git, ["ls-tree", "-r", "-z", head], { env: gitEnv(), timeout: GIT_TIMEOUT_MS }).split("\0")) {
      const tab = row.indexOf("\t");
      if (tab > 0) blobs.set(row.slice(tab + 1), row.slice(0, tab).split(" ")[2]!);
    }
  } catch { return blobs; }
  if (blobCache.size >= 50) blobCache.clear();
  blobCache.set(key, blobs);
  return blobs;
}
/** A path is read only when it is relative, has no `..` segment, NUL or backslash, is one of the files git itself lists as changed between the
 *  receipt's base and head (diffStatFor), and, when it exists in the checkout, resolves inside the repository. Anything else is null (refused). */
function checkedFile(db: Db, source: string, run: string, file: string): { stat: DiffStat; entry: DiffStat["files"][number]; loc: { repoReal: string | null; runDir: string } } | null {
  if (typeof file !== "string" || !file || file.length > 500 || file.startsWith("/") || /[\\\0]/.test(file) || file.split("/").some((p) => p === ".." || p === "")) return null;
  const stat = diffStatFor(db, source, run);
  const entry = stat?.files.find((f) => f.path === file);
  if (!stat || !entry) return null;
  const loc = runDirFor(db, source, run);
  if (!loc) return null;
  if (loc.repoReal) {
    let onDisk: string | null = null;
    try { onDisk = realpathSync(join(loc.repoReal, file)); } catch { /* deleted at head or never checked out: git reads its objects */ }
    if (onDisk !== null && !onDisk.startsWith(loc.repoReal + sep)) return null;
  }
  return { stat, entry, loc };
}
/** Every line of one file's diff from the first hunk head; null when git cannot read it whole. */
function diffBody(git: string, range: string, file: string): string[] | null {
  let out: string;
  try { out = safeGit(git, ["--literal-pathspecs", "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", range, "--", file], { env: gitEnv(), timeout: GIT_TIMEOUT_MS }); } catch { return null; }
  const all = out.split("\n");
  const from = all.findIndex((l) => l.startsWith("@@"));
  const body = from < 0 ? [] : all.slice(from);
  if (body.length && body[body.length - 1] === "") body.pop();
  return body;
}
function patchBody(db: Db, source: string, run: string, file: string): { added: number; removed: number; body: string[] } | null {
  const ok = checkedFile(db, source, run, file);
  if (!ok) return null;
  const counts = { added: ok.entry.added ?? 0, removed: ok.entry.removed ?? 0 };
  const key = `${source}/${run}:${ok.stat.base}:${ok.stat.head}:${file}`;
  const hit = patchCache.get(key);
  if (hit) return { ...counts, body: hit };
  const git = gitOf(db, ok.loc, source, run);
  const body = git ? diffBody(git, `${ok.stat.base}..${ok.stat.head}`, file) : null;
  if (!body) return null;
  if (patchCache.size >= 50) patchCache.clear();
  patchCache.set(key, body);
  return { ...counts, body };
}
export function fileDiffFor(db: Db, source: string, run: string, file: string, maxLines: number = DIFF_MAX_LINES): FileDiff | null {
  const lineCap = Math.max(Math.floor(maxLines) || DIFF_MAX_LINES, DIFF_MAX_LINES), byteCap = Math.max(DIFF_MAX_BYTES, lineCap * 100);
  const p = patchBody(db, source, run, file);
  if (!p) return null;
  const lines: string[] = [];
  let bytes = 0;
  for (const l of p.body) {
    const size = Buffer.byteLength(l, "utf8") + 1;
    if (lines.length >= lineCap || bytes + size > byteCap) break;
    lines.push(l); bytes += size;
  }
  return { added: p.added, removed: p.removed, truncated: lines.length < p.body.length, lines };
}
/** One piece of a file's patch for the change view: `lines` lines from line `from`, and how many follow. Nothing is cut in silence. */
export function filePatchFor(db: Db, source: string, run: string, file: string, from = 0, lines: number = DIFF_MAX_LINES): { added: number; removed: number; lines: string[]; from: number; more: number } | null {
  const p = patchBody(db, source, run, file);
  if (!p) return null;
  const start = Math.max(Math.floor(from) || 0, 0), size = Math.floor(lines) > 0 ? Math.floor(lines) : DIFF_MAX_LINES;
  const page = p.body.slice(start, start + size);
  return { added: p.added, removed: p.removed, lines: page, from: start, more: Math.max(p.body.length - start - page.length, 0) };
}
/** The lines of one file that changed after the commit a person marked it at; null when git cannot read that commit. */
export function sinceLinesFor(db: Db, source: string, run: string, file: string, markHead: string): string[] | null {
  const ok = SHA.test(markHead) ? checkedFile(db, source, run, file) : null;
  const git = ok ? gitOf(db, ok.loc, source, run) : null;
  return ok && git ? diffBody(git, `${markHead}..${ok.stat.head}`, file) : null;
}
