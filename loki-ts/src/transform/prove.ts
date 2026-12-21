// transform/prove.ts: whether a slice's new code does what the old code did. Every recorded test, the held-out ones included, runs on the new
// side in a checkout from which the slice's old code was deleted, so a pass can only come from the new code. "Proven equal" means every test
// ran, every result could be compared, and none differs. Anything else is a reason, never a lesser kind of equal.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteJson } from "../util/atomic.ts";
import { signDeployRecord, TRANSFORM_SCHEMA } from "../util/receipt_signer.ts";
import type { CapturedCase, Runtime } from "./capture.ts";
import { guardedPaths, testsPath } from "./prepare.ts";
import { type Captured, type Side, statementPath } from "./record.ts";
import { difference, replay } from "./replay.ts";
import { newPath, oldFiles, type Slice } from "./slices.ts";
import { changedPaths, commitOf, git, gitOk, withCheckout } from "./tree.ts";

export interface Proof {
  equal: boolean;
  commit: string;
  compared: number;
  /** Tests that give the recorded result on the new side with the old code gone, and on the old side of the same commit. */
  new_equal: number;
  old_equal: number;
  reasons: string[];
  runtime: string;
}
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
}

const newRuntime = (slice: Slice, r: Runtime): string => (slice.kind === "call" && r.python2 ? "python3" : r.python);

/** The tests of one slice on one side of a checkout: what differs, as "<test>: <why>". */
export function sideDifferences(dir: string, slice: Slice, tests: readonly CapturedCase[], sides: Record<string, Side>, runtime: Runtime): { diffs: string[]; runtime: string } {
  const r = replay({ tree: dir, slice, cases: tests, sides, python: sides[slice.id] === "new" ? newRuntime(slice, runtime) : runtime.python });
  return { diffs: tests.flatMap((c, i) => {
    const why = difference(c.want, r.results[i]!, runtime.python2);
    return why === null ? [] : [`${c.entry ?? slice.files[0]} ${JSON.stringify(c.args)}: ${why}`];
  }), runtime: r.runtime };
}

export function proveSlice(o: ProveInput): Proof {
  const { repoDir, slice, tests, commit } = o;
  const no = (...reasons: string[]): Proof => ({ equal: false, commit, compared: 0, new_equal: 0, old_equal: 0, reasons, runtime: "" });
  if (tests.length !== o.captured.tests || tests.length === 0) return no("the recorded tests are not all there");
  if (commitOf(repoDir, commit) === null) return no(`${commit} is not a commit of this repository`);
  if (!gitOk(repoDir, ["merge-base", "--is-ancestor", o.prepared, commit])) return no("this commit does not come after the commit that holds the recorded tests");
  const guarded = guardedPaths(o.slices);
  const base = git(repoDir, ["merge-base", o.head, commit]);
  const touched = changedPaths(repoDir, base, commit).filter((f) => guarded.has(f) || o.slices.some((s) => f.startsWith(`${testsPath(s)}/`)));
  if (touched.length > 0) return no(`the change edits files it may not touch: ${touched.join(", ")}`);
  const files = slice.switched.map((f) => newPath(slice, f));
  if (files.some((f) => gitOk(repoDir, ["cat-file", "-e", `${o.prepared}:${f}`]))) return no("new code existed before the tests were recorded");
  return withCheckout(repoDir, commit, (dir) => {
    const missing = files.filter((f) => !existsSync(join(dir, f)));
    if (missing.length > 0) return no(`there is no new code yet: ${missing.join(", ")}`);
    const old = sideDifferences(dir, slice, tests, { [slice.id]: "old" }, o.captured);
    const beside = sideDifferences(dir, slice, tests, { [slice.id]: "new" }, o.captured);
    for (const f of oldFiles(slice)) rmSync(join(dir, f), { force: true });
    const alone = sideDifferences(dir, slice, tests, { [slice.id]: "new" }, o.captured);
    const reasons: string[] = [];
    if (alone.diffs.length > 0 && beside.diffs.length === 0) reasons.push("the new code still needs the old code of this slice: with it deleted, the tests fail");
    if (alone.diffs.length > 0) reasons.push(`${alone.diffs.length} of ${tests.length} tests differ on the new code`, ...alone.diffs.slice(0, 5));
    if (old.diffs.length > 0) reasons.push(`${old.diffs.length} of ${tests.length} tests differ on the old side of this commit, so going back would not bring the old behaviour back`, ...old.diffs.slice(0, 5));
    return { equal: reasons.length === 0, commit, compared: tests.length, new_equal: tests.length - alone.diffs.length, old_equal: tests.length - old.diffs.length, reasons, runtime: alone.runtime };
  });
}

/** The signed statement of one proven slice. It names the recorded tests as the source of the proof and says what was not compared. Returns its path. */
export function writeStatement(o: Pick<ProveInput, "repoDir" | "slice" | "captured" | "prepared"> & { id: string; to: string; proof: Proof; run: { id: string; receipt_sha256: string } }): string {
  const { captured, proof, slice } = o;
  if (!proof.equal) throw new Error("a statement is written only for a slice that is proven equal");
  const body = {
    schema: TRANSFORM_SCHEMA, transform: o.id, slice: slice.id, to: o.to, at: new Date().toISOString(), result: "proven equal",
    proof_source: {
      kind: "behaviour recorded from the old system before the new code existed", tests: captured.tests, held_out: captured.held_out.length, sha256: captured.sha256,
      recorded_at: captured.at, old_commit: captured.old_commit, recorded_in: o.prepared, old_runtime: captured.runtime, branch_pct: captured.branch_pct,
      inputs_from: captured.inputs_from, results_from: "running the old system", written_by_the_builder: false,
    },
    comparison: { compared: proof.compared, equal_on_new: proof.new_equal, equal_on_old_side: proof.old_equal, differences: 0, old_code_deleted: true, new_runtime: proof.runtime },
    not_compared: [
      "speed and memory use", "what goes to standard error", "the order of keys in a dictionary",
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
