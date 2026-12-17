// loki-ts/src/features/speed/already_done_async.ts -- D61-04: the already-done model check moves off the
// critical path behind LOKI_SPEED=1. Deterministic hits gate it (no hit, no cheap-model call); a hit runs the
// confirmation concurrently with the implement session and, once confirmed, stops that session and reports
// the run as already done. The check's result only counts while implement is in flight: a check that is
// cancelled, late or unconfirmed never changes the verdict, so the cold path stays the reference. On a task sized
// normal or larger with no plan session that wrote behavior_change, a confirmed hit waits for the session to end
// instead of stopping it (holdHitForBuilder).
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAlreadyDone, findEvidence, type AlreadyDoneResult } from "../../engine10/already_done.ts";
import type { RepoMap } from "../../engine10/repomap.ts";
import type { RunContext, SessionResult, TestMap } from "../../engine10/types.ts";
import { speedEnabled } from "../warm.ts";
import { safeGit, safeGitRun } from "../../util/safe_git.ts";
import { readScopeText } from "../../util/run_cap.ts";
import { sizeFor } from "../../engine10/sizing.ts";
import { changedFiles } from "../../util/check_result.ts";
import { installOwned } from "../../project_model/install.ts";

export { speedEnabled };
/** True only when every path the model was shown exists at baseSha and the live tree still equals it (no edit,
 *  no deletion, no untracked stand-in). The model reads every hit file from the live tree implement is editing,
 *  so a change to ANY hit file, cited or not, means the verdict describes work in flight, not the base. Fails
 *  closed on an empty path list or an empty baseSha. */
export function hitsUnchangedFromBase(repoDir: string, baseSha: string, paths: string[]): boolean {
  if (paths.length === 0 || !baseSha) return false;
  const run = (args: string[]): void => { safeGit(repoDir, ["--literal-pathspecs", ...args]); };
  try {
    for (const p of paths) run(["cat-file", "-e", `${baseSha}:${p}`]);
    run(["diff", "--quiet", baseSha, "--", ...paths]);
    return true;
  } catch { return false; }
}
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
/** PLAN-VETO: the plan session read the repo against the whole task and
 *  wrote plan-scope.json with behavior_change true and at least one file to change. A deferred "already done" hit
 *  that contradicts that plan does not stop implement: the work the plan found is built and then verified, so a
 *  partly shipped feature is finished instead of closed as done with no change (FireLater#24 on 11.175.0). A plan
 *  that names nothing, a lean-path seeded scope (no behavior_change field), or an unreadable file leaves the hit in force. */
export function planFoundWork(runDir: string): boolean {
  const r = readScopeText(runDir);
  if (r.status !== "ok") return false;
  try {
    const j = JSON.parse(r.text) as { files?: unknown; behavior_change?: unknown };
    return j.behavior_change === true && Array.isArray(j.files) && j.files.some((f) => typeof f === "string" && f.trim() !== "");
  } catch { return false; }
}
/** True when the plan session wrote behavior_change (a boolean) into plan-scope.json; a seeded scope or a missing file has none. */
export function planWroteBehaviorChange(runDir: string): boolean {
  const r = readScopeText(runDir);
  if (r.status !== "ok") return false;
  try { return typeof (JSON.parse(r.text) as { behavior_change?: unknown }).behavior_change === "boolean"; } catch { return false; }
}
/** BUILDER-VETO (lead ruling 2026-12-17): a task sized normal or larger with no plan session that wrote behavior_change has no plan to veto a
 *  false hit, so the builder, who reads the code, judges it. The hit is held back until the implement session ends: a change drops it
 *  (already.vetoed); a clean end with no change and the hit still confirmed against an unchanged base applies it as before; a failed, killed
 *  or limit-stopped session never applies it. A small task applies the hit at once, as before. */
export function holdHitForBuilder(runDir: string, task: string, repoMap: RepoMap, testMap: TestMap): boolean {
  try { return sizeFor(runDir, task, repoMap, testMap).size !== "small" && !planWroteBehaviorChange(runDir); } catch { return true; }
}
/** Starts the background check. `apply` merges a confirmed result into the intake data (the same object the
 *  machine stored). Wraps ctx.sessions so the implement session is linked to the check's verdict. */
export function deferAlreadyDone(
  ctx: RunContext, signal: AbortSignal, task: string, repoMap: RepoMap, testMap: TestMap,
  apply: (r: AlreadyDoneResult) => void,
): void {
  const hits = findEvidence(task, repoMap, testMap, ctx.repoDir);
  if (signal.aborted || hits.length === 0) return;
  const inner = ctx.sessions;
  const check = new AbortController(), impl = new AbortController();
  signal.addEventListener("abort", () => check.abort(), { once: true });
  let phase: "pre" | "run" | "done" = "pre", hit: AlreadyDoneResult | null = null, fired = false, held: boolean | null = null;
  const fire = (atEnd = false): void => {
    if (!hit || fired) return;
    const h = hit;
    if (!hitsUnchangedFromBase(ctx.repoDir, ctx.baseSha, [...new Set(hits.map((x) => x.path))])) { hit = null; return; }
    if (planFoundWork(ctx.runDir)) { hit = null; ctx.emit("already.vetoed", "intake", { reason: "the plan scoped changes (plan-scope.json behavior_change true), so implement builds them" }); return; }
    if (held === null) held = holdHitForBuilder(ctx.runDir, task, repoMap, testMap);
    if (held && !atEnd) return; // BUILDER-VETO: kept until the implement session ends
    try { apply(h); } catch { hit = null; return; }
    fired = true;
    ctx.emit("already.satisfied", "intake", { already_satisfied: true, evidence: h.evidence, deferred: true, ...(held ? { after_builder: true } : {}) });
    impl.abort();
  };
  const builderChanged = (): boolean => { try { return changedFiles(ctx.repoDir, ctx.baseSha, installOwned(ctx.repoDir, ctx.outputs().intake?.install_created)).length > 0; } catch { return true; } };
  ctx.sessions = {
    run: async (o) => {
      if (o.stage !== "implement") return inner.run(o);
      phase = "run";
      if (o.signal.aborted) impl.abort(); else o.signal.addEventListener("abort", () => impl.abort(), { once: true });
      fire();
      const res = await inner.run({ ...o, signal: impl.signal });
      phase = "done";
      check.abort();
      if (held && hit && !fired) { // BUILDER-VETO: the session has ended; settle the held hit
        if (builderChanged()) { hit = null; ctx.emit("already.vetoed", "intake", { reason: "the implement session changed the code, so its change is verified instead of the run reading as already done" }); }
        else if (res.killed || res.exit !== 0 || o.signal.aborted) hit = null; // failed, killed or stopped on a limit: the hit is not applied
        else fire(true);
      }
      if (!fired || !hit) return res;
      return { ...res, exit: 0, killed: false, markers: { ...res.markers, alreadyDone: hit.evidence[0] ?? "" } } as SessionResult;
    },
  };
  void (async () => {
    if (!ctx.baseSha) return;
    const root = await pinBaseTree(ctx, check.signal);
    if (!root) return;
    try {
      const r = await checkAlreadyDone({ ...ctx, repoDir: join(root, "tree"), sessions: inner }, check.signal, task, repoMap, testMap);
      const ph = phase as string;
      if (r && ph !== "done" && !check.signal.aborted) { hit = r; if (ph === "run") fire(); }
    } catch { /* fail closed */ } finally { dropRoot(root); }
  })();
}
