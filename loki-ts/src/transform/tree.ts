// transform/tree.ts: the git side of a transformation: its branch in a worktree of its own, and throwaway checkouts of one commit.
// The person's own checkout is never written.
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { branchName, treeDir } from "./record.ts";

export const git = (dir: string, args: readonly string[]): string => safeGit(dir, args, { stdio: ["ignore", "pipe", "pipe"] }).trim();
export const gitOk = (dir: string, args: readonly string[]): boolean => safeGitSpawn(dir, args).status === 0;
/** The commit a name points to, or null. */
export const commitOf = (dir: string, ref: string): string | null => {
  const r = safeGitSpawn(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
export const changedPaths = (dir: string, from: string, to: string): string[] => git(dir, ["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);

/** Why this folder cannot be transformed, or null. The old system is read from a commit, so there has to be one. */
export function repoProblem(repoDir: string): string | null {
  const top = safeGitSpawn(repoDir, ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (top.status !== 0) return `${repoDir} is not a git checkout: the inventory is tied to a commit`;
  if (realpathSync(top.stdout.trim()) !== realpathSync(repoDir)) return `give the top folder of the checkout: ${top.stdout.trim()}`;
  return commitOf(repoDir, "HEAD") ? null : `${repoDir} has no commit yet: the inventory is tied to a commit`;
}

/** The worktree the work lands in, made at `commit` when it is not there yet. */
export function openTree(repoDir: string, id: string, commit: string): string {
  const tree = treeDir(repoDir, id);
  if (existsSync(join(tree, ".git"))) return tree;
  const branch = branchName(id);
  const has = commitOf(repoDir, `refs/heads/${branch}`) !== null;
  git(repoDir, ["worktree", "prune"]);
  git(repoDir, ["worktree", "add", "-q", ...(has ? [tree, branch] : ["-b", branch, tree, commit])]);
  return tree;
}

/** Runs `use` in a throwaway checkout of one commit. Installed packages of the repository (node_modules, vendor) are linked in when git does not hold them,
 *  unless `clean` asks for a tree git calls unchanged. */
export function withCheckout<T>(repoDir: string, commit: string, use: (dir: string) => T, clean = false): T {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loki-transform-")));
  const dir = join(root, "tree");
  const cleanUp = (): void => {
    safeGitSpawn(repoDir, ["worktree", "remove", "--force", dir]);
    rmSync(root, { recursive: true, force: true });
  };
  let waits = false;
  try {
    git(repoDir, ["worktree", "add", "-q", "--detach", dir, commit]);
    for (const packages of clean ? [] : ["node_modules", "vendor"]) if (existsSync(join(repoDir, packages)) && !existsSync(join(dir, packages))) symlinkSync(join(repoDir, packages), join(dir, packages));
    const r = use(dir);
    if (r instanceof Promise) {
      waits = true;
      return r.finally(cleanUp) as T;
    }
    return r;
  } finally {
    if (!waits) cleanUp();
  }
}

const AUTHOR = ["-c", "user.name=Loki", "-c", "user.email=transform@loki.invalid"];
/** Commits exactly these paths, removed ones included; whatever else a run left in the worktree stays out. */
export function commitPaths(tree: string, paths: readonly string[], message: string): string {
  git(tree, ["add", "-A", "-f", "--", ...paths]);
  git(tree, [...AUTHOR, "commit", "-q", "--no-verify", "-m", message]);
  return git(tree, ["rev-parse", "HEAD"]);
}

/** Deletes these paths from a throwaway checkout and from the history its HEAD has: one commit with no parent. git still works there. */
export function forget(dir: string, paths: readonly string[]): void {
  git(dir, ["rm", "-r", "-q", "-f", "--ignore-unmatch", "--", ...paths]);
  git(dir, ["update-ref", "--no-deref", "HEAD", git(dir, [...AUTHOR, "commit-tree", git(dir, ["write-tree"]), "-m", "without the old code"])]);
}

/** Fetches one ref of a GitHub repository into an empty folder. Only the fetch holds a token, and the new folder has no settings of its own that could run code with it. */
export function fetchRepoRef(repo: string, ref: string, dir: string): void {
  const run = (args: string[]): string => safeGit(dir, args, { stdio: ["ignore", "pipe", "pipe"], timeout: 300_000, allowToken: args[0] === "fetch" });
  try {
    run(["init", "-q"]);
    run(["fetch", "-q", "--no-tags", "--depth", "1", `https://github.com/${repo}.git`, ref]);
    run(["checkout", "-q", "--detach", "FETCH_HEAD"]);
  } catch (e) {
    const err = e as { stderr?: Buffer | string; message?: string };
    throw new Error(`cannot check out ${repo}@${ref}: ${(String(err.stderr ?? "").trim().split("\n").pop() || err.message || "git failed").slice(0, 200)}`);
  }
}
