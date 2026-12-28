// Group integration helpers moved out of engine10/integrate.ts: no util file owns group integration, and engine10 (D29) and features (D66) are both at their line caps (util/composite_seal.ts is the precedent).
// integrate() in engine10 still decides ok; this file only orders units and reruns their sealed Walls through an injected runner, so util never imports stages/.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { guessRunner, harnessRunners } from "../engine10/testmap.ts";
import type { RunnerName } from "../engine10/types.ts";
import type { Dag } from "../features/decompose.ts";
import { wallPathProblem, type SealedWallFile } from "./check_result.ts";
import { openWithheld, sealWithheld } from "./withheld.ts";

/** unit id -> what loadSealedWall returned for that unit (files plus problems; receiptMissing when its receipt was missing or unreadable). */
export type WallSet = Record<string, { files: SealedWallFile[]; problems: string[]; receiptMissing?: true }>;
export interface WallResult { status: "pass" | "fail" | "no_wall"; reason?: string }
/** The one Wall runner, injected by integrate (RealBaseTestRunner). */
export interface WallRunner { runEach(repoDir: string, files: { runner: RunnerName; path: string }[], jobs: number, corroborate?: boolean): Promise<{ pass: number; fail: number; not_run: number }[]> }

/** Unit ids in DAG order: edges (from -> to) first, ties broken by dag.units order. A cycle is appended in unit order, never dropped. */
export function integrationOrder(dag: Pick<Dag, "units" | "edges">): string[] {
  const ids = dag.units.map((u) => u.id), indeg = new Map(ids.map((i) => [i, 0]));
  for (const e of dag.edges) if (indeg.has(e.to) && indeg.has(e.from)) indeg.set(e.to, indeg.get(e.to)! + 1);
  const out: string[] = [], done = new Set<string>();
  while (out.length < ids.length) {
    const next = ids.find((i) => !done.has(i) && indeg.get(i) === 0);
    if (next === undefined) { for (const i of ids) if (!done.has(i)) { out.push(i); done.add(i); } break; }
    out.push(next); done.add(next);
    for (const e of dag.edges) if (e.from === next && indeg.has(e.to)) indeg.set(e.to, indeg.get(e.to)! - 1);
  }
  return out;
}

/** Reruns each merged unit's sealed Wall bytes on the merged tree through the one Wall runner (RealBaseTestRunner), then restores every path it touched so the tree stays clean. A path under or at a symlink is refused, so a link committed by another unit cannot redirect a write. Pass needs >=1 test passing, none failing, none not run. */
export async function rerunWalls(runner: WallRunner, repoDir: string, merged: readonly string[], walls: WallSet): Promise<Record<string, WallResult>> {
  const out: Record<string, WallResult> = {}; for (const id of merged) {
    const w = walls[id], files = w?.files ?? [], written: { abs: string; prev: Buffer | null }[] = [], tests: { runner: RunnerName; path: string }[] = [];
    let bad: string | undefined = w && w.problems.length > 0 ? `sealed Wall unusable: ${w.problems.join("; ")}` : undefined;
    if (w?.receiptMissing || (!bad && files.length === 0)) { out[id] = { status: "no_wall", reason: w?.receiptMissing ? "sealed receipt missing or unreadable" : "no sealed Wall to rerun" }; continue; } // no_wall is not a Wall pass; a missing or unreadable unit receipt ends the group NOT PROVEN in composeGroupReceipt, not here
    try {
      for (const f of bad ? [] : files) {
        const rel = normalize(f.rel), abs = join(repoDir, rel), r = f.runner ?? guessRunner(basename(rel), harnessRunners([], [rel], process.env, repoDir, [rel]), rel);
        if ((bad = wallPathProblem(repoDir, rel) ?? (r ? undefined : `no runner for ${f.rel}`))) break;
        written.push({ abs, prev: existsSync(abs) ? readFileSync(abs) : null }); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, f.bytes); tests.push({ runner: r!, path: rel });
      }
      const rs = bad ? null : await runner.runEach(repoDir, tests, 1, true), r = rs && { pass: rs.reduce((n, x) => n + x.pass, 0), fail: rs.reduce((n, x) => n + x.fail, 0), not_run: rs.reduce((n, x) => n + x.not_run, 0) }; // corroborate: a Go pass counts as verify counts it
      if (r && (r.pass < 1 || r.fail > 0 || r.not_run > 0)) bad = `Wall rerun on the merged tree: ${r.pass} passed, ${r.fail} failed, ${r.not_run} not run`;
    } catch (e) { bad = `Wall rerun error: ${(e as Error).message}`; }
    for (const x of written.reverse()) { try { if (x.prev) writeFileSync(x.abs, x.prev); else rmSync(x.abs, { force: true }); } catch { /* the dirty check in integrate reports a failed restore */ } }
    out[id] = bad ? { status: "fail", reason: bad } : { status: "pass" };
  }
  return out;
}

// ---- Program road (#827, fleet lane 1): one part merged into a long-lived program branch, then checked on the merged tree -------------------------
// engine10/integrate.ts stays the group road's batch integrator (it creates a fresh branch, refuses an existing one and stops at the first conflict).
// This is its one-part sibling for the program driver: the same --no-ff merge and conflict-or-abort rule, in a given worktree on its own scratch
// branch, then the caller's checks on the merged tree, then a compare-and-swap of the program branch (update-ref <ref> <new> <expected old>), so a
// second or stale driver can never move it. A conflict, a red check or a lost race leaves the program branch where it was.
export type MergeOneResult =
  | { kind: "merged"; head: string; tree: string }
  | { kind: "conflict"; files: string[] }
  | { kind: "red"; why: string }
  | { kind: "lost_race"; tip: string }
  | { kind: "error"; why: string };
export interface MergeOneOpts {
  wt: string; // the integration worktree (managed, on its own scratch branch)
  ref: string; // the program branch, e.g. refs/heads/loki/prog-<key>
  expectOld: string; // the program branch tip the merge is built on
  source?: { ref: string; commit: string }; // a newer base selected before the first worker, checked in the same transaction
  commit: string; // what to merge: a part's attempt head, or the target base tip
  message: string;
  ident?: readonly string[]; // -c user.name/-c user.email for the merge commit when the repository has no identity
  checks: (wt: string) => Promise<{ ok: boolean; why?: string }>; // run on the merged tree; red aborts the merge
}
export async function mergeOnePart(o: MergeOneOpts): Promise<MergeOneResult> {
  const { safeGitSpawn } = await import("./safe_git.ts");
  const git = (args: string[]): { status: number | null; out: string; err: string } => { const r = safeGitSpawn(o.wt, [...(o.ident ?? []), "-c", "commit.gpgSign=false", ...args], { encoding: "utf8" }); return { status: r.status, out: String(r.stdout ?? "").trim(), err: String(r.stderr ?? "").trim() }; };
  const back = (): void => { if (git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).status === 0) git(["merge", "--abort"]); git(["reset", "-q", "--hard", o.expectOld]); git(["clean", "-fdq", "-e", ".loki"]); };
  back(); // a merge left half done by a killed driver, or a tree an earlier check dirtied, is put back to the program tip first
  if (git(["rev-parse", "HEAD"]).out !== o.expectOld) return { kind: "error", why: `the integration worktree cannot be put at ${o.expectOld.slice(0, 12)}` };
  const m = git(["merge", "--no-ff", "--no-edit", "-m", o.message, o.commit]);
  if (m.status !== 0) {
    const inProgress = git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).status === 0, files = git(["diff", "--name-only", "--diff-filter=U"]).out.split("\n").filter(Boolean);
    back();
    return inProgress || files.length ? { kind: "conflict", files } : { kind: "error", why: `merge failed (not a conflict): ${m.err.split("\n").pop() ?? ""}` };
  }
  const scratch = git(["symbolic-ref", "-q", "HEAD"]).out;
  const head = git(["rev-parse", "HEAD"]).out, tree = git(["rev-parse", "HEAD^{tree}"]).out;
  let c: { ok: boolean; why?: string };
  try { c = await o.checks(o.wt); } catch (e) { c = { ok: false, why: `the check could not run: ${(e as Error).message}` }; }
  if (git(["symbolic-ref", "-q", "HEAD"]).out !== scratch) return { kind: "error", why: "the check changed the integration branch" };
  if (!c.ok) { back(); return { kind: "red", why: c.why ?? "a check failed on the merged tree" }; }
  if (!head || !tree || git(["rev-parse", "HEAD"]).out !== head) {
    back(); return { kind: "red", why: "the merge commit changed while its checks ran" };
  }
  // The base may have been withdrawn while the worker ran. Verify both refs under Git's
  // transaction locks. A concurrent edit to either must leave the program branch untouched.
  if (o.source && ([o.ref, o.source.ref].some(r => !r.startsWith("refs/heads/") || r.includes("\0")) ||
      [o.expectOld, o.source.commit, head].some(id => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)))) {
    back(); return { kind: "error", why: "the recorded branches or commits could not be confirmed" };
  }
  const update = o.source
    ? safeGitSpawn(o.wt, ["update-ref", "-m", o.message, "--stdin", "-z"], { encoding: "utf8",
        input: [`verify ${o.source.ref}`, o.source.commit, `update ${o.ref}`, head, o.expectOld, ""].join("\0") })
    : git(["update-ref", "-m", o.message, o.ref, head, o.expectOld]);
  if (update.status !== 0) {
    const tip = git(["rev-parse", "-q", "--verify", o.ref]).out; back();
    if (o.source && tip === o.expectOld) return { kind: "error", why: "the new base changed or could not be confirmed. Verify the current checkout before resuming" };
    return { kind: "lost_race", tip };
  }
  return { kind: "merged", head, tree };
}

// ---- Remote parts (fleet lane 5): one attempt of a program part runs on a Hub worker. The driver pushes the program tip as the attempt branch; the worker
// pushes its work on that branch and its run folder (receipt, events, kept proof) as an evidence commit whose only parent is the work; the driver fetches
// both and lands the work through mergeOnePart above, the same integrator a local part takes. Every push is a compare-and-swap on the ref it moves, so a
// worker whose lease was lost (or two holders of one attempt) can never replace what another pushed.
/** The deterministic names of attempt n of part `part` of program `key16`: the Hub item's ref and dedupe key, the attempt branch and the evidence ref. */
export const attemptNames = (key16: string, part: string, n: number): { key: string; branch: string; evidence: string } =>
  ({ key: `part:${key16}:${part}:a${n}`, branch: `loki/p-${key16}/${part}/a${n}`, evidence: `refs/loki/evidence/p-${key16}/${part}/a${n}` });
type GitRun = { status: number | null; out: string; err: string };
async function gitIn(dir: string, args: string[], env?: NodeJS.ProcessEnv): Promise<GitRun> {
  const { safeGitSpawn } = await import("./safe_git.ts");
  const r = safeGitSpawn(dir, args, { encoding: "utf8", allowToken: true, timeout: 15 * 60_000, ...(env ? { env } : {}) });
  return { status: r.status, out: String(r.stdout ?? "").trim(), err: String(r.stderr || r.error?.message || "").trim() };
}
const lastErr = (r: GitRun): string => r.err.split("\n").filter(Boolean).pop()?.slice(0, 300) ?? `exit ${r.status}`;
/** The commit `ref` names on origin: "" when it does not exist, null when origin cannot be read. */
export async function remoteTip(dir: string, origin: string, ref: string, env?: NodeJS.ProcessEnv): Promise<string | null> {
  const r = await gitIn(dir, ["ls-remote", "--", origin, ref], env);
  if (r.status !== 0) return null;
  return r.out.split("\n").map((l) => l.split("\t")).find((x) => x[1] === ref)?.[0] ?? "";
}
/** Driver: create the attempt branch on origin at `base` (compare-and-swap from nothing). An attempt branch already there (a restart after the push, or a
 *  worker that already pushed its work on it) is left as it is: what lands is decided later, from the fetched evidence. */
export async function pushAttemptBase(repoDir: string, origin: string, base: string, branch: string, env?: NodeJS.ProcessEnv): Promise<{ ok: true } | { ok: false; why: string }> {
  const ref = `refs/heads/${branch}`, have = await remoteTip(repoDir, origin, ref, env);
  if (have === null) return { ok: false, why: `origin ${origin} cannot be read` };
  if (have !== "") return { ok: true };
  const r = await gitIn(repoDir, ["push", "--porcelain", `--force-with-lease=${ref}:`, "--", origin, `${base}:${ref}`], env);
  return r.status === 0 ? { ok: true } : { ok: false, why: `the attempt branch ${branch} could not be pushed to origin (${lastErr(r)})` };
}
/** Worker: a commit holding only the run folder .loki/runs/<runId> (the receipt, the event log, the kept proof), whose one parent is the work `head`.
 *  Built in a separate index inside the worktree's git folder, so the worktree's own index and files are not touched. */
export async function evidenceCommit(wt: string, runId: string, head: string, ident: readonly string[], key: Buffer | null = null /* for the run's withheld files (util/withheld.ts withheldKey) */): Promise<{ sha: string } | { why: string }> {
  const idx = (await gitIn(wt, ["rev-parse", "--path-format=absolute", "--git-path", "loki-evidence-index"])).out;
  if (!idx) return { why: "the worktree's git folder cannot be found" };
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  let unsealed = (): void => {};
  try {
    unsealed = sealWithheld(join(wt, ".loki", "runs", runId), key);
    for (const a of [["read-tree", "--empty"], ["add", "-f", "--", `.loki/runs/${runId}`]]) { const r = await gitIn(wt, a, env); if (r.status !== 0) return { why: `the run folder could not be recorded (${lastErr(r)})` }; }
    const t = await gitIn(wt, ["write-tree"], env); if (t.status !== 0) return { why: `the run folder could not be recorded (${lastErr(t)})` };
    const c = await gitIn(wt, [...ident, "-c", "commit.gpgSign=false", "commit-tree", t.out, "-p", head, "-m", `loki evidence: run ${runId}`], env);
    return c.status === 0 && /^[0-9a-f]{40,64}$/.test(c.out) ? { sha: c.out } : { why: `the evidence commit could not be made (${lastErr(c)})` };
  } catch (e) {
    return { why: e instanceof Error ? e.message : String(e) };
  } finally {
    unsealed();
    rmSync(idx, { force: true });
  }
}
/** Worker: push the work and its evidence in one atomic push, the branch by compare-and-swap from `expectOld` (the tip this worker fetched). Safe to
 *  repeat: a branch already at `head` only has its evidence pushed again. lost: someone else moved the branch; this worker must not complete the item. */
export async function pushAttemptResult(wt: string, origin: string, names: { branch: string; evidence: string }, expectOld: string, head: string, evidence: string, env?: NodeJS.ProcessEnv): Promise<{ ok: true } | { ok: false; lost: boolean; why: string }> {
  const ref = `refs/heads/${names.branch}`, have = await remoteTip(wt, origin, ref, env), ev = await remoteTip(wt, origin, names.evidence, env);
  if (have === null || ev === null) return { ok: false, lost: false, why: `origin ${origin} cannot be read` };
  if (have !== expectOld && have !== head) return { ok: false, lost: true, why: `the attempt branch ${names.branch} moved on origin to ${have ? have.slice(0, 12) : "nothing"} (another holder of this attempt pushed)` };
  const r = await gitIn(wt, ["push", "--porcelain", "--atomic", `--force-with-lease=${ref}:${have}`, `--force-with-lease=${names.evidence}:${ev}`, "--", origin, `${head}:${ref}`, `+${evidence}:${names.evidence}`], env);
  if (r.status === 0) return { ok: true };
  const now = await remoteTip(wt, origin, ref, env);
  return { ok: false, lost: now !== null && now !== have, why: `the push to origin failed (${lastErr(r)})` };
}
/** Driver: fetch the attempt branch and its evidence into local refs, check that the evidence commit's one parent is the branch tip, and write the evidence's
 *  run folder under `into` (into/.loki/runs/<runId>/...). Only paths inside that one run folder are written. */
export async function fetchAttempt(repoDir: string, origin: string, names: { branch: string; evidence: string }, runId: string, into: string, env?: NodeJS.ProcessEnv, key: Buffer | null = null): Promise<{ head: string; evidence: string; runDir: string } | { why: string }> {
  const local = `refs/loki/fetched/${names.branch.replace(/^loki\//, "")}`;
  const f = await gitIn(repoDir, ["fetch", "--quiet", "--no-tags", "--", origin, `+refs/heads/${names.branch}:${local}/work`, `+${names.evidence}:${local}/evidence`], env);
  if (f.status !== 0) return { why: `the attempt branch or its evidence could not be fetched from origin (${lastErr(f)})` };
  const head = (await gitIn(repoDir, ["rev-parse", "--verify", "-q", `${local}/work^{commit}`])).out, ev = (await gitIn(repoDir, ["rev-parse", "--verify", "-q", `${local}/evidence^{commit}`])).out;
  const parents = ev ? (await gitIn(repoDir, ["rev-list", "--parents", "-n", "1", ev])).out.split(" ").slice(1) : [];
  if (!head || !ev || parents.length !== 1 || parents[0] !== head) return { why: `the evidence on origin does not belong to the attempt branch tip ${head.slice(0, 12) || "(none)"}` };
  const prefix = `.loki/runs/${runId}/`, ls = await gitIn(repoDir, ["ls-tree", "-r", "-z", "--full-tree", ev]);
  if (ls.status !== 0) return { why: "the evidence commit cannot be read" };
  const { safeGitSpawn } = await import("./safe_git.ts");
  rmSync(join(into, ".loki", "runs", runId), { recursive: true, force: true });
  let n = 0;
  for (const row of ls.out.split("\0").filter(Boolean)) {
    const m = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/s.exec(row); // regular files only: a symlink or a submodule in the evidence is never written
    if (!m || !m[3]!.startsWith(prefix) || m[3]!.split("/").some((s) => s === ".." || s === "." || s === "")) continue;
    const b = safeGitSpawn(repoDir, ["cat-file", "blob", m[2]!], { maxBuffer: 256 * 1024 * 1024 });
    if (b.status !== 0) return { why: `the evidence file ${m[3]} cannot be read` };
    mkdirSync(dirname(join(into, m[3]!)), { recursive: true }); writeFileSync(join(into, m[3]!), b.stdout, { mode: m[1] === "100755" ? 0o755 : 0o644 }); n++;
  }
  if (n) openWithheld(join(into, ".loki", "runs", runId), key);
  return n ? { head, evidence: ev, runDir: join(into, ".loki", "runs", runId) } : { why: `the evidence holds no run folder for ${runId}` };
}
