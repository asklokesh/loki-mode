// MERGE RESULT (#889). A label says that a change works; what lands is the change merged with its target, which may have moved since the run started. Before a
// run is sealed VERIFIED, the checks that passed on the change run again on that merge, in a worktree of their own, and the receipt names both commits. New
// file: util/base_guard.ts answers git's questions (does it merge, did the target move) and stages/verify.ts checks the checkout; no file checked the merge.
import type { RunContext, TestRef } from "./types.ts";
import { guessRunner, isTestFile } from "./testmap.ts";
import { looseCommit, runOnTree } from "./stages/verify.ts";
import { fetchTarget, mergeHoldNote, mergeState } from "../util/base_guard.ts";
import { safeGit } from "../util/safe_git.ts";
import { isHoldoutCheck } from "../util/holdout.ts";
import { fullSuiteSpecs, suiteGiven } from "../project_model/package_suite.ts";

export interface MergeCheck {
  head: string;
  /** The branch the change goes into, as this repository names it, and the commit it was at. */
  target: string;
  target_sha: string | null;
  /** same: the target holds nothing the change was not built on, so the change's own tree is the merge result. */
  state: "same" | "clean" | "conflict" | "unknown";
  tree?: string;
  conflicts?: string[];
  /** What the checks said on the merged tree. void: the target moved while they ran. */
  result: "pass" | "fail" | "not_run" | "void";
  checks: string[];
  /** The target could not be fetched, so this is the target as this repository last saw it. */
  not_refreshed?: true;
  /** What this answer is good for, in words. */
  valid_for: string;
}
/** The target's own new and changed test files run one by one; past this many only a full suite covers them. */
const THEIRS_MAX = 50;
const short = (sha: string | null): string => (sha ?? "unknown").slice(0, 12);
/** A test file check by name, "runner:path"; the runners are engine10/types.ts RunnerName, without the whole-suite "npm". */
const NAMED_TEST = /^(pytest|unittest|vitest|jest|bun|node|go|cargo|maven|gradle|javac|dotnet|mocha|ava):(.+)$/;
const nameOf = (ref: string): string => ref.replace(/^origin\//, "");
const tipOf = (repoDir: string, ref: string): string | null => {
  try { return safeGit(repoDir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch { return null; }
};
/** True when every commit of `ref` is in `other`. */
const isBehind = (repoDir: string, ref: string, other: string): boolean => { try { safeGit(repoDir, ["merge-base", "--is-ancestor", ref, other], { stdio: ["ignore", "ignore", "ignore"] }); return true; } catch { return false; } };
const hasOrigin = (repoDir: string): boolean => { try { safeGit(repoDir, ["remote", "get-url", "origin"], { stdio: ["ignore", "pipe", "ignore"] }); return true; } catch { return false; } };
/** The branch the run's change goes into: the recorded pull request target, else the branch the run started from. Null on a detached start. */
export function mergeTargetOf(intake: Record<string, unknown> | undefined): string | null {
  const pr = (intake?.["pr_base"] as { target?: unknown } | undefined)?.target;
  if (typeof pr === "string" && pr !== "") return pr;
  const from = intake?.["start_branch"];
  return typeof from === "string" && from !== "" ? `refs/heads/${from}` : null;
}
/** The ref the merge is measured against. With no pull request base it is the start branch as origin holds it when there is no local one (a run handed
 *  to another machine) or the local one is behind it; a local branch with commits of its own stays the target, or they would go unchecked. */
function targetRefOf(repoDir: string, intake: Record<string, unknown> | undefined): string | null {
  const target = mergeTargetOf(intake);
  if (!target?.startsWith("refs/heads/")) return target;
  const remote = `origin/${target.slice("refs/heads/".length)}`;
  if (tipOf(repoDir, `refs/remotes/${remote}`) === null) return target;
  return tipOf(repoDir, target) === null || isBehind(repoDir, target, `refs/remotes/${remote}`) ? remote : target;
}
/** The pull request step's look: has the target moved off the commit the sealed, passed merge check names? null: it has not, or nothing was checked. A
 *  moved target gets the same check again on its new tip when `rerun`; `held` says why the label does not hold there, null when it does. */
export async function movedSinceSeal(ctx: RunContext, receipt: Record<string, unknown> | null, rerun: boolean, signal: AbortSignal): Promise<{ target: string; from: string; to: string | null; check: MergeCheck | null; held: string | null } | null> {
  const sealed = receipt?.["merge_check"] as Partial<MergeCheck> | undefined;
  if (sealed?.result !== "pass" || typeof sealed.target_sha !== "string" || typeof sealed.head !== "string") return null;
  const ref = targetRefOf(ctx.repoDir, ctx.outputs().intake as Record<string, unknown> | undefined);
  if (ref === null) return null;
  const unread = ref.startsWith("origin/") && !fetchTarget(ctx.repoDir, ref), to = tipOf(ctx.repoDir, ref);
  const at = { target: nameOf(ref).replace(/^refs\/heads\//, ""), from: sealed.target_sha };
  if (to === sealed.target_sha && !unread) return null;
  if (to === null || to === sealed.target_sha) return { ...at, to: null, check: null, held: null }; // not read again: said, and the label stays what it was for the named commit
  const passed = (Array.isArray(receipt!["checks"]) ? (receipt!["checks"] as { name?: unknown; result?: unknown }[]) : []).filter((c) => c.result === "pass").map((c) => ({ name: String(c.name) }));
  // the pull request stage's context has no test detector of its own, and may lack the run's starting commit
  const base = (ctx.outputs().intake as { base_sha?: unknown } | undefined)?.base_sha;
  const full = { ...ctx, baseSha: ctx.baseSha || String(base ?? ""), tests: ctx.tests ?? { detect: async () => (await import("./testmap.ts")).buildTestMap(ctx.repoDir) } } as RunContext;
  let again: Awaited<ReturnType<typeof mergeResultCheck>> = null, failed = "Loki did not run the checks again on the new commit";
  if (rerun) try { again = await mergeResultCheck(full, sealed.head, passed, true, signal); } catch (e) { failed = `the checks could not run again on the new commit (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`; }
  const holds = again !== null && again.check.result === "pass" && again.notes.length === 0;
  return { ...at, to, check: holds ? again!.check : null, held: holds ? null : again?.notes[0] ?? (again ? "the change does not merge there with checks that pass" : failed) };
}
/** Runs the passing checks of the last verify on the merge of `head` with the target as it is now. `notes` hold the label (they are empty when the merge
 *  result holds too). `run` false: only the merge itself is looked at, because the label is held already. Null when the run has no target. */
export async function mergeResultCheck(ctx: RunContext, head: string, passed: readonly { name: string; provenance?: string }[], run: boolean, signal: AbortSignal): Promise<{ check: MergeCheck; notes: string[] } | null> {
  const intake = ctx.outputs().intake as Record<string, unknown> | undefined;
  const target = targetRefOf(ctx.repoDir, intake);
  if (target === null) return null;
  const shown = nameOf(target).replace(/^refs\/heads\//, "");
  const refreshed = run && target.startsWith("origin/") ? fetchTarget(ctx.repoDir, target) : null;
  const ms = mergeState(ctx.repoDir, head, target);
  const valid_for = `head ${short(head)} merged with ${shown} at ${short(ms.target_sha)}: a later commit on the head, or a moved ${shown}, voids it`;
  const check: MergeCheck = { head, target: shown, target_sha: ms.target_sha, state: ms.state === false ? "conflict" : ms.state === "unknown" ? "unknown" : ms.behind === 0 ? "same" : "clean", result: "not_run", checks: [], valid_for, ...(refreshed === false || (refreshed === null && (target.startsWith("origin/") || hasOrigin(ctx.repoDir))) ? { not_refreshed: true as const } : {}) };
  if (refreshed === false) return { check: { ...check, state: "unknown" }, notes: [`merge result: ${shown} could not be refreshed, so the last known target cannot qualify this merge`] };
  if (check.state === "conflict") {
    check.conflicts = ms.conflicts;
    return { check, notes: intake?.["pr_base"] ? [] : [mergeHoldNote({ ...ms, target: shown })] }; // with a recorded target sealPrScope says it
  }
  if (check.state === "unknown") return { check, notes: run ? [`merge result: Loki could not merge the change with ${shown} (${ms.why ?? "unknown"}), so nothing shows that it holds there`] : [] };
  if (!run) return { check, notes: [] };
  if (check.state === "same") return { check: { ...check, result: "pass" }, notes: [] };
  const commit = ms.tree ? looseCommit(ctx.repoDir, ms.tree, [ms.target_sha!, head], `loki: ${short(head)} merged with ${shown}, for its checks`) : null;
  if (!ms.tree || !commit) return { check, notes: [`merge result: Loki could not build the merge of the change with ${shown}, so nothing shows that it holds there`] };
  check.tree = ms.tree;
  const map = await ctx.tests.detect(ctx.repoDir);
  const moved = safeGit(ctx.repoDir, ["diff", "--name-only", "--no-renames", "-z", ctx.baseSha, ms.target_sha!]).split("\0").filter(Boolean);
  const own = passed.filter((c) => !isHoldoutCheck(c.name)).map((c) => c.name);
  const there = (f: string): boolean => {
    try { safeGit(ctx.repoDir, ["cat-file", "-e", `${commit}:${f}`], { stdio: "ignore" }); return true; } catch { return false; }
  };
  // Read from each passed name, not only from this checkout's test list: a publish or a resume can stand on a branch without the files the change added.
  const tests = own.flatMap((n): TestRef[] => {
    const [, runner, path = ""] = NAMED_TEST.exec(n) ?? [];
    return runner && (isTestFile(path) || map.tests.some((t) => t.path === path)) && there(path) ? [{ runner: runner as TestRef["runner"], path }] : [];
  });
  // The tests the target gained or changed since the run started: what they check is what this change has to live with.
  const theirs = moved.filter((f) => isTestFile(f) && !tests.some((t) => t.path === f) && there(f)).flatMap((path): TestRef[] => {
    const runner = guessRunner(path.slice(path.lastIndexOf("/") + 1), map.runners, path);
    return runner ? [{ runner, path }] : [];
  });
  const suites = fullSuiteSpecs(ctx.repoDir, map.runners).filter((s) => own.includes(s.name));
  const left = suites.length > 0 ? 0 : Math.max(0, theirs.length - THEIRS_MAX); // a full suite runs them all
  const given = suites.length ? suiteGiven(ctx.repoDir, (await import("./stages/prove.ts")).valuesOf(ctx.repoDir, ctx.runDir).values) : undefined; // as the suites had them on the change itself
  const got = await runOnTree(ctx, signal, { rev: commit, tests: [...tests, ...theirs.slice(0, THEIRS_MAX)], suites, given, deps: "guarded", changed: moved });
  check.checks = (got ?? []).map((r) => r.name);
  const at = `the merge of this change (${short(head)}) with ${shown} at ${short(ms.target_sha)}`;
  const red = (got ?? []).filter((r) => r.result === "fail");
  const silent = (got ?? []).filter((r) => r.result === "not_run");
  if (target.startsWith("origin/") && !fetchTarget(ctx.repoDir, target))
    return { check: { ...check, state: "unknown", result: "void", not_refreshed: true }, notes: [`merge result: ${shown} could not be refreshed after the checks, so the result is void`] };
  const now = tipOf(ctx.repoDir, target);
  if (now !== ms.target_sha) return { check: { ...check, result: "void" }, notes: [`merge result: ${shown} moved from ${short(ms.target_sha)} to ${short(now)} while Loki checked the merge, so this label is void: run it again`] };
  if (red.length > 0) return { check: { ...check, result: "fail" }, notes: red.map((r) => `merge result: ${r.name}${r.ids.length ? ` (${r.ids.slice(0, 3).join(", ")}${r.ids.length > 3 ? ` and ${r.ids.length - 3} more` : ""})` : ""} fails on ${at}, and the change passes by itself`) };
  if (got === null || got.length === 0 || silent.length > 0) return { check, notes: [`merge result: ${silent.length ? `${silent.slice(0, 5).map((r) => r.name).join(", ")} did not run` : "no check ran"} on ${at}, so nothing shows that it holds there`] };
  if (left > 0) return { check, notes: [`merge result: ${left} test file(s) that ${shown} gained or changed since the run started were not run on ${at}, so nothing shows that it holds there`] };
  return { check: { ...check, result: "pass" }, notes: [] };
}
/** Which of these failing checks pass on the target commit a run merged in (util/base_guard.ts mergedIn). The run's base is one side of that merge and verify
 *  compared with it; this is the other. A check one side passed and the resolved merge fails is broken by the resolution, however old its failure is on the
 *  branch. A test the target does not have ran nowhere there, so it says nothing. */
export async function passesOnTarget(ctx: RunContext, theirs: string, failing: readonly Record<string, unknown>[], signal: AbortSignal): Promise<string[]> {
  const map = await ctx.tests.detect(ctx.repoDir), names = failing.map((c) => String(c["name"]));
  const there = (f: string): boolean => { try { safeGit(ctx.repoDir, ["cat-file", "-e", `${theirs}:${f}`], { stdio: "ignore" }); return true; } catch { return false; } };
  const tests = names.filter((n) => !n.startsWith("full suite")).flatMap((n): TestRef[] => {
    const path = n.slice(n.indexOf(":") + 1), runner = map.tests.find((t) => t.path === path)?.runner ?? guessRunner(path.slice(path.lastIndexOf("/") + 1), map.runners, path);
    return runner && `${runner}:${path}` === n && there(path) ? [{ runner, path }] : [];
  });
  const suites = fullSuiteSpecs(ctx.repoDir, map.runners).filter((s) => names.includes(s.name));
  if (tests.length === 0 && suites.length === 0) return [];
  const given = suites.length ? suiteGiven(ctx.repoDir, (await import("./stages/prove.ts")).valuesOf(ctx.repoDir, ctx.runDir).values) : undefined;
  const got = await runOnTree(ctx, signal, { rev: theirs, tests, suites, given, deps: "guarded" });
  // A suite holds tests of both sides: it is the target's only where a test that fails here stands in a file the target has too (an id that names no file cannot be told, and counts).
  const ofTarget = (name: string): boolean => { const ids = failing.filter((c) => c["name"] === name).flatMap((c) => (Array.isArray(c["ids"]) ? (c["ids"] as unknown[]).map(String) : [])); return ids.length === 0 || ids.some((i) => { const f = map.tests.find((t) => i.includes(t.path))?.path; return f === undefined || there(f); }); };
  return (got ?? []).filter((r) => r.result === "pass" && (!r.name.startsWith("full suite") || ofTarget(r.name))).map((r) => r.name);
}
