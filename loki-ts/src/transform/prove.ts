// transform/prove.ts: whether a slice's new code does what the old code did. Every recorded test, the held-out ones included, runs on the new
// side in a checkout of its own from which the slice's old code, its history and the recorded tests were deleted, so a pass can only come from
// the new code. "Proven equal" means every test ran, every result could be compared, and none differs. Anything else is a reason, never a lesser kind of equal.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteJson } from "../util/atomic.ts";
import { signDeployRecord, TRANSFORM_SCHEMA } from "../util/receipt_signer.ts";
import { type CapturedCase, isNamesCase, type Runtime } from "./capture.ts";
import { guardedPaths, TESTS_DIR } from "./prepare.ts";
import { type Captured, type Side, statementPath } from "./record.ts";
import { type CaseResult, difference, replay, type Tagged } from "./replay.ts";
import { newPath, oldFiles, type Slice } from "./slices.ts";
import { changedPaths, commitOf, forget, git, gitOk, withCheckout } from "./tree.ts";

export interface Proof {
  equal: boolean;
  commit: string;
  compared: number;
  /** Tests that give the recorded result on the new side with the old code gone, and on the old side of the same commit. */
  new_equal: number;
  old_equal: number;
  /** These reach the code's author and the log, so a held-out test is only counted in them. */
  reasons: string[];
  /** The differences of held-out tests, for a person who asks (loki modernize prove). */
  kept_back: string[];
  runtime: string;
}
/** Another slice whose tests are recorded: a change must leave its behaviour alone. The commits are null when its switch or its new code is not in the change. */
export interface Neighbour { slice: Slice; captured: Captured; tests: () => CapturedCase[]; prepared: string | null; proven: string | null }
export interface ProveInput {
  repoDir: string;
  slices: readonly Slice[];
  slice: Slice;
  captured: Captured;
  tests: readonly CapturedCase[];
  /** The commit with the recorded tests and the switch, made before the new code. */
  prepared: string;
  /** Where Loki left the branch before this change; the change is what `commit` has on top of it. */
  head: string;
  /** The commit to check. */
  commit: string;
  others?: readonly Neighbour[];
}

const newRuntime = (slice: Slice, r: Runtime): string => (slice.kind === "call" && r.python2 ? "python3" : r.python);

/** The names a file no longer defines, or defines as something else. */
function namesDifference(c: CapturedCase, r: CaseResult): string {
  const of = (tagged: unknown): Map<string, string> => new Map((((tagged as Tagged | undefined)?.v ?? []) as [Tagged, unknown][]).map(([k, v]) => [String(k.v), JSON.stringify(v)]));
  const now = of(r.got!["return"]);
  const other = [...of(c.want["return"])].filter(([name, v]) => now.get(name) !== v).map(([name]) => name);
  return `${c.entry!.slice(0, -2)} gives its callers another ${other.slice(0, 20).join(", ")} than the old file: a public name is missing, or is not the same class, function or value`;
}

/** The tests of one slice on one side of a checkout: what differs, as "<test>: <why>". `kept_back` are the ones of held-out tests, which never go into `diffs`. */
export function sideDifferences(dir: string, slice: Slice, tests: readonly CapturedCase[], sides: Record<string, Side>, runtime: Runtime & Pick<Captured, "held_out">): { diffs: string[]; kept_back: string[]; runtime: string } {
  const r = replay({ tree: dir, slice, cases: tests, sides, python: sides[slice.id] === "new" ? newRuntime(slice, runtime) : runtime.python });
  const held = new Set(runtime.held_out);
  const diffs: string[] = [];
  const keptBack: string[] = [];
  tests.forEach((c, i) => {
    const why = difference(c.want, r.results[i]!, runtime.python2);
    if (why === null) return;
    if (isNamesCase(c) && r.results[i]!.got?.["return"]) diffs.push(namesDifference(c, r.results[i]!));
    else (held.has(c.case) ? keptBack : diffs).push(`${c.entry ?? slice.program ?? slice.files[0]} ${JSON.stringify(c.args)}: ${why}`);
  });
  return { diffs, kept_back: keptBack, runtime: r.runtime };
}
/** How many differ, the first few that may be shown, and how many of them are held out. Empty when none differs. */
export function differing(found: { diffs: string[]; kept_back: string[] }, of: number, where: string): string[] {
  const n = found.diffs.length + found.kept_back.length;
  if (n === 0) return [];
  return [`${n} of ${of} tests differ ${where}`, ...found.diffs.slice(0, 5), ...(found.kept_back.length > 0 ? [`${found.kept_back.length} of them held out, so not shown to the run that writes the code`] : [])];
}

/** The recorded tests of the other slices, run with this change in. Only a change that goes beyond the slice's own new files can alter them. */
function neighboursChanged(o: ProveInput, dir: string): string[] {
  const has = (commit: string | null): boolean => commit !== null && gitOk(o.repoDir, ["merge-base", "--is-ancestor", commit, o.commit]);
  return (o.others ?? []).flatMap((x) => {
    const sides: Record<string, Side>[] = !has(x.prepared) ? [{}] : has(x.proven) ? [{ [x.slice.id]: "old" }, { [x.slice.id]: "new" }] : [{ [x.slice.id]: "old" }];
    const tests = x.tests();
    return sides.flatMap((side) => differing(sideDifferences(dir, x.slice, tests, side, x.captured), tests.length, `on the ${side[x.slice.id] ?? "old"} code of ${x.slice.id}, another slice, with this change in`));
  });
}

export function proveSlice(o: ProveInput): Proof {
  const { repoDir, slice, tests, commit } = o;
  const no = (...reasons: string[]): Proof => ({ equal: false, commit, compared: 0, new_equal: 0, old_equal: 0, reasons, kept_back: [], runtime: "" });
  if (tests.length !== o.captured.tests || tests.length === 0) return no("the recorded tests are not all there");
  if (commitOf(repoDir, commit) === null) return no(`${commit} is not a commit of this repository`);
  if (!gitOk(repoDir, ["merge-base", "--is-ancestor", o.prepared, commit])) return no("this commit does not come after the commit that holds the recorded tests");
  const guarded = guardedPaths(o.slices);
  const base = git(repoDir, ["merge-base", o.head, commit]);
  const changed = changedPaths(repoDir, base, commit);
  const touched = changed.filter((f) => guarded.has(f) || f.startsWith(`${TESTS_DIR}/`));
  if (touched.length > 0) return no(`the change edits files it may not touch: ${touched.join(", ")}`);
  const files = slice.switched.map((f) => newPath(slice, f));
  if (files.some((f) => gitOk(repoDir, ["cat-file", "-e", `${o.prepared}:${f}`]))) return no("new code existed before the tests were recorded");
  return withCheckout(repoDir, commit, (dir) => {
    const missing = files.filter((f) => !existsSync(join(dir, f)));
    if (missing.length > 0) return no(`there is no new code yet: ${missing.join(", ")}`);
    // A checkout of its own: what the new code left in the other one while the old code was there (a copy of it) is not here.
    const alone = withCheckout(repoDir, commit, (bare) => {
      forget(bare, [...oldFiles(slice), TESTS_DIR]);
      return sideDifferences(bare, slice, tests, { [slice.id]: "new" }, o.captured);
    });
    const old = sideDifferences(dir, slice, tests, { [slice.id]: "old" }, o.captured);
    const beside = sideDifferences(dir, slice, tests, { [slice.id]: "new" }, o.captured);
    const count = (found: { diffs: string[]; kept_back: string[] }): number => found.diffs.length + found.kept_back.length;
    const reasons: string[] = [];
    if (count(alone) > 0 && count(beside) === 0) reasons.push("the new code still needs the old code of this slice or its recorded tests: with them deleted, the tests fail");
    reasons.push(...differing(alone, tests.length, "on the new code"));
    reasons.push(...differing(old, tests.length, "on the old side of this commit, so going back would not bring the old behaviour back"));
    if (changed.some((f) => !files.includes(f))) reasons.push(...withCheckout(repoDir, commit, (whole) => neighboursChanged(o, whole)));
    return {
      equal: reasons.length === 0, commit, compared: tests.length, new_equal: tests.length - count(alone), old_equal: tests.length - count(old), reasons, kept_back: [...alone.kept_back, ...old.kept_back], runtime: alone.runtime,
    };
  });
}

export const notRunAsProgram = (slice: Slice): string => `what ${slice.program} does when it is run as a program: no recorded test runs it`;

/** The signed statement of one proven slice. It names the recorded tests as the source of the proof and says what was not compared. Returns its path. */
export function writeStatement(o: Pick<ProveInput, "repoDir" | "slice" | "captured" | "prepared"> & { id: string; to: string; proof: Proof; run: { id: string; receipt_sha256: string } }): string {
  const { captured, proof, slice } = o;
  if (!proof.equal) throw new Error("a statement is written only for a slice that is proven equal");
  const body = {
    schema: TRANSFORM_SCHEMA, transform: o.id, slice: slice.id, to: o.to, at: new Date().toISOString(), result: "proven equal",
    proof_source: {
      kind: "behaviour recorded from the old system before the new code existed", tests: captured.tests, held_out: captured.held_out.length, sha256: captured.sha256,
      recorded_at: captured.at, old_commit: captured.old_commit, recorded_in: o.prepared, old_runtime: captured.runtime, branch_pct: captured.branch_pct,
      ...(captured.program_runs === null ? {} : { runs_as_a_program: captured.program_runs }), inputs_from: captured.inputs_from, results_from: "running the old system", written_by_the_builder: false,
    },
    comparison: { compared: proof.compared, equal_on_new: proof.new_equal, equal_on_old_side: proof.old_equal, differences: 0, old_code_deleted: true, new_runtime: proof.runtime },
    not_compared: [
      "speed and memory use", "what goes to standard error", "the order of keys in a dictionary", "what a call leaves in memory for the next one",
      "what the code does outside the folder it runs in: a database, the network, files elsewhere", "file permissions and empty folders",
      ...(captured.classes.length > 0 ? [`the methods of ${captured.classes.join(", ")}, except where a recorded call reaches them: only their names are tested`] : []),
      ...(captured.program_runs === 0 ? [notRunAsProgram(slice)] : []),
      ...(captured.branch_pct === null ? ["how much of the old program the tests reach: it was not measured"] : []),
      ...(captured.python2 ? ["whether a Python 2 string comes back as text or bytes: strings are compared by content"] : []),
    ],
    old_files: slice.files, head_sha: proof.commit, tree_sha: git(o.repoDir, ["rev-parse", `${proof.commit}^{tree}`]), run_id: o.run.id, receipt_sha256: o.run.receipt_sha256,
  };
  const path = statementPath(o.repoDir, o.id, slice.id);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteJson(path, signDeployRecord(body) ?? body);
  return path;
}
