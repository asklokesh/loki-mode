// transform/build.ts: a slice's new code is written by an ordinary `loki start` run, in the transformation's own worktree, on top of the commit
// that holds the recorded tests. The run plans, writes, checks and signs its receipt as it does for any job; this file writes the task and
// brings the result back onto the branch.
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { makeDefaultRunner } from "../commands/queue.ts";
import { testsPath } from "./prepare.ts";
import type { Captured } from "./record.ts";
import { newPath, oldPath, type Slice } from "./slices.ts";
import { commitOf, git, gitOk } from "./tree.ts";

export interface Built { runId: string | null; verdict: string | null; receiptSha: string | null; commit: string | null; usd: number | null }
export type Builder = (o: { task: string; cwd: string; flags: string[]; name: string }) => Promise<{ verdict: string | null; runId: string | null; usd: number | null }>;

/** The same child `loki start` the queue and the milestones use. */
export const startBuilder: Builder = async (o) => {
  const r = await makeDefaultRunner(join(o.cwd, ".loki"))(o.task, { pr: false, cwd: o.cwd, logName: o.name, live: true, startFlags: o.flags });
  return { verdict: r.verdict ?? null, runId: r.runId ?? null, usd: r.costUsd ?? null };
};

export function sliceTask(slice: Slice, to: string, captured: Captured, held: readonly string[]): string {
  const pairs = slice.switched.map((f) => `${newPath(slice, f)} (old code: ${oldPath(f)})`).join(", ");
  const names = slice.entries.map((e) => e.slice(e.lastIndexOf(":") + 1));
  // The recorded test is what shows the new code (util/label_gate.ts): the task gives its path, so the run picks it, and writes the public names as code, so a plain word is a name too.
  const what = slice.kind === "call"
    ? [`Each new file defines every public name its old file has, its classes and values included: ${names.map((n) => `\`${n}\``).join(", ")}. It may import them from a better place in the new layout.`, ...(slice.program ? [`${slice.program} is also run as a program, and the new code does the same there. The lines of ${testsPath(slice)}/cases.jsonl with no entry are recorded runs of it.`] : []), `Check it with: python3 -m unittest ${testsPath(slice)}/test_behaviour.py`]
    : [`It is an executable file with a first line that names its interpreter${extname(slice.files[0]!) ? "" : ", or a compiled program built from sources in this repository"}. It takes the same arguments, standard input and files as the old program and gives the same output, files and exit code.`, `Each line of ${testsPath(slice)}/cases.jsonl is one recorded run: args, stdin, files, and what the old program did (want). The new program must be executable.`, `Check it with: python3 -m unittest ${testsPath(slice)}/test_behaviour.py`];
  return [
    `Move one part of this system to ${to}: write ${pairs}.`,
    `It must behave exactly as the old code does. ${captured.tests} recorded tests of the old code decide that; ${captured.held_out.length} of them are not in the repository.`,
    ...what,
    ...(captured.python2 && Bun.which("futurize") ? ["futurize is on this machine: its output for the old file is a good first draft of the new one."] : []),
    `Do not change ${slice.switched.join(", ")}, the files ending in __old, or anything in ${testsPath(slice).split("/")[0]}/.`,
    "The new code must not import, run or read the old code: it is deleted before the last check.",
    ...(held.length ? ["The last attempt was not equal:", ...held.map((h) => `  ${h}`)] : []),
  ].join("\n");
}

/** Runs the job and finds the commit it left: the run's branch, else the worktree's head. */
export async function buildSlice(o: { repoDir: string; tree: string; branch: string; id: string; slice: Slice; to: string; captured: Captured; held: readonly string[]; flags: string[]; build: Builder }): Promise<Built> {
  const before = git(o.tree, ["rev-parse", "HEAD"]);
  const r = await o.build({ task: sliceTask(o.slice, o.to, o.captured, o.held), cwd: o.tree, flags: o.flags, name: `${o.id}-${o.slice.id}` });
  const own = r.runId ? commitOf(o.repoDir, `refs/heads/loki/${r.runId}`) : null;
  const tip = own ?? commitOf(o.tree, "HEAD");
  const receipt = r.runId ? join(o.tree, ".loki", "runs", r.runId, "receipt.json") : "";
  const sha = receipt && existsSync(receipt) ? (JSON.parse(readFileSync(receipt, "utf8")) as { receipt_sha256?: string }).receipt_sha256 ?? null : null;
  git(o.tree, ["checkout", "-q", "-f", o.branch]); // a run works on a branch of its own
  git(o.tree, ["reset", "-q", "--hard", before]);
  return { runId: r.runId, verdict: r.verdict, receiptSha: sha, commit: tip === before ? null : tip, usd: r.usd };
}

/** Puts a proven slice on the branch. Only ever a step forward from what is there. */
export function landSlice(tree: string, runId: string | null, commit: string): void {
  if (!gitOk(tree, ["merge", "--ff-only", "-q", commit])) throw new Error(`${commit.slice(0, 12)} does not follow the branch`);
  if (runId) gitOk(tree, ["branch", "-q", "-D", `loki/${runId}`]);
}
