// The already-there check (engine10/already_done.ts) runs beside the end of intake and the start of the plan stage, on a copy of the base commit, so neither the
// baseline run nor the install waits for it. The plan stage settles it before anything is built: an answer that comes after the build has no use.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAlreadyDone, findEvidence, type AlreadyDoneResult } from "../../engine10/already_done.ts";
import type { RepoMap } from "../../engine10/repomap.ts";
import type { RunContext, TestMap } from "../../engine10/types.ts";
import { safeGitRun } from "../../util/safe_git.ts";

/** Live roots from mkdtempSync only. SIGTERM maps to process.exit, which skips every finally, so one lazily
 *  registered exit handler removes whatever is still recorded. */
const liveRoots = new Set<string>();
let exitHookRegistered = false;
function trackRoot(root: string): void {
  liveRoots.add(root);
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    for (const r of liveRoots) { try { rmSync(r, { recursive: true, force: true }); } catch { /* best effort */ } }
  });
}
function dropRoot(root: string): void {
  liveRoots.delete(root);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
/** Extracts baseSha into a fresh temp dir OUTSIDE the repo (runDir sits inside the live work tree, so a tree
 *  there would let git discovery or `..` reach implement's edits). Resolves to the exact root created (the tree
 *  is <root>/tree), or null when the archive or extract fails or is aborted; the caller then runs no session. */
function pinBaseTree(ctx: RunContext, signal: AbortSignal): Promise<string | null> {
  let root: string;
  try { root = mkdtempSync(join(tmpdir(), "loki-already-done-")); } catch { return Promise.resolve(null); }
  trackRoot(root);
  try { mkdirSync(join(root, "tree")); } catch { dropRoot(root); return Promise.resolve(null); }
  const tarball = join(root, "base.tar");
  const step = (cmd: string, args: string[], cwd: string): Promise<boolean> =>
    new Promise((res) => { execFile(cmd, args, { env: process.env, signal, cwd }, (err) => res(!err)); });
  return (async () => {
    if (!ctx.baseSha || (await safeGitRun(ctx.repoDir, ["archive", "-o", tarball, ctx.baseSha], { signal })).exitCode !== 0
      || !(await step("tar", ["-x", "-f", tarball, "-C", join(root, "tree")], root))) {
      dropRoot(root);
      return null;
    }
    return root;
  })();
}
/** How long the plan stage waits for the reader. Past it the reader is stopped and the whole request is built: a slow reader never holds a run. */
const WAIT_MS = 90_000;
export interface AlreadyCheck { hit: AlreadyDoneResult; /** the issue, as a person types it; null for a goal in words */ ref: string | null; /** records the run as already done, and why (intake's own data) */ apply: (evidence: string[], reason: string) => void }
const pending = new Map<string, () => Promise<AlreadyCheck | null>>();
/** Starts the check when the search finds a candidate. `usable` refuses evidence that is not on the pull request's target. */
export function startAlreadyCheck(ctx: RunContext, signal: AbortSignal, task: string, repoMap: RepoMap, testMap: TestMap, usable: (r: AlreadyDoneResult) => boolean, apply: AlreadyCheck["apply"], ref: string | null): void {
  if (signal.aborted || !ctx.baseSha || findEvidence(task, repoMap, testMap, ctx.repoDir).length === 0) return;
  const stop = new AbortController(); signal.addEventListener("abort", () => stop.abort(), { once: true });
  const read = (async (): Promise<AlreadyCheck | null> => {
    const root = await pinBaseTree(ctx, stop.signal); if (!root) return null;
    try { const hit = await checkAlreadyDone({ ...ctx, repoDir: join(root, "tree") }, stop.signal, task, repoMap, testMap); return hit && usable(hit) ? { hit, apply, ref } : null; }
    catch { return null; } finally { dropRoot(root); } // no answer: the whole request is built
  })();
  pending.set(ctx.runDir, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((res) => { timer = setTimeout(() => { stop.abort(); res(null); }, WAIT_MS); });
    try { return await Promise.race([read, late]); } finally { clearTimeout(timer); }
  });
}
/** What the reader found, once; null when none was started, it found nothing, or it took too long. */
export async function settleAlreadyCheck(runDir: string): Promise<AlreadyCheck | null> { const f = pending.get(runDir); pending.delete(runDir); return f ? f() : null; }
