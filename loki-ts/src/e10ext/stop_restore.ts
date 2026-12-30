// D50-F1c: on SIGINT/SIGTERM the supervisor puts the user's checkout back on the branch they started on.
import { safeGit } from "../util/safe_git.ts";
export function currentBranch(repoDir: string): string | null {
  try {
    const b = safeGit(repoDir, ["symbolic-ref", "--short", "-q", "HEAD"]).trim();
    return b || null;
  } catch { return null; }
}
/** D7: the branch a resumed run returns to. The current branch when it is not the run branch (that is where the user is now). On the run branch (a killed
 *  process left the checkout there) it is the branch recorded with the run (stage.completed intake, start_branch or pr_base.start_branch; else
 *  run.started start_branch, for a run stopped before intake settled) when that branch still exists; else null, and the run end returns to the recorded
 *  base commit, detached (util/base_guard.ts returnCheckout). A repository with no pull request target records no pr_base, only the name itself.
 *  The failure: a resume took the run branch as the branch to return to and left the checkout on it (FireLater#24 on 11.176.0). */
export function resumeOrigBranch(repoDir: string, runBranch: string, events: readonly { type: string; stage?: string | null; data: Record<string, unknown> }[]): string | null {
  const cur = currentBranch(repoDir);
  if (cur !== runBranch) return cur;
  const names = events.flatMap((e) => e.type === "run.started" ? [e.data["start_branch"]] : e.type === "stage.completed" && e.stage === "intake" ? [(e.data["pr_base"] as { start_branch?: unknown } | undefined)?.start_branch, e.data["start_branch"]] : []);
  const rec = names.findLast((n): n is string => typeof n === "string" && n !== "" && n !== runBranch); // an intake run again on the run branch names the run branch: skipped
  if (!rec) return null;
  try { safeGit(repoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${rec}`]); return rec; } catch { return null; }
}

/** Never resets or discards: a plain `git checkout`, which refuses when it would overwrite edits. The run branch and its commits stay. */
export function restoreBranch(repoDir: string, orig: string | null): boolean {
  if (!orig) return false;
  const run = currentBranch(repoDir); if (run === orig) return true;
  try {
    // a checkout would carry the run's uncommitted edits onto the user's branch, so switch back only when the tracked tree is clean;
    // otherwise the run end commits that work on the run branch and finishRunBranch returns the checkout (util/base_guard.ts)
    if (safeGit(repoDir, ["status", "--porcelain", "--untracked-files=no"], { stdio: ["ignore", "pipe", "pipe"] }).trim()) return false;
    safeGit(repoDir, ["checkout", orig], { stdio: "ignore" });
    return true;
  } catch { process.stderr.write(`loki: stopped; tree left on run branch ${run ?? "(detached)"}, return with: git checkout ${orig}\n`); return false; }
}
