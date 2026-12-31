// Tree swap helper (docs/v10/SCORECARD-PLAN.md S41-12, docs/v10/DECISIONS.md D42(1)). Pure file-tree mechanics for merging a chosen parallel-attempt
// tree into the run's primary working tree so core verify and Seal run on the final tree. Returns/performs data moves only: no test runs, no
// pass/fail, no Wall or Seal writes, no verdict logic.
// D42(1) binds this module: it may not import stages/, seal.ts, verify.ts, wall.ts or verify_cmd.ts (except `import type`), and it never computes a verdict.
//
// Base is a git commit (the primary's HEAD before attempts started), not a filesystem snapshot: "clean" is defined by `git status`, and diffing
// against a real commit is the only way to tell tracked-changed from ignored. Snapshots stay in memory; this module never uses `git stash` (the stash stack is shared across worktrees, D42).

import { closeSync, constants as fsc, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { safeGit } from "../util/safe_git.ts";

const UNDO_FILE = "treeswap-undo.json";
export const DEFAULT_EXCLUDES = [".loki", ".venv", "venv", "attempts"];

export interface DiffEntry {
  path: string; // posix-style relative path from the tree root
  kind: "file" | "delete" | "dir"; // dir: a nested repository or dirtied submodule; content is its state, compared and never written
  content?: Buffer;
  mode?: number;
  symlinkTarget?: string;
}

export class TreeSwapUnsafePathError extends Error {
  constructor(msg: string) {
    super(`treeswap: ${msg}`);
    this.name = "TreeSwapUnsafePathError";
  }
}

export interface SwapOptions {
  primaryRoot: string; // the run's working tree (D42: "the primary tree")
  attemptRoot: string; // the chosen attempt's worktree, under <runDir>/attempts/
  base: string; // git SHA both trees started from
  excludes?: string[];
  runDir: string; // the undo record is persisted to <runDir>/treeswap-undo.json
}

// ---- git plumbing --------------------------------------------------------

function git(root: string, args: string[]): string {
  return safeGit(root, args);
}

function pathspecs(excludes: string[]): string[] {
  return [".", ...excludes.map((e) => `:(exclude)${e}`)];
}

interface StatusEntry {
  status: "A" | "M" | "D" | "T";
  path: string;
}

// git diff --name-status against `base`, -z so paths with spaces are exact and unambiguous. --no-renames keeps every record a single status+path pair.
function diffAgainstBase(root: string, base: string, excludes: string[]): StatusEntry[] {
  const raw = safeGit(root, ["diff", "--name-status", "--no-renames", "-z", base, "--", ...pathspecs(excludes)]);
  const parts = raw.split("\0").filter((p) => p.length > 0);
  const out: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const status = parts[i];
    const path = parts[i + 1];
    if (status === undefined || path === undefined) continue;
    out.push({ status: status as StatusEntry["status"], path });
  }
  return out;
}

function untrackedFiles(root: string, excludes: string[]): string[] {
  const raw = safeGit(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...pathspecs(excludes)]);
  const inVenv = venvFiles(root, excludes);
  return raw.split("\0").filter((p) => p.length > 0 && !inVenv(p));
}

/** True for a file of a virtualenv at or below the root (packaging/pypi/.venv, made by intake or a session): the environment, never the change. Its
 *  interpreter link is absolute, and Python before 3.13 puts no .gitignore in it, so reading it ended the engine with no receipt and `git add -A` takes all of it. */
export function venvFiles(root: string, excludes: string[] = DEFAULT_EXCLUDES): (path: string) => boolean {
  const seen = new Map<string, boolean>();
  const venv = (dir: string): boolean => seen.get(dir) ?? seen.set(dir, existsSync(join(root, dir, "pyvenv.cfg"))).get(dir)!;
  return (p) => p.split("/").slice(0, -1).some((s, i, all) => (s === ".venv" || s === "venv") && excludes.includes(s) && venv(all.slice(0, i + 1).join("/")));
}

// ---- safe filesystem access ----------------------------------------------
//
// Every read, write and delete goes through safeJoin: it rejects absolute and `..` paths, and refuses any ancestor directory component that is a
// symlink, so a path can never be walked out of `root` on disk. A symlink *entry's* own target is checked separately (below), because that is data, not a filesystem path to open.

function isExcluded(relPath: string, excludes: string[]): boolean {
  // Excludes are top-level names only, matching the git pathspecs above; a nested src/venv/ is ordinary content. .git is excluded at any depth.
  const segments = relPath.split("/");
  if (segments.includes(".git")) return true;
  return segments[0] !== undefined && excludes.includes(segments[0]);
}

function safeJoin(root: string, relPath: string): string {
  const segments = relPath.split("/").filter((s) => s.length > 0);
  if (relPath.startsWith("/") || segments.includes("..") || segments.includes(".") || segments.length === 0) throw new TreeSwapUnsafePathError(`unsafe path ${relPath}`);
  const rootAbs = resolve(root);
  let cur = rootAbs;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === undefined) continue;
    cur = join(cur, segment);
    if (i < segments.length - 1) {
      let st;
      try {
        st = lstatSync(cur);
      } catch {
        continue; // does not exist yet; a later mkdir creates a plain dir
      }
      if (st.isSymbolicLink()) throw new TreeSwapUnsafePathError(`ancestor of ${relPath} is a symlink`);
    }
  }
  return cur;
}

// A symlink's target must resolve to somewhere inside `root` once read relative to its own containing directory. Absolute targets are always
// refused: they carry no tree-relative meaning and cannot be validated.
const PROTECTED_TARGETS = [".git", ".loki", "attempts"];

function assertSymlinkWithinRoot(root: string, relPath: string, target: string): void {
  if (isAbsolute(target)) throw new TreeSwapUnsafePathError(`symlink ${relPath} has an absolute target`);
  const resolvedTarget = resolve(dirname(join(resolve(root), relPath)), target);
  const rel = relative(resolve(root), resolvedTarget);
  if (rel === ".." || rel.startsWith(`..${"/"}`) || isAbsolute(rel)) {
    throw new TreeSwapUnsafePathError(`symlink ${relPath} escapes tree root`);
  }
  const top = rel.split(sep)[0];
  if (top !== undefined && PROTECTED_TARGETS.includes(top)) throw new TreeSwapUnsafePathError(`symlink ${relPath} targets protected path ${top}`);
}

interface Entry {
  content?: Buffer;
  mode: number;
  symlinkTarget?: string;
  dir?: boolean;
}

// What stands for a nested repository (git lists an untracked one as `name/`) or a dirtied submodule: its HEAD and its own changes.
function nestedState(abs: string): Buffer {
  if (!existsSync(join(abs, ".git"))) return Buffer.from("no repository"); // git would answer for the parent repository here
  const run = (args: string[]) => safeGit(abs, args, { maxBuffer: 64 << 20 });
  let head = "unborn";
  try {
    head = run(["rev-parse", "--verify", "-q", "HEAD"]).trim();
  } catch {
    // no commit yet
  }
  const changes = head === "unborn" ? "" : run(["diff", "HEAD"]);
  return Buffer.from([head, run(["status", "--porcelain=v1", "-z", "--untracked-files=all"]), changes].join("\n"));
}

function readEntry(root: string, relPath: string): Entry {
  const abs = safeJoin(root, relPath);
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) {
    const target = readlinkSync(abs);
    assertSymlinkWithinRoot(root, relPath, target);
    return { mode: st.mode & 0o777, symlinkTarget: target };
  }
  if (st.isDirectory()) return { mode: st.mode & 0o777, content: nestedState(abs), dir: true };
  const fd = openSync(abs, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  try {
    return { content: readFileSync(fd), mode: st.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

function removeEntry(root: string, relPath: string): void {
  const abs = safeJoin(root, relPath);
  try {
    unlinkSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function writeEntry(root: string, relPath: string, entry: Entry): void {
  if (entry.symlinkTarget !== undefined) {
    assertSymlinkWithinRoot(root, relPath, entry.symlinkTarget);
  }
  const abs = safeJoin(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  removeEntry(root, relPath);
  if (entry.symlinkTarget !== undefined) {
    symlinkSync(entry.symlinkTarget, abs);
  } else {
    const fd = openSync(abs, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, entry.content ?? Buffer.alloc(0));
      fchmodSync(fd, entry.mode); // the open mode is masked by umask
    } finally {
      closeSync(fd);
    }
  }
}

// ---- public API -----------------------------------------------------------

const toDiff = (path: string, e: Entry): DiffEntry => ({ path: e.dir ? path.replace(/\/$/, "") : path, kind: e.dir ? "dir" : "file", content: e.content, mode: e.mode, symlinkTarget: e.symlinkTarget });
const sameBytes = (a: Pick<Entry, "content" | "symlinkTarget">, b: Pick<Entry, "content" | "symlinkTarget">): boolean =>
  a.symlinkTarget === b.symlinkTarget && (a.content && b.content ? a.content.equals(b.content) : a.content === b.content);

// Captures the chosen attempt's (or the primary's) departure from `base` as a flat diff: tracked changes plus untracked files, read straight off disk.
// Ignored files are never read (git ls-files --others --exclude-standard skips them), so applyDiff can never write or delete one.
export function snapshotDiff(root: string, base: string, excludes: string[] = DEFAULT_EXCLUDES): DiffEntry[] {
  const diff: DiffEntry[] = [];
  for (const { status, path } of diffAgainstBase(root, base, excludes)) {
    if (isExcluded(path, excludes)) continue;
    if (status === "D") {
      diff.push({ path, kind: "delete" });
    } else {
      diff.push(toDiff(path, readEntry(root, path)));
    }
  }
  for (const path of untrackedFiles(root, excludes)) {
    if (isExcluded(path, excludes)) continue;
    diff.push(toDiff(path, readEntry(root, path)));
  }
  return diff;
}

// Restores `root`'s tracked files (outside `excludes`) to exactly `base`, and, unless keepUntracked, removes untracked files. The untracked listing
// is taken BEFORE any checkout so the pre-reset .gitignore decides what is ignored: a file the current tree ignores is never deleted. `.loki/`,
// `.venv/`, `venv/` and the attempts dir are never touched.
export function resetToBase(
  root: string,
  base: string,
  excludes: string[] = DEFAULT_EXCLUDES,
  opts: { keepUntracked?: boolean } = {},
): void {
  const untracked = opts.keepUntracked ? [] : untrackedFiles(root, excludes).filter((p) => !isExcluded(p, excludes));
  const changed = diffAgainstBase(root, base, excludes).filter(({ path }) => !isExcluded(path, excludes));
  // M, D and T (type change, e.g. file <-> symlink) are all restored from base.
  const toRestore = changed.filter((c) => c.status !== "A").map((c) => c.path);
  const toDrop = changed.filter((c) => c.status === "A").map((c) => c.path);

  if (toRestore.length > 0) git(root, ["--literal-pathspecs", "checkout", base, "--", ...toRestore]); // file names, never globs
  for (const path of toDrop) {
    try {
      git(root, ["--literal-pathspecs", "rm", "-f", "--ignore-unmatch", "-q", "--", path]);
    } catch {
      // not in the index (working-tree-only add); fall through to a plain delete
    }
    removeEntry(root, path);
  }
  for (const path of untracked) removeEntry(root, path);
}

// Applies a captured diff onto `root`. Deletes run first, deepest path first, before any write - so a diff can never delete through a symlink a
// later entry in the same diff creates. Every entry is re-validated against `root` (not just the tree the diff was captured from): a hand-built diff
// gets the same guarantees as one from snapshotDiff.
// A "dir" entry is never written or deleted: when `root` does not already hold that state, this throws after the other entries are applied.
export function applyDiff(root: string, diff: DiffEntry[], excludes: string[] = DEFAULT_EXCLUDES): void {
  for (const entry of diff) {
    if (isExcluded(entry.path, excludes)) throw new TreeSwapUnsafePathError(`refusing to touch excluded path ${entry.path}`);
  }
  const deletes = diff
    .filter((e) => e.kind === "delete" && !e.path.endsWith("/")) // `name/` is how git lists a nested repository: never deleted
    .sort((a, b) => b.path.split("/").length - a.path.split("/").length);
  const writes = diff.filter((e) => e.kind === "file");

  const dirs: string[] = []; // a directory is never deleted: it is reported after everything else was applied
  for (const entry of deletes) {
    if (lstatSync(safeJoin(root, entry.path), { throwIfNoEntry: false })?.isDirectory()) dirs.push(entry.path);
    else removeEntry(root, entry.path);
  }
  for (const entry of writes) {
    writeEntry(root, entry.path, { content: entry.content, mode: entry.mode ?? 0o644, symlinkTarget: entry.symlinkTarget });
  }
  const moved = [...dirs, ...diff.filter((e) => e.kind === "dir" && !holdsNested(root, e)).map((e) => e.path)];
  if (moved.length > 0) throw new Error(`treeswap: cannot write a nested repository or submodule: ${moved.join(", ")}`);
}

function holdsNested(root: string, entry: DiffEntry): boolean {
  try {
    const now = readEntry(root, entry.path);
    return now.dir === true && sameBytes(now, entry);
  } catch {
    return false;
  }
}

// Tracked-file changes (staged, unstaged or unmerged) in the primary, as `git status --porcelain=v1 -z` sees them. Untracked (??) and ignored (!!)
// entries are not tracked changes and stay protected by the undo record.
function trackedChanges(root: string, excludes: string[]): string[] {
  const parts = git(root, ["status", "--porcelain=v1", "-z", "--", ...pathspecs(excludes)])
    .split("\0")
    .filter((p) => p.length > 0);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i] as string;
    const xy = rec.slice(0, 2);
    if (xy === "??" || xy === "!!") continue;
    out.push(rec.slice(3));
    if (xy.includes("R") || xy.includes("C")) i++; // skip the origin path record
  }
  return out;
}

function gitPath(root: string, name: string): string {
  return resolve(root, git(root, ["rev-parse", "--git-path", name]).trim());
}

// Merges attemptRoot's departure from `base` into primaryRoot. The primary must have no staged, unstaged or unmerged change to a tracked file
// (refused otherwise). An exclusive lock file under the git dir serialises swaps into one primary. Reads happen first: any failure there throws
// before primaryRoot is touched. Before any write, an undo record is created (O_EXCL, 0600) at <runDir>/treeswap-undo.json holding the primary's
// untracked files and its current content at EVERY path the winner will write. If the write phase fails, restoreFromUndo rolls primaryRoot back
// from it (a compensating action, not filesystem atomicity); the record is deleted after a success or clean rollback, kept if rollback fails.
export function swapAttemptIntoWorkingTree(opts: SwapOptions): void {
  const excludes = opts.excludes ?? DEFAULT_EXCLUDES;
  const lockPath = gitPath(opts.primaryRoot, "loki-treeswap.lock");
  let lockFd: number;
  try {
    lockFd = openSync(lockPath, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`treeswap: another swap holds ${lockPath}; remove it if no swap is running`);
    throw err;
  }
  try {
    writeFileSync(lockFd, String(process.pid));
    swapLocked(opts, excludes);
  } finally {
    closeSync(lockFd);
    rmSync(lockPath, { force: true });
  }
}

function swapLocked(opts: SwapOptions, excludes: string[]): void {
  const dirty = trackedChanges(opts.primaryRoot, excludes);
  if (dirty.length > 0) throw new Error(`treeswap: primary has uncommitted tracked changes; commit or stash them first: ${dirty.join(", ")}`);
  const winner = snapshotDiff(opts.attemptRoot, opts.base, excludes);
  const undo = snapshotDiff(opts.primaryRoot, opts.base, excludes);
  const nested = undo.filter((e) => e.kind === "dir").map((e) => e.path);
  if (nested.length > 0) throw new Error(`treeswap: the primary holds a nested repository or changed submodule; not swapping over it: ${nested.join(", ")}`);
  const owned = new Set(winner.map((e) => e.path));

  const pre: DiffEntry[] = [];
  const absent: string[] = [];
  for (const path of owned) {
    const abs = safeJoin(opts.primaryRoot, path);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      absent.push(path);
      continue;
    }
    if (st.isDirectory()) continue;
    const e = readEntry(opts.primaryRoot, path);
    pre.push(toDiff(path, e));
  }

  mkdirSync(opts.runDir, { recursive: true });
  const undoPath = join(opts.runDir, UNDO_FILE);
  const enc = (l: DiffEntry[]) => l.map((e) => ({ ...e, content: e.content?.toString("base64") }));
  let fd: number;
  try {
    fd = openSync(undoPath, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`treeswap: stale undo record ${undoPath}; restore from it or remove it first`);
    throw err;
  }
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, JSON.stringify({ base: opts.base, entries: enc(undo), pre: enc(pre), absent }));
  } finally {
    closeSync(fd);
  }

  try {
    // Untracked files survive: the winner's diff overwrites any path it owns.
    resetToBase(opts.primaryRoot, opts.base, excludes, { keepUntracked: true });
    applyDiff(opts.primaryRoot, winner, excludes);
  } catch (err) {
    try {
      restoreFromUndo(opts.primaryRoot, opts.runDir, excludes);
    } catch (rollbackErr) {
      throw new AggregateError([err, rollbackErr], "treeswap: swap failed and rollback also failed");
    }
    rmSync(undoPath, { force: true });
    throw err;
  }
  rmSync(undoPath, { force: true });
}

function removeLenient(root: string, relPath: string): void {
  try {
    removeEntry(root, relPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOTDIR" && code !== "EISDIR") throw err;
  }
}

// Rolls primaryRoot back to the state recorded in <runDir>/treeswap-undo.json. Every step runs even if an earlier one fails (the user's snapshot is applied
// last and must never be skipped); errors are collected and thrown together.
export function restoreFromUndo(primaryRoot: string, runDir: string, excludes: string[] = DEFAULT_EXCLUDES): void {
  const rec = JSON.parse(readFileSync(join(runDir, UNDO_FILE), "utf8")) as {
    base: string;
    entries: (Omit<DiffEntry, "content"> & { content?: string })[];
    pre: (Omit<DiffEntry, "content"> & { content?: string })[];
    absent: string[];
  };
  const dec = (l: typeof rec.entries): DiffEntry[] =>
    l.map((e) => ({ ...e, content: e.content === undefined ? undefined : Buffer.from(e.content, "base64") }));
  const entries = dec(rec.entries);
  const errors: unknown[] = [];
  const step = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      errors.push(e);
    }
  };
  step(() => resetToBase(primaryRoot, rec.base, excludes, { keepUntracked: true }));
  for (const p of rec.absent) step(() => removeLenient(primaryRoot, p));
  step(() => applyDiff(primaryRoot, dec(rec.pre), excludes));
  step(() => applyDiff(primaryRoot, entries, excludes));
  if (errors.length > 0) throw new AggregateError(errors, "treeswap: rollback incomplete");
}
